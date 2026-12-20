import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { operations } from '@folio-ledger/spec'

const plugins = fileURLToPath(new URL('../../../../official_plugins/', import.meta.url)).replaceAll('\\', '/')
const storagePlugin = (process.env.FOLIO_STORAGE_PLUGIN ?? plugins + 'folio-storage-sqlite').replaceAll('\\', '/')
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const exec = promisify(execFile)

async function scratch() {
  const directory = await mkdtemp(join(tmpdir(), 'folio-cli-'))
  const file = join(directory, 'folio.yaml')
  const folio = async (...args) => {
    const { stdout, stderr } = await exec(process.execPath, [cliPath, '--config', file, ...args], { encoding: 'utf8' })
    return { stdout, stderr }
  }
  const json = async (...args) => JSON.parse((await folio(...args)).stdout)
  // 失败时拿到退出码与 stderr，而不是让 rejects 吞掉细节
  const fails = async (...args) => {
    try {
      await folio(...args)
    } catch (error) {
      return { code: error.code, stderr: error.stderr }
    }
    assert.fail('expected folio ' + args.join(' ') + ' to fail')
  }
  return { directory, file, folio, json, fails, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

test('init：写出带 BOM 的配置和加密密钥，不覆盖已有文件，config check 通过', async () => {
  const cli = await scratch()
  try {
    await cli.folio('init', '--dir', cli.directory, '--encrypt', '--storage', storagePlugin)
    const config = await readFile(cli.file)
    assert.deepEqual([...config.subarray(0, 3)], [0xef, 0xbb, 0xbf])
    assert.match(config.toString('utf8'), /enabled: true\n\s+# .*\n\s+keyFile: \.\/data\/folio\.key/)
    const key = (await readFile(join(cli.directory, 'data', 'folio.key'), 'utf8')).trim()
    assert.match(key, /^[0-9a-f]{64}$/)

    const again = await cli.fails('init', '--dir', cli.directory, '--encrypt', '--storage', storagePlugin)
    assert.equal(again.code, 1)
    assert.match(again.stderr, /already exists/)
    await cli.folio('init', '--dir', cli.directory, '--encrypt', '--storage', storagePlugin, '--force')
    assert.equal((await readFile(join(cli.directory, 'data', 'folio.key'), 'utf8')).trim(), key, 'the key must never be regenerated')

    assert.match((await cli.folio('config', 'check')).stdout, /is valid \(loopback-only deployment\)/)
    // 加密库确实建出来了且能用同一把钥匙重新打开
    await cli.folio('migrate')
    const header = (await readFile(join(cli.directory, 'data', 'folio.db'))).subarray(0, 16).toString('latin1')
    assert.notEqual(header, 'SQLite format 3\0')
    assert.equal((await cli.json('user', 'list')).length, 1)
  } finally {
    await cli.cleanup()
  }
})

test('api：字段语法、--json、--schema，写操作以 cli 身份进审计', async () => {
  const cli = await scratch()
  try {
    await cli.folio('init', '--dir', cli.directory, '--storage', storagePlugin)
    const ops = await cli.json('api', '--list')
    assert.equal(ops.length, Object.keys(operations).length)
    assert.ok(ops.every((op) => op.description))
    const schema = await cli.json('api', 'put_valuation', '--schema')
    assert.ok(schema.required.includes('amountMinor'))

    const account = await cli.json('api', 'create_account', 'name=工资卡')
    assert.equal(account.name, '工资卡')
    assert.equal(Object.hasOwn(account, 'category'), false)
    await cli.json('api', 'create_asset', 'accountId=' + account.id, 'name=工资卡', 'category=liquid', 'currency=CNY')
    const assets = await cli.json('api', 'list_assets', 'accountId=' + account.id, 'limit:=5')
    const assetId = assets.items[0].id
    assert.equal(assets.items[0].category, 'liquid')
    // amountMinor=… 保持字符串，不会被当成数字丢精度
    await cli.json('api', 'put_valuation', 'accountId=' + account.id, 'assetId=' + assetId, 'date=2026-11-27', 'amountMinor=9007199254740993')
    const value = await cli.json('api', 'get_value', 'accountId=' + account.id, 'assetId=' + assetId)
    assert.equal(value.amountMinor, '9007199254740993')

    const batch = JSON.stringify({ items: [{ assetId, date: '2026-11-28', amountMinor: '1' }] })
    assert.equal((await cli.json('api', 'write_valuations', '--json', batch)).items.length, 1)
    const piped = spawnSync(process.execPath, [cliPath, '--config', cli.file, 'api', 'write_valuations', '--json', '-'], {
      input: JSON.stringify({ items: [{ assetId, date: '2026-11-29', amountMinor: '2' }] }), encoding: 'utf8',
    })
    assert.equal(piped.status, 0, piped.stderr)
    assert.equal(JSON.parse(piped.stdout).items[0].amountMinor, '2')

    const invalid = await cli.fails('api', 'create_asset', 'accountId=' + account.id, 'name=x', 'category=liquid', 'currency=rmb')
    assert.equal(invalid.code, 1)
    assert.equal(JSON.parse(invalid.stderr).error.code, 'invalid_input')
    assert.equal((await cli.fails('api', 'drop_everything')).code, 2)
    assert.equal((await cli.fails('api', 'list_accounts', 'limit:=nope')).code, 2)
    assert.equal((await cli.fails('api', 'list_accounts', 'oops')).code, 2)

    const audit = await cli.json('audit', '--limit', '20')
    const created = audit.find((row) => row.action === 'create_account')
    assert.equal(created.method, 'cli')
    assert.equal(created.target, account.id)
    assert.equal(audit.some((row) => row.action === 'get_value'), false)
  } finally {
    await cli.cleanup()
  }
})

test('token 与 session：只读 Token、过期、会话列表与吊销', async () => {
  const cli = await scratch()
  try {
    await cli.folio('init', '--dir', cli.directory, '--storage', storagePlugin)
    const { stdout, stderr } = await cli.folio('token', 'create', 'agent', '--read-only', '--expires', '7')
    assert.match(stdout.trim(), /^folio_[A-Za-z0-9_-]{43}$/)
    assert.match(stderr, /read-only/)
    await cli.folio('token', 'create', 'forever', '--expires', 'never')
    const tokens = await cli.json('token', 'list')
    const agent = tokens.find((row) => row.name === 'agent')
    assert.equal(agent.readOnly, true)
    assert.ok(Date.parse(agent.expiresAt) - Date.now() <= 7 * 24 * 60 * 60 * 1000)
    assert.equal(tokens.find((row) => row.name === 'forever').expiresAt, null)
    assert.equal(tokens.some((row) => 'digest' in row), false, 'token hashes are never printed')
    assert.equal((await cli.fails('token', 'create', 'bad', '--expires', '0')).code, 2)

    const cookie = (await cli.folio('session', 'create', '--days', '1')).stdout.trim()
    assert.match(cookie, /^folio_session=folio_s_/)
    const sessions = await cli.json('session', 'list')
    assert.equal(sessions.length, 1)
    await cli.folio('session', 'revoke', sessions[0].id)
    assert.equal((await cli.json('session', 'list')).length, 0)
    assert.equal((await cli.fails('session', 'revoke', sessions[0].id)).code, 1)

    const actions = (await cli.json('audit')).map((row) => row.action)
    for (const action of ['token.create', 'session.create', 'auth.revoke_session']) {
      assert.ok(actions.includes(action), action)
    }
  } finally {
    await cli.cleanup()
  }
})

const pluginConfig = (publicUrl) => `﻿# 顶部注释要保留
host: 127.0.0.1
port: 0
publicUrl: ${publicUrl}
auth:
  tokensFile: ./data/tokens.json
  providers:
    # 开发登录
    dev:
      package: '${plugins}folio-auth-dev'
      enabled: false   # 行尾注释也要保留
    ghost:
      package: ./not-installed
      enabled: false
storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
plugins:
  importer:
    package: ./not-installed-either
    enabled: false
`

test('plugin：list/enable/disable 只改配置并保留注释与 BOM，装不上或不安全的拒绝启用', async () => {
  const cli = await scratch()
  try {
    await writeFile(cli.file, pluginConfig('http://localhost'), 'utf8')
    const before = await cli.json('plugin', 'list')
    assert.deepEqual(before.map((row) => [row.section, row.id, row.installed]),
      [['storage', 'storage', true], ['auth', 'dev', true], ['auth', 'ghost', false], ['feature', 'importer', false]])
    assert.equal(before.find((row) => row.id === 'dev').devOnly, true)

    assert.match((await cli.folio('plugin', 'enable', 'dev')).stdout, /Restart folio serve/)
    const enabled = await readFile(cli.file)
    assert.deepEqual([...enabled.subarray(0, 3)], [0xef, 0xbb, 0xbf])
    const text = enabled.toString('utf8')
    assert.match(text, /# 顶部注释要保留/)
    assert.match(text, /# 开发登录/)
    assert.match(text, /enabled: true\s+# 行尾注释也要保留/)
    assert.equal((await cli.json('plugin', 'list')).find((row) => row.id === 'dev').enabled, true)
    assert.match((await cli.folio('config', 'check')).stdout, /is valid/)

    await cli.folio('plugin', 'disable', 'dev')
    assert.equal((await cli.json('plugin', 'list')).find((row) => row.id === 'dev').enabled, false)

    assert.match((await cli.fails('plugin', 'enable', 'ghost')).stderr, /not installed/)
    assert.match((await cli.fails('plugin', 'enable', 'importer')).stderr, /not installed/)
    assert.match((await cli.fails('plugin', 'enable', 'nobody')).stderr, /add it there first/)

    // 对外部署：开发登录不允许打开，配置文件保持原样
    await writeFile(cli.file, pluginConfig('https://folio.example.com'), 'utf8')
    const untouched = await readFile(cli.file, 'utf8')
    assert.match((await cli.fails('plugin', 'enable', 'dev')).stderr, /development-only/)
    assert.equal(await readFile(cli.file, 'utf8'), untouched)
  } finally {
    await cli.cleanup()
  }
})

test('config check：列出每个问题并以非零退出；启用了却没装的功能插件让服务拒绝启动', async () => {
  const cli = await scratch()
  try {
    await writeFile(cli.file, pluginConfig('http://localhost').replace(/ghost:\n(\s+)package: \.\/not-installed\n\s+enabled: false/,
      'ghost:\n$1package: ./not-installed\n$1enabled: true'), 'utf8')
    const broken = await cli.fails('config', 'check')
    assert.equal(broken.code, 1)
    assert.match(broken.stderr, /auth ghost .*not installed/)

    await writeFile(cli.file, pluginConfig('http://localhost').replace(/importer:\n(\s+)package: (.+)\n\s+enabled: false/,
      'importer:\n$1package: $2\n$1enabled: true'), 'utf8')
    assert.match((await cli.fails('config', 'check')).stderr, /feature importer .*not installed/)
    assert.match((await cli.fails('migrate')).stderr, /Plugin is not installed/)
  } finally {
    await cli.cleanup()
  }
})

const fixture = (name) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url)).replaceAll('\\', '/')
const featureConfig = (notes, extra, cycle = false) => `﻿host: 127.0.0.1
port: 0
auth:
  tokensFile: ./data/tokens.json
storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
plugins:
  notes:
    package: '${fixture('feature-notes')}'
    enabled: ${notes}
  notes-extra:
    package: '${fixture('feature-notes-extra')}'
    enabled: ${extra}
${cycle ? `  cycle-a:
    package: '${fixture('feature-cycle-a')}'
    enabled: true
  cycle-b:
    package: '${fixture('feature-cycle-b')}'
    enabled: true
` : ''}`

test('功能插件：启停受依赖约束，api 能列出和调用插件操作，config check 查出环', async () => {
  const cli = await scratch()
  try {
    await writeFile(cli.file, featureConfig(false, false), 'utf8')
    const rows = await cli.json('plugin', 'list')
    assert.deepEqual(rows.find((row) => row.id === 'notes-extra').dependsOn, ['notes'])

    assert.match((await cli.fails('plugin', 'enable', 'notes-extra')).stderr, /requires notes, which is not enabled/)
    await cli.folio('plugin', 'enable', 'notes')
    await cli.folio('plugin', 'enable', 'notes-extra')
    assert.match((await cli.fails('plugin', 'disable', 'notes')).stderr, /requires notes, which is not enabled/)
    assert.match((await cli.folio('config', 'check')).stdout, /is valid/)

    const ops = await cli.json('api', '--list')
    const names = ops.map((op) => op.name)
    assert.ok(names.includes('notes__add_note'))
    assert.ok(names.includes('notes-extra__ping'), 'the CLI can reach http-only plugin operations too')
    assert.equal((await cli.json('api', 'notes__add_note', '--schema')).required.includes('body'), true)

    const account = await cli.json('api', 'create_account', 'name=卡')
    const note = await cli.json('api', 'notes__add_note', 'accountId=' + account.id, 'body=命令行')
    assert.equal(note.accountName, '卡')
    assert.equal((await cli.json('api', 'notes__list_notes', 'limit:=5')).items[0].body, '命令行')
    assert.equal((await cli.json('api', 'notes-extra__ping')).namespace, 'notes_extra')
    assert.equal((await cli.fails('api', 'notes__nope')).code, 2)
    const conflict = await cli.fails('api', 'notes__conflict')
    assert.equal(JSON.parse(conflict.stderr).error.code, 'note_exists')

    await cli.folio('plugin', 'disable', 'notes-extra')
    await cli.folio('plugin', 'disable', 'notes')

    await writeFile(cli.file, featureConfig(false, false, true), 'utf8')
    assert.match((await cli.fails('config', 'check')).stderr, /cycle/)
  } finally {
    await cli.cleanup()
  }
})

test('全局选项与帮助：--config 位置不限，未知命令退出码 2', async () => {
  const cli = await scratch()
  try {
    await cli.folio('init', '--dir', cli.directory, '--storage', storagePlugin)
    const { stdout } = await exec(process.execPath, [cliPath, 'user', 'list', '--config', cli.file], { encoding: 'utf8' })
    assert.equal(JSON.parse(stdout)[0].name, 'owner')
    const help = await exec(process.execPath, [cliPath, 'help'], { encoding: 'utf8' })
    assert.match(help.stdout, /folio \[--config <file>\] <command>/)
    assert.equal((await cli.fails('frobnicate')).code, 2)
    assert.equal((await cli.fails('token', 'create', 'x', '--bogus')).code, 2)
  } finally {
    await cli.cleanup()
  }
})
