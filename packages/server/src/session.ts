import { createHash, randomBytes } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { Storage, StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import type { TokenStore } from './auth.js'
import { editScopes } from './mcp-permissions.js'
import { unauthorized } from './errors.js'
import { readCookie, type CookieNames } from './http.js'
import { tables } from './schema.js'
import { selectOne, uuid } from './store.js'

const day = 24 * 60 * 60 * 1000
// last_used_at 每小时最多写一次，否则每个请求都要占一次写锁
const touchInterval = 60 * 60 * 1000
export const digestOf = (value: string) => createHash('sha256').update(value).digest('hex')

// Recheck inside the transaction. A request may have waited while its session was revoked.
export async function requireActiveSession(db: StorageSession, principal: Principal) {
  if (principal.method !== 'session') return
  if (!principal.credentialId || !await selectOne(db, tables.sessions, {
    id: principal.credentialId, user_id: principal.userId, expires_at: { gt: new Date().toISOString() },
  })) throw unauthorized()
  if (principal.mcpGrantId && !await selectOne(db, tables.mcpGrants, {
    id: principal.mcpGrantId, session_id: principal.credentialId, access_until: { gt: new Date().toISOString() },
    ...(!principal.readOnly && { scope: editScopes }),
  })) throw unauthorized()
}

export async function createSession(
  session: StorageSession, userId: string, provider: string | null, ttlDays: number,
  login?: { key: string; startedAt: string },
): Promise<{ id: string; secret: string; expiresAt: string; maxAge: number }> {
  const old = await session.select(tables.sessions, { where: { user_id: userId }, orderBy: [{ column: 'last_used_at', descending: true }] })
  for (const row of old.slice(9)) await session.delete(tables.sessions, { id: row.id as string })
  const secret = 'folio_s_' + randomBytes(32).toString('base64url')
  const now = new Date()
  const expiresAt = new Date(now.getTime() + ttlDays * day).toISOString()
  const id = uuid()
  await session.insert(tables.sessions, {
    id, user_id: userId, digest: digestOf(secret), provider,
    login_key: login?.key ?? null, login_started_at: login?.startedAt ?? null,
    created_at: now.toISOString(), expires_at: expiresAt, last_used_at: now.toISOString(),
  })
  return { id, secret, expiresAt, maxAge: ttlDays * 24 * 60 * 60 }
}

export async function findSession(session: StorageSession, secret: string): Promise<{ id: string; userId: string } | undefined> {
  if (!/^folio_s_[A-Za-z0-9_-]{43}$/.test(secret)) {
    return undefined
  }
  const row = await selectOne(session, tables.sessions, { digest: digestOf(secret) })
  if (!row) {
    return undefined
  }
  const now = Date.now()
  if ((row.provider && (!row.login_key || !row.login_started_at)) || Date.parse(row.expires_at as string) <= now) {
    await session.delete(tables.sessions, { id: row.id as string })
    return undefined
  }
  if (now - Date.parse(row.last_used_at as string) > touchInterval) {
    await session.update(tables.sessions, { id: row.id as string }, { last_used_at: new Date(now).toISOString() })
  }
  return { id: row.id as string, userId: row.user_id as string }
}

export async function listSessions(session: StorageSession, userId: string, currentId?: string) {
  const now = Date.now()
  const rows = await session.select(tables.sessions, { where: { user_id: userId }, orderBy: [{ column: 'created_at' }] })
  const live = []
  for (const row of rows) {
    if (Date.parse(row.expires_at as string) <= now) {
      await session.delete(tables.sessions, { id: row.id as string })
      continue
    }
    live.push({
      id: row.id as string, provider: (row.provider as string | null) ?? null, current: row.id === currentId,
      createdAt: row.created_at as string, expiresAt: row.expires_at as string, lastUsedAt: row.last_used_at as string,
    })
  }
  return live
}

export async function deleteSession(session: StorageSession, userId: string, sessionId: string): Promise<boolean> {
  return (await session.delete(tables.sessions, { id: sessionId, user_id: userId })) > 0
}

// 两种凭据互斥：带了 Authorization 头就只认 Token，不回落到 Cookie，避免同一请求身份含糊
export class Authenticator {
  constructor(
    private readonly storage: Storage,
    private readonly tokens: TokenStore,
    readonly cookies: CookieNames,
  ) {}

  async authenticate(headers: IncomingHttpHeaders): Promise<Principal> {
    if (headers.authorization !== undefined) {
      const raw = /^bearer (\S+)$/i.exec(headers.authorization)?.[1]
      const token = raw ? await this.tokens.verify(raw) : undefined
      if (!token) {
        throw unauthorized()
      }
      return this.withUser({ userId: token.userId, method: 'token', credentialId: token.id, readOnly: token.readOnly })
    }
    const secret = readCookie(headers.cookie, this.cookies.session)
    if (!secret) {
      throw unauthorized()
    }
    const principal = await this.storage.transaction(async (session) => {
      const found = await findSession(session, secret)
      return found && { userId: found.userId, method: 'session' as const, credentialId: found.id }
    })
    if (!principal) {
      throw unauthorized()
    }
    return this.withUser(principal)
  }

  // 浏览器跳转入口用：有会话就返回，没有也不报错
  async optionalSession(headers: IncomingHttpHeaders): Promise<Principal | undefined> {
    const secret = readCookie(headers.cookie, this.cookies.session)
    if (!secret) {
      return undefined
    }
    try {
      return await this.authenticate({ cookie: headers.cookie })
    } catch {
      return undefined
    }
  }

  // 用户被删除后，残留的 Token 和会话一律失效
  private async withUser(principal: Principal): Promise<Principal> {
    const exists = await this.storage.transaction((session) => selectOne(session, tables.users, { id: principal.userId }))
    if (!exists) {
      throw unauthorized()
    }
    return principal
  }
}
