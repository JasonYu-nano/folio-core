import { randomBytes } from 'node:crypto'
import type { Row, StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import { audit } from './audit.js'
import { forbidden, FolioError, report } from './errors.js'
import { tables as t } from './schema.js'
import type { Service } from './service.js'
import { digestOf } from './session.js'
import { selectOne, uuid } from './store.js'

const day = 86400000
const changed = () => new FolioError(409, 'deletion_changed', 'Review the deletion again')

async function appleSession(db: StorageSession, user: Principal) {
  if (user.method !== 'session' || !user.credentialId) throw forbidden()
  const session = await selectOne(db, t.sessions, { id: user.credentialId, user_id: user.userId, provider: 'apple',
    expires_at: { gt: new Date().toISOString() } })
  if (!session?.login_key) throw forbidden()
  const identities = await db.select(t.identities, { where: { user_id: user.userId, provider: 'apple' } })
  const identity = identities.find(i => digestOf(JSON.stringify(['apple', i.subject])) === session.login_key)
  if (!identity) throw forbidden()
  return { subject: identity.subject as string, key: session.login_key as string, id: user.credentialId }
}

export async function deletionPreview(db: StorageSession, user: Principal) {
  await appleSession(db, user)
  const roles = await db.select(t.members, { where: { user_id: user.userId }, orderBy: [{ column: 'group_id' }] })
  const families = []
  const impact = []
  for (const role of roles) {
    const id = role.group_id as string
    const group = await selectOne(db, t.groups, { id, deleted_at: null })
    if (!group) continue
    const members = await db.select(t.members, { where: { group_id: id }, orderBy: [{ column: 'user_id' }] })
    impact.push([id, role.role, group.name, members.map(m => m.user_id)])
    if (role.role === 'admin') families.push({ id, name: group.name as string, members: members.length })
  }
  return { families, revision: digestOf(JSON.stringify([user.userId, impact])) }
}

export async function deletionChallenge(service: Service, user: Principal, revision: string) {
  return service.storage.transaction(async db => {
    const { id } = await appleSession(db, user)
    if ((await deletionPreview(db, user)).revision !== revision) throw changed()
    const nonce = randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + 300000).toISOString()
    await db.delete(t.challenges, { id })
    await db.insert(t.challenges, { id, user_id: user.userId, nonce, revision, expires_at: expiresAt })
    const { provider } = service.identity.provider('apple')
    const needsAuthorizationCode = Boolean(provider.exchangeGrant && provider.revokeGrant) &&
      !await selectOne(db, t.appleTokens, { id: user.userId })
    return { nonce, expiresAt, needsAuthorizationCode }
  })
}

// Used by both online deletion and isolated disaster recovery.
export async function eraseRecords(db: StorageSession, userId: string, groups: string[]) {
  for (const group of groups) {
    await db.delete(t.accounts, { owner_type: 'group', owner_id: group })
    await db.delete(t.groups, { id: group })
    await db.delete(t.audit, { target: group })
  }
  await db.delete(t.accounts, { owner_type: 'user', owner_id: userId })
  await db.delete(t.invites, { created_by: userId })
  await db.delete(t.invites, { used_by: userId })
  await db.delete(t.loginStates, { user_id: userId })
  await db.delete(t.audit, { user_id: userId })
  await db.delete(t.audit, { target: userId })
  await db.purgeUserData(userId)
  await db.delete(t.users, { id: userId })
}

