import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from '../dist/index.js'

const storagePlugin = (process.env.FOLIO_STORAGE_PLUGIN
  ?? fileURLToPath(new URL('../../../../official_plugins/folio-storage-sqlite', import.meta.url))).replaceAll('\\', '/')
const stubPlugin = fileURLToPath(new URL('./fixtures/auth-stub', import.meta.url)).replaceAll('\\', '/')
const site = 'http://folio.test'

function yaml({ registration = 'closed', allowedOrigins = [], providers = true, publicUrl = site, formPost = publicUrl.startsWith('https:'), extra = '' } = {}) {
  return `host: 127.0.0.1
port: 0
publicUrl: ${publicUrl}
owner: owner
allowedOrigins: [${allowedOrigins.map((value) => `'${value}'`).join(', ')}]
auth:
  tokensFile: ./data/tokens.json
  mobileCallback: 'org.example.client://login/complete'
  registration: ${registration}
  providers:
${providers ? `    stub:
      package: '${stubPlugin}'
      enabled: true
      config:
        secret: { env: FOLIO_TEST_STUB_SECRET }
    stubpost:
      package: '${stubPlugin}'
      enabled: ${formPost}
      config:
        responseMode: form_post
` : '    {}\n'}storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
${extra}`
}

async function boot(options) {
  process.env.FOLIO_TEST_STUB_SECRET = 'stub-secret-value'
  const directory = await mkdtemp(join(tmpdir(), 'folio-http-'))
  const file = join(directory, 'folio.yaml')
  await writeFile(file, '﻿' + yaml(options), 'utf8')
  const running = await start(file)
  const { service } = running
  const owner = (await service.users.list())[0]
  const { token } = await service.tokens.create({ userId: owner.id, name: 'test', expiresAt: null })
  // fetch 不让改 Host 头，所以 Host 固定是 127.0.0.1:port，它本来就在放行名单里
  const call = (path, init = {}) => fetch(running.url + path, { redirect: 'manual', ...init })
  const close = async () => {
    await running.close()
    await rm(directory, { recursive: true, force: true })
  }
  return { ...running, owner, token, call, close, directory }
}

const bearer = (token) => ({ authorization: 'Bearer ' + token })
const cookieValue = (response, name) => {
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(';')
    const [key, value] = pair.split('=')
    if (key === name) {
      return { value, line }
    }
  }
  return undefined
}

// 走完一次第三方登录：start → (提供方) → callback，返回回调响应
async function oauth(server, { mode, ticket, code = 'alice', cookie = '', tamperBinding = false } = {}) {
  const query = new URLSearchParams({ ...(mode && { mode }), ...(ticket && { ticket }) })
  const started = await server.call('/api/v1/auth/stub/start?' + query, { headers: cookie ? { cookie } : {} })
  assert.equal(started.status, 302)
  const location = new URL(started.headers.get('location'))
  const binding = cookieValue(started, 'folio_oauth').value
  const state = location.searchParams.get('state')
  const callbackCookie = 'folio_oauth=' + (tamperBinding ? 'f'.repeat(64) : binding) + (cookie ? '; ' + cookie : '')
  const finished = await server.call('/api/v1/auth/stub/callback?' + new URLSearchParams({ code, state }), {
    headers: { cookie: callbackCookie },
  })
  return { started, location, finished }
}

test('Token：带 Bearer 可访问，过期与吊销后失效，用户不存在时失效', async () => {
  const server = await boot()
  try {
    assert.equal((await server.call('/api/v1/accounts')).status, 401)
    assert.equal((await server.call('/api/v1/accounts', { headers: bearer(server.token) })).status, 200)
    assert.equal((await server.call('/api/v1/accounts', { headers: bearer('folio_' + 'x'.repeat(43)) })).status, 401)
    // 小写 bearer 也接受（RFC 7235 方案名不区分大小写）
    assert.equal((await server.call('/api/v1/accounts', { headers: { authorization: 'bearer ' + server.token } })).status, 200)

    const { tokens } = server.service
    const past = await tokens.create({ userId: server.owner.id, name: 'old', expiresAt: new Date(Date.now() - 1000).toISOString() })
    assert.equal((await server.call('/api/v1/accounts', { headers: bearer(past.token) })).status, 401)

    const revoked = await tokens.create({ userId: server.owner.id, name: 'gone', expiresAt: null })
    await tokens.revoke(revoked.id)
    assert.equal((await server.call('/api/v1/accounts', { headers: bearer(revoked.token) })).status, 401)

    const ghost = await tokens.create({ userId: '00000000-0000-4000-8000-00000000dead', name: 'ghost', expiresAt: null })
    assert.equal((await server.call('/api/v1/accounts', { headers: bearer(ghost.token) })).status, 401)
  } finally {
    await server.close()
  }
})

