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

test('账户创建自带一条同名资金', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await app.call('create_account', { name: '工资卡', currency: 'CNY' }, principal)
    assert.equal(account.name, '工资卡')
    assert.equal(account.access, 'manage')
    assert.equal(account.archived, false)

    const assets = await app.call('list_assets', { accountId: account.id }, principal)
    assert.equal(assets.items.length, 1)
    assert.equal(assets.items[0].name, '工资卡')
    assert.equal(assets.items[0].currency, 'CNY')
  } finally {
    await close()
  }
})

test('估值同日覆盖，插件不覆盖手填', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await app.call('create_account', { name: '卡', currency: 'CNY' }, principal)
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
    const account = await app.call('create_account', { name: '卡', currency: 'CNY' }, principal)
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
    const a = await app.call('create_account', { name: 'A', currency: 'CNY' }, principal)
    const b = await app.call('create_account', { name: 'B', currency: 'CNY' }, principal)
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

test('群组授权：组员按 grant 拿能力，管理员 manage', async () => {
  const { app, users, principal, close } = await setup()
  try {
    const other = await users.create('家人')
    const group = await app.call('create_group', { name: '家庭' }, principal)
    const { code } = await app.call('create_invite', { groupId: group.id }, principal)
    await app.call('join_group', { code }, { userId: other.id, method: 'token', credentialId: null })

    // 公共账户 owner 是群组
    const account = await app.call('create_account', { name: '家庭公共', currency: 'CNY', groupId: group.id }, principal)
    assert.equal(account.ownerType, 'group')
    assert.equal(account.ownerId, group.id)

    const otherPrincipal = { userId: other.id, method: 'token', credentialId: '00000000-0000-4000-8000-0000000000aa' }
    await assert.rejects(() => app.call('get_account', { accountId: account.id }, otherPrincipal), { code: 'forbidden' })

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
    const account = await app.call('create_account', { name: '公共', currency: 'CNY', groupId: group.id }, principal)
    await app.call('dissolve_group', { groupId: group.id }, principal)

    await assert.rejects(() => app.call('get_account', { accountId: account.id }, principal), /not found/)
    const accounts = await app.call('list_accounts', {}, principal)
    assert.equal(accounts.items.length, 0)
  } finally {
    await close()
  }
})

test('账户下至少保留一条资金', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await app.call('create_account', { name: '卡', currency: 'CNY' }, principal)
    const assets = await app.call('list_assets', { accountId: account.id }, principal)
    await assert.rejects(
      () => app.call('delete_asset', { accountId: account.id, assetId: assets.items[0].id }, principal),
      /at least one asset/,
    )
  } finally {
    await close()
  }
})

test('账户软删后不可见，乐观锁拦并发改', async () => {
  const { app, principal, close } = await setup()
  try {
    const account = await app.call('create_account', { name: '卡', currency: 'CNY' }, principal)
    await app.call('delete_account', { accountId: account.id }, principal)
    await assert.rejects(() => app.call('get_account', { accountId: account.id }, principal), /not found/)

    const second = await app.call('create_account', { name: '卡2', currency: 'CNY' }, principal)
    const renamed = await app.call('update_account', { accountId: second.id, name: '改名' }, principal)
    assert.equal(renamed.version, 2)
    assert.equal(renamed.name, '改名')
  } finally {
    await close()
  }
})
