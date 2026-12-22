import type { HookEvent, Storage, StorageSession } from '@folio-ledger/plugin-sdk'
import type { z } from 'zod'
import { operations } from '@folio-ledger/spec'
import type { Operation, Principal } from '@folio-ledger/spec'
import {
  archiveAccount, createAccount, deleteAccount, listAccounts, loadAccount, restoreAccount, toAccountRecord, updateAccount,
} from './accounts.js'
import { createAsset, deleteAsset, listAssets, loadAsset, updateAsset } from './assets.js'
import {
  createGroup, createInvite, listInvites, revokeInvite, deleteGrant, dissolveGroup, getGroup, joinGroup, leaveGroup, listGrants,
  listGroups, listMembers, previewGroupInvite, putGrant, removeMember, transferAdmin,
} from './groups.js'
import { getOverview, searchAssets } from './overview.js'
import { deleteValuation, getValue, listValuations, putValuation, writeValuations } from './valuations.js'
import { mayWrite } from './mcp-permissions.js'
import { requireActiveSession } from './session.js'
import { actor, audit } from './audit.js'
import { FolioError, forbidden, invalid } from './errors.js'
import { tables } from './schema.js'
import { selectOne } from './store.js'

type Session = StorageSession
type Input = Record<string, any>

export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const checked = schema.safeParse(input)
  if (!checked.success) {
    // 入参错误是调用方的问题，返回 400 并带上首个字段路径，而不是 500
    const issue = checked.error.issues[0]
    throw invalid((issue?.path.join('.') || 'input') + ': ' + (issue?.message ?? 'invalid'))
  }
  return checked.data
}

const targetOf = (input: Input, result?: unknown): string | null =>
  input.inviteId ?? input.assetId ?? input.accountId ?? input.groupId ?? input.grantId
  ?? (result as { id?: string } | undefined)?.id ?? null

const accountActions: Partial<Record<Operation, 'created' | 'updated' | 'archived' | 'unarchived' | 'deleted' | 'restored'>> = {
  create_account: 'created', update_account: 'updated', archive_account: 'archived',
  unarchive_account: 'unarchived', delete_account: 'deleted', restore_account: 'restored',
}

// 钩子事件在事务里收集、提交后才派发，插件看到的永远是已经落盘的数据
async function eventsOf(session: Session, operation: Operation, input: Input, result: unknown, actorId: string): Promise<HookEvent[]> {
  const action = accountActions[operation]
  if (action) {
    return [{ name: 'account.changed', action, accountId: input.accountId ?? (result as { id: string }).id, actorId }]
  }
  if (operation === 'delete_valuation') {
    return [{ name: 'valuation.deleted', accountId: input.accountId, assetId: input.assetId, date: input.date, actorId }]
  }
  if (operation === 'put_valuation') {
    return [{ name: 'valuation.written', accountId: input.accountId, assetId: input.assetId, date: input.date, actorId }]
  }
  if (operation === 'write_valuations') {
    const events: HookEvent[] = []
    for (const item of input.items as { assetId: string; date: string; accountId?: string }[]) {
      const accountId = item.accountId ?? (await selectOne(session, tables.assets, { id: item.assetId }))!.account_id as string
      events.push({ name: 'valuation.written', accountId, assetId: item.assetId, date: item.date, actorId })
    }
    return events
  }
  return []
}

export type EventListener = (events: HookEvent[]) => Promise<void>

export function createApp(storage: Storage) {
  let listener: EventListener = async () => {}

  // 在调用方给定的事务里执行：功能插件经 tx.core 调内核操作时，内核写入与插件写入同一事务提交
  async function run(session: Session, operation: Operation, input: unknown, principal: Principal, events: HookEvent[]): Promise<unknown> {
    const definition = operations[operation]
    if (!definition) {
      throw new Error('Unknown operation ' + operation)
    }
    const parsed = parseInput(definition.input, input) as Input
    const writes = definition.method !== 'GET'
    if (writes && !mayWrite(principal, operation)) {
      throw forbidden(principal.readOnly ? 'This token is read-only' : 'This action is outside the granted permissions')
    }
    await requireActiveSession(session, principal)
    const value = await dispatch(session, operation, parsed, principal)
    if (writes) {
      await audit(session, {
        ...actor(principal), action: operation, target: targetOf(parsed, value), outcome: 'ok',
        detail: operation === 'write_valuations' ? parsed.items.length + ' valuations' : null,
      })
      events.push(...await eventsOf(session, operation, parsed, value, principal.userId))
    }
    return definition.output.parse(value)
  }

  return {
    run,
    // 所有操作走同一入口：校验入参 → 开事务 → 分发 → 审计 → 校验出参 → 提交后派发钩子
    async call(operation: Operation, input: unknown, principal: Principal): Promise<unknown> {
      const events: HookEvent[] = []
      try {
        const result = await storage.transaction((session) => run(session, operation, input, principal, events))
        await listener(events)
        return result
      } catch (error) {
        // 越权尝试单独记一笔：业务事务已回滚，必须另开事务
        if (error instanceof FolioError && error.status === 403) {
          await storage.transaction((session) => audit(session, {
            ...actor(principal), action: operation, target: targetOf((input ?? {}) as Input), outcome: 'denied',
          })).catch(() => {})
        }
        throw error
      }
    },
    onEvents(next: EventListener): void {
      listener = next
    },
    emit(events: HookEvent[]): Promise<void> {
      return listener(events)
    },
  }
}

