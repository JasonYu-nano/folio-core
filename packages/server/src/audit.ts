import type { StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import { tables } from './schema.js'
import { uuid } from './store.js'

export interface AuditEntry {
  userId?: string | null
  method?: string | null
  credentialId?: string | null
  action: string
  target?: string | null
  outcome: 'ok' | 'denied' | 'failed'
  detail?: string | null
}

export const actor = (principal: Principal) => ({
  userId: principal.userId, method: principal.method, credentialId: principal.credentialId ?? null,
})

// 成功的写操作与业务写入同事务提交，审计记录不会和数据对不上
export async function audit(session: StorageSession, entry: AuditEntry): Promise<void> {
  await session.insert(tables.audit, {
    id: uuid(),
    occurred_at: new Date().toISOString(),
    user_id: entry.userId ?? null,
    method: entry.method ?? null,
    credential_id: entry.credentialId ?? null,
    action: entry.action,
    target: entry.target ?? null,
    outcome: entry.outcome,
    detail: entry.detail ? entry.detail.slice(0, 500) : null,
  })
}
