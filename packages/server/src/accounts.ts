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
  category: string | null
  currency: string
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
  category: (row.category as string | null) ?? null,
  currency: row.currency as string,
  archived: row.archived as number,
  version: row.version as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
  deletedAt: (row.deleted_at as string | null) ?? null,
})

// 所在群组与其中的管理员身份；授权按群组计，所以先展开成组列表再取并集
async function membershipsOf(session: StorageSession, userId: string) {
  const rows = await session.select(tables.members, { where: { user_id: userId } })
  return {
    groups: rows.map((row) => row.group_id as string),
    admin: new Set(rows.filter((row) => row.role === 'admin').map((row) => row.group_id as string)),
  }
}

// 单个账户与可见账户列表必须用同一条规则判权限，否则会出现「列表里看得到、点进去 403」
export async function accessOf(
  session: StorageSession, principal: Principal, account: Account,
): Promise<Access | undefined> {
  if (account.ownerType === 'user' && account.ownerId === principal.userId) {
    return 'manage'
  }
  const { groups, admin } = await membershipsOf(session, principal.userId)
  // 公共账户只有管理员能 manage，普通成员仍需按授权
  if (account.ownerType === 'group' && admin.has(account.ownerId)) {
    return 'manage'
  }
  if (!groups.length) {
    return undefined
  }
  const grants = await session.select(tables.grants, { where: { account_id: account.id, group_id: { in: groups } } })
  return effectiveAccess(grants.map((row) => row.capability as Access))
}

export interface VisibleAccount {
  account: Account
  access: Access
  // 经哪些群组共享进来；总览按群组取范围时用
  sharedWith: string[]
}

// 调用者能看到的全部未删除账户：自己的、自己管理的群组的公共账户、共享进自己所在群组的账户
export async function visibleAccounts(session: StorageSession, principal: Principal): Promise<VisibleAccount[]> {
  const { groups, admin } = await membershipsOf(session, principal.userId)
  const grants = groups.length ? await session.select(tables.grants, { where: { group_id: { in: groups } } }) : []
  const grantedIds = [...new Set(grants.map((row) => row.account_id as string))]
  const alternatives: Where[] = [
    { owner_type: 'user', owner_id: principal.userId },
    ...(admin.size ? [{ owner_type: 'group', owner_id: { in: [...admin] } }] : []),
    ...(grantedIds.length ? [{ id: { in: grantedIds } }] : []),
  ]
  const rows = await session.select(tables.accounts, {
    where: { deleted_at: null }, any: alternatives, orderBy: [{ column: 'created_at' }, { column: 'id' }],
  })
  return rows.map((row) => {
    const account = toAccount(row)
    const own = (account.ownerType === 'user' && account.ownerId === principal.userId)
      || (account.ownerType === 'group' && admin.has(account.ownerId))
    const mine = grants.filter((grant) => grant.account_id === account.id)
    const access = own ? 'manage' : effectiveAccess(mine.map((grant) => grant.capability as Access))!
    return { account, access, sharedWith: mine.map((grant) => grant.group_id as string) }
  })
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

export async function createAccount(
  session: StorageSession, principal: Principal,
  input: { name: string; currency: string; category?: string; groupId?: string },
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
    ownerType = 'group'
    ownerId = input.groupId
  }
  const stamp = new Date().toISOString()
  const account: Account = {
    id: uuid(), ownerType, ownerId, name: input.name,
    category: input.category ?? null, currency: input.currency,
    archived: 0, version: 1, createdAt: stamp, updatedAt: stamp, deletedAt: null,
  }
  await session.insert(tables.accounts, {
    id: account.id, owner_type: ownerType, owner_id: ownerId, name: account.name,
    category: account.category, currency: account.currency, archived: 0, version: 1,
    created_at: stamp, updated_at: stamp, deleted_at: null,
  })
  // 每账户至少一条资金，让「这张卡有多少钱」只需要填一个数
  await session.insert(tables.assets, {
    id: uuid(), account_id: account.id, name: account.name, code: null,
    category: null, currency: account.currency, created_at: stamp, deleted_at: null,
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
    name: account.name, category: account.category, currency: account.currency,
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
  const liveAdmin = admin.size
    ? (await session.select(tables.groups, { where: { id: { in: [...admin] }, deleted_at: null } })).map((row) => row.id as string)
    : []
  const rows = await session.select(tables.accounts, {
    where: { deleted_at: { ne: null } },
    any: [
      { owner_type: 'user', owner_id: principal.userId },
      ...(liveAdmin.length ? [{ owner_type: 'group', owner_id: { in: liveAdmin } }] : []),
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
  const updatedAt = new Date().toISOString()
  await session.update(tables.accounts, { id: account.id }, { deleted_at: null, version: account.version + 1, updated_at: updatedAt })
  return { ...account, deletedAt: null, version: account.version + 1, updatedAt }
}

export async function updateAccount(
  session: StorageSession, principal: Principal, accountId: string,
  changes: { name?: string; category?: string | null },
): Promise<Account> {
  const { account } = await loadAccount(session, principal, accountId, 'manage')
  const changesRow: Row = {}
  if (changes.name !== undefined) changesRow.name = changes.name
  if (changes.category !== undefined) changesRow.category = changes.category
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
  await session.update(tables.accounts, { id: account.id }, {
    deleted_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  })
}

