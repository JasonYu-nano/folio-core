import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createService } from '../dist/index.js'

// 存储插件是独立仓库，测试直接按相对位置引用它；可用 FOLIO_STORAGE_PLUGIN 覆盖
const storagePlugin = process.env.FOLIO_STORAGE_PLUGIN
  ?? fileURLToPath(new URL('../../../../official_plugins/folio-storage-sqlite', import.meta.url))

const config = `host: 127.0.0.1
port: 0
owner: tester
auth:
  tokensFile: ./data/tokens.json
storage:
  plugin: '${storagePlugin.replaceAll('\\', '/')}'
  path: ./data/folio.db
`

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'folio-'))
  const file = join(directory, 'folio.yaml')
  await writeFile(file, '﻿' + config, 'utf8')
  const service = await createService(file)
  const users = await service.users.list()
  const { token } = await service.tokens.create({ userId: users[0].id, name: 'test', expiresAt: null })
  const principal = await service.authenticator.authenticate({ authorization: 'Bearer ' + token })
  const close = async () => {
    await service.storage.close()
    await rm(directory, { recursive: true, force: true })
  }
  return { ...service, principal, close }
}

async function accountWithAsset(app, principal, input) {
  const account = await app.call('create_account', input, principal)
  await app.call('create_asset', { accountId: account.id, name: input.name, category: 'liquid', currency: 'CNY' }, principal)
  return account
}

test('账户创建不生成资产', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await app.call('create_account', { name: '工资卡' }, principal)
    assert.equal(account.name, '工资卡')
    assert.equal(account.access, 'manage')
    assert.equal(account.archived, false)

    const assets = await app.call('list_assets', { accountId: account.id }, principal)
    assert.deepEqual(assets.items, [])
    const overview = await app.call('get_overview', {}, principal)
    assert.equal(overview.accounts.length, 1)
    assert.deepEqual(overview.accounts[0].assets, [])
    assert.deepEqual(overview.totals, [])
  } finally {
    await close()
  }
})

test('资产类型必填且只能使用枚举，账户不保存分类', async () => {
  const { app, storage, principal, close } = await setup()
  try {
    for (const category of ['liquid', 'investment', 'fixed', 'liability']) {
      const account = await app.call('create_account', { name: category }, principal)
      assert.equal(Object.hasOwn(account, 'category'), false)
      assert.equal(Object.hasOwn(account, 'assetCategory'), false)
      const added = await app.call('create_asset', { accountId: account.id, name: '第二项', currency: 'JPY', category }, principal)
      assert.equal(added.category, category)
      const path = { accountId: account.id, assetId: added.id }

      for (const value of [null, '', '股票']) {
        await assert.rejects(() => app.call('update_asset', { ...path, category: value }, principal), { code: 'invalid_input' })
      }
      await assert.rejects(() => app.call('create_asset', { accountId: account.id, name: '缺失类型', currency: 'EUR' }, principal), { code: 'invalid_input' })
      await assert.rejects(() => app.call('create_asset', { accountId: account.id, name: '空类型', currency: 'USD', category: null }, principal), { code: 'invalid_input' })
      await assert.rejects(() => app.call('update_account', { accountId: account.id, category }, principal), { code: 'invalid_input' })
      await app.call('update_asset', { ...path, name: '更名' }, principal)
      assert.equal((await app.call('get_asset', path, principal)).category, category)
      await app.call('update_asset', { ...path, category: 'investment' }, principal)
      assert.equal((await app.call('get_asset', path, principal)).category, 'investment')
      const found = await app.call('search_assets', { q: '更名' }, principal)
      assert.ok(found.items.some((item) => item.id === added.id && item.category === 'investment'))
      await assert.rejects(() => storage.transaction((data) => data.update('core__assets', { id: added.id }, { category: null })), /NOT NULL/)
    }

    await assert.rejects(() => app.call('create_account', { name: '账户分类', assetCategory: 'liquid', category: 'liquid' }, principal), { code: 'invalid_input' })
    const overview = await app.call('get_overview', {}, principal)
    assert.ok(overview.accounts.every((account) => !Object.hasOwn(account, 'category')))
    assert.ok(overview.accounts.every((account) => account.assets.every((asset) => typeof asset.category === 'string')))
  } finally {
    await close()
  }
})