export async function deleteMe(service: Service, user: Principal, token: string, authorizationCode?: string) {
  const { provider } = service.identity.provider('apple')
  if (!provider.verifyDeletion) throw forbidden()
  const challenge = await service.storage.transaction(async db => {
    const login = await appleSession(db, user)
    const row = await selectOne(db, t.challenges, { id: login.id, user_id: user.userId })
    if (!row || Date.parse(String(row.expires_at)) <= Date.now()) throw changed()
    await db.delete(t.challenges, { id: login.id })
    const grant = await selectOne(db, t.appleTokens, { id: user.userId })
    return { ...login, row, grant }
  })
  const nonce = String(challenge.row.nonce)
  const subject = await provider.verifyDeletion(token, nonce).catch(() => undefined)
  if (subject !== challenge.subject) throw forbidden()
  // A session can predate grant storage. Only exchange after authenticating its owner.
  let freshGrant: string | undefined
  if (!challenge.grant && authorizationCode && provider.exchangeGrant && provider.revokeGrant) {
    freshGrant = await provider.exchangeGrant(authorizationCode, subject, nonce).catch(() => undefined)
  }
  const job = await service.storage.transaction(async db => {
    const login = await appleSession(db, user)
    const preview = await deletionPreview(db, user)
    if (login.subject !== subject || Date.parse(String(challenge.row.expires_at)) <= Date.now() ||
      preview.revision !== challenge.row.revision) throw changed()
    const now = new Date().toISOString()
    const grant = await selectOne(db, t.appleTokens, { id: user.userId })
    const sealed = grant?.sealed ?? freshGrant
    // Reserve the initial attempt for this request. A crash leaves a recoverable job.
    const pending = sealed ? { id: uuid(), sealed, attempts: 0,
      next_at: new Date(Date.now() + 180000).toISOString(), expires_at: new Date(Date.now() + 7 * day).toISOString() } : undefined
    if (pending) await db.insert(t.pendingRevokes, pending)
    // Block login callbacks initiated before this deletion, even if verification is still in flight.
    await db.delete(t.revocations, { id: login.key })
    await db.insert(t.revocations, { id: login.key, revoked_at: now })
    const owned = await db.select(t.members, { where: { user_id: user.userId, role: 'admin' } })
    const groups = owned.map(m => String(m.group_id))
    await eraseRecords(db, user.userId, groups)
    await db.insert(t.deletions, { id: user.userId, groups_json: JSON.stringify(groups), created_at: now })
    await audit(db, { action: 'auth.delete_me', outcome: 'ok' })
    return pending
  })
  // Do not race immediate re-registration or wait for unrelated retries.
  if (job) await revokeOne(service, job).catch(() => report('revocation.worker_failed'))
  else if (provider.revokeGrant) report('revocation.missing_grant')
}

export async function revokePending(service: Service) {
  const now = Date.now()
  const jobs = await service.storage.transaction(async db => {
    const due = await db.select(t.pendingRevokes, { where: { next_at: { lte: new Date(now).toISOString() } }, limit: 10 })
    for (const job of due) await db.update(t.pendingRevokes, { id: String(job.id) },
      { next_at: new Date(now + 180000).toISOString() })
    return due
  })
  for (const job of jobs) await revokeOne(service, job)
}

async function revokeOne(service: Service, job: Row) {
  const id = String(job.id)
  if (Date.parse(String(job.expires_at)) > Date.now()) {
    try {
      const revoke = service.identity.provider('apple').provider.revokeGrant
      if (!revoke) throw new Error()
      await revoke(String(job.sealed))
    } catch {
      const attempts = Number(job.attempts) + 1
      await service.storage.transaction(db => db.update(t.pendingRevokes, { id },
        { attempts, next_at: new Date(Math.min(Date.parse(String(job.expires_at)), Date.now() + Math.min(3600, 60 * 2 ** attempts) * 1000)).toISOString() }))
      report('revocation.retry', { attempts })
      return
    }
  } else report('revocation.expired')
  await service.storage.transaction(db => db.delete(t.pendingRevokes, { id }))
}

export async function maintenance(service: Service) {
  await service.storage.transaction(async db => {
    const now = Date.now()
    async function prune(table: string, column: string, age: number) {
      const rows = await db.select(table, { where: { [column]: { lte: new Date(now - age).toISOString() } }, limit: 500 })
      if (rows.length) await db.delete(table, { id: { in: rows.map(r => String(r.id)) } })
    }
    for (const table of [t.loginStates, t.linkTickets, t.mobileCodes, t.challenges, t.sessions, t.invites, t.mcpGrants, t.mcpClients]) {
      await prune(table, 'expires_at', 0)
    }
    await prune(t.revocations, 'revoked_at', day)
    await prune(t.deletions, 'created_at', 32 * day)
    await prune(t.audit, 'occurred_at', 90 * day)
  })
  await revokePending(service)
}
