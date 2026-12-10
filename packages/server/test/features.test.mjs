import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { start } from '../dist/index.js'

const fixture = (name) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url)).replaceAll('\\', '/')
const storagePlugin = (process.env.FOLIO_STORAGE_PLUGIN
  ?? fileURLToPath(new URL('../../../../official_plugins/folio-storage-sqlite', import.meta.url))).replaceAll('\\', '/')

// plugins: { key: { package, enabled, config } }，按给定顺序写进 YAML（顺序故意与依赖顺序相反也要能起来）
function yaml(plugins) {
  const entries = Object.entries(plugins).map(([key, { pkg, enabled = true, config = {} }]) => `  ${key}:
    package: '${fixture(pkg)}'
    enabled: ${enabled}
    config: ${JSON.stringify(config)}`).join('\n')
  return `host: 127.0.0.1
port: 0
owner: owner
auth:
  tokensFile: ./data/tokens.json
storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
plugins:
${entries || '  {}'}
`
}

const both = { 'notes-extra': { pkg: 'feature-notes-extra' }, notes: { pkg: 'feature-notes' } }

async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'folio-feat-'))
  const file = join(directory, 'folio.yaml')
  return { directory, file, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

async function boot(plugins, existing) {
  const space = existing ?? await workspace()
  await writeFile(space.file, '﻿' + yaml(plugins), 'utf8')
  const running = await start(space.file)
  const owner = (await running.service.users.list())[0]
  const token = (await running.service.tokens.create({ userId: owner.id, name: 't', expiresAt: null })).token
  const call = (path, { method = 'GET', body, auth = token } = {}) => fetch(running.url + path, {
    method,
    headers: { authorization: 'Bearer ' + auth, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  })
  const json = async (path, options) => {
    const response = await call(path, options)
    return { status: response.status, body: await response.json() }
  }
  const stop = () => running.close()
  const close = async () => {
    await running.close()
    await space.cleanup()
  }
  return { ...running, space, owner, token, call, json, stop, close }
}

async function accountWithAsset(server) {
  const account = (await server.json('/api/v1/accounts', { method: 'POST', body: { name: '工资卡', currency: 'CNY' } })).body
  const assetId = (await server.json('/api/v1/accounts/' + account.id + '/assets', {
    method: 'POST', body: { name: '工资卡', category: 'liquid' },
  })).body.id
  return { accountId: account.id, assetId }
}

test('加载：按依赖顺序注册、跑迁移，/plugins 列出已加载的插件与操作', async () => {
  globalThis.__folioRegisterOrder = []
  const server = await boot(both)
  try {
    assert.deepEqual(globalThis.__folioRegisterOrder, ['notes', 'notes-extra'])
    const { body } = await server.json('/api/v1/plugins')
    assert.deepEqual(body.items.map((item) => [item.id, item.version]), [['notes', '1.2.3'], ['notes-extra', '1.2.3']])
    const addNote = body.items[0].operations.find((operation) => operation.name === 'add_note')
    assert.deepEqual(addNote, {
      name: 'add_note', tool: 'notes__add_note', method: 'POST', path: '/api/v1/ext/notes/notes',
      description: 'Attach a note to an account you can see.', readOnly: false,
    })
    // 只声明 http 的插件没有 MCP 工具
    assert.equal(body.items[1].operations[0].tool, null)
    const ping = await server.json('/api/v1/ext/notes-extra/ping')
    assert.deepEqual(ping.body, { pong: server.owner.id, namespace: 'notes_extra' })
    assert.equal((await server.call('/api/v1/plugins', { auth: 'folio_' + 'x'.repeat(43) })).status, 401)
  } finally {
    await server.close()
  }
})

test('操作：入参按 JSON Schema 校验，查询串按类型转换，经 tx.core 调内核并以调用者身份判权限', async () => {
  const server = await boot({ notes: { pkg: 'feature-notes' } })
  try {
    const { accountId } = await accountWithAsset(server)
    const created = await server.json('/api/v1/ext/notes/notes', { method: 'POST', body: { accountId, body: '年终奖到账' } })
    assert.equal(created.status, 201)
    assert.equal(created.body.accountName, '工资卡')

    const missing = await server.json('/api/v1/ext/notes/notes', { method: 'POST', body: { accountId } })
    assert.equal(missing.status, 400)
    assert.match(missing.body.error.message, /^body: /)
    const extra = await server.json('/api/v1/ext/notes/notes', { method: 'POST', body: { accountId, body: 'x', sneaky: 1 } })
    assert.equal(extra.status, 400)
    const notUuid = await server.json('/api/v1/ext/notes/notes', { method: 'POST', body: { accountId: 'nope', body: 'x' } })
    assert.equal(notUuid.status, 400)

    const listed = await server.json('/api/v1/ext/notes/notes?limit=1')
    assert.equal(listed.status, 200)
    assert.equal(listed.body.items.length, 1)
    assert.equal((await server.json('/api/v1/ext/notes/notes?limit=abc')).status, 400)

    // 别人的账户：插件经 tx.core 读取时被内核拒绝，越权尝试记审计
    const stranger = await server.service.users.create('stranger')
    const strangerToken = (await server.service.tokens.create({ userId: stranger.id, name: 's', expiresAt: null })).token
    const denied = await server.json('/api/v1/ext/notes/notes', { method: 'POST', body: { accountId, body: 'peek' }, auth: strangerToken })
    assert.equal(denied.status, 403)
    const mine = await server.json('/api/v1/ext/notes/notes', { auth: strangerToken })
    assert.equal(mine.body.items.length, 0, 'plugins scope their own data by principal')

    const rows = await server.service.storage.transaction((session) => session.select('core__audit'))
    assert.ok(rows.some((row) => row.action === 'ext.notes.add_note' && row.outcome === 'ok' && row.user_id === server.owner.id))
    assert.ok(rows.some((row) => row.action === 'ext.notes.add_note' && row.outcome === 'denied' && row.user_id === stranger.id))
    // 插件内调内核的 get_account 是读操作，不进审计；GET 插件操作也不进
    assert.equal(rows.some((row) => row.action === 'ext.notes.list_notes'), false)
  } finally {
    await server.close()
  }
})

test('事务：插件写入与内核写入一起提交或回滚，回滚时不派发钩子', async () => {
  const server = await boot({ notes: { pkg: 'feature-notes' } })
  try {
    const { accountId, assetId } = await accountWithAsset(server)
    const path = '/api/v1/ext/notes/accounts/' + accountId + '/value'
    const ok = await server.json(path, { method: 'POST', body: { assetId, amountMinor: '1000', body: 'ok' } })
    assert.equal(ok.status, 201)

    const failed = await server.json(path, { method: 'POST', body: { assetId, amountMinor: '999999', body: 'fail' } })
    assert.equal(failed.status, 500)
    assert.deepEqual(failed.body.error, { code: 'plugin_failed', message: 'Plugin notes failed' })

    const value = await server.json('/api/v1/accounts/' + accountId + '/assets/' + assetId + '/value')
    assert.equal(value.body.amountMinor, '1000', 'the kernel write inside the failed transaction must roll back')
    const notes = await server.json('/api/v1/ext/notes/notes')
    assert.deepEqual(notes.body.items.map((item) => item.body), ['ok'])
    const counter = await server.json('/api/v1/ext/notes/counters/' + accountId)
    assert.equal(counter.body.valuations, 1, 'hooks fire only for committed writes')
  } finally {
    await server.close()
  }
})

test('钩子：内核写入提交后派发，批量写逐条派发，账户变更也能收到', async () => {
  const server = await boot({ notes: { pkg: 'feature-notes' } })
  try {
    const { accountId, assetId } = await accountWithAsset(server)
    await server.call('/api/v1/accounts/' + accountId + '/assets/' + assetId + '/valuations/2026-01-01', {
      method: 'PUT', body: { amountMinor: '1' },
    })
    await server.call('/api/v1/valuations', { method: 'POST', body: { items: [
      { assetId, date: '2026-01-02', amountMinor: '2' }, { assetId, date: '2026-01-03', amountMinor: '3' },
    ] } })
    await server.call('/api/v1/accounts/' + accountId, { method: 'PATCH', body: { name: '改名' } })
    await server.call('/api/v1/accounts/' + accountId + '/archive', { method: 'POST' })
    const counter = await server.json('/api/v1/ext/notes/counters/' + accountId)
    assert.equal(counter.body.valuations, 3)
    assert.deepEqual(counter.body.accountEvents.sort(), ['archived', 'created', 'updated'])
  } finally {
    await server.close()
  }
})

test('钩子失败不影响已提交的写入，记失败审计', async () => {
  const server = await boot({ notes: { pkg: 'feature-notes', config: { failHook: true } } })
  try {
    const { accountId, assetId } = await accountWithAsset(server)
    const written = await server.call('/api/v1/accounts/' + accountId + '/assets/' + assetId + '/valuations/2026-01-01', {
      method: 'PUT', body: { amountMinor: '42' },
    })
    assert.equal(written.status, 200)
    const value = await server.json('/api/v1/accounts/' + accountId + '/assets/' + assetId + '/value')
    assert.equal(value.body.amountMinor, '42')
    const rows = await server.service.storage.transaction((session) => session.select('core__audit'))
    const failure = rows.find((row) => row.action === 'ext.notes.hook.valuation.written')
    assert.equal(failure.outcome, 'failed')
    assert.equal(failure.detail, 'hook exploded')
    assert.equal(failure.target, accountId)
  } finally {
    await server.close()
  }
})

test('护栏：不能碰内核表、不能嵌套事务；业务错误原样返回；只读 Token 不能调写操作', async () => {
  const server = await boot({ notes: { pkg: 'feature-notes' } })
  try {
    const peek = await server.json('/api/v1/ext/notes/peek', { method: 'POST' })
    assert.equal(peek.status, 500)
    assert.equal(peek.body.error.code, 'plugin_failed')
    assert.doesNotMatch(JSON.stringify(peek.body), /digest|folio_s_/)

    const started = Date.now()
    const nested = await server.json('/api/v1/ext/notes/nest', { method: 'POST' })
    assert.equal(nested.status, 500)
    assert.ok(Date.now() - started < 5000, 'nested transactions must fail fast instead of deadlocking')
    // 存储没有被卡死
    assert.equal((await server.call('/api/v1/accounts')).status, 200)

    const conflict = await server.json('/api/v1/ext/notes/conflict', { method: 'POST' })
    assert.equal(conflict.status, 409)
    assert.deepEqual(conflict.body.error, { code: 'note_exists', message: 'That note already exists' })

    const readOnly = (await server.service.tokens.create({ userId: server.owner.id, name: 'ro', expiresAt: null, readOnly: true })).token
    assert.equal((await server.call('/api/v1/ext/notes/notes', { auth: readOnly })).status, 200)
    const write = await server.json('/api/v1/ext/notes/conflict', { method: 'POST', auth: readOnly })
    assert.equal(write.status, 403)
  } finally {
    await server.close()
  }
})

test('MCP：插件工具以 <pluginId>__ 前缀出现，只读 Token 看不到写工具，无 outputSchema 时只回文本', async () => {
  const server = await boot(both)
  try {
    const { accountId } = await accountWithAsset(server)
    const connect = async (token) => {
      const client = new Client({ name: 't', version: '0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url + '/mcp'), {
        requestInit: { headers: { authorization: 'Bearer ' + token } },
      }))
      return client
    }
    const client = await connect(server.token)
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name)
    assert.ok(names.includes('notes__add_note'))
    assert.ok(names.includes('list_accounts'))
    assert.equal(names.some((name) => name.startsWith('notes-extra__')), false, 'http-only plugins expose no tools')
    const tool = tools.find((candidate) => candidate.name === 'notes__add_note')
    assert.match(tool.description, /^\[Notes\] /)
    assert.equal(tool.annotations.openWorldHint, true)

    const added = await client.callTool({ name: 'notes__add_note', arguments: { accountId, body: '经 MCP' } })
    assert.equal(added.structuredContent.accountName, '工资卡')
    const listed = await client.callTool({ name: 'notes__list_notes', arguments: {} })
    assert.equal(listed.structuredContent, undefined)
    assert.equal(JSON.parse(listed.content[0].text).items[0].body, '经 MCP')
    const bad = await client.callTool({ name: 'notes__add_note', arguments: { accountId } })
    assert.equal(bad.isError, true)
    assert.match(bad.content[0].text, /^invalid_input: body/)
    await client.close()

    const readOnly = (await server.service.tokens.create({ userId: server.owner.id, name: 'ro', expiresAt: null, readOnly: true })).token
    const limited = await connect(readOnly)
    const visible = (await limited.listTools()).tools.map((candidate) => candidate.name)
    assert.ok(visible.includes('notes__list_notes'))
    assert.equal(visible.includes('notes__add_note'), false)
    await limited.close()
  } finally {
    await server.close()
  }
})

