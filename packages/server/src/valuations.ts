import type { StorageSession } from '@folio-ledger/plugin-sdk'
import type { Access, Principal } from '@folio-ledger/spec'
import { hasAccess } from './access.js'
import { loadAccount } from './accounts.js'
import { loadAsset } from './assets.js'
import { conflict, forbidden, missing } from './errors.js'
import { tables } from './schema.js'
import { selectOne, uuid } from './store.js'

export interface Valuation {
  assetId: string
  date: string
  amountMinor: string
  source: 'manual' | 'plugin'
  recordedAt: string
  effectiveAt: string | null
}

export interface Value {
  assetId: string
  currency: string
  date: string
  amountMinor: string
  source: 'manual' | 'plugin'
}

export interface ValuationInput {
  accountId: string
  assetId: string
  date: string
  amountMinor: string
  source?: 'manual' | 'plugin'
  recordedAt?: string
  effectiveAt?: string | null
}

// 批量接口只带 assetId，账户从资金反查，避免调用方自己填错归属
export async function accountOfAsset(session: StorageSession, assetId: string): Promise<string> {
  const asset = await selectOne(session, tables.assets, { id: assetId, deleted_at: null })
  if (!asset) {
    throw missing('Asset')
  }
  return asset.account_id as string
}

// 同一资产同一天只保留一条：先按 (asset_id, date) 查，存在就覆盖
async function upsert(
  session: StorageSession, input: ValuationInput,
): Promise<Valuation> {
  const source = input.source ?? 'manual'
  const existing = await selectOne(session, tables.valuations, { asset_id: input.assetId, date: input.date })
  const recordedAt = input.recordedAt === undefined ? new Date().toISOString() : new Date(input.recordedAt).toISOString()
  let effectiveAt = (existing?.effective_at as string | null) ?? null
  if (input.effectiveAt !== undefined) {
    effectiveAt = input.effectiveAt === null ? null : new Date(input.effectiveAt).toISOString()
  }

  if (existing) {
    // 插件定时更新的价格不得覆盖人工录入
    if (existing.source === 'manual' && source === 'plugin') {
      throw conflict('A manual valuation already exists for this date')
    }
    await session.update(tables.valuations, { id: existing.id as string }, {
      amount_minor: input.amountMinor, source, recorded_at: recordedAt, effective_at: effectiveAt,
    })
    return { assetId: input.assetId, date: input.date, amountMinor: input.amountMinor, source, recordedAt, effectiveAt }
  }
  await session.insert(tables.valuations, {
    id: uuid(), asset_id: input.assetId, date: input.date,
    amount_minor: input.amountMinor, source, recorded_at: recordedAt, effective_at: effectiveAt,
  })
  return { assetId: input.assetId, date: input.date, amountMinor: input.amountMinor, source, recordedAt, effectiveAt }
}

export async function putValuation(
  session: StorageSession, principal: Principal, input: ValuationInput,
): Promise<Valuation> {
  await loadAsset(session, principal, input.accountId, input.assetId)
  await loadAccount(session, principal, input.accountId, 'write')
  return upsert(session, input)
}

// 转账要同时改两个资金，必须落在同一个事务里，否则总资产会出现瞬时偏差
export async function writeValuations(
  session: StorageSession, principal: Principal, inputs: (Omit<ValuationInput, 'accountId'> & { accountId?: string })[],
): Promise<Valuation[]> {
  const seen = new Set<string>()
  const resolved: ValuationInput[] = []
  for (const item of inputs) {
    const key = item.assetId + '@' + item.date
    if (seen.has(key)) {
      throw conflict('The batch contains two valuations for the same asset and date')
    }
    seen.add(key)
    const accountId = item.accountId ?? await accountOfAsset(session, item.assetId)
    await loadAsset(session, principal, accountId, item.assetId)
    await loadAccount(session, principal, accountId, 'write')
    resolved.push({ ...item, accountId })
  }
  const results: Valuation[] = []
  for (const input of resolved) {
    results.push(await upsert(session, input))
  }
  return results
}

export async function listValuations(
  session: StorageSession, principal: Principal, accountId: string, assetId: string,
  query: { from?: string; through?: string; limit?: number; offset?: number },
): Promise<Valuation[]> {
  await loadAsset(session, principal, accountId, assetId)
  await loadAccount(session, principal, accountId, 'history:read')
  // 日期范围在库里过滤再分页：先取前 N 条再在内存里过滤，晚些的日期会被截掉
  const date = {
    ...(query.from !== undefined && { gte: query.from }),
    ...(query.through !== undefined && { lte: query.through }),
  }
  const rows = await session.select(tables.valuations, {
    where: { asset_id: assetId, ...(Object.keys(date).length && { date }) },
    orderBy: [{ column: 'date' }, { column: 'id' }],
    limit: query.limit ?? 100, offset: query.offset ?? 0,
  })
  return rows.map((row) => ({
    assetId: row.asset_id as string, date: row.date as string,
    amountMinor: row.amount_minor as string, source: row.source as 'manual' | 'plugin',
    recordedAt: row.recorded_at as string, effectiveAt: (row.effective_at as string | null) ?? null,
  }))
}

export type ValueAt =
  | { status: 'valued'; date: string; amountMinor: string; source: 'manual' | 'plugin' }
  | { status: 'unvalued' }
  | { status: 'restricted' }

// 两次估值之间金额保持不变，所以某天的值是不晚于那天的最近一条。
// 只有 balance:read 的人只能看到最新那条：允许任意 through 就等于能一天天拼出完整历史
export async function valueAt(session: StorageSession, assetId: string, through: string | undefined, access: Access): Promise<ValueAt> {
  const latest = await selectOne(session, tables.valuations, { asset_id: assetId }, [{ column: 'date', descending: true }])
  if (!latest) {
    return { status: 'unvalued' }
  }
  if (through === undefined || through >= (latest.date as string)) {
    return { status: 'valued', date: latest.date as string, amountMinor: latest.amount_minor as string, source: latest.source as 'manual' | 'plugin' }
  }
  if (!hasAccess(access, 'history:read')) {
    return { status: 'restricted' }
  }
  const row = await selectOne(session, tables.valuations, { asset_id: assetId, date: { lte: through } }, [{ column: 'date', descending: true }])
  return row
    ? { status: 'valued', date: row.date as string, amountMinor: row.amount_minor as string, source: row.source as 'manual' | 'plugin' }
    : { status: 'unvalued' }
}

export async function getValue(
  session: StorageSession, principal: Principal, accountId: string, assetId: string, through?: string,
): Promise<Value> {
  const asset = await loadAsset(session, principal, accountId, assetId)
  const { access } = await loadAccount(session, principal, accountId, 'balance:read')
  const value = await valueAt(session, assetId, through, access)
  if (value.status === 'restricted') {
    throw forbidden('Reading a value before the latest valuation requires history:read')
  }
  if (value.status === 'unvalued') {
    throw missing('Valuation')
  }
  return { assetId, currency: asset.currency, date: value.date, amountMinor: value.amountMinor, source: value.source }
}

export async function deleteValuation(
  session: StorageSession, principal: Principal, accountId: string, assetId: string, date: string,
): Promise<{ assetId: string; date: string }> {
  await loadAsset(session, principal, accountId, assetId)
  await loadAccount(session, principal, accountId, 'write')
  if (!await session.delete(tables.valuations, { asset_id: assetId, date })) {
    throw missing('Valuation')
  }
  return { assetId, date }
}
