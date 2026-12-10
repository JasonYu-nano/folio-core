import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { operations } from '@folio-ledger/spec'
import { start } from '../dist/index.js'

const total = Object.keys(operations).length
const readOnlyCount = Object.values(operations).filter((operation) => operation.method === 'GET').length

const storagePlugin = (process.env.FOLIO_STORAGE_PLUGIN
  ?? fileURLToPath(new URL('../../../../official_plugins/folio-storage-sqlite', import.meta.url))).replaceAll('\\', '/')
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

async function boot({ mcp = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'folio-mcp-'))
  const file = join(directory, 'folio.yaml')
  await writeFile(file, `﻿host: 127.0.0.1
port: 0
owner: owner
auth:
  tokensFile: ./data/tokens.json
storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
mcp:
  enabled: ${mcp}
  path: /mcp
`, 'utf8')
  const running = await start(file)
  const owner = (await running.service.users.list())[0]
  const issue = async (readOnly = false) => (await running.service.tokens.create({
    userId: owner.id, name: readOnly ? 'agent-ro' : 'agent', expiresAt: null, readOnly,
  })).token
  const close = async () => {
    await running.close()
    await rm(directory, { recursive: true, force: true })
  }
  return { ...running, file, owner, issue, close }
}

async function connect(url, token) {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
  }))
  return client
}

const text = (result) => result.content[0].text

test('HTTP：工具与 API 操作一一对应，带说明、注解和输出 schema', async () => {
  const server = await boot()
  try {
    const client = await connect(server.url, await server.issue())
    assert.match(client.getInstructions(), /minor units/)
    const { tools } = await client.listTools()
    assert.equal(tools.length, total)
    const create = tools.find((tool) => tool.name === 'create_account')
    assert.match(create.description, /starts empty/)
    assert.equal(create.annotations.readOnlyHint, false)
    assert.deepEqual(create.inputSchema.required.sort(), ['currency', 'name'])
    assert.equal(tools.find((tool) => tool.name === 'delete_account').annotations.destructiveHint, true)
    assert.equal(tools.find((tool) => tool.name === 'get_value').annotations.readOnlyHint, true)
    assert.ok(tools.every((tool) => tool.outputSchema?.type === 'object'))

    // SDK 客户端会按 outputSchema 校验 structuredContent，这一步也在验证 schema 生成没问题
    const created = await client.callTool({ name: 'create_account', arguments: { name: '工资卡', currency: 'CNY' } })
    assert.equal(created.isError, undefined)
    assert.equal(created.structuredContent.name, '工资卡')
    assert.deepEqual(JSON.parse(text(created)), created.structuredContent)

    const accountId = created.structuredContent.id
    const empty = await client.callTool({ name: 'list_assets', arguments: { accountId } })
    assert.deepEqual(empty.structuredContent.items, [])
    await client.callTool({ name: 'create_asset', arguments: { accountId, name: '工资卡', category: 'liquid' } })
    const assets = await client.callTool({ name: 'list_assets', arguments: { accountId } })
    const assetId = assets.structuredContent.items[0].id
    await client.callTool({ name: 'put_valuation', arguments: { accountId, assetId, date: '2026-11-27', amountMinor: '500000' } })
    const value = await client.callTool({ name: 'get_value', arguments: { accountId, assetId } })
    assert.equal(value.structuredContent.amountMinor, '500000')
    assert.equal(value.structuredContent.currency, 'CNY')

    const bad = await client.callTool({ name: 'create_account', arguments: { name: 'x', currency: 'rmb' } })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /^invalid_input: currency/)
    const missing = await client.callTool({ name: 'get_account', arguments: { accountId: '00000000-0000-4000-8000-000000000000' } })
    assert.match(text(missing), /^not_found/)
    await assert.rejects(() => client.callTool({ name: 'drop_database', arguments: {} }), /Unknown tool/)
    await client.close()
  } finally {
    await server.close()
  }
})

test('只读 Token：只看得到读工具，直接调写工具也被拒，HTTP API 同样拒写', async () => {
  const server = await boot()
  try {
    const writer = await connect(server.url, await server.issue())
    const account = (await writer.callTool({ name: 'create_account', arguments: { name: '卡', currency: 'CNY' } })).structuredContent
    await writer.close()

    const readOnly = await server.issue(true)
    const client = await connect(server.url, readOnly)
    const { tools } = await client.listTools()
    assert.equal(tools.length, readOnlyCount)
    assert.ok(tools.every((tool) => tool.annotations.readOnlyHint))
    const listed = await client.callTool({ name: 'list_accounts', arguments: {} })
    assert.equal(listed.structuredContent.items[0].id, account.id)
    const denied = await client.callTool({ name: 'delete_account', arguments: { accountId: account.id } })
    assert.match(text(denied), /^forbidden: This token is read-only/)
    await client.close()

    const viaHttp = await fetch(server.url + '/api/v1/accounts', {
      method: 'POST', headers: { authorization: 'Bearer ' + readOnly, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'y', currency: 'CNY' }),
    })
    assert.equal(viaHttp.status, 403)
    const ticket = await fetch(server.url + '/api/v1/auth/dev/link-ticket', {
      method: 'POST', headers: { authorization: 'Bearer ' + readOnly },
    })
    assert.equal(ticket.status, 403)
  } finally {
    await server.close()
  }
})