test('资产可更正币种并保留历史估值数值，省略币种时保留原币种', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await accountWithAsset(app, principal, { name: '存款' })
    const { items } = await app.call('list_assets', { accountId: account.id }, principal)
    const path = { accountId: account.id, assetId: items[0].id }

    const updated = await app.call('update_asset', { ...path, currency: 'USD' }, principal)
    assert.equal(updated.currency, 'USD')
    await assert.rejects(
      () => app.call('update_asset', { ...path, currency: 'ZZZ' }, principal),
      { code: 'invalid_input' },
    )
    await app.call('update_asset', { ...path, name: '美元存款' }, principal)
    assert.equal((await app.call('get_asset', path, principal)).currency, 'USD')

    const valuations = [
      { date: '2026-01-01', amountMinor: '100' },
      { date: '2026-02-01', amountMinor: '250' },
    ]
    for (const valuation of valuations) {
      await app.call('put_valuation', { ...path, ...valuation }, principal)
    }

    await app.call('update_asset', { ...path, currency: 'JPY' }, principal)
    for (const { date, amountMinor } of valuations) {
      const value = await app.call('get_value', { ...path, through: date }, principal)
      assert.equal(value.currency, 'JPY')
      assert.equal(value.amountMinor, amountMinor)
    }
  } finally {
    await close()
  }
})

test('估值同日覆盖，插件不覆盖手填', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await accountWithAsset(app, principal, { name: '卡' })
    const assets = await app.call('list_assets', { accountId: account.id }, principal)
    const assetId = assets.items[0].id
    const path = { accountId: account.id, assetId }

    await app.call('put_valuation', { ...path, date: '2026-01-01', amountMinor: '10000', source: 'manual' }, principal)
    const overwritten = await app.call('put_valuation', { ...path, date: '2026-01-01', amountMinor: '20000', source: 'manual' }, principal)
    assert.equal(overwritten.amountMinor, '20000')

    const history = await app.call('list_valuations', path, principal)
    assert.equal(history.items.length, 1)
    assert.equal(history.items[0].amountMinor, '20000')

    await assert.rejects(
      () => app.call('put_valuation', { ...path, date: '2026-01-01', amountMinor: '1', source: 'plugin' }, principal),
      /manual valuation already exists/,
    )
  } finally {
    await close()
  }
})

test('当前价值取最近一条，且不晚于 through', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await accountWithAsset(app, principal, { name: '卡' })
    const assetId = (await app.call('list_assets', { accountId: account.id }, principal)).items[0].id
    const path = { accountId: account.id, assetId }
    await app.call('write_valuations', { items: [
      { assetId, date: '2026-01-01', amountMinor: '100' },
      { assetId, date: '2026-03-01', amountMinor: '300' },
    ] }, principal)

    assert.equal((await app.call('get_value', path, principal)).amountMinor, '300')
    assert.equal((await app.call('get_value', { ...path, through: '2026-02-01' }, principal)).amountMinor, '100')
    assert.equal((await app.call('get_value', { ...path, through: '2026-01-01' }, principal)).amountMinor, '100')
    await assert.rejects(() => app.call('get_value', { ...path, through: '2025-12-31' }, principal), /not found/)
  } finally {
    await close()
  }
})

test('批量估值原子提交，重复资产日期被拒', async () => {
  const { app, principal, close } = await setup()
  try {
    const a = await accountWithAsset(app, principal, { name: 'A' })
    const b = await accountWithAsset(app, principal, { name: 'B' })
    const assetA = (await app.call('list_assets', { accountId: a.id }, principal)).items[0].id
    const assetB = (await app.call('list_assets', { accountId: b.id }, principal)).items[0].id

    await assert.rejects(() => app.call('write_valuations', { items: [
      { assetId: assetA, date: '2026-01-01', amountMinor: '1' },
      { assetId: assetA, date: '2026-01-01', amountMinor: '2' },
    ] }, principal), /same asset and date/)

    const written = await app.call('write_valuations', { items: [
      { assetId: assetA, date: '2026-01-01', amountMinor: '1' },
      { assetId: assetB, date: '2026-01-01', amountMinor: '2' },
    ] }, principal)
    assert.equal(written.items.length, 2)
  } finally {
    await close()
  }
})

