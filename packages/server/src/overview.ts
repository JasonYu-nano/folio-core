import type { Row, StorageSession } from '@folio-ledger/plugin-sdk'
import { minorUnits } from '@folio-ledger/spec'
import type { Access, Principal } from '@folio-ledger/spec'
import { visibleAccounts, type VisibleAccount } from './accounts.js'
import { missing } from './errors.js'
import { tables } from './schema.js'
import { selectOne } from './store.js'
import { valueAt } from './valuations.js'

interface OverviewInput {
  groupId?: string
  through?: string
  includeArchived?: boolean
}

// 按范围取数，不按「看得到」取数：配偶共享到家庭群的私人账户你看得到，但它不是你的钱
async function inScope(session: StorageSession, principal: Principal, groupId: string | undefined): Promise<VisibleAccount[]> {
  const visible = await visibleAccounts(session, principal)
  if (!groupId) {
    return visible.filter(({ account }) => account.ownerType === 'user' && account.ownerId === principal.userId)
  }
  const member = await selectOne(session, tables.members, { group_id: groupId, user_id: principal.userId })
  const group = member && await selectOne(session, tables.groups, { id: groupId, deleted_at: null })
  if (!group) {
    throw missing('Group')
  }
  return visible.filter(({ account, sharedWith }) =>
    (account.ownerType === 'group' && account.ownerId === groupId) || sharedWith.includes(groupId))
}

export async function getOverview(session: StorageSession, principal: Principal, input: OverviewInput) {
  const accounts = (await inScope(session, principal, input.groupId))
    .filter(({ account }) => input.includeArchived || account.archived !== 1)
  const ids = accounts.map(({ account }) => account.id)
  const assets = ids.length
    ? await session.select(tables.assets, { where: { account_id: { in: ids }, deleted_at: null }, orderBy: [{ column: 'created_at' }, { column: 'id' }] })
    : []
  const byAccount = new Map<string, Row[]>()
  for (const asset of assets) {
    const list = byAccount.get(asset.account_id as string) ?? []
    list.push(asset)
    byAccount.set(asset.account_id as string, list)
  }

  // BigInt 求和：单笔已到 19 位，多笔相加会超出 Number 的安全整数
  const totals = new Map<string, { amount: bigint; assets: number }>()
  let unvalued = 0
  let restricted = 0
  const result = []
  for (const { account, access } of accounts) {
    const items = []
    for (const asset of byAccount.get(account.id) ?? []) {
      const value = await valueAt(session, asset.id as string, input.through, access as Access)
      const currency = asset.currency as string
      if (value.status === 'valued') {
        const total = totals.get(currency) ?? { amount: 0n, assets: 0 }
        total.amount += BigInt(value.amountMinor)
        total.assets += 1
        totals.set(currency, total)
      } else if (value.status === 'unvalued') {
        unvalued += 1
      } else {
        restricted += 1
      }
      items.push({
        id: asset.id as string, name: asset.name as string, code: (asset.code as string | null) ?? null,
        category: (asset.category as string | null) ?? null, currency, status: value.status,
        amountMinor: value.status === 'valued' ? value.amountMinor : null,
        date: value.status === 'valued' ? value.date : null,
        source: value.status === 'valued' ? value.source : null,
      })
    }
    result.push({
      id: account.id, name: account.name, category: account.category, ownerType: account.ownerType,
      ownerId: account.ownerId, archived: account.archived === 1, access, assets: items,
    })
  }
  return {
    scope: input.groupId ? { type: 'group' as const, groupId: input.groupId } : { type: 'user' as const },
    through: input.through ?? null,
    totals: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, total]) => ({
      currency, minorUnits: minorUnits(currency), amountMinor: total.amount.toString(), assets: total.assets,
    })),
    accounts: result,
    unvalued,
    restricted,
  }
}

// 在看得到的账户里按名称或代码找资金；contains 只折叠 ASCII 大小写，中文按原样匹配
export async function searchAssets(session: StorageSession, principal: Principal, q: string, limit = 50) {
  const accounts = await visibleAccounts(session, principal)
  if (!accounts.length) {
    return []
  }
  const names = new Map(accounts.map(({ account }) => [account.id, account.name]))
  const rows = await session.select(tables.assets, {
    where: { account_id: { in: [...names.keys()] }, deleted_at: null },
    any: [{ name: { contains: q } }, { code: { contains: q } }],
    orderBy: [{ column: 'name' }, { column: 'id' }], limit,
  })
  return rows.map((row) => ({
    id: row.id as string, accountId: row.account_id as string, accountName: names.get(row.account_id as string)!,
    name: row.name as string, code: (row.code as string | null) ?? null, category: (row.category as string | null) ?? null,
    currency: row.currency as string, createdAt: row.created_at as string,
  }))
}
