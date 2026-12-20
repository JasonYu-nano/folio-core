import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { start } from '../dist/index.js'

const plugins = fileURLToPath(new URL('../../../../official_plugins/', import.meta.url)).replaceAll('\\', '/')
const storagePlugin = (process.env.FOLIO_STORAGE_PLUGIN ?? plugins + 'folio-storage-sqlite').replaceAll('\\', '/')
const devPlugin = plugins + 'folio-auth-dev'
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const run = promisify(execFile)

function yaml({ host = '127.0.0.1', publicUrl = 'http://localhost', allowedHosts = [], allowedOrigins = [], registration = 'open', dev = true } = {}) {
  return `host: '${host}'
port: 0
publicUrl: ${publicUrl}
allowedHosts: [${allowedHosts.map((value) => `'${value}'`).join(', ')}]
allowedOrigins: [${allowedOrigins.map((value) => `'${value}'`).join(', ')}]
owner: owner
auth:
  tokensFile: ./data/tokens.json
  registration: ${registration}
  mobileCallback: 'org.example.client://login/complete'
  providers:
    dev:
      package: '${devPlugin}'
      enabled: ${dev}
      config:
        subject: alice
        name: Alice
storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
`
}

async function workspace(options) {
  const directory = await mkdtemp(join(tmpdir(), 'folio-dev-'))
  const file = join(directory, 'folio.yaml')
  await writeFile(file, '﻿' + yaml(options), 'utf8')
  return { directory, file, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

const setCookie = (response, name) => response.headers.getSetCookie()
  .map((line) => line.split(';')[0]).find((pair) => pair.startsWith(name + '='))

// 浏览器视角：start 跳到提供方，提供方（这里就是本机）再跳回 callback
async function devLogin(running, query = '') {
  const call = (path, init = {}) => fetch(running.url + path, { redirect: 'manual', ...init })
  const started = await call('/api/v1/auth/dev/start' + query)
  assert.equal(started.status, 302)
  const bounce = new URL(started.headers.get('location'))
  assert.equal(bounce.pathname, '/api/v1/auth/dev/callback', 'dev provider must bounce straight back to our own callback')
  const finished = await call(bounce.pathname + bounce.search, { headers: { cookie: setCookie(started, 'folio_oauth') } })
  return { call, finished }
}

test('开发登录：不经第三方走完整条 OAuth 链路，拿到浏览器会话', async () => {
  const { file, cleanup } = await workspace()
  const running = await start(file)
  try {
    const providers = await (await fetch(running.url + '/api/v1/auth/providers')).json()
    assert.deepEqual(providers.items, [{ id: 'dev', displayName: '本地开发登录' }])

    const { call, finished } = await devLogin(running)
    assert.equal(finished.status, 302)
    assert.equal(new URL(finished.headers.get('location')).searchParams.get('auth_error'), null)
    const cookie = setCookie(finished, 'folio_session')
    assert.ok(cookie)

    const me = await (await call('/api/v1/auth/me', { headers: { cookie } })).json()
    assert.equal(me.name, 'Alice')
    assert.equal(me.method, 'session')

    const accounts = async () => (await (await call('/api/v1/accounts', { headers: { cookie } })).json()).items
    const initial = await accounts()
    assert.equal(initial.length, 1)
    const [account] = initial
    assert.equal(account.ownerType, 'user')
    assert.equal(account.ownerId, me.id)
    assert.equal(account.name, '默认账户')
    assert.equal(Object.hasOwn(account, 'currency'), false)
    await devLogin(running)
    assert.deepEqual(await accounts(), initial, '重复登录不重复建账')

    // 会话凭据走完整的 CSRF 规则
    const write = await call('/api/v1/accounts', {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ name: '测试卡' }),
    })
    assert.equal(write.status, 201)
  } finally {
    await running.close()
    await cleanup()
  }
})

