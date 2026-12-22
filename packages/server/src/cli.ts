#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { descriptions, operations } from '@folio-ledger/spec'
import type { Operation, Principal } from '@folio-ledger/spec'
import { z } from 'zod'
import { audit } from './audit.js'
import { editConfig, isLocalOnly, readConfig } from './config.js'
import { FolioError } from './errors.js'
import { orderFeatures } from './features.js'
import { bridgeStdio, serveStdio } from './mcp-stdio.js'
import { inspectPlugin } from './plugins.js'
import { tables } from './schema.js'
import { serve } from './server.js'
import { createService, type Service } from './service.js'
import { createSession, listSessions } from './session.js'
import { addMemberDirect } from './groups.js'

const help = `Usage: folio [--config <file>] <command>

Setup
  init [--dir <path>] [--encrypt] [--storage <package>] [--force]
                                      write a starter folio.yaml and data directory
  config check                        validate folio.yaml and installed plugins without starting
  migrate                             apply core migrations and exit

Run
  serve                               start the HTTP(S) API and /mcp
  mcp                                 serve MCP over stdio from this machine (needs FOLIO_TOKEN)
  mcp --url <https://host/mcp>        bridge stdio to a remote Folio server (needs FOLIO_TOKEN)

Data
  api --list                          list operations
  api <operation> --schema            show an operation's input schema
  api <operation> [key=value | key:=<json> ...] [--json <object>|-] [--user <id>]
                                      call an operation as a local user

Access
  user list | user create <name>
  token list
  token create <name> [--user <id>] [--expires <days>|never] [--read-only]
  token revoke <tokenId>
  session create [--user <id>] [--days <n>]
  session list [--user <id>]
  session revoke <sessionId>
  link <provider> [--user <id>]       print a one-time URL to bind a sign-in provider
  audit [--limit <n>] [--user <id>]

Groups
  group add-member <groupId> <userId>  add a user directly (no invite needed; local admin only)
  group invite <groupId> [--user <id>] [--days <n>]
                                      print a one-time invite code for join_group

Plugins
  plugin list
  plugin enable <id> | plugin disable <id>

Config file: --config, FOLIO_CONFIG, or ./folio.yaml
`

class UsageError extends Error {}

const usage = (message?: string): never => {
  throw new UsageError(message ?? 'Invalid arguments')
}
const print = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + '\n')
const day = 24 * 60 * 60 * 1000

// --config 是全局选项，可以出现在命令前后任意位置
function extractConfig(argv: string[]): { file: string; rest: string[] } {
  const rest: string[] = []
  let file = process.env.FOLIO_CONFIG ?? './folio.yaml'
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!
    if (value === '--config' || value === '-c') {
      file = argv[++index] ?? usage('--config needs a file')
    } else if (value.startsWith('--config=')) {
      file = value.slice('--config='.length)
    } else {
      rest.push(value)
    }
  }
  return { file: resolve(file), rest }
}

function parse<T extends Record<string, { type: 'string' | 'boolean' }>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true })
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error))
  }
}

async function withService<T>(file: string, work: (service: Service) => Promise<T>): Promise<T> {
  const service = await createService(file)
  try {
    return await work(service)
  } finally {
    await service.storage.close()
  }
}

// 单用户部署缺省用第一个用户；显式指定时校验它确实存在
async function resolveUser(service: Service, requested: string | undefined): Promise<string> {
  const users = await service.users.list()
  const found = requested ? users.find((user) => user.id === requested) : users[0]
  if (!found) {
    throw new Error(requested ? 'User was not found: ' + requested : 'No user exists')
  }
  return found.id
}

// CLI 直接操作本机文件与库，等同于持有服务器的本地管理权限；审计里记为 cli
const cli = { method: 'cli', credentialId: null } as const

function days(value: string | undefined, fallback: number, max: number, flag: string): number {
  const parsed = Number(value ?? fallback)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    usage(flag + ' must be a whole number between 1 and ' + max)
  }
  return parsed
}

// key=value 一律是字符串（金额、日期都是字符串）；要数字、布尔、数组时用 key:=<json>
export function fieldsOf(items: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const item of items) {
    const equals = item.indexOf('=')
    if (equals <= 0) {
      usage('Expected key=value or key:=<json>, got: ' + item)
    }
    const raw = item[equals - 1] === ':'
    const key = item.slice(0, raw ? equals - 1 : equals)
    const value = item.slice(equals + 1)
    if (raw) {
      try {
        result[key] = JSON.parse(value)
      } catch {
        usage('Invalid JSON for ' + key + ': ' + value)
      }
    } else {
      result[key] = value
    }
  }
  return result
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '')
}

