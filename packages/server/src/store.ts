import { randomUUID } from 'node:crypto'
import type { Query, Row, StorageSession, Where } from '@folio-ledger/plugin-sdk'

// 存储端口只认标量，这里集中处理「行 → 领域记录」的映射，避免各服务各写一遍
export const now = () => new Date().toISOString()
export const uuid = () => randomUUID()

export function at<T extends Row>(rows: T[], position = 0): T | undefined {
  return rows[position]
}

export async function selectOne(
  session: StorageSession, table: string, where: Where, orderBy?: Query['orderBy'],
): Promise<Row | undefined> {
  return at(await session.select(table, { where, limit: 1, ...(orderBy && { orderBy }) }))
}

export interface Paging {
  limit?: number
  offset?: number
}

export function paging(query: Paging): Pick<Query, 'limit' | 'offset'> {
  return { limit: query.limit ?? 100, offset: query.offset ?? 0 }
}