test('移动登录：回调只发一次性授权码，校验 verifier 后才签发会话', async () => {
  const { file, cleanup } = await workspace()
  const running = await start(file)
  try {
    const verifier = randomBytes(32).toString('hex')
    const challenge = createHash('sha256').update(verifier).digest('hex')
    const { call, finished } = await devLogin(running, '?mobileChallenge=' + challenge)
    const callback = new URL(finished.headers.get('location'))
    assert.equal(callback.protocol + '//' + callback.host + callback.pathname, 'org.example.client://login/complete')
    assert.equal(callback.searchParams.get('state'), challenge)
    assert.equal(setCookie(finished, 'folio_session'), undefined)
    const code = callback.searchParams.get('code')
    assert.match(code, /^[a-f0-9]{64}$/)
    const exchange = (proof, origin = 'http://localhost') => call('/api/v1/auth/mobile/exchange', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ code, verifier: proof }),
    })
    assert.equal((await exchange(verifier, 'https://example.org')).status, 403)
    assert.equal((await exchange('0'.repeat(64))).status, 400)
    const responses = await Promise.all([exchange(verifier), exchange(verifier)])
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 400])
    const cookie = setCookie(responses.find(r => r.ok), 'folio_session')
    const me = await call('/api/v1/auth/me', { headers: { cookie } })
    assert.equal((await me.json()).name, 'Alice')
    assert.equal((await call('/api/v1/auth/logout', {
      method: 'POST', headers: { cookie, origin: 'http://localhost' },
    })).status, 200)
    assert.equal((await call('/api/v1/auth/me', { headers: { cookie } })).status, 401)
  } finally {
    await running.close()
    await cleanup()
  }
})

test('开发登录 + registration=closed：先用 folio link 绑定到已有用户', async () => {
  const { file, cleanup } = await workspace({ registration: 'closed' })
  const running = await start(file)
  try {
    const refused = await devLogin(running)
    assert.equal(new URL(refused.finished.headers.get('location')).searchParams.get('auth_error'), 'not_linked')

    const owner = (await running.service.users.list())[0]
    const ticket = await running.service.identity.createLinkTicket({ userId: owner.id, method: 'cli', credentialId: null }, 'dev')
    const linked = await devLogin(running, new URL(ticket.url).search)
    const cookie = setCookie(linked.finished, 'folio_session')
    const me = await (await linked.call('/api/v1/auth/me', { headers: { cookie } })).json()
    assert.equal(me.id, owner.id)
  } finally {
    await running.close()
    await cleanup()
  }
})

test('开发登录只允许纯本机部署，任何对外暴露的迹象都拒绝启动', async () => {
  const exposed = [
    { publicUrl: 'https://folio.example.com' },
    { host: '0.0.0.0', allowedHosts: ['localhost'] },
    { allowedHosts: ['folio.trycloudflare.com'] },
    { allowedOrigins: ['https://app.example.com'] },
  ]
  for (const options of exposed) {
    const { file, cleanup } = await workspace(options)
    try {
      await assert.rejects(() => start(file), /development-only/, JSON.stringify(options))
    } finally {
      await cleanup()
    }
  }
  // 本机前端的开发服务器（带端口）仍算本机
  const local = await workspace({ allowedHosts: ['localhost:5173'], allowedOrigins: ['http://localhost:5173', 'http://127.0.0.1:5173'] })
  try {
    const running = await start(local.file)
    await running.close()
  } finally {
    await local.cleanup()
  }
})

test('folio session create：CLI 直接签出可用的浏览器会话并记审计', async () => {
  const { file, cleanup } = await workspace({ dev: false })
  try {
    const env = { ...process.env, FOLIO_CONFIG: file }
    const { stdout, stderr } = await run(process.execPath, [cliPath, 'session', 'create', '--days', '1'], { env })
    const cookie = stdout.trim()
    assert.match(cookie, /^folio_session=folio_s_[A-Za-z0-9_-]{43}$/)
    assert.match(stderr, /Origin/)

    await assert.rejects(() => run(process.execPath, [cliPath, 'session', 'create', '--days', '0'], { env }), /--days/)

    const running = await start(file)
    try {
      const me = await fetch(running.url + '/api/v1/auth/me', { headers: { cookie } })
      assert.equal(me.status, 200)
      assert.equal((await me.json()).method, 'session')
      const sessions = await (await fetch(running.url + '/api/v1/auth/sessions', { headers: { cookie } })).json()
      const current = sessions.items.find((item) => item.current)
      assert.equal(current.provider, null)
      assert.ok(Date.parse(current.expiresAt) - Date.now() <= 24 * 60 * 60 * 1000)

      const rows = await running.service.storage.transaction((session) => session.select('core__audit'))
      const issued = rows.find((row) => row.action === 'session.create')
      assert.equal(issued.method, 'cli')
      assert.equal(issued.target, current.id)
    } finally {
      await running.close()
    }
  } finally {
    await cleanup()
  }
})
