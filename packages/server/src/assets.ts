import type { Row, StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import { loadAccount } from './accounts.js'
import { conflict, missing } from './errors.js'
import { tables } from './schema.js'
import { paging, selectOne, uuid, type Paging } from './store.js'

export interface Asset {
  id: string
  accountId: string
  name: string
  code: string | null
  category: string | null
  currency: string
  createdAt: string
}

const toAsset = (row: Row): Asset => ({
  id: row.id as string,
  accountId: row.account_id as string,
  name: row.name as string,
  code: (row.code as string | null) ?? null,
  category: (row.category as string | null) ?? null,
  currency: row.currency as string,
  createdAt: row.created_at as string,
})

export async function listAssets(
  session: StorageSession, principal: Principal, accountId: string, query: Paging,
): Promise<Asset[]> {
  await loadAccount(session, principal, accountId, 'balance:read')
  const rows = await session.select(tables.assets, { where: { account_id: accountId, deleted_at: null }, ...paging(query) })
  return rows.map(toAsset)
}

export async function loadAsset(
  session: StorageSession, principal: Principal, accountId: string, assetId: string,
): Promise<Asset> {
  await loadAccount(session, principal, accountId, 'balance:read')
  const row = await selectOne(session, tables.assets, { id: assetId, account_id: accountId, deleted_at: null })
  if (!row) {
    throw missing('Asset')
  }
  return toAsset(row)
}

export async function createAsset(
  session: StorageSession, principal: Principal, accountId: string,
  input: { name: string; currency?: string; code?: string; category?: string },
): Promise<Asset> {
  const { account } = await loadAccount(session, principal, accountId, 'manage')
  const asset: Asset = {
    id: uuid(), accountId, name: input.name, code: input.code ?? null,
    category: input.category ?? null, currency: input.currency ?? account.currency,
    createdAt: new Date().toISOString(),
  }
  await session.insert(tables.assets, {
    id: asset.id, account_id: accountId, name: asset.name, code: asset.code,
    category: asset.category, currency: asset.currency, created_at: asset.createdAt, deleted_at: null,
  })
  return asset
}

export async function updateAsset(
  session: StorageSession, principal: Principal, accountId: string, assetId: string,
  changes: { name?: string; code?: string | null; category?: string | null },
): Promise<Asset> {
  const asset = await loadAsset(session, principal, accountId, assetId)
  await loadAccount(session, principal, accountId, 'manage')
  const row: Row = {}
  if (changes.name !== undefined) row.name = changes.name
  if (changes.code !== undefined) row.code = changes.code
  if (changes.category !== undefined) row.category = changes.category
  await session.update(tables.assets, { id: asset.id }, row)
  return { ...asset, ...row } as Asset
}

// 资金币种一旦有估值就锁定，否则历史金额与币种不再对得上
export async function deleteAsset(
  session: StorageSession, principal: Principal, accountId: string, assetId: string,
): Promise<void> {
  const asset = await loadAsset(session, principal, accountId, assetId)
  await loadAccount(session, principal, accountId, 'manage')
  const remaining = await session.select(tables.assets, { where: { account_id: accountId, deleted_at: null } })
  if (remaining.length <= 1) {
    throw conflict('An account must keep at least one asset')
  }
  await session.update(tables.assets, { id: asset.id }, { deleted_at: new Date().toISOString() })
}
