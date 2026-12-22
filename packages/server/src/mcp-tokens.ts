import { createHash, randomBytes } from 'node:crypto'
import type { Row, StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import { audit } from './audit.js'
import { unauthorized } from './errors.js'
import { loginKey } from './identity.js'
import { tables as t } from './schema.js'
import { createSession, digestOf } from './session.js'
import { now, selectOne, uuid } from './store.js'
import type { Service } from './service.js'
import { editScopes, mcpGrantDays, readScope, type McpScopes } from './mcp-permissions.js'

export const secret = () => randomBytes(32).toString('base64url')
export const challenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
export type AppleLogin = { identityId: string; started: string }

export async function currentIdentity(db: StorageSession, login: AppleLogin) {
  const identity = await selectOne(db, t.identities, { id: login.identityId, provider: 'apple' })
  if (!identity) return
  const key = loginKey('apple', String(identity.subject))
  const revoked = await selectOne(db, t.revocations, { id: key })
  if (revoked && String(revoked.revoked_at) >= login.started) return
  return { userId: String(identity.user_id), key, startedAt: login.started }
}

function credentials(until: string, scope: McpScopes) {
  const access = 'mcp_a_' + secret()
  const refresh = 'mcp_r_' + secret()
  const expires = Math.min(Date.parse(until), Date.now() + 3600_000)
  return {
    record: { scope, access_digest: digestOf(access), refresh_digest: digestOf(refresh), access_until: new Date(expires).toISOString() },
    response: { access_token: access, refresh_token: refresh, token_type: 'Bearer', scope,
      expires_in: Math.floor((expires - Date.now()) / 1000) },
  }
}

// Mint an independent session only after explicit consent and successful PKCE.
// Its cookie secret is never returned. Session revocation and Apple notifications cascade to grants.
export async function issue(db: StorageSession, clientId: string, resource: string, login: AppleLogin, scope: McpScopes) {
  const owner = await currentIdentity(db, login)
  if (!owner) return
  const session = await createSession(db, owner.userId, 'apple', mcpGrantDays, owner)
  // Client cleanup cascades to its grants. Keep the registration until this
  // grant expires, without extending previous grants or moving it on refresh.
  await db.update(t.mcpClients, { id: clientId, expires_at: { lt: session.expiresAt } }, { expires_at: session.expiresAt })
  const pair = credentials(session.expiresAt, scope)
  const id = uuid()
  await db.insert(t.mcpGrants, { id, client_id: clientId, session_id: session.id, identity_id: login.identityId, resource,
    expires_at: session.expiresAt, ...pair.record })
  await audit(db, { userId: owner.userId, action: 'mcp.authorize', detail: scope, target: clientId, credentialId: id, outcome: 'ok' })
  return pair.response
}

async function invalidate(db: StorageSession, grant: Row) {
  const session = await selectOne(db, t.sessions, { id: grant.session_id! })
  await db.delete(t.sessions, { id: grant.session_id! })
  if (session) await audit(db, { userId: String(session.user_id), action: 'mcp.revoke', target: String(grant.client_id),
    credentialId: String(grant.id), outcome: 'ok' })
}

export async function rotate(db: StorageSession, clientId: string, resource: string, token: string, requested?: McpScopes) {
  const digest = digestOf(token)
  const where = { client_id: clientId, resource, expires_at: { gt: now() } }
  const grant = await selectOne(db, t.mcpGrants, { ...where, refresh_digest: digest })
  if (!grant) {
    const used = await selectOne(db, t.mcpSpent, { id: digest })
    const family = used && await selectOne(db, t.mcpGrants, { ...where, id: used.grant_id! })
    if (family) await invalidate(db, family)
    return
  }
  if (requested === editScopes && grant.scope !== editScopes) return 'invalid_scope'
  const scope = requested ?? (grant.scope === editScopes ? editScopes : readScope)
  const pair = credentials(String(grant.expires_at), scope)
  await db.insert(t.mcpSpent, { id: digest, grant_id: grant.id! })
  await db.update(t.mcpGrants, { id: grant.id! }, pair.record)
  return pair.response
}

export async function revoke(db: StorageSession, clientId: string, token: string) {
  const digest = digestOf(token)
  const [grant] = await db.select(t.mcpGrants, { where: { client_id: clientId },
    any: [{ access_digest: digest }, { refresh_digest: digest }], limit: 1 })
  if (grant) await invalidate(db, grant)
}

// Only /mcp accepts these tokens. The regular REST authenticator cannot parse them.
export async function mcpPrincipal(service: Service, authorization?: string): Promise<Principal> {
  const raw = /^Bearer (mcp_a_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1]
  if (!raw) {
    if (service.config.production || !authorization) throw unauthorized()
    const principal = await service.authenticator.authenticate({ authorization })
    if (!principal.readOnly) throw unauthorized()
    return principal
  }
  return service.storage.transaction(async db => {
    const grant = await selectOne(db, t.mcpGrants, { access_digest: digestOf(raw),
      resource: service.config.publicUrl + '/mcp', access_until: { gt: now() } })
    const session = grant && await selectOne(db, t.sessions, { id: grant.session_id!, expires_at: { gt: now() } })
    if (!session || !grant) throw unauthorized()
    return { userId: String(session.user_id), credentialId: String(session.id), method: 'session',
      mcpGrantId: String(grant.id), readOnly: grant.scope !== editScopes }
  })
}