test('群组授权：公共账户默认可写估值，显式授权可降级，管理员 manage', async () => {
  const { app, users, principal, close } = await setup()
  try {
    const other = await users.create('家人')
    const group = await app.call('create_group', { name: '家庭' }, principal)
    const { code } = await app.call('create_invite', { groupId: group.id }, principal)
    await app.call('join_group', { code }, { userId: other.id, method: 'token', credentialId: null })

    // 公共账户 owner 是群组
    const publicAccounts = (await app.call('get_overview', { groupId: group.id }, principal)).accounts
      .filter(account => account.ownerType === 'group')
    assert.equal(publicAccounts.length, 1)
    const [account] = publicAccounts
    await assert.rejects(app.call('create_account', { name: '重复', groupId: group.id }, principal), { code: 'conflict' })
    await assert.rejects(app.call('archive_account', { accountId: account.id }, principal), { code: 'conflict' })
    await assert.rejects(app.call('delete_account', { accountId: account.id }, principal), { code: 'conflict' })
    assert.equal(account.ownerType, 'group')
    assert.equal(account.ownerId, group.id)

    const otherPrincipal = { userId: other.id, method: 'token', credentialId: '00000000-0000-4000-8000-0000000000aa' }
    assert.equal((await app.call('get_account', { accountId: account.id }, otherPrincipal)).access, 'write')

    await app.call('put_grant', { accountId: account.id, groupId: group.id, capability: 'balance:read' }, principal)
    const seen = await app.call('get_account', { accountId: account.id }, otherPrincipal)
    assert.equal(seen.access, 'balance:read')

    await assert.rejects(
      () => app.call('put_valuation', { accountId: account.id, assetId: '00000000-0000-4000-8000-000000000000', date: '2026-01-01', amountMinor: '1' }, otherPrincipal),
      /not found|forbidden/,
    )
  } finally {
    await close()
  }
})

test('管理员不能直接退出或移除，须先转让', async () => {
  const { app, users, principal, close } = await setup()
  try {
    const other = await users.create('家人')
    const group = await app.call('create_group', { name: '家庭' }, principal)
    const { code } = await app.call('create_invite', { groupId: group.id }, principal)
    await app.call('join_group', { code }, { userId: other.id, method: 'token', credentialId: null })

    await assert.rejects(() => app.call('leave_group', { groupId: group.id }, principal), /Transfer admin/)
    await assert.rejects(
      () => app.call('remove_member', { groupId: group.id, userId: principal.userId }, principal),
      /Transfer admin/,
    )

    await app.call('transfer_admin', { groupId: group.id, userId: other.id }, principal)
    await app.call('leave_group', { groupId: group.id }, principal)
    const groups = await app.call('list_groups', {}, principal)
    assert.equal(groups.items.length, 0)
  } finally {
    await close()
  }
})

test('解散群组软删公共账户并清掉授权', async () => {
  const { app, principal, close } = await setup()
  try {
    const group = await app.call('create_group', { name: '家庭' }, principal)
    const account = (await app.call('get_overview', { groupId: group.id }, principal)).accounts.find(a => a.ownerType === 'group')
    await app.call('dissolve_group', { groupId: group.id }, principal)

    await assert.rejects(() => app.call('get_account', { accountId: account.id }, principal), /not found/)
    const accounts = await app.call('list_accounts', {}, principal)
    assert.equal(accounts.items.length, 0)
  } finally {
    await close()
  }
})

test('允许删除账户最后一项资产', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await accountWithAsset(app, principal, { name: '卡' })
    const assets = await app.call('list_assets', { accountId: account.id }, principal)
    await app.call('delete_asset', { accountId: account.id, assetId: assets.items[0].id }, principal)
    assert.deepEqual((await app.call('list_assets', { accountId: account.id }, principal)).items, [])
    assert.equal((await app.call('get_account', { accountId: account.id }, principal)).id, account.id)
  } finally {
    await close()
  }
})

test('账户软删后不可见，乐观锁拦并发改', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await accountWithAsset(app, principal, { name: '卡' })
    await app.call('delete_account', { accountId: account.id }, principal)
    await assert.rejects(() => app.call('get_account', { accountId: account.id }, principal), /not found/)

    const second = await accountWithAsset(app, principal, { name: '卡2' })
    const renamed = await app.call('update_account', { accountId: second.id, name: '改名' }, principal)
    assert.equal(renamed.version, 2)
    assert.equal(renamed.name, '改名')
  } finally {
    await close()
  }
})