async function api(file: string, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, {
    list: { type: 'boolean' }, schema: { type: 'boolean' }, json: { type: 'string' }, user: { type: 'string' },
  })
  const [name, ...fields] = positionals
  if (!values.list && !name) {
    usage('api needs an operation name; see folio api --list')
  }
  const core = name !== undefined && Object.hasOwn(operations, name)
  // 内核操作的清单和 schema 不用打开库；插件操作要先按配置加载插件
  if (core && values.schema) {
    print(z.toJSONSchema(operations[name as Operation].input, { io: 'input' }))
    return
  }
  let input: Record<string, unknown> = {}
  if (values.json !== undefined) {
    const text = values.json === '-' ? await readStdin() : values.json
    try {
      input = JSON.parse(text) as Record<string, unknown>
    } catch {
      usage('--json is not valid JSON')
    }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      usage('--json must be a JSON object')
    }
  }
  input = { ...input, ...fieldsOf(fields) }
  await withService(file, async (service) => {
    if (values.list) {
      print([
        ...(Object.keys(operations) as Operation[]).map((operation) => ({
          name: operation, method: operations[operation].method, path: '/api/v1' + operations[operation].path,
          access: operations[operation].access, description: descriptions[operation],
        })),
        ...service.features.operations.map((operation) => ({
          name: operation.tool, method: operation.definition.method,
          path: '/api/v1/ext/' + operation.feature.id + operation.definition.path,
          access: operation.definition.method === 'GET' ? 'read' : 'write', description: operation.definition.description,
        })),
      ])
      return
    }
    // 插件操作名是 <pluginId>__<操作名>，与 MCP 工具名一致
    const plugin = core ? undefined : service.features.byName(name!)
    if (!core && !plugin) {
      usage('Unknown operation: ' + name + '; see folio api --list')
    }
    if (values.schema) {
      print(plugin!.inputSchema)
      return
    }
    const principal: Principal = { userId: await resolveUser(service, values.user), ...cli }
    print(plugin
      ? await service.features.call(plugin, input, principal)
      : await service.app.call(name as Operation, input, principal))
  })
}

async function token(file: string, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, {
    user: { type: 'string' }, expires: { type: 'string' }, 'read-only': { type: 'boolean' },
  })
  const [action, target] = positionals
  await withService(file, async (service) => {
    const { tokens, storage, config } = service
    if (action === 'list') {
      print(await tokens.list())
    } else if (action === 'create' && target) {
      const userId = await resolveUser(service, values.user)
      const lifetime = values.expires === 'never' ? null : days(values.expires, config.auth.tokenTtlDays, 3650, '--expires')
      const expiresAt = lifetime === null ? null : new Date(Date.now() + lifetime * day).toISOString()
      const created = await tokens.create({ name: target, userId, expiresAt, readOnly: values['read-only'] === true })
      await storage.transaction((session) => audit(session, {
        ...cli, userId, action: 'token.create', target: created.id, outcome: 'ok',
        detail: [created.readOnly ? 'read-only' : 'read-write', created.expiresAt ? 'expires ' + created.expiresAt : 'never expires'].join(', '),
      }))
      process.stdout.write(created.token + '\n')
      process.stderr.write('Token ' + created.id + (created.readOnly ? ' (read-only)' : '') +
        (created.expiresAt ? ' expires ' + created.expiresAt : ' never expires') + '. It is shown only once.\n')
    } else if (action === 'revoke' && target) {
      const { userId } = await tokens.revoke(target)
      await storage.transaction((session) => audit(session, { ...cli, userId, action: 'token.revoke', target, outcome: 'ok' }))
    } else {
      usage()
    }
  })
}