export type App = ReturnType<typeof createApp>

async function dispatch(session: Session, operation: Operation, input: Input, principal: Principal): Promise<unknown> {
  switch (operation) {
    case 'get_overview':
      return getOverview(session, principal, input)
    case 'search_assets':
      return { items: await searchAssets(session, principal, input.q, input.limit) }

    case 'list_accounts':
      return { items: (await listAccounts(session, principal, input)).map(toAccountRecord) }
    case 'create_account':
      return toAccountRecord(await createAccount(session, principal, input as never))
    case 'get_account': {
      const { account, access } = await loadAccount(session, principal, input.accountId, 'balance:read')
      return toAccountRecord({ ...account, access })
    }
    case 'update_account':
      return toAccountRecord(await updateAccount(session, principal, input.accountId, input as never))
    case 'archive_account':
      return toAccountRecord(await archiveAccount(session, principal, input.accountId, true))
    case 'unarchive_account':
      return toAccountRecord(await archiveAccount(session, principal, input.accountId, false))
    case 'delete_account':
      await deleteAccount(session, principal, input.accountId)
      return { id: input.accountId }
    case 'restore_account':
      return toAccountRecord(await restoreAccount(session, principal, input.accountId))

    case 'list_assets':
      return { items: await listAssets(session, principal, input.accountId, input) }
    case 'create_asset':
      return createAsset(session, principal, input.accountId, input as never)
    case 'get_asset':
      return loadAsset(session, principal, input.accountId, input.assetId)
    case 'update_asset':
      return updateAsset(session, principal, input.accountId, input.assetId, input as never)
    case 'delete_asset':
      await deleteAsset(session, principal, input.accountId, input.assetId)
      return { id: input.assetId }

    case 'get_value':
      return getValue(session, principal, input.accountId, input.assetId, input.through)
    case 'list_valuations':
      return { items: await listValuations(session, principal, input.accountId, input.assetId, input) }
    case 'put_valuation':
      return putValuation(session, principal, {
        accountId: input.accountId, assetId: input.assetId, date: input.date,
        amountMinor: input.amountMinor, source: input.source, recordedAt: input.recordedAt, effectiveAt: input.effectiveAt,
      })
    case 'write_valuations':
      return { items: await writeValuations(session, principal, input.items) }
    case 'delete_valuation':
      return deleteValuation(session, principal, input.accountId, input.assetId, input.date)

    case 'list_groups':
      return { items: await listGroups(session, principal, input) }
    case 'create_group':
      return createGroup(session, principal, input.name)
    case 'get_group':
      return getGroup(session, principal, input.groupId)
    case 'list_members':
      return { items: await listMembers(session, principal, input.groupId) }
    case 'list_invites':
      return { items: await listInvites(session, principal, input.groupId) }
    case 'revoke_invite':
      return revokeInvite(session, principal, input.groupId, input.inviteId)
    case 'create_invite':
      return createInvite(session, principal, input.groupId, input.expiresInDays)
    case 'join_group':
      return joinGroup(session, principal, input.code)
    case 'preview_group_invite':
      return previewGroupInvite(session, principal, input.code)
    case 'remove_member':
      await removeMember(session, principal, input.groupId, input.userId)
      return { id: input.userId }
    case 'leave_group':
      await leaveGroup(session, principal, input.groupId)
      return {}
    case 'transfer_admin':
      return transferAdmin(session, principal, input.groupId, input.userId)
    case 'dissolve_group':
      await dissolveGroup(session, principal, input.groupId)
      return { id: input.groupId }

    case 'list_grants':
      return { items: await listGrants(session, principal, input.accountId) }
    case 'put_grant':
      return putGrant(session, principal, input.accountId, input.groupId, input.capability)
    case 'delete_grant':
      await deleteGrant(session, principal, input.accountId, input.grantId)
      return { id: input.grantId }

    default:
      throw new Error('Operation not implemented: ' + String(operation))
  }
}
