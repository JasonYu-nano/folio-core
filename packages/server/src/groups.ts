import { randomBytes } from 'node:crypto'
import type { StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import { createAccount, loadAccount } from './accounts.js'
import { conflict, FolioError, forbidden, missing } from './errors.js'
import { tables } from './schema.js'
import { digestOf } from './session.js'
import { paging, selectOne, uuid, type Paging } from './store.js'

export interface Group {
  id: string
  name: string
  role: 'admin' | 'member'
  createdAt: string
}

export interface Member {
  groupId: string
  userId: string
  name: string
  role: 'admin' | 'member'
}

async function membership(session: StorageSession, groupId: string, userId: string) {
  return selectOne(session, tables.members, { group_id: groupId, user_id: userId })
}

async function requireAdmin(session: StorageSession, groupId: string, userId: string) {
  const member = await membership(session, groupId, userId)
  if (!member) {
    throw missing('Group')
  }
  if (member.role !== 'admin') {
    throw forbidden()
  }
  return member
}

export async function listGroups(
  session: StorageSession, principal: Principal, query: Paging,
): Promise<Group[]> {
  // 先排除已解散的群组再分页，不然页里会混进看不见的成员关系
  const memberships = await session.select(tables.members, { where: { user_id: principal.userId } })
  if (!memberships.length) {
    return []
  }
  const roles = new Map(memberships.map((row) => [row.group_id as string, row.role as 'admin' | 'member']))
  const { limit, offset } = paging(query)
  const groups = await session.select(tables.groups, {
    where: { id: { in: [...roles.keys()] }, deleted_at: null },
    orderBy: [{ column: 'created_at' }, { column: 'id' }], limit, offset,
  })
  return groups.map((group) => ({
    id: group.id as string, name: group.name as string,
    role: roles.get(group.id as string)!, createdAt: group.created_at as string,
  }))
}

export async function getGroup(
  session: StorageSession, principal: Principal, groupId: string,
): Promise<Group> {
  const member = await membership(session, groupId, principal.userId)
  const group = member && await selectOne(session, tables.groups, { id: groupId, deleted_at: null })
  if (!member || !group) {
    throw missing('Group')
  }
  return {
    id: group.id as string, name: group.name as string,
    role: member.role as 'admin' | 'member', createdAt: group.created_at as string,
  }
}

export async function createGroup(
  session: StorageSession, principal: Principal, name: string,
): Promise<Group> {
  const id = uuid()
  const createdAt = new Date().toISOString()
  await session.insert(tables.groups, { id, name, created_at: createdAt, deleted_at: null })
  await session.insert(tables.members, { group_id: id, user_id: principal.userId, role: 'admin' })
  await createAccount(session, principal, { name: '公共账户', groupId: id, createdAt })
  return { id, name, role: 'admin', createdAt }
}

export async function listMembers(
  session: StorageSession, principal: Principal, groupId: string,
): Promise<Member[]> {
  await getGroup(session, principal, groupId)
  const members = await session.select(tables.members, { where: { group_id: groupId } })
  const result: Member[] = []
  for (const member of members) {
    const user = await selectOne(session, tables.users, { id: member.user_id as string })
    result.push({
      groupId, userId: member.user_id as string,
      name: (user?.name as string) ?? '', role: member.role as 'admin' | 'member',
    })
  }
  return result
}

// 只给本机 CLI 用：按用户 id 直接拉人需要知道 id，HTTP/MCP 上不提供用户目录，改用邀请码
export async function addMemberDirect(session: StorageSession, groupId: string, userId: string): Promise<Member> {
  const group = await selectOne(session, tables.groups, { id: groupId, deleted_at: null })
  if (!group) {
    throw missing('Group')
  }
  const user = await selectOne(session, tables.users, { id: userId })
  if (!user) {
    throw missing('User')
  }
  if (await membership(session, groupId, userId)) {
    throw conflict('User is already a member')
  }
  await session.insert(tables.members, { group_id: groupId, user_id: userId, role: 'member' })
  return { groupId, userId, name: user.name as string, role: 'member' }
}

const day = 24 * 60 * 60 * 1000
// 32 个字符，每位 5 比特，避开 0/O 和 1/I。
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export async function listInvites(session: StorageSession, principal: Principal, groupId: string) {
  await requireAdmin(session, groupId, principal.userId)
  await getGroup(session, principal, groupId)
  const rows = await session.select(tables.invites, {
    where: { group_id: groupId, used_at: null, expires_at: { gt: new Date().toISOString() } },
    orderBy: [{ column: 'created_at', descending: true }],
  })
  return rows.map(row => ({ id: row.id as string, createdAt: row.created_at as string, expiresAt: row.expires_at as string }))
}

export async function revokeInvite(session: StorageSession, principal: Principal, groupId: string, id: string) {
  await requireAdmin(session, groupId, principal.userId)
  await getGroup(session, principal, groupId)
  if (!await session.delete(tables.invites, { id, group_id: groupId, used_at: null })) throw missing('Invitation')
  return { id }
}

export async function createInvite(
  session: StorageSession, principal: Principal, groupId: string, expiresInDays: number,
): Promise<{ id: string; code: string; groupId: string; expiresAt: string }> {
  await requireAdmin(session, groupId, principal.userId)
  if (!await selectOne(session, tables.groups, { id: groupId, deleted_at: null })) {
    throw missing('Group')
  }
  if ((await listInvites(session, principal, groupId)).length >= 5) {
    throw new FolioError(409, 'invite_limit', 'At most five active invitations are allowed')
  }
  const id = uuid()
  const code = Array.from(randomBytes(16), byte => alphabet[byte & 31]).join('')
  const now = Date.now()
  const expiresAt = new Date(now + expiresInDays * day).toISOString()
  await session.insert(tables.invites, {
    id, group_id: groupId, digest: digestOf(code), created_by: principal.userId,
    created_at: new Date(now).toISOString(), expires_at: expiresAt, used_at: null, used_by: null,
  })
  return { id, code, groupId, expiresAt }
}

// 一次性：用过、过期、群组已解散都作废；查不到和用过返回同一个错误，不让人试探码是否存在过
async function checkGroupInvite(session: StorageSession, principal: Principal, code: string) {
  const invite = await selectOne(session, tables.invites, { digest: digestOf(code) })
  const group = invite && await selectOne(session, tables.groups, { id: invite.group_id as string, deleted_at: null })
  if (!invite || !group || invite.used_at !== null || Date.parse(invite.expires_at as string) <= Date.now()
      || (await membership(session, group.id as string, invite.created_by as string))?.role !== 'admin') {
    throw new FolioError(400, 'invalid_invite', 'Invite code is invalid, used or expired')
  }
  if (await membership(session, group.id as string, principal.userId)) {
    throw conflict('You are already a member of this group')
  }
  return { invite, group }
}

export async function previewGroupInvite(session: StorageSession, principal: Principal, code: string) {
  const { group } = await checkGroupInvite(session, principal, code)
  return { name: group.name as string }
}

export async function joinGroup(session: StorageSession, principal: Principal, code: string): Promise<Group> {
  const { invite, group } = await checkGroupInvite(session, principal, code)
  const claimed = await session.update(tables.invites, { id: invite.id as string, used_at: null },
    { used_at: new Date().toISOString(), used_by: principal.userId })
  if (!claimed) throw new FolioError(400, 'invalid_invite', 'Invite code is invalid, used or expired')
  await session.insert(tables.members, { group_id: group.id as string, user_id: principal.userId, role: 'member' })
  return { id: group.id as string, name: group.name as string, role: 'member', createdAt: group.created_at as string }
}

async function detachMember(session: StorageSession, groupId: string, userId: string) {
  // 再次加入时从仅余额开始，不继承上次分享个人历史的选择。
  const personal = await session.select(tables.accounts, { where: { owner_type: 'user', owner_id: userId } })
  if (personal.length) await session.delete(tables.grants, {
    group_id: groupId, account_id: { in: personal.map(account => account.id as string) },
  })
  await session.delete(tables.members, { group_id: groupId, user_id: userId })
}

// 管理员不能直接退出，必须先转让，否则群组会变成无主
export async function removeMember(
  session: StorageSession, principal: Principal, groupId: string, userId: string,
): Promise<void> {
  await requireAdmin(session, groupId, principal.userId)
  const member = await membership(session, groupId, userId)
  if (!member) {
    throw missing('Member')
  }
  if (member.role === 'admin') {
    throw conflict('Transfer admin before removing the administrator')
  }
  await detachMember(session, groupId, userId)
}

export async function leaveGroup(
  session: StorageSession, principal: Principal, groupId: string,
): Promise<void> {
  const member = await membership(session, groupId, principal.userId)
  if (!member) {
    throw missing('Group')
  }
  if (member.role === 'admin') {
    throw conflict('Transfer admin before leaving the group')
  }
  await detachMember(session, groupId, principal.userId)
}

export async function transferAdmin(
  session: StorageSession, principal: Principal, groupId: string, userId: string,
): Promise<Member> {
  await requireAdmin(session, groupId, principal.userId)
  const target = await membership(session, groupId, userId)
  const user = await selectOne(session, tables.users, { id: userId })
  if (!target || !user) {
    throw missing('Member')
  }
  await session.delete(tables.invites, { group_id: groupId, used_at: null })
  await session.update(tables.members, { group_id: groupId, user_id: principal.userId }, { role: 'member' })
  await session.update(tables.members, { group_id: groupId, user_id: userId }, { role: 'admin' })
  return { groupId, userId, name: user.name as string, role: 'admin' }
}

// 解散是软删除：群组与它的公共账户都不再可见，数据留作恢复与导出
export async function dissolveGroup(
  session: StorageSession, principal: Principal, groupId: string,
): Promise<void> {
  await requireAdmin(session, groupId, principal.userId)
  const stamp = new Date().toISOString()
  await session.delete(tables.invites, { group_id: groupId })
  await session.update(tables.groups, { id: groupId }, { deleted_at: stamp })
  const owned = await session.select(tables.accounts, { where: { owner_type: 'group', owner_id: groupId, deleted_at: null } })
  for (const account of owned) {
    await session.update(tables.accounts, { id: account.id as string }, { deleted_at: stamp, updated_at: stamp })
  }
  await session.delete(tables.grants, { group_id: groupId })
}

// 账户可见性按群组赋权：同一账户在不同群里可以有不同的能力
export async function putGrant(
  session: StorageSession, principal: Principal, accountId: string, groupId: string,
  capability: 'balance:read' | 'history:read' | 'write',
): Promise<{ id: string; accountId: string; groupId: string; capability: string }> {
  const { account } = await loadAccount(session, principal, accountId, 'manage')
  // 私人账户只能被看，不能被别人记账；write 只给群组拥有的公共账户
  if (capability === 'write' && account.ownerType === 'user') {
    throw conflict('Private accounts can only be shared with balance:read or history:read')
  }
  if (account.ownerType === 'group' && account.ownerId !== groupId) {
    throw conflict('A public account belongs to its own group only')
  }
  const group = await selectOne(session, tables.groups, { id: groupId, deleted_at: null })
  if (!group) {
    throw missing('Group')
  }
  // 只能共享进自己所在的群组，不能把账户塞给陌生群的成员
  if (!await membership(session, groupId, principal.userId)) {
    throw forbidden('You can only share accounts with groups you belong to')
  }
  const existing = await selectOne(session, tables.grants, { account_id: accountId, group_id: groupId })
  if (existing) {
    await session.update(tables.grants, { id: existing.id as string }, { capability })
    return { id: existing.id as string, accountId, groupId, capability }
  }
  const record = { id: uuid(), account_id: accountId, group_id: groupId, capability }
  await session.insert(tables.grants, record)
  return { id: record.id, accountId, groupId, capability }
}

export async function listGrants(
  session: StorageSession, principal: Principal, accountId: string,
): Promise<{ id: string; accountId: string; groupId: string; capability: string }[]> {
  await loadAccount(session, principal, accountId, 'manage')
  const rows = await session.select(tables.grants, { where: { account_id: accountId }, orderBy: [{ column: 'id' }] })
  return rows.map((row) => ({
    id: row.id as string, accountId: row.account_id as string, groupId: row.group_id as string, capability: row.capability as string,
  }))
}

export async function deleteGrant(
  session: StorageSession, principal: Principal, accountId: string, grantId: string,
): Promise<void> {
  await loadAccount(session, principal, accountId, 'manage')
  const removed = await session.delete(tables.grants, { id: grantId, account_id: accountId })
  if (!removed) {
    throw missing('Grant')
  }
}
