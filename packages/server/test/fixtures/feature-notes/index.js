// 测试用功能插件：覆盖迁移、命名空间、经 tx.core 调内核、事务原子性、钩子、业务错误与违规行为
import { randomUUID } from 'node:crypto'

const uuid = { type: 'string', format: 'uuid' }

export default {
  register(ctx) {
    (globalThis.__folioRegisterOrder ??= []).push(ctx.manifest.id)
    ctx.migrations([{ version: 1, changes: [
      { kind: 'createTable', table: { name: 'notes__notes', primaryKey: ['id'], indexes: [{ columns: ['user_id'] }], columns: [
        { name: 'id', type: 'text' }, { name: 'user_id', type: 'text' }, { name: 'account_id', type: 'text' },
        { name: 'body', type: 'text' }, { name: 'created_at', type: 'text' },
      ] } },
      { kind: 'createTable', table: { name: 'notes__counters', primaryKey: ['account_id'], columns: [
        { name: 'account_id', type: 'text' }, { name: 'valuations', type: 'integer' },
      ] } },
      { kind: 'createTable', table: { name: 'notes__events', primaryKey: ['id'], columns: [
        { name: 'id', type: 'text' }, { name: 'action', type: 'text' }, { name: 'account_id', type: 'text' }, { name: 'actor_id', type: 'text' },
      ] } },
    ] }])

    ctx.operation({
      name: 'add_note', method: 'POST', path: '/notes',
      description: 'Attach a note to an account you can see.',
      inputSchema: { type: 'object', required: ['accountId', 'body'], additionalProperties: false,
        properties: { accountId: uuid, body: { type: 'string', minLength: 1, maxLength: 500 } } },
      outputSchema: { type: 'object', required: ['id', 'accountName'], additionalProperties: false,
        properties: { id: { type: 'string' }, accountName: { type: 'string' } } },
      handler: ({ principal, input, transaction }) => transaction(async ({ core, data }) => {
        // 经内核读账户：调用者看不到这个账户时这里就抛 403，插件不用自己判权限
        const account = await core.get_account({ accountId: input.accountId })
        const id = randomUUID()
        await data.insert('notes__notes', {
          id, user_id: principal.userId, account_id: input.accountId, body: input.body, created_at: new Date().toISOString(),
        })
        return { id, accountName: account.name }
      }),
    })

    ctx.operation({
      name: 'list_notes', method: 'GET', path: '/notes',
      description: 'List your own notes.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
      handler: ({ principal, input, transaction }) => transaction(async ({ data }) => ({
        items: (await data.select('notes__notes', { where: { user_id: principal.userId }, orderBy: [{ column: 'created_at' }], limit: input.limit ?? 50 }))
          .map((row) => ({ id: row.id, accountId: row.account_id, body: row.body })),
      })),
    })

    ctx.operation({
      name: 'value_with_note', method: 'POST', path: '/accounts/{accountId}/value',
      description: 'Record a valuation and a note in one transaction. A body of "fail" aborts after both writes.',
      inputSchema: { type: 'object', required: ['accountId', 'assetId', 'amountMinor', 'body'], additionalProperties: false,
        properties: { accountId: uuid, assetId: uuid, amountMinor: { type: 'string' }, body: { type: 'string' } } },
      handler: ({ principal, input, transaction }) => transaction(async ({ core, data }) => {
        await core.put_valuation({ accountId: input.accountId, assetId: input.assetId, date: '2026-11-27', amountMinor: input.amountMinor })
        await data.insert('notes__notes', {
          id: randomUUID(), user_id: principal.userId, account_id: input.accountId, body: input.body, created_at: new Date().toISOString(),
        })
        if (input.body === 'fail') {
          throw new Error('deliberate failure after both writes')
        }
        return { ok: true }
      }),
    })

    ctx.operation({
      name: 'counter', method: 'GET', path: '/counters/{accountId}',
      description: 'How many valuations have been written to an account while this plugin was enabled.',
      inputSchema: { type: 'object', required: ['accountId'], properties: { accountId: uuid } },
      handler: ({ input, transaction }) => transaction(async ({ data }) => {
        const [row] = await data.select('notes__counters', { where: { account_id: input.accountId } })
        const events = await data.select('notes__events', { where: { account_id: input.accountId } })
        return { valuations: row?.valuations ?? 0, accountEvents: events.map((event) => event.action) }
      }),
    })

    ctx.operation({
      name: 'peek_core', method: 'POST', path: '/peek',
      description: 'Tries to read kernel tables directly; the host must refuse.',
      handler: ({ transaction }) => transaction(({ data }) => data.select('core__sessions')),
    })

    ctx.operation({
      name: 'nest', method: 'POST', path: '/nest',
      description: 'Opens a transaction inside another; the host must refuse instead of deadlocking.',
      handler: ({ transaction }) => transaction(() => transaction(async () => ({}))),
    })

    ctx.operation({
      name: 'conflict', method: 'POST', path: '/conflict',
      description: 'Always fails with a business error.',
      handler: () => {
        throw Object.assign(new Error('That note already exists'), { status: 409, code: 'note_exists' })
      },
    })

    ctx.hook('valuation.written', async (event, { data }) => {
      if (ctx.config.failHook) {
        throw new Error('hook exploded')
      }
      const [row] = await data.select('notes__counters', { where: { account_id: event.accountId } })
      if (row) {
        await data.update('notes__counters', { account_id: event.accountId }, { valuations: row.valuations + 1 })
      } else {
        await data.insert('notes__counters', { account_id: event.accountId, valuations: 1 })
      }
    })

    ctx.hook('account.changed', async (event, { data }) => {
      await data.insert('notes__events', { id: randomUUID(), action: event.action, account_id: event.accountId, actor_id: event.actorId })
    })
  },
}