test('停用后路由与工具消失，表和数据保留；再启用数据还在', async () => {
  const space = await workspace()
  try {
    let server = await boot({ notes: { pkg: 'feature-notes' } }, space)
    const { accountId } = await accountWithAsset(server)
    await server.call('/api/v1/ext/notes/notes', { method: 'POST', body: { accountId, body: '保留我' } })
    await server.stop()

    server = await boot({ notes: { pkg: 'feature-notes', enabled: false } }, space)
    assert.equal((await server.call('/api/v1/ext/notes/notes')).status, 404)
    assert.deepEqual((await server.json('/api/v1/plugins')).body.items, [])
    const kept = await server.service.storage.transaction((session) => session.select('notes__notes'))
    assert.equal(kept.length, 1)
    await server.stop()

    server = await boot({ notes: { pkg: 'feature-notes' } }, space)
    const notes = await server.json('/api/v1/ext/notes/notes')
    assert.deepEqual(notes.body.items.map((item) => item.body), ['保留我'])
    await server.stop()
  } finally {
    await space.cleanup()
  }
})

test('失败即停：依赖未启用、依赖成环、id 不符、保留 id、注册抛错、能力未声明、操作名非法', async () => {
  const cases = [
    [{ 'notes-extra': { pkg: 'feature-notes-extra' } }, /requires notes, which is not enabled/],
    [{ 'cycle-a': { pkg: 'feature-cycle-a' }, 'cycle-b': { pkg: 'feature-cycle-b' } }, /cycle: cycle-a -> cycle-b -> cycle-a/],
    [{ memo: { pkg: 'feature-notes' } }, /declares id notes but is configured as memo/],
    [{ core: { pkg: 'feature-notes' } }, /reserved/],
    [{ ...both, 'notes-extra': { pkg: 'feature-notes-extra', config: { explode: true } } }, /exploded during register/],
    [{ ...both, 'notes-extra': { pkg: 'feature-notes-extra', config: { sneakHook: true } } }, /does not declare the 'hooks' capability/],
    [{ ...both, 'notes-extra': { pkg: 'feature-notes-extra', config: { badName: true } } }, /snake_case without "__"/],
  ]
  for (const [plugins, expected] of cases) {
    const space = await workspace()
    try {
      await writeFile(space.file, yaml(plugins), 'utf8')
      await assert.rejects(() => start(space.file), expected, JSON.stringify(plugins))
    } finally {
      await space.cleanup()
    }
  }
})