test('/mcp 只认 Bearer，仅支持 POST，Origin 照常校验，可在配置里关掉', async () => {
  const server = await boot()
  try {
    const post = (headers) => fetch(server.url + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const anonymous = await post({})
    assert.equal(anonymous.status, 401)
    assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer')
    // 浏览器会话不能用来调 MCP：Cookie 会被自动带上
    const cookie = await post({ cookie: 'folio_session=folio_s_' + 'a'.repeat(43) })
    assert.equal(cookie.status, 401)
    assert.equal((await post({ authorization: 'Bearer folio_' + 'x'.repeat(43) })).status, 401)
    const token = await server.issue()
    assert.equal((await post({ authorization: 'Bearer ' + token, origin: 'https://evil.example' })).status, 403)
    assert.equal((await fetch(server.url + '/mcp', { headers: { authorization: 'Bearer ' + token } })).status, 405)
  } finally {
    await server.close()
  }
  const disabled = await boot({ mcp: false })
  try {
    const response = await fetch(disabled.url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + await disabled.issue() } })
    assert.equal(response.status, 404)
  } finally {
    await disabled.close()
  }
})

test('MCP 写操作进审计，来源记为 token', async () => {
  const server = await boot()
  try {
    const client = await connect(server.url, await server.issue())
    await client.callTool({ name: 'create_group', arguments: { name: '家庭' } })
    await client.close()
    const rows = await server.service.storage.transaction((session) => session.select('core__audit'))
    const row = rows.find((candidate) => candidate.action === 'create_group')
    assert.equal(row.method, 'token')
    assert.equal(row.outcome, 'ok')
  } finally {
    await server.close()
  }
})

function stdio(args, env) {
  return new StdioClientTransport({ command: process.execPath, args: [cliPath, ...args], env: { ...process.env, ...env }, stderr: 'pipe' })
}

test('folio mcp：stdio 本机模式与 HTTP 走同一套工具和权限', async () => {
  const server = await boot()
  const readOnly = await server.issue(true)
  const token = await server.issue()
  // 关掉 HTTP 服务，确认 stdio 是自己在进程内打开存储
  await server.service.storage.close().catch(() => {})
  await new Promise((resolve) => server.server.close(resolve))
  try {
    const client = new Client({ name: 'desktop', version: '0' })
    await client.connect(stdio(['mcp'], { FOLIO_CONFIG: server.file, FOLIO_TOKEN: token }))
    assert.equal((await client.listTools()).tools.length, total)
    const created = await client.callTool({ name: 'create_account', arguments: { name: '本机', currency: 'USD' } })
    assert.equal(created.structuredContent.currency, 'USD')
    await client.close()

    const limited = new Client({ name: 'desktop', version: '0' })
    await limited.connect(stdio(['mcp'], { FOLIO_CONFIG: server.file, FOLIO_TOKEN: readOnly }))
    assert.equal((await limited.listTools()).tools.length, readOnlyCount)
    await limited.close()

    const anonymous = new Client({ name: 'desktop', version: '0' })
    await assert.rejects(() => anonymous.connect(stdio(['mcp'], { FOLIO_CONFIG: server.file, FOLIO_TOKEN: '' })))
  } finally {
    await rm(join(server.file, '..'), { recursive: true, force: true })
  }
})

test('folio mcp --url：把 stdio 桥接到远端 /mcp，远端失败时回错误而不是卡住', async () => {
  const server = await boot()
  try {
    const client = new Client({ name: 'desktop', version: '0' })
    await client.connect(stdio(['mcp', '--url', server.url], { FOLIO_TOKEN: await server.issue() }))
    const created = await client.callTool({ name: 'create_account', arguments: { name: '远端', currency: 'CNY' } })
    assert.equal(created.structuredContent.name, '远端')
    const listed = await fetch(server.url + '/api/v1/accounts', { headers: { authorization: 'Bearer ' + await server.issue() } })
    assert.equal((await listed.json()).items[0].name, '远端')
    await client.close()

    const rejected = new Client({ name: 'desktop', version: '0' })
    await assert.rejects(
      () => rejected.connect(stdio(['mcp', '--url', server.url], { FOLIO_TOKEN: 'folio_' + 'x'.repeat(43) })),
      /Folio server request failed/,
    )

    const insecure = new Client({ name: 'desktop', version: '0' })
    await assert.rejects(() => insecure.connect(stdio(['mcp', '--url', 'http://folio.example.com/mcp'], { FOLIO_TOKEN: 'x' })))
  } finally {
    await server.close()
  }
})
