import type { IncomingMessage, ServerResponse } from 'node:http'
import { authOperations, authRedirects } from '@folio-ledger/spec'
import type { AuthOperation, AuthRedirect, Principal } from '@folio-ledger/spec'
import { parseInput } from './app.js'
import { deleteMe, deletionChallenge, deletionPreview } from './deletion.js'
import { actor, audit } from './audit.js'
import { forbidden, invalid, missing } from './errors.js'
import { cookie, readCookie, readForm, redirect, send } from './http.js'
import type { Service } from './service.js'
import { deleteSession, listSessions, requireActiveSession } from './session.js'
import { selectOne } from './store.js'
import { tables } from './schema.js'

const stateMaxAge = 10 * 60

export async function handleRedirect(
  service: Service, name: AuthRedirect, params: Record<string, string>, url: URL,
  request: IncomingMessage, response: ServerResponse, beforeRegister?: () => void,
): Promise<void> {
  const { cookies, identity, authenticator } = service
  const query = Object.fromEntries(url.searchParams.entries())
  if (service.config.production && name !== 'start_login' && (name !== 'finish_login_form' || url.search)) {
    throw invalid('Expected a native callback')
  }
  if (name === 'start_login') {
    const parsed = parseInput(authRedirects.start_login.input, { ...query, ...params })
    const current = await authenticator.optionalSession(request.headers)
    const started = await identity.start(parsed, current)
    // binding 写进 HttpOnly Cookie：回调必须回到发起登录的同一个浏览器
    redirect(response, started.location, [
      cookie(cookies, cookies.oauth, started.binding, stateMaxAge, started.crossSite ? 'None' : 'Lax'),
    ])
    return
  }
  const form = name === 'finish_login_form' ? await readForm(request) : {}
  const parsed = parseInput(authRedirects[name].input, { ...query, ...form, ...params })
  const { provider, ...rest } = parsed
  const clear = cookie(cookies, cookies.oauth, '', 0)
  const formOnly = name === 'finish_login_form' && !url.search
  const finished = await identity.finish(provider, rest as Record<string, string>, readCookie(request.headers.cookie, cookies.oauth), formOnly, beforeRegister)
    .catch((error: unknown) => {
      response.setHeader('set-cookie', [clear])
      throw error
    })
  const set = [clear]
  // 跨站 POST 的顶层导航响应也允许种下 Lax Cookie；之后的同站请求会照常带上
  if (finished.session) {
    set.push(cookie(cookies, cookies.session, finished.session.secret, finished.session.maxAge))
  }
  redirect(response, finished.location, set, name === 'finish_login_form' ? 303 : 302)
}

export async function handleAuth(
  service: Service, name: AuthOperation, input: Record<string, unknown>,
  principal: Principal | undefined, response: ServerResponse,
): Promise<void> {
  const { identity, storage, cookies } = service
  const parsed = parseInput(authOperations[name].input, input) as Record<string, string>
  const user = principal!
  // 只读 Token 不能修改个人资料、身份绑定或会话。
  if (principal?.readOnly && authOperations[name].method !== 'GET') {
    throw forbidden('This token is read-only')
  }
  let body: unknown
  const set: string[] = []
  switch (name) {
    case 'list_providers':
      body = { items: identity.list() }
      break
    case 'provider_notification':
      await identity.receiveNotification(parsed.provider!, parsed.payload!)
      body = {}
      break
    case 'exchange_mobile_code': {
      const session = await identity.exchangeMobileCode(parsed.code!, parsed.verifier!)
      set.push(cookie(cookies, cookies.session, session.secret, session.maxAge))
      body = {}
      break
    }
    case 'deletion_preview':
      body = await storage.transaction(db => deletionPreview(db, user))
      break
    case 'deletion_challenge':
      body = await deletionChallenge(service, user, parsed.revision!)
      break
    case 'delete_me':
      await deleteMe(service, user, parsed.identityToken!, parsed.authorizationCode)
      set.push(cookie(cookies, cookies.session, '', 0))
      body = {}
      break
    case 'get_me':
    case 'update_me': {
      body = await storage.transaction(async (session) => {
        await requireActiveSession(session, user)
        const where = { id: user.userId }
        if (name === 'update_me') {
          await session.update(tables.users, where, { name: parsed.name! })
          await audit(session, { ...actor(user), action: 'auth.update_me', target: user.userId, outcome: 'ok' })
        }
        const row = await selectOne(session, tables.users, where)
        if (!row) throw missing('User')
        return { id: row.id, name: row.name, createdAt: row.created_at, method: user.method }
      })
      break
    }
    case 'list_identities':
      body = { items: await identity.listIdentities(user) }
      break
    case 'delete_identity':
      await identity.deleteIdentity(user, parsed.identityId!)
      body = { id: parsed.identityId }
      break
    case 'list_sessions':
      body = { items: await storage.transaction((session) =>
        listSessions(session, user.userId, user.method === 'session' ? user.credentialId ?? undefined : undefined)) }
      break
    case 'delete_session':
      await storage.transaction(async (session) => {
        await requireActiveSession(session, user)
        if (!await deleteSession(session, user.userId, parsed.sessionId!)) {
          throw missing('Session')
        }
        await audit(session, { ...actor(user), action: 'auth.revoke_session', target: parsed.sessionId, outcome: 'ok' })
      })
      if (user.method === 'session' && user.credentialId === parsed.sessionId) {
        set.push(cookie(cookies, cookies.session, '', 0))
      }
      body = { id: parsed.sessionId }
      break
    case 'logout':
      if (user.method !== 'session' || !user.credentialId) {
        throw invalid('Bearer tokens are revoked with "folio token revoke", not logout')
      }
      const sessionId = user.credentialId
      await storage.transaction(async (session) => {
        await deleteSession(session, user.userId, sessionId)
        await audit(session, { ...actor(user), action: 'auth.logout', outcome: 'ok' })
      })
      set.push(cookie(cookies, cookies.session, '', 0))
      body = {}
      break
    case 'create_link_ticket':
      body = await identity.createLinkTicket(user, parsed.provider!, parsed.returnTo)
      break
  }
  send(response, name === 'create_link_ticket' ? 201 : 200, authOperations[name].output.parse(body), set)
}