async function session(file: string, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { user: { type: 'string' }, days: { type: 'string' } })
  const [action, target] = positionals
  await withService(file, async (service) => {
    const { storage, cookies, config } = service
    if (action === 'create') {
      const userId = await resolveUser(service, values.user)
      const lifetime = days(values.days, config.auth.sessionTtlDays, 365, '--days')
      // 与第三方登录签出的会话完全相同，只是省掉了身份提供方
      const created = await storage.transaction(async (db) => {
        const value = await createSession(db, userId, null, lifetime)
        await audit(db, { ...cli, userId, action: 'session.create', target: value.id, outcome: 'ok' })
        return value
      })
      process.stdout.write(cookies.session + '=' + created.secret + '\n')
      process.stderr.write([
        'Session ' + created.id + ' expires ' + created.expiresAt,
        'Send it as a Cookie header; cookie-authenticated writes also need an Origin header:',
        "  curl -b '" + cookies.session + "=...' -H 'Origin: " + (config.publicUrl ?? 'http://localhost:' + config.port) + "' ...",
        '',
      ].join('\n'))
    } else if (action === 'list') {
      const userId = await resolveUser(service, values.user)
      print(await storage.transaction((db) => listSessions(db, userId)))
    } else if (action === 'revoke' && target) {
      await storage.transaction(async (db) => {
        const rows = await db.select(tables.sessions, { where: { id: target } })
        if (!rows.length || !await db.delete(tables.sessions, { id: target })) {
          throw new Error('Session was not found: ' + target)
        }
        await audit(db, { ...cli, userId: rows[0]!.user_id as string, action: 'auth.revoke_session', target, outcome: 'ok' })
      })
    } else {
      usage()
    }
  })
}

async function user(file: string, args: string[]): Promise<void> {
  const { positionals } = parse(args, {})
  const [action, name] = positionals
  await withService(file, async (service) => {
    if (action === 'list') {
      print(await service.users.list())
    } else if (action === 'create' && name) {
      const created = await service.users.create(name)
      await service.storage.transaction((db) => audit(db, { ...cli, userId: created.id, action: 'user.create', target: created.id, outcome: 'ok' }))
      print(created)
    } else {
      usage()
    }
  })
}

async function group(file: string, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { user: { type: 'string' }, days: { type: 'string' } })
  const [action, groupId, userId] = positionals
  await withService(file, async (service) => {
    if (action === 'add-member' && groupId && userId) {
      const member = await service.storage.transaction(async (db) => {
        const added = await addMemberDirect(db, groupId, userId)
        await audit(db, { ...cli, userId, action: 'group.add_member', target: groupId, outcome: 'ok' })
        return added
      })
      print(member)
    } else if (action === 'invite' && groupId) {
      // 以群组管理员身份签发；--user 缺省为第一个用户
      const principal: Principal = { userId: await resolveUser(service, values.user), ...cli }
      const expiresInDays = days(values.days, 1, 1, '--days')
      print(await service.app.call('create_invite', { groupId, expiresInDays }, principal))
    } else {
      usage()
    }
  })
}

async function link(file: string, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { user: { type: 'string' } })
  const [provider] = positionals
  if (!provider) {
    usage('link needs a provider id')
  }
  await withService(file, async (service) => {
    const userId = await resolveUser(service, values.user)
    const ticket = await service.identity.createLinkTicket({ userId, ...cli }, provider!)
    process.stdout.write(ticket.url + '\n')
    process.stderr.write('Open this URL in a browser before ' + ticket.expiresAt + '\n')
  })
}

async function auditLog(file: string, args: string[]): Promise<void> {
  const { values } = parse(args, { limit: { type: 'string' }, user: { type: 'string' } })
  const limit = days(values.limit, 50, 10_000, '--limit')
  await withService(file, async (service) => {
    const rows = await service.storage.transaction((db) => db.select(tables.audit, {
      ...(values.user && { where: { user_id: values.user } }),
      orderBy: [{ column: 'occurred_at', descending: true }, { column: 'id', descending: true }],
      limit,
    }))
    print(rows.map((row) => ({
      occurredAt: row.occurred_at, userId: row.user_id, method: row.method, credentialId: row.credential_id,
      action: row.action, target: row.target, outcome: row.outcome, detail: row.detail,
    })))
  })
}

interface PluginRow {
  id: string
  section: 'storage' | 'auth' | 'feature'
  package: string
  enabled: boolean
  installed: boolean
  version?: string
  devOnly?: boolean
  dependsOn?: string[]
  problem?: string
}

