import type { Row, StorageSession, Where } from '@folio-ledger/plugin-sdk'
import type { Access, Principal } from '@folio-ledger/spec'
import { effectiveAccess, hasAccess } from './access.js'
import { conflict, forbidden, missing } from './errors.js'
import { tables } from './schema.js'
import { selectOne, uuid, type Paging } from './store.js'

export interface Account {
  id: string
  ownerType: 'user' | 'group'
  ownerId: string
  name: string
  archived: number
  version: number
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

const toAccount = (row: Row): Account => ({
  id: row.id as string,
  ownerType: row.owner_type as 'user' | 'group',
  ownerId: row.owner_id as string,
  name: row.name as string,
  archived: row.archived as number,
  version: row.version as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
  deletedAt: (row.deleted_at as string | null) ?? null,
})

// 已解散的群组仍保留成员行，不能据此访问原成员的任何资产。
async function membershipsOf(session: StorageSession, userId: string) {
  const rows = await session.select(tables.members, { where: { user_id: userId } })
  const live = rows.length ? await session.select(tables.groups, {
    where: { id: { in: rows.map(row => row.group_id as string) }, deleted_at: null },
  }) : []
  const groups = live.map(row => row.id as string)
  const admin = new Set(rows.filter(row => row.role === 'admin' && groups.includes(row.group_id as string))
    .map(row => row.group_id as string))
  return { groups, admin }
}

export interface VisibleAccount {
  account: Account
  access: Access
  sharedWith: string[]
}

// 详情、搜索和总览共用同一套授权规则。按实时成员关系计算默认值，覆盖存量和新建账户。
async function accountPermissions(session: StorageSession, userId: string, only?: Account) {
  const { groups, admin } = await membershipsOf(session, userId)
  const groupsByOwner = new Map<string, string[]>()
  const overrides = new Map<string, Map<string, Access>>()
  const filter: Where = only ? { account_id: only.id } : {}
  if (groups.length) {
    const members = only?.ownerType === 'group' ? [] : await session.select(tables.members, {
      where: { group_id: { in: groups }, ...(only && { user_id: only.ownerId }) },
    })
    for (const row of members) {
      const owner = row.user_id as string
      const ids = groupsByOwner.get(owner) ?? []
      ids.push(row.group_id as string)
      groupsByOwner.set(owner, ids)
    }
    const grants = await session.select(tables.grants, { where: { group_id: { in: groups }, ...filter } })
    for (const row of grants) {
      const accountId = row.account_id as string
      const byGroup = overrides.get(accountId) ?? new Map<string, Access>()
      byGroup.set(row.group_id as string, row.capability as Access)
      overrides.set(accountId, byGroup)
    }
  }
  function resolve(account: Account): VisibleAccount | undefined {
    const { id, ownerType, ownerId } = account
    const own = ownerType === 'user' ? ownerId === userId : admin.has(ownerId)
    const grants = overrides.get(id)
    const rights: Access[] = []
    let sharedWith: string[]
    if (ownerType === 'user') {
      // 个人账户仅在双方仍同属一个组时可见，历史须由账户本人授权。
      sharedWith = groupsByOwner.get(ownerId) ?? []
      for (const group of sharedWith) {
        rights.push(grants?.get(group) === 'history:read' ? 'history:read' : 'balance:read')
      }
    } else {
      if (!groups.includes(ownerId)) return undefined
      sharedWith = [ownerId]
      rights.push(grants?.get(ownerId) ?? 'write')
    }
    const access = own ? 'manage' : effectiveAccess(rights)
    return access && { account, access, sharedWith }
  }

  const alternatives: Where[] = [{ owner_type: 'user', owner_id: { in: [...new Set([userId, ...groupsByOwner.keys()])] } }]
  if (groups.length) alternatives.push({ owner_type: 'group', owner_id: { in: groups } })
  return { resolve, alternatives }
}

export async function accessOf(
  session: StorageSession, principal: Principal, account: Account,
): Promise<Access | undefined> {
  if (account.ownerType === 'user' && account.ownerId === principal.userId) return 'manage'
  const permissions = await accountPermissions(session, principal.userId, account)
  return permissions.resolve(account)?.access
}

export async function visibleAccounts(session: StorageSession, principal: Principal): Promise<VisibleAccount[]> {
  const { resolve, alternatives } = await accountPermissions(session, principal.userId)
  const rows = await session.select(tables.accounts, {
    where: { deleted_at: null }, any: alternatives, orderBy: [{ column: 'created_at' }, { column: 'id' }],
  })
  return rows.map(row => resolve(toAccount(row))).filter(item => item !== undefined)
}

export async function loadAccount(
  session: StorageSession, principal: Principal, accountId: string, required: Access,
): Promise<{ account: Account; access: Access }> {
  const row = await selectOne(session, tables.accounts, { id: accountId, deleted_at: null })
  if (!row) {
    throw missing('Account')
  }
  const account = toAccount(row)
  const access = await accessOf(session, principal, account)
  if (!hasAccess(access, required)) {
    throw forbidden()
  }
  return { account, access: access! }
}

async function requirePublicAccountSlot(session: StorageSession, groupId: string) {
  if (await selectOne(session, tables.accounts, {
    owner_type: 'group', owner_id: groupId, deleted_at: null, archived: 0,
  })) throw conflict('This group already has a public account')
}

export async function createAccount(
  session: StorageSession, principal: Pick<Principal, 'userId'>,
  input: { name: string; groupId?: string; createdAt?: string },
): Promise<Account> {
  let ownerType: 'user' | 'group' = 'user'
  let ownerId = principal.userId
  if (input.groupId) {
    const member = await selectOne(session, tables.members, {
      group_id: input.groupId, user_id: principal.userId, role: 'admin',
    })
    if (!member) {
      throw forbidden()
    }
    const group = await selectOne(session, tables.groups, { id: input.groupId, deleted_at: null })
    if (!group) {
      throw missing('Group')
    }
    await requirePublicAccountSlot(session, input.groupId)
    ownerType = 'group'
    ownerId = input.groupId
  }
  const stamp = input.createdAt === undefined ? new Date().toISOString() : new Date(input.createdAt).toISOString()
  const account: Account = {
    id: uuid(), ownerType, ownerId, name: input.name,
    archived: 0, version: 1, createdAt: stamp, updatedAt: stamp, deletedAt: null,
  }
  await session.insert(tables.accounts, {
    id: account.id, owner_type: ownerType, owner_id: ownerId, name: account.name,
    archived: 0, version: 1,
    created_at: stamp, updated_at: stamp, deleted_at: null,
  })
  return account
}

export async function getAccount(
  session: StorageSession, principal: Principal, accountId: string,
): Promise<Account & { access: Access }> {
  const { account, access } = await loadAccount(session, principal, accountId, 'balance:read')
  return { ...account, access }
}

// 对外只暴露 json 形状，内部字段（deleted_at 等）不出网
export function toAccountRecord(account: Account & { access?: Access }) {
  return {
    id: account.id, ownerType: account.ownerType, ownerId: account.ownerId,
    name: account.name,
    archived: account.archived === 1, deleted: account.deletedAt !== null, version: account.version,
    createdAt: account.createdAt, updatedAt: account.updatedAt,
    access: account.access ?? ('manage' as Access),
  }
}

// 先确定可见集合再分页：在全表上分页再过滤会让页里混进别人的账户，结果缺页
export async function listAccounts(
  session: StorageSession, principal: Principal, query: Paging & { deleted?: boolean },
): Promise<(Account & { access: Access })[]> {
  const offset = query.offset ?? 0
  const limit = query.limit ?? 100
  const all = query.deleted
    ? (await restorableAccounts(session, principal)).map((account) => ({ ...account, access: 'manage' as Access }))
    : (await visibleAccounts(session, principal)).map(({ account, access }) => ({ ...account, access }))
  return all.slice(offset, offset + limit)
}

// 能恢复的已删账户：自己的私人账户，以及自己仍在管理、且群组未解散的公共账户
async function restorableAccounts(session: StorageSession, principal: Principal): Promise<Account[]> {
  const { admin } = await membershipsOf(session, principal.userId)
  const rows = await session.select(tables.accounts, {
    where: { deleted_at: { ne: null } },
    any: [
      { owner_type: 'user', owner_id: principal.userId },
      ...(admin.size ? [{ owner_type: 'group', owner_id: { in: [...admin] } }] : []),
    ],
    orderBy: [{ column: 'deleted_at', descending: true }, { column: 'id' }],
  })
  return rows.map(toAccount)
}

export async function restoreAccount(
  session: StorageSession, principal: Principal, accountId: string,
): Promise<Account> {
  const row = await selectOne(session, tables.accounts, { id: accountId })
  if (!row) {
    throw missing('Account')
  }
  const account = toAccount(row)
  if (account.deletedAt === null) {
    throw conflict('Account is not deleted')
  }
  if (account.ownerType === 'group') {
    const group = await selectOne(session, tables.groups, { id: account.ownerId })
    if (!group || group.deleted_at !== null) {
      throw conflict('The group that owned this account has been dissolved')
    }
  }
  if (!(await restorableAccounts(session, principal)).some((candidate) => candidate.id === account.id)) {
    throw forbidden()
  }
  if (account.ownerType === 'group' && !account.archived) await requirePublicAccountSlot(session, account.ownerId)
  const updatedAt = new Date().toISOString()
  await session.update(tables.accounts, { id: account.id }, { deleted_at: null, version: account.version + 1, updated_at: updatedAt })
  return { ...account, deletedAt: null, version: account.version + 1, updatedAt }
}

export async function updateAccount(
  session: StorageSession, principal: Principal, accountId: string,
  changes: { name?: string },
): Promise<Account> {
  const { account } = await loadAccount(session, principal, accountId, 'manage')
  const changesRow: Row = {}
  if (changes.name !== undefined) changesRow.name = changes.name
  const updatedAt = new Date().toISOString()
  await session.update(tables.accounts, { id: account.id, version: account.version }, {
    ...changesRow, version: account.version + 1, updated_at: updatedAt,
  })
  return { ...account, ...changesRow, version: account.version + 1, updatedAt } as Account
}

export async function archiveAccount(
  session: StorageSession, principal: Principal, accountId: string, archived: boolean,
): Promise<Account> {
  const { account } = await loadAccount(session, principal, accountId, 'manage')
  if (account.ownerType === 'group') {
    if (archived) throw conflict('The group public account cannot be archived')
    if (account.archived) await requirePublicAccountSlot(session, account.ownerId)
  }
  const updatedAt = new Date().toISOString()
  await session.update(tables.accounts, { id: account.id, version: account.version }, {
    archived: archived ? 1 : 0, version: account.version + 1, updated_at: updatedAt,
  })
  return { ...account, archived: archived ? 1 : 0, version: account.version + 1, updatedAt }
}

export async function deleteAccount(
  session: StorageSession, principal: Principal, accountId: string,
): Promise<void> {
  const { account } = await loadAccount(session, principal, accountId, 'manage')
  if (account.ownerType === 'group') throw conflict('The public account is deleted when its group is dissolved')
  await session.update(tables.accounts, { id: account.id }, {
    deleted_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  })
}