test('导入可指定账户、资产、估值时间，单条与批量接口一致', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await app.call('create_account', {
      name: '历史账户', createdAt: '2020-01-01T08:00:00+08:00',
    }, principal)
    assert.equal(account.createdAt, '2020-01-01T00:00:00.000Z')
    const asset = await app.call('create_asset', {
      accountId: account.id, name: '历史资产', currency: 'USD', category: 'investment', createdAt: '2020-02-01T01:02:03Z',
    }, principal)
    assert.equal(asset.createdAt, '2020-02-01T01:02:03.000Z')
    const path = { accountId: account.id, assetId: asset.id }
    const first = await app.call('put_valuation', {
      ...path, date: '2020-02-02', amountMinor: '100',
      recordedAt: '2020-02-03T10:00:00+08:00', effectiveAt: '2020-02-02T00:00:00+08:00',
    }, principal)
    assert.equal(first.recordedAt, '2020-02-03T02:00:00.000Z')
    assert.equal(first.effectiveAt, '2020-02-01T16:00:00.000Z')
    assert.equal(first.date, '2020-02-02')
    const batch = await app.call('write_valuations', { items: [{
      assetId: asset.id, date: '2020-03-01', amountMinor: '250',
      recordedAt: '2020-03-04T12:13:14Z', effectiveAt: '2020-03-01T00:00:00+08:00',
    }] }, principal)
    const history = await app.call('list_valuations', path, principal)
    assert.deepEqual(history.items, [first, batch.items[0]])
    assert.equal((await app.call('get_value', { ...path, through: '2020-02-28' }, principal)).amountMinor, '100')
    const replaced = await app.call('put_valuation', {
      ...path, date: '2020-02-02', amountMinor: '110', recordedAt: '2020-02-05T00:00:00Z',
    }, principal)
    assert.equal(replaced.recordedAt, '2020-02-05T00:00:00.000Z')
    assert.equal(replaced.effectiveAt, first.effectiveAt)

    for (const createdAt of ['invalid', '2020-02-30T00:00:00Z', '2020-01-01T12:00:00']) {
      await assert.rejects(() => app.call('create_account', { name: '错误时间', createdAt }, principal), { code: 'invalid_input' })
      await assert.rejects(() => app.call('create_asset', { accountId: account.id, name: '错误时间', currency: 'USD', category: 'liquid', createdAt }, principal), { code: 'invalid_input' })
    }
    await assert.rejects(() => app.call('put_valuation', {
      ...path, date: '2020-04-01', amountMinor: '1', recordedAt: 'invalid',
    }, principal), { code: 'invalid_input' })
    await assert.rejects(() => app.call('write_valuations', { items: [{
      assetId: asset.id, date: '2020-04-01', amountMinor: '1', effectiveAt: 'invalid',
    }] }, principal), { code: 'invalid_input' })
  } finally {
    await close()
  }
})

test('账户无币种，创建资产必须显式提供有效币种，同一账户支持多币种', async () => {
  const { app, storage, principal, close } = await setup()
  try {
    const account = await app.call('create_account', { name: '跨币种' }, principal)
    assert.equal(Object.hasOwn(account, 'currency'), false)
    const [stored] = await storage.transaction(db => db.select('core__accounts', { where: { id: account.id } }))
    assert.equal(Object.hasOwn(stored, 'currency'), false)
    await assert.rejects(app.call('create_account', { name: 'x', currency: 'USD' }, principal), { code: 'invalid_input' })
    const input = { accountId: account.id, name: '资产', category: 'liquid' }
    for (const invalid of [{}, { currency: null }, { currency: '' }, { currency: 'zzz' }]) {
      await assert.rejects(app.call('create_asset', { ...input, ...invalid }, principal), { code: 'invalid_input' })
    }
    for (const currency of ['JPY', 'EUR']) {
      const asset = await app.call('create_asset', { ...input, currency }, principal)
      assert.equal(asset.currency, currency)
    }
  } finally { await close() }
})