async function pluginRows(file: string): Promise<PluginRow[]> {
  const config = await readConfig(file)
  const entries: (readonly [string, PluginRow['section'], string, boolean, 'storage' | 'identity' | 'feature'])[] = [
    ['storage', 'storage', config.storage.plugin, true, 'storage'] as const,
    ...Object.entries(config.auth.providers).map(([id, entry]) => [id, 'auth', entry.package, entry.enabled, 'identity'] as const),
    ...Object.entries(config.plugins).map(([id, entry]) => [id, 'feature', entry.package, entry.enabled, 'feature'] as const),
  ]
  const localOnly = isLocalOnly(config)
  const rows: PluginRow[] = []
  for (const [id, section, specifier, enabled, kind] of entries) {
    const found = await inspectPlugin(specifier, config.directory)
    let problem = found.problem
    if (!problem && found.manifest && found.manifest.kind !== kind) {
      problem = 'is a ' + found.manifest.kind + ' plugin, expected ' + kind
    }
    if (!problem && found.manifest?.devOnly && enabled && !localOnly) {
      problem = 'development-only plugin enabled on a deployment that is not loopback-only'
    }
    // 功能插件的清单 id 必须与配置键一致：命名空间、路由前缀、工具前缀都由它决定
    if (!problem && kind === 'feature' && found.manifest && found.manifest.id !== id) {
      problem = 'declares id ' + found.manifest.id + ' but is configured as ' + id
    }
    rows.push({
      id, section, package: specifier, enabled, installed: found.installed,
      ...(found.manifest && { version: found.manifest.version }),
      ...(found.manifest?.devOnly && { devOnly: true }),
      ...(kind === 'feature' && found.manifest?.dependsOn?.length && { dependsOn: [...found.manifest.dependsOn] }),
      ...(problem && { problem }),
    })
  }
  return rows
}

