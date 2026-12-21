import { z } from 'zod'

// 不从 index.ts 取基础类型：index 末尾 re-export 本文件，互相 import 会在求值时撞上 TDZ
const id = z.uuid()
const timestamp = z.iso.datetime({ offset: true })
const list = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item) })
const empty = z.strictObject({})

export const providerId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(40)
export const authMethod = z.enum(['token', 'session'])
export const returnTo = z.string().min(1).max(2048)

export const providerRecord = z.strictObject({ id: providerId, displayName: z.string() })
export const meRecord = z.strictObject({ id, name: z.string(), createdAt: timestamp, method: authMethod })
export const identityRecord = z.strictObject({
  id, provider: providerId, email: z.string().nullable(), name: z.string().nullable(),
  createdAt: timestamp, lastUsedAt: timestamp.nullable(),
})
export const sessionRecord = z.strictObject({
  id, provider: providerId.nullable(), current: z.boolean(),
  createdAt: timestamp, expiresAt: timestamp, lastUsedAt: timestamp,
})
export const linkTicketRecord = z.strictObject({ url: z.string(), expiresAt: timestamp })

function authOperation<I extends z.ZodObject, O extends z.ZodType>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  auth: 'public' | 'user',
  input: I,
  output: O,
) {
  return { method, path, auth, input, output }
}

// 只走 HTTP，不进 MCP：Agent 不该管理自己的登录方式和会话
export const authOperations = {
  list_providers: authOperation('GET', '/auth/providers', 'public', empty, list(providerRecord)),
  provider_notification: authOperation('POST', '/auth/{provider}/notifications', 'public',
    z.strictObject({ provider: providerId, payload: z.string().min(1).max(16384) }), empty),
  exchange_mobile_code: authOperation('POST', '/auth/mobile/exchange', 'public',
    z.strictObject({ code: z.string().regex(/^[a-f0-9]{64}$/), verifier: z.string().regex(/^[a-f0-9]{64}$/) }), empty),
  deletion_preview: authOperation('GET', '/auth/me/deletion-preview', 'user', empty,
    z.strictObject({ revision: z.string(), families: z.array(z.strictObject({ id, name: z.string(), members: z.number().int() })) })),
  deletion_challenge: authOperation('POST', '/auth/me/deletion-challenge', 'user',
    z.strictObject({ revision: z.string().regex(/^[a-f0-9]{64}$/) }), z.strictObject({ nonce: z.string(), expiresAt: timestamp, needsAuthorizationCode: z.boolean() })),
  delete_me: authOperation('DELETE', '/auth/me', 'user',
    z.strictObject({ identityToken: z.string().min(1).max(16384), authorizationCode: z.string().trim().min(1).max(4096).optional() }), empty),
  get_me: authOperation('GET', '/auth/me', 'user', empty, meRecord),
  update_me: authOperation('PATCH', '/auth/me', 'user',
    z.strictObject({ name: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}]+$/u) }), meRecord),
  list_identities: authOperation('GET', '/auth/identities', 'user', empty, list(identityRecord)),
  delete_identity: authOperation('DELETE', '/auth/identities/{identityId}', 'user',
    z.strictObject({ identityId: id }), z.strictObject({ id })),
  list_sessions: authOperation('GET', '/auth/sessions', 'user', empty, list(sessionRecord)),
  delete_session: authOperation('DELETE', '/auth/sessions/{sessionId}', 'user',
    z.strictObject({ sessionId: id }), z.strictObject({ id })),
  logout: authOperation('POST', '/auth/logout', 'user', empty, empty),
  // 一次性链接：已持有 Token 的用户用它在浏览器里绑定第三方身份
  create_link_ticket: authOperation('POST', '/auth/{provider}/link-ticket', 'user',
    z.strictObject({ provider: providerId, returnTo: returnTo.optional() }), linkTicketRecord),
} as const

export type AuthOperation = keyof typeof authOperations

// 浏览器整页跳转，返回 302 而不是 JSON
export const authRedirects = {
  start_login: {
    method: 'GET' as const,
    path: '/auth/{provider}/start',
    input: z.strictObject({
      provider: providerId,
      mobileChallenge: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      mode: z.enum(['login', 'link']).default('login'),
      ticket: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      returnTo: returnTo.optional(),
    }),
  },
  finish_login: {
    method: 'GET' as const,
    path: '/auth/{provider}/callback',
    input: z.object({ provider: providerId }).catchall(z.string().max(4096)),
  },
  // 同一回调地址的 POST 形态，参数在 application/x-www-form-urlencoded 请求体里
  finish_login_form: {
    method: 'POST' as const,
    path: '/auth/{provider}/callback',
    input: z.object({ provider: providerId }).catchall(z.string().max(4096)),
  },
} as const

export type AuthRedirect = keyof typeof authRedirects