test('Host 校验：不在放行名单的 Host 被拒', async () => {
  const server = await boot()
  try {
    const { request } = await import('node:http')
    const status = await new Promise((resolve, reject) => {
      const req = request(server.url + '/api/v1/auth/providers', { headers: { host: 'evil.example' } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(status, 403)
  } finally {
    await server.close()
  }
})

test('Origin 与 CORS：未知来源拒绝，白名单来源拿到 CORS 头，预检只对白名单放行', async () => {
  const server = await boot({ allowedOrigins: ['https://app.example'] })
  try {
    const evil = await server.call('/api/v1/accounts', { headers: { ...bearer(server.token), origin: 'https://evil.example' } })
    assert.equal(evil.status, 403)
    assert.equal((await evil.json()).error.code, 'invalid_origin')

    const good = await server.call('/api/v1/accounts', { headers: { ...bearer(server.token), origin: 'https://app.example' } })
    assert.equal(good.status, 200)
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://app.example')
    assert.equal(good.headers.get('access-control-allow-credentials'), 'true')

    const preflightOk = await server.call('/api/v1/accounts', { method: 'OPTIONS', headers: { origin: 'https://app.example' } })
    assert.equal(preflightOk.status, 204)
    const preflightBad = await server.call('/api/v1/accounts', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })
    assert.equal(preflightBad.status, 403)

    assert.equal(good.headers.get('cache-control'), 'no-store')
    assert.equal(good.headers.get('referrer-policy'), 'no-referrer')
  } finally {
    await server.close()
  }
})

test('registration=closed：未绑定的第三方身份不能登录', async () => {
  const server = await boot()
  try {
    const { finished } = await oauth(server, { code: 'stranger' })
    assert.equal(finished.status, 302)
    assert.equal(new URL(finished.headers.get('location')).searchParams.get('auth_error'), 'not_linked')
    assert.equal(cookieValue(finished, 'folio_session'), undefined)
  } finally {
    await server.close()
  }
})

test('绑定票据 → 第三方登录 → 会话访问 → 注销', async () => {
  const server = await boot()
  try {
    const ticketResponse = await server.call('/api/v1/auth/stub/link-ticket', {
      method: 'POST', headers: { ...bearer(server.token), 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(ticketResponse.status, 201)
    const ticket = new URL((await ticketResponse.json()).url).searchParams.get('ticket')

    const linked = await oauth(server, { ticket, code: 'alice' })
    assert.equal(linked.finished.status, 302)
    assert.equal(new URL(linked.finished.headers.get('location')).searchParams.get('auth_error'), null)
    // PKCE challenge 与 nonce 都交给了提供方
    assert.equal(linked.location.searchParams.get('code_challenge').length, 43)
    assert.ok(linked.location.searchParams.get('nonce'))

    // 票据一次性
    const replay = await server.call('/api/v1/auth/stub/start?ticket=' + ticket)
    assert.equal(replay.status, 400)
    assert.equal((await replay.json()).error.code, 'invalid_ticket')

    const login = await oauth(server, { code: 'alice' })
    const session = cookieValue(login.finished, 'folio_session')
    assert.ok(session, 'login should set a session cookie')
    assert.match(session.line, /HttpOnly/)
    assert.match(session.line, /SameSite=Lax/)
    const cookie = 'folio_session=' + session.value

    const me = await server.call('/api/v1/auth/me', { headers: { cookie } })
    assert.equal(me.status, 200)
    const body = await me.json()
    assert.equal(body.id, server.owner.id)
    assert.equal(body.method, 'session')

    const identities = await (await server.call('/api/v1/auth/identities', { headers: { cookie } })).json()
    assert.equal(identities.items.length, 1)
    assert.equal(identities.items[0].email, 'alice@idp.test')

    const sessions = await (await server.call('/api/v1/auth/sessions', { headers: { cookie } })).json()
    assert.equal(sessions.items.filter((item) => item.current).length, 1)

    const logout = await server.call('/api/v1/auth/logout', { method: 'POST', headers: { cookie, origin: site } })
    assert.equal(logout.status, 200)
    assert.match(cookieValue(logout, 'folio_session').line, /Max-Age=0/)
    assert.equal((await server.call('/api/v1/auth/me', { headers: { cookie } })).status, 401)
  } finally {
    await server.close()
  }
})

test('CSRF：会话凭据的写请求必须带 Origin，GET 不受影响', async () => {
  const server = await boot()
  try {
    const ticket = new URL((await (await server.call('/api/v1/auth/stub/link-ticket', {
      method: 'POST', headers: bearer(server.token),
    })).json()).url).searchParams.get('ticket')
    await oauth(server, { ticket, code: 'bob' })
    const login = await oauth(server, { code: 'bob' })
    const cookie = 'folio_session=' + cookieValue(login.finished, 'folio_session').value

    const noOrigin = await server.call('/api/v1/accounts', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    })
    assert.equal(noOrigin.status, 403)
    assert.equal((await noOrigin.json()).error.code, 'invalid_origin')

    const sameSite = await server.call('/api/v1/accounts', {
      method: 'POST', headers: { cookie, origin: site, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    })
    assert.equal(sameSite.status, 201)
    assert.equal((await server.call('/api/v1/accounts', { headers: { cookie } })).status, 200)

    // Bearer 不会被浏览器自动带上，写请求无需 Origin
    const viaToken = await server.call('/api/v1/accounts', {
      method: 'POST', headers: { ...bearer(server.token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'y' }),
    })
    assert.equal(viaToken.status, 201)
  } finally {
    await server.close()
  }
})

test('state：浏览器绑定不符、重放、过期都被拒', async () => {
  const server = await boot({ registration: 'open' })
  try {
    const tampered = await oauth(server, { tamperBinding: true })
    assert.equal(tampered.finished.status, 400)
    assert.equal((await tampered.finished.json()).error.code, 'invalid_state')

    const first = await oauth(server, { code: 'carol' })
    assert.equal(first.finished.status, 302)
    const state = first.location.searchParams.get('state')
    const binding = cookieValue(first.started, 'folio_oauth').value
    const replay = await server.call('/api/v1/auth/stub/callback?' + new URLSearchParams({ code: 'carol', state }), {
      headers: { cookie: 'folio_oauth=' + binding },
    })
    assert.equal(replay.status, 400)

    const missing = await server.call('/api/v1/auth/stub/callback?code=x')
    assert.equal(missing.status, 400)

    const stale = await server.call('/api/v1/auth/stub/start')
    const staleState = new URL(stale.headers.get('location')).searchParams.get('state')
    await server.service.storage.transaction((session) => session.update('core__login_states', { id: staleState }, {
      expires_at: new Date(Date.now() - 1000).toISOString(),
    }))
    const expired = await server.call('/api/v1/auth/stub/callback?' + new URLSearchParams({ code: 'carol', state: staleState }), {
      headers: { cookie: 'folio_oauth=' + cookieValue(stale, 'folio_oauth').value },
    })
    assert.equal(expired.status, 400)
    assert.equal((await expired.json()).error.code, 'invalid_state')
    // 过期的 state 也被消费掉，不能再用
    const rows = await server.service.storage.transaction((session) => session.select('core__login_states', { where: { id: staleState } }))
    assert.equal(rows.length, 0)
  } finally {
    await server.close()
  }
})

test('首次注册采用第三方姓名，修改用户名后组内同步，再次登录不覆盖', async () => {
  const server = await boot({ registration: 'open' })
  try {
    const first = await oauth(server, { code: 'dave' })
    const cookie1 = 'folio_session=' + cookieValue(first.finished, 'folio_session').value
    const me1 = await (await server.call('/api/v1/auth/me', { headers: { cookie: cookie1 } })).json()
    assert.notEqual(me1.id, server.owner.id)
    assert.equal(me1.name, 'Stub dave')

    const headers = { cookie: cookie1, origin: site, 'content-type': 'application/json' }
    const rename = (body, requestHeaders = headers) => server.call('/api/v1/auth/me', {
      method: 'PATCH', headers: requestHeaders, body: JSON.stringify(body),
    })
    assert.equal((await rename({ name: 'Dave' }, { cookie: cookie1 })).status, 403)
    assert.equal((await rename({ name: 'Dave', id: server.owner.id })).status, 400)
    const renamed = await rename({ name: '  阿明 🌿  ' })
    assert.equal(renamed.status, 200)
    assert.deepEqual(await renamed.json(), { ...me1, name: '阿明 🌿' })
    const identities = await (await server.call('/api/v1/auth/identities', { headers })).json()
    assert.equal(identities.items[0].name, 'Stub dave')
    const { app } = server.service
    const owner = { userId: server.owner.id, method: 'token', credentialId: null }
    const { id: groupId } = await app.call('create_group', { name: '旅行' }, owner)
    const { code } = await app.call('create_invite', { groupId }, owner)
    const member = await server.service.authenticator.authenticate(headers)
    await app.call('join_group', { code }, member)
    await assert.rejects(app.call('list_groups', {}, { ...member, credentialId: 'revoked' }), { status: 401 })
    const { items } = await app.call('list_members', { groupId }, owner)
    assert.equal(items.find(member => member.userId === me1.id).name, '阿明 🌿')
    assert.equal(items.find(member => member.userId === server.owner.id).name, server.owner.name)

    const second = await oauth(server, { code: 'dave' })
    const cookie2 = 'folio_session=' + cookieValue(second.finished, 'folio_session').value
    assert.notEqual(cookie1, cookie2, 'each login issues a fresh session')
    const me2 = await (await server.call('/api/v1/auth/me', { headers: { cookie: cookie2 } })).json()
    assert.equal(me2.id, me1.id)
    assert.equal(me2.name, '阿明 🌿')
  } finally {
    await server.close()
  }
})

test('用户名可由本人更新，拒绝未登录、只读凭证和无效输入', async () => {
  const server = await boot({ providers: false })
  try {
    const patch = (name, token) => server.call('/api/v1/auth/me', {
      method: 'PATCH', headers: { ...(token && bearer(token)), 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const ro = await server.service.tokens.create({ userId: server.owner.id, name: 'read', readOnly: true, expiresAt: null })
    assert.equal((await patch('test')).status, 401)
    assert.equal((await patch('test', ro.token)).status, 403)
    for (const invalid of ['', '   ', null, 42, 'a\nb', 'x'.repeat(129)]) {
      assert.equal((await patch(invalid, server.token)).status, 400)
    }
    const get = async () => (await server.call('/api/v1/auth/me', { headers: bearer(server.token) })).json()
    assert.equal((await get()).name, server.owner.name)
    const name = '名'.repeat(128)
    assert.equal((await patch(name, server.token)).status, 200)
    assert.equal((await get()).name, name)
  } finally {
    await server.close()
  }
})

test('第三方未提供姓名时不以邮箱或登录渠道作为用户名', async () => {
  const server = await boot({ registration: 'open' })
  try {
    const { finished } = await oauth(server, { code: 'unnamed' })
    const cookie = 'folio_session=' + cookieValue(finished, 'folio_session').value
    const me = await (await server.call('/api/v1/auth/me', { headers: { cookie } })).json()
    assert.equal(me.name, '用户')
    // 重新授权时身份记录收到了姓名，但账号仍保留自动生成的默认名。
    await server.service.storage.transaction(session => session.update('core__identities',
      { user_id: me.id, provider: 'stub' }, { name: '小林' }))
    const again = await oauth(server, { code: 'unnamed' })
    const headers = { cookie: 'folio_session=' + cookieValue(again.finished, 'folio_session').value }
    assert.deepEqual(await (await server.call('/api/v1/auth/me', { headers })).json(), { ...me, name: '小林' })
    const identities = await (await server.call('/api/v1/auth/identities', { headers })).json()
    assert.equal(identities.items[0].name, '小林')
  } finally {
    await server.close()
  }
})

test('移动登录在重新授权时补全默认名，空回调保留姓名，手动改回「用户」也不覆盖', async () => {
  const server = await boot({ registration: 'open' })
  try {
    const verifier = 'b'.repeat(64)
    const mobileChallenge = createHash('sha256').update(verifier).digest('hex')
    const login = async (name) => {
      const start = await server.call('/api/v1/auth/stub/start?mobileChallenge=' + mobileChallenge)
      const state = new URL(start.headers.get('location')).searchParams.get('state')
      const finish = await server.call('/api/v1/auth/stub/callback', {
        method: 'POST',
        headers: { cookie: 'folio_oauth=' + cookieValue(start, 'folio_oauth').value,
          'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ state, code: 'unnamed', ...(name && { name }) }),
      })
      assert.equal(finish.status, 303)
      const code = new URL(finish.headers.get('location')).searchParams.get('code')
      const exchange = await server.call('/api/v1/auth/mobile/exchange', {
        method: 'POST', headers: { origin: site, 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
      })
      assert.equal(exchange.status, 200)
      const headers = { cookie: 'folio_session=' + cookieValue(exchange, 'folio_session').value }
      const me = await (await server.call('/api/v1/auth/me', { headers })).json()
      const { items } = await (await server.call('/api/v1/auth/identities', { headers })).json()
      return { me, providerName: items[0].name, headers }
    }
    const initial = await login()
    assert.equal(initial.me.name, '用户')
    const named = await login('  张小明  ')
    assert.deepEqual(named.me, { ...initial.me, name: '张小明' })
    assert.equal((await login()).providerName, '张小明')
    assert.equal((await login('   ')).me.name, '张小明')
    const changed = await server.call('/api/v1/auth/me', {
      method: 'PATCH', headers: { ...named.headers, origin: site, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '用户' }),
    })
    assert.equal(changed.status, 200)
    assert.equal((await login('李明')).me.name, '用户')
  } finally {
    await server.close()
  }
})

test('身份不能被第二个用户绑走；不能解绑最后一种登录方式', async () => {
  const server = await boot({ registration: 'open' })
  try {
    // erin 自注册，拥有 stub:erin 身份
    const erin = await oauth(server, { code: 'erin' })
    const erinCookie = 'folio_session=' + cookieValue(erin.finished, 'folio_session').value

    // owner 尝试把 stub:erin 绑到自己名下
    const ticket = new URL((await (await server.call('/api/v1/auth/stub/link-ticket', {
      method: 'POST', headers: bearer(server.token),
    })).json()).url).searchParams.get('ticket')
    const stolen = await oauth(server, { ticket, code: 'erin' })
    assert.equal(new URL(stolen.finished.headers.get('location')).searchParams.get('auth_error'), 'identity_in_use')

    // erin 只有这一种登录方式，且没有 Token
    const identities = await (await server.call('/api/v1/auth/identities', { headers: { cookie: erinCookie } })).json()
    const removal = await server.call('/api/v1/auth/identities/' + identities.items[0].id, {
      method: 'DELETE', headers: { cookie: erinCookie, origin: site },
    })
    assert.equal(removal.status, 409)
  } finally {
    await server.close()
  }
})

test('开放重定向：returnTo 只能回到本站或白名单', async () => {
  const server = await boot({ registration: 'open', allowedOrigins: ['https://app.example'] })
  try {
    const go = async (returnTo) => {
      const started = await server.call('/api/v1/auth/stub/start?' + new URLSearchParams({ returnTo }))
      const location = new URL(started.headers.get('location'))
      const finished = await server.call('/api/v1/auth/stub/callback?' + new URLSearchParams({
        code: 'frank', state: location.searchParams.get('state'),
      }), { headers: { cookie: 'folio_oauth=' + cookieValue(started, 'folio_oauth').value } })
      return new URL(finished.headers.get('location'))
    }
    assert.equal((await go('https://evil.example/steal')).origin, site)
    assert.equal((await go('//evil.example/x')).origin, site)
    assert.equal((await go('/dashboard')).href, site + '/dashboard')
    assert.equal((await go('https://app.example/after')).href, 'https://app.example/after')
  } finally {
    await server.close()
  }
})

test('提供方失败与拒绝：跳回带错误码，审计记下来，密钥不进审计', async () => {
  const server = await boot({ registration: 'open' })
  try {
    const failed = await oauth(server, { code: 'boom' })
    assert.equal(new URL(failed.finished.headers.get('location')).searchParams.get('auth_error'), 'provider_error')

    const started = await server.call('/api/v1/auth/stub/start')
    const state = new URL(started.headers.get('location')).searchParams.get('state')
    const denied = await server.call('/api/v1/auth/stub/callback?' + new URLSearchParams({ error: 'access_denied', state }), {
      headers: { cookie: 'folio_oauth=' + cookieValue(started, 'folio_oauth').value },
    })
    assert.equal(new URL(denied.headers.get('location')).searchParams.get('auth_error'), 'access_denied')

    const rows = await server.service.storage.transaction((session) => session.select('core__audit'))
    const outcomes = rows.filter((row) => row.action === 'auth.login').map((row) => row.outcome)
    assert.ok(outcomes.includes('failed'))
    assert.ok(outcomes.includes('denied'))
    // 插件把密钥拼进了异常消息；内核按经它发放的密钥值抹掉后才落审计
    const failure = rows.find((row) => row.outcome === 'failed')
    assert.match(failure.detail, /upstream exploded \[redacted\]/)
    assert.equal(rows.some((row) => String(row.detail ?? '').includes('stub-secret-value')), false)
  } finally {
    await server.close()
  }
})

test('审计：成功写操作与越权尝试都有记录', async () => {
  const server = await boot()
  try {
    await server.call('/api/v1/accounts', {
      method: 'POST', headers: { ...bearer(server.token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: '卡' }),
    })
    const other = await server.service.users.create('other')
    const otherToken = (await server.service.tokens.create({ userId: other.id, name: 'o', expiresAt: null })).token
    const mine = await (await server.call('/api/v1/accounts', { headers: bearer(server.token) })).json()
    const forbidden = await server.call('/api/v1/accounts/' + mine.items[0].id, {
      method: 'PATCH', headers: { ...bearer(otherToken), 'content-type': 'application/json' }, body: '{"name":"hijack"}',
    })
    assert.equal(forbidden.status, 403)

    const rows = await server.service.storage.transaction((session) => session.select('core__audit'))
    const created = rows.find((row) => row.action === 'create_account')
    assert.equal(created.outcome, 'ok')
    assert.equal(created.method, 'token')
    assert.equal(created.user_id, server.owner.id)
    const denied = rows.find((row) => row.action === 'update_account')
    assert.equal(denied.outcome, 'denied')
    assert.equal(denied.user_id, other.id)
    // 读操作不进审计
    assert.equal(rows.some((row) => row.action === 'list_accounts'), false)
  } finally {
    await server.close()
  }
})

test('配置：启用提供方必须有 publicUrl；监听 0.0.0.0 必须声明 Host', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'folio-cfg-'))
  try {
    const file = join(directory, 'folio.yaml')
    await writeFile(file, yaml().replace('publicUrl: ' + site + '\n', ''), 'utf8')
    await assert.rejects(() => start(file), /publicUrl/)
    await writeFile(file, yaml({ providers: false }).replace('host: 127.0.0.1', "host: '0.0.0.0'").replace('publicUrl: ' + site + '\n', ''), 'utf8')
    await assert.rejects(() => start(file), /allowedHosts/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('提供方插件缺失或类型不符时服务拒绝启动', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'folio-cfg-'))
  try {
    const file = join(directory, 'folio.yaml')
    await writeFile(file, yaml().replace(stubPlugin, './does-not-exist'), 'utf8')
    await assert.rejects(() => start(file), /not installed/)
    await writeFile(file, yaml().replace(stubPlugin, storagePlugin), 'utf8')
    await assert.rejects(() => start(file), /storage plugin, expected identity/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('form_post 回调：跨站 POST 凭 SameSite=None 绑定 Cookie 完成登录，Lax 提供方不受影响', async () => {
  const server = await boot({ registration: 'open', publicUrl: 'https://folio.test' })
  try {
    const started = await server.call('/api/v1/auth/stubpost/start')
    const binding = cookieValue(started, '__Host-folio_oauth')
    assert.match(binding.line, /SameSite=None/)
    assert.match(binding.line, /Secure/)
    const state = new URL(started.headers.get('location')).searchParams.get('state')

    // 提供方页面跨站提交：Origin 是提供方域名，参数在表单体里
    const finished = await server.call('/api/v1/auth/stubpost/callback', {
      method: 'POST',
      headers: {
        origin: 'https://idp.test',
        'content-type': 'application/x-www-form-urlencoded',
        cookie: '__Host-folio_oauth=' + binding.value,
      },
      body: new URLSearchParams({ code: 'grace', state, user: '{"name":{"firstName":"G"}}' }).toString(),
    })
    assert.equal(finished.status, 303)
    assert.equal(new URL(finished.headers.get('location')).searchParams.get('auth_error'), null)
    const session = cookieValue(finished, '__Host-folio_session')
    assert.ok(session, 'form_post login should set a session cookie')
    assert.match(session.line, /SameSite=Lax/, 'the session cookie itself stays Lax')

    const lax = await server.call('/api/v1/auth/stub/start')
    assert.match(cookieValue(lax, '__Host-folio_oauth').line, /SameSite=Lax/)
  } finally {
    await server.close()
  }
})

test('form_post 回调：没有绑定 Cookie 的跨站 POST 按 state 拒绝，非表单体被拒', async () => {
  const server = await boot({ registration: 'open', publicUrl: 'https://folio.test' })
  try {
    const started = await server.call('/api/v1/auth/stubpost/start')
    const state = new URL(started.headers.get('location')).searchParams.get('state')
    const forged = await server.call('/api/v1/auth/stubpost/callback', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'mallory', state }).toString(),
    })
    // 不是 invalid_origin：回调本就接受任意来源，拦住它的是浏览器绑定
    assert.equal(forged.status, 400)
    assert.equal((await forged.json()).error.code, 'invalid_state')

    const json = await server.call('/api/v1/auth/stubpost/callback', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"x"}',
    })
    assert.equal(json.status, 400)
    assert.equal((await json.json()).error.code, 'invalid_input')
  } finally {
    await server.close()
  }
})

test('form_post 提供方在没有 HTTPS 时拒绝启动', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'folio-cfg-'))
  try {
    const file = join(directory, 'folio.yaml')
    await writeFile(file, yaml({ formPost: true }), 'utf8')
    await assert.rejects(() => start(file), /stubpost posts its callback cross-site and requires HTTPS/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('撤销通知只退出对应身份，覆盖多端、待兑换的登录码和正在进行的登录，保留账号和重新授权', async () => {
  const server = await boot({ registration: 'open' })
  try {
    const { identity } = server.service
    const login = async (code, options) => {
      const { finished } = await oauth(server, { code, ...options })
      return 'folio_session=' + cookieValue(finished, 'folio_session').value
    }
    const me = cookie => server.call('/api/v1/auth/me', { headers: { cookie } })
    const notify = (payload, extra = {}) => server.call('/api/v1/auth/stub/notifications', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload, ...extra }),
    })

    const alice = await login('alice')
    const otherDevice = await login('alice')
    const original = await (await me(alice)).json()
    const otherPerson = await login('bob')
    const linked = await login('second', { mode: 'link', cookie: alice })
    assert.equal((await (await me(linked)).json()).id, original.id)
    const verifier = 'a'.repeat(64)
    const mobileChallenge = createHash('sha256').update(verifier).digest('hex')
    const begin = () => identity.start({ provider: 'stub', mode: 'login', mobileChallenge })
    const finish = ({ location, binding }) => identity.finish('stub', {
      state: new URL(location).searchParams.get('state'), code: 'alice',
    }, binding)
    const issue = async () => new URL((await finish(await begin())).location).searchParams.get('code')
    const redeemed = await identity.exchangeMobileCode(await issue(), verifier)
    const pending = await issue()
    const inProgress = await begin()
    assert.equal((await notify('invalid')).status, 400)
    assert.equal((await notify('unavailable')).status, 503)
    assert.equal((await notify('ignore')).status, 200)
    assert.equal((await notify('revoked:alice:' + Date.now(), { provider: 'stub' })).status, 400)
    assert.equal((await me(alice)).status, 200)

    const when = Date.now()
    const event = 'revoked:alice:' + when
    assert.equal((await notify(event)).status, 200)
    for (const cookie of [alice, otherDevice, 'folio_session=' + redeemed.secret]) {
      assert.equal((await me(cookie)).status, 401)
    }
    assert.equal((await me(otherPerson)).status, 200)
    assert.equal((await me(linked)).status, 200)
    await assert.rejects(identity.exchangeMobileCode(pending, verifier), { code: 'invalid_state' })
    await assert.rejects(finish(inProgress), { code: 'invalid_state' })
    const fresh = await login('alice')
    assert.equal((await notify(event)).status, 200)
    assert.equal((await notify('revoked:alice:' + (when - 1))).status, 200)
    assert.equal((await (await me(fresh)).json()).id, original.id)
    const accounts = await server.call('/api/v1/accounts', { headers: { cookie: fresh } })
    assert.equal((await accounts.json()).items.length, 1)
  } finally {
    await server.close()
  }
})