// 假设启用集合为 enabledIds 时，依赖关系是否成立；启用、停用、config check 共用
function dependencyProblem(rows: PluginRow[], enabledIds: Set<string>): string | undefined {
  try {
    orderFeatures(rows.filter((row) => row.section === 'feature' && enabledIds.has(row.id)))
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function plugin(file: string, args: string[]): Promise<void> {
  const { positionals } = parse(args, {})
  const [action, id] = positionals
  if (action === 'list') {
    print(await pluginRows(file))
    return
  }
  if ((action !== 'enable' && action !== 'disable') || !id) {
    usage()
  }
  const all = await pluginRows(file)
  const rows = all.filter((row) => row.id === id && row.section !== 'storage')
  if (rows.length !== 1) {
    throw new Error(rows.length ? 'Plugin id ' + id + ' is ambiguous' : 'No plugin ' + id + ' under auth.providers or plugins in the config; add it there first')
  }
  const row = rows[0]!
  const enable = action === 'enable'
  // 所有检查都在写文件之前做完，拒绝时配置文件一个字节都不动
  if (enable) {
    if (!row.installed || row.problem) {
      throw new Error('Cannot enable ' + id + ': ' + (row.problem ?? 'not installed'))
    }
    if (row.devOnly && !isLocalOnly(await readConfig(file))) {
      throw new Error('Cannot enable ' + id + ': development-only plugin, but this deployment is not loopback-only')
    }
  }
  if (row.section === 'feature') {
    const enabledIds = new Set(all.filter((candidate) => candidate.section === 'feature' && candidate.enabled).map((candidate) => candidate.id))
    if (enable) {
      enabledIds.add(row.id)
    } else {
      enabledIds.delete(row.id)
    }
    const problem = dependencyProblem(all, enabledIds)
    if (problem) {
      throw new Error('Cannot ' + action + ' ' + id + ': ' + problem)
    }
  }
  // 只改配置文件，不动正在运行的进程；插件集合只在启动时确定
  await editConfig(file, (document) => {
    document.setIn(row.section === 'auth' ? ['auth', 'providers', id, 'enabled'] : ['plugins', id, 'enabled'], enable)
  })
  process.stdout.write((enable ? 'Enabled ' : 'Disabled ') + id + '. Restart folio serve to apply.\n')
}

async function configCheck(file: string): Promise<void> {
  const config = await readConfig(file)
  const rows = await pluginRows(file)
  const problems = rows
    .filter((row) => row.enabled && (row.problem || !row.installed))
    .map((row) => row.section + ' ' + row.id + ' (' + row.package + '): ' + (row.problem ?? 'not installed'))
  const graph = dependencyProblem(rows, new Set(rows.filter((row) => row.section === 'feature' && row.enabled).map((row) => row.id)))
  if (graph) {
    problems.push('plugins: ' + graph)
  }
  // The production build user cannot read the service's private state directory.
  // Deployment and runtime preflight both require the static token file to be absent.
  if (!config.production) {
    try {
      await new (await import('./auth.js')).TokenStore(config.auth.tokensFile).validate()
    } catch (error) {
      problems.push('auth.tokensFile: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  if (problems.length) {
    process.stderr.write(problems.map((problem) => '✗ ' + problem).join('\n') + '\n')
    process.exitCode = 1
    return
  }
  process.stdout.write('✓ ' + config.filename + ' is valid' + (isLocalOnly(config) ? ' (loopback-only deployment)' : '') + '\n')
}

const starter = (storage: string, encrypt: boolean) => `# Folio 配置。完整选项见 @folio-ledger/server 包里的 folio.example.yaml；相对路径都以本文件所在目录为基准
host: 127.0.0.1
port: 7480
owner: owner
auth:
  tokensFile: ./data/tokens.json
storage:
  plugin: '${storage}'
  path: ./data/folio.db
  encryption:
${encrypt ? `    enabled: true
    # 丢了这个文件，数据库就再也打不开；和数据库分开备份，不要提交到 Git
    keyFile: ./data/folio.key
` : `    enabled: false
`}mcp:
  enabled: true
  path: /mcp
`

async function init(args: string[]): Promise<void> {
  const { values } = parse(args, {
    dir: { type: 'string' }, encrypt: { type: 'boolean' }, storage: { type: 'string' }, force: { type: 'boolean' },
  })
  const directory = resolve(values.dir ?? '.')
  const file = join(directory, 'folio.yaml')
  await mkdir(join(directory, 'data'), { recursive: true, mode: 0o700 })
  if (values.encrypt) {
    // wx：已有密钥绝不覆盖，覆盖等于让现有数据库永远打不开
    await writeFile(join(directory, 'data', 'folio.key'), randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') {
          throw error
        }
        process.stderr.write('Keeping existing data/folio.key\n')
      })
  }
  const text = '﻿' + starter(values.storage ?? '@folio-ledger/storage-sqlite', values.encrypt === true)
  await writeFile(file, text, { encoding: 'utf8', flag: values.force ? 'w' : 'wx' }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'EEXIST' ? new Error(file + ' already exists; pass --force to overwrite') : error
  })
  process.stdout.write(file + '\n')
  process.stderr.write([
    'Next:',
    '  folio config check',
    '  folio token create me',
    '  folio serve',
    '',
  ].join('\n'))
}

async function mcp(file: string, args: string[]): Promise<void> {
  const { values } = parse(args, { url: { type: 'string' } })
  if (values.url) {
    await bridgeStdio(values.url)
  } else {
    await serveStdio(file)
  }
}

async function main(argv: string[]): Promise<void> {
  const { file, rest } = extractConfig(argv)
  const [command, ...args] = rest
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(help)
      return
    case 'version':
    case '--version': {
      const pkg = JSON.parse((await readFile(new URL('../package.json', import.meta.url), 'utf8')).replace(/^﻿/, '')) as { version: string }
      process.stdout.write(pkg.version + '\n')
      return
    }
    case 'init':
      return init(args)
    case 'serve':
      // 兼容旧写法 folio serve <config>
      return serve(args[0] ? resolve(args[0]) : file)
    case 'mcp':
      return mcp(file, args)
    case 'migrate':
      await withService(file, async () => {})
      process.stdout.write('Migrations applied\n')
      return
    case 'config':
      if (args[0] !== 'check') {
        usage()
      }
      return configCheck(file)
    case 'api':
      return api(file, args)
    case 'user':
      return user(file, args)
    case 'token':
      return token(file, args)
    case 'session':
      return session(file, args)
    case 'group':
      return group(file, args)
    case 'link':
      return link(file, args)
    case 'audit':
      return auditLog(file, args)
    case 'plugin':
      return plugin(file, args)
    default:
      usage('Unknown command: ' + command)
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (process.env.NODE_ENV === 'production') {
    process.stderr.write('{"event":"startup.failed"}\n')
    process.exit(1)
  }
  if (error instanceof UsageError) {
    process.stderr.write(error.message + '\n\n' + help)
    process.exit(2)
  }
  const body = error instanceof FolioError
    ? { error: { code: error.code, message: error.message } }
    : { error: { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
  process.stderr.write(JSON.stringify(body) + '\n')
  process.exit(1)
})
