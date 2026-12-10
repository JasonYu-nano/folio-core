import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createService, start } from '../dist/index.js'

const storagePlugin = (process.env.FOLIO_STORAGE_PLUGIN
  ?? fileURLToPath(new URL('../../../../official_plugins/folio-storage-sqlite', import.meta.url))).replaceAll('\\', '/')
const config = `host: 127.0.0.1
port: 0
owner: me
auth:
  tokensFile: ./data/tokens.json
storage:
  plugin: '${storagePlugin}'
  path: ./data/folio.db
`

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'folio-ov-'))
  const file = join(directory, 'folio.yaml')
  await writeFile(file, '﻿' + config, 'utf8')
  const service = await createService(file)
  const as = (user) => ({ userId: user.id, method: 'token', credentialId: null })
  const me = as((await service.users.list())[0])
  const spouse = as(await service.users.create('spouse'))
  const call = (operation, input, principal = me) => service.app.call(operation, input, principal)
  // 建账户并写一条估值，返回 { accountId, assetId }
  const holding = async (name, currency, amountMinor, principal = me, date = '2026-11-01', extra = {}) => {
    const account = await call('create_account', { name, currency, ...extra }, principal)
    const assetId = (await call('create_asset', { accountId: account.id, name, category: 'liquid' }, principal)).id
    if (amountMinor !== null) {
      await call('put_valuation', { accountId: account.id, assetId, date, amountMinor }, principal)
    }
    return { accountId: account.id, assetId }
  }
  const family = async () => {
    const group = await call('create_group', { name: '家庭' })
    const { code } = await call('create_invite', { groupId: group.id })
    await call('join_group', { code }, spouse)
    return group
  }
  const close = async () => {
    await service.storage.close()
    await rm(directory, { recursive: true, force: true })
  }
  return { service, file, me, spouse, call, holding, family, close }
}

test('总览：按币种分别合计，负债为负数，没估值的单独计数，归档默认不算', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.holding('工资卡', 'CNY', '1234567')
    await ctx.holding('信用卡', 'CNY', '-200000')
    await ctx.holding('美元户', 'USD', '50000')
    await ctx.holding('日元户', 'JPY', '120000')
    await ctx.holding('还没记', 'HKD', null)
    const archived = await ctx.holding('旧卡', 'CNY', '999')
    await ctx.call('archive_account', { accountId: archived.accountId })
    // 同一账户里加一只股票
    const stock = await ctx.call('create_asset', { category: 'investment', accountId: card.accountId, name: '贵州茅台', code: '600519', currency: 'CNY' })
    await ctx.call('put_valuation', { accountId: card.accountId, assetId: stock.id, date: '2026-11-20', amountMinor: '9007199254740993' })

    const overview = await ctx.call('get_overview', {})
    assert.deepEqual(overview.scope, { type: 'user' })
    assert.deepEqual(overview.totals, [
      { currency: 'CNY', minorUnits: 2, amountMinor: '9007199255775560', assets: 3 },
      { currency: 'JPY', minorUnits: 0, amountMinor: '120000', assets: 1 },
      { currency: 'USD', minorUnits: 2, amountMinor: '50000', assets: 1 },
    ])
    assert.equal(overview.unvalued, 1)
    assert.equal(overview.restricted, 0)
    assert.equal(overview.accounts.length, 5)
    const cardLine = overview.accounts.find((account) => account.id === card.accountId)
    assert.deepEqual(cardLine.assets.map((asset) => [asset.name, asset.code, asset.date]), [['工资卡', null, '2026-11-01'], ['贵州茅台', '600519', '2026-11-20']])
    assert.equal(overview.accounts.find((account) => account.name === '还没记').assets[0].status, 'unvalued')

    const withArchived = await ctx.call('get_overview', { includeArchived: true })
    assert.equal(withArchived.totals[0].amountMinor, '9007199255776559')
    assert.ok(withArchived.accounts.some((account) => account.archived))

    // 历史日期：那天之前还没有股票估值
    const past = await ctx.call('get_overview', { through: '2026-11-10' })
    assert.equal(past.totals.find((total) => total.currency === 'CNY').amountMinor, '1034567')
    assert.equal(past.unvalued, 2)
  } finally {
    await ctx.close()
  }
})

test('总览范围：个人只算自己的；群组算公共账户和共享进来的；配偶共享来的不算进我的', async () => {
  const ctx = await setup()
  try {
    const group = await ctx.family()
    await ctx.holding('我的卡', 'CNY', '100000')
    const theirs = await ctx.holding('配偶的卡', 'CNY', '300000', ctx.spouse)
    await ctx.call('put_grant', { accountId: theirs.accountId, groupId: group.id, capability: 'balance:read' }, ctx.spouse)
    await ctx.holding('家庭公共', 'CNY', '50000', ctx.me, '2026-11-01', { groupId: group.id })
    const hidden = await ctx.holding('配偶未共享', 'CNY', '7', ctx.spouse)

    const mine = await ctx.call('get_overview', {})
    assert.deepEqual(mine.totals.map((total) => total.amountMinor), ['100000'])

    const household = await ctx.call('get_overview', { groupId: group.id })
    assert.deepEqual(household.scope, { type: 'group', groupId: group.id })
    assert.deepEqual(household.accounts.map((account) => account.name).sort(), ['家庭公共', '配偶的卡'])
    assert.equal(household.totals[0].amountMinor, '350000')
    assert.equal(household.accounts.some((account) => account.id === hidden.accountId), false)

    // 配偶是普通成员：公共账户没有授权给群组时看不到，所以合计里也没有
    const spouseView = await ctx.call('get_overview', { groupId: group.id }, ctx.spouse)
    assert.equal(spouseView.totals[0].amountMinor, '300000')

    const stranger = { userId: (await ctx.service.users.create('stranger')).id, method: 'token', credentialId: null }
    await assert.rejects(() => ctx.call('get_overview', { groupId: group.id }, stranger), /Group was not found/)
  } finally {
    await ctx.close()
  }
})

test('只有 balance:read：总览里过去的值标为 restricted，get_value 查过去被拒；history:read 才能看', async () => {
  const ctx = await setup()
  try {
    const group = await ctx.family()
    const theirs = await ctx.holding('配偶的卡', 'CNY', '100', ctx.spouse, '2026-10-01')
    await ctx.call('put_valuation', { ...theirs, date: '2026-11-01', amountMinor: '200' }, ctx.spouse)
    await ctx.call('put_grant', { accountId: theirs.accountId, groupId: group.id, capability: 'balance:read' }, ctx.spouse)

    assert.equal((await ctx.call('get_value', theirs)).amountMinor, '200')
    assert.equal((await ctx.call('get_value', { ...theirs, through: '2026-12-31' })).amountMinor, '200')
    await assert.rejects(() => ctx.call('get_value', { ...theirs, through: '2026-10-15' }), /requires history:read/)
    const past = await ctx.call('get_overview', { groupId: group.id, through: '2026-10-15' })
    assert.equal(past.restricted, 1)
    assert.deepEqual(past.totals, [])
    assert.equal(past.accounts[0].assets[0].status, 'restricted')
    assert.equal(past.accounts[0].assets[0].amountMinor, null)

    await ctx.call('put_grant', { accountId: theirs.accountId, groupId: group.id, capability: 'history:read' }, ctx.spouse)
    assert.equal((await ctx.call('get_value', { ...theirs, through: '2026-10-15' })).amountMinor, '100')
    assert.equal((await ctx.call('get_overview', { groupId: group.id, through: '2026-10-15' })).totals[0].amountMinor, '100')
  } finally {
    await ctx.close()
  }
})

test('分页：账户列表与估值历史都先过滤再分页，不会缺页', async () => {
  const ctx = await setup()
  try {
    for (let index = 0; index < 30; index++) {
      await ctx.call('create_account', { name: '别人的' + index, currency: 'CNY' }, ctx.spouse)
    }
    for (let index = 0; index < 7; index++) {
      await ctx.call('create_account', { name: '我的' + index, currency: 'CNY' })
    }
    const first = await ctx.call('list_accounts', { limit: 5 })
    const second = await ctx.call('list_accounts', { limit: 5, offset: 5 })
    // 同一毫秒建出来的账户 created_at 相同，再按 id 排序，所以只断言页的大小与覆盖面，不假定插入顺序
    assert.equal(first.items.length, 5)
    assert.equal(second.items.length, 2)
    const seen = [...first.items, ...second.items].map((account) => account.name).sort()
    assert.deepEqual(seen, ['我的0', '我的1', '我的2', '我的3', '我的4', '我的5', '我的6'])

    const { accountId, assetId } = await ctx.holding('长历史', 'CNY', null)
    const items = []
    for (let index = 0; index < 150; index++) {
      const date = new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10)
      items.push({ assetId, date, amountMinor: String(index) })
    }
    await ctx.call('write_valuations', { items: items.slice(0, 100) })
    await ctx.call('write_valuations', { items: items.slice(100) })
    const late = await ctx.call('list_valuations', { accountId, assetId, from: '2026-05-01', through: '2026-05-10' })
    assert.deepEqual(late.items.map((item) => item.amountMinor), ['120', '121', '122', '123', '124', '125', '126', '127', '128', '129'])
    const paged = await ctx.call('list_valuations', { accountId, assetId, from: '2026-05-01', limit: 3, offset: 2 })
    assert.deepEqual(paged.items.map((item) => item.amountMinor), ['122', '123', '124'])
  } finally {
    await ctx.close()
  }
})

test('删估值：当前值回落到上一条；没有就 404；只读权限删不了', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.holding('卡', 'CNY', '100', ctx.me, '2026-11-01')
    await ctx.call('put_valuation', { ...card, date: '2026-11-02', amountMinor: '999' })
    assert.deepEqual(await ctx.call('delete_valuation', { ...card, date: '2026-11-02' }), { assetId: card.assetId, date: '2026-11-02' })
    assert.equal((await ctx.call('get_value', card)).amountMinor, '100')
    await assert.rejects(() => ctx.call('delete_valuation', { ...card, date: '2026-11-02' }), /Valuation was not found/)

    const group = await ctx.family()
    await ctx.call('put_grant', { accountId: card.accountId, groupId: group.id, capability: 'history:read' })
    await assert.rejects(() => ctx.call('delete_valuation', { ...card, date: '2026-11-01' }, ctx.spouse), /does not grant/)
  } finally {
    await ctx.close()
  }
})

test('撤销归档、恢复删除：只有所有者能恢复，群组解散后它的公共账户不能恢复', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.holding('卡', 'CNY', '100')
    assert.equal((await ctx.call('archive_account', { accountId: card.accountId })).archived, true)
    assert.equal((await ctx.call('unarchive_account', { accountId: card.accountId })).archived, false)

    await ctx.call('delete_account', { accountId: card.accountId })
    const deleted = await ctx.call('list_accounts', { deleted: true })
    assert.deepEqual(deleted.items.map((account) => [account.id, account.deleted]), [[card.accountId, true]])
    await assert.rejects(() => ctx.call('restore_account', { accountId: card.accountId }, ctx.spouse), /does not grant/)
    const restored = await ctx.call('restore_account', { accountId: card.accountId })
    assert.equal(restored.deleted, false)
    assert.equal((await ctx.call('get_value', card)).amountMinor, '100', 'history survives deletion')
    await assert.rejects(() => ctx.call('restore_account', { accountId: card.accountId }), /not deleted/)

    const group = await ctx.family()
    const shared = await ctx.holding('公共', 'CNY', '1', ctx.me, '2026-11-01', { groupId: group.id })
    await ctx.call('dissolve_group', { groupId: group.id })
    assert.equal((await ctx.call('list_accounts', { deleted: true })).items.length, 0)
    await assert.rejects(() => ctx.call('restore_account', { accountId: shared.accountId }), /dissolved/)
  } finally {
    await ctx.close()
  }
})

test('邀请码：管理员才能发，一次性，过期作废，码不进审计', async () => {
  const ctx = await setup()
  try {
    const group = await ctx.call('create_group', { name: '家庭' })
    const invite = await ctx.call('create_invite', { groupId: group.id, expiresInDays: 3 })
    assert.match(invite.code, /^fgi_[A-Za-z0-9_-]{24}$/)
    assert.ok(Date.parse(invite.expiresAt) - Date.now() <= 3 * 86_400_000)

    const joined = await ctx.call('join_group', { code: invite.code }, ctx.spouse)
    assert.deepEqual([joined.id, joined.role], [group.id, 'member'])
    const third = { userId: (await ctx.service.users.create('third')).id, method: 'token', credentialId: null }
    await assert.rejects(() => ctx.call('join_group', { code: invite.code }, third), /invalid, used or expired/)
    await assert.rejects(() => ctx.call('create_invite', { groupId: group.id }, ctx.spouse), /does not grant/)
    await assert.rejects(() => ctx.call('join_group', { code: 'fgi_' + 'x'.repeat(24) }, third), /invalid, used or expired/)

    const late = await ctx.call('create_invite', { groupId: group.id })
    await ctx.service.storage.transaction((session) => session.update('core__invites', { used_at: null }, {
      expires_at: new Date(Date.now() - 1000).toISOString(),
    }))
    await assert.rejects(() => ctx.call('join_group', { code: late.code }, third), /invalid, used or expired/)

    const again = await ctx.call('create_invite', { groupId: group.id })
    await assert.rejects(() => ctx.call('join_group', { code: again.code }, ctx.spouse), /already a member/)

    const audit = await ctx.service.storage.transaction((session) => session.select('core__audit'))
    assert.ok(audit.some((row) => row.action === 'join_group' && row.user_id === ctx.spouse.userId))
    const leaked = JSON.stringify(audit)
    assert.equal([invite.code, late.code, again.code].some((code) => leaked.includes(code)), false)
  } finally {
    await ctx.close()
  }
})

test('搜索资金：名称或代码，忽略 ASCII 大小写，只在看得到的账户里找', async () => {
  const ctx = await setup()
  try {
    const card = await ctx.holding('券商账户', 'CNY', null)
    await ctx.call('create_asset', { category: 'investment', accountId: card.accountId, name: '贵州茅台', code: '600519' })
    await ctx.call('create_asset', { category: 'investment', accountId: card.accountId, name: 'Apple Inc.', code: 'AAPL', currency: 'USD' })
    const theirs = await ctx.holding('配偶券商', 'CNY', null, ctx.spouse)
    await ctx.call('create_asset', { category: 'investment', accountId: theirs.accountId, name: '茅台（配偶）', code: '600519' }, ctx.spouse)

    assert.deepEqual((await ctx.call('search_assets', { q: '茅台' })).items.map((item) => [item.name, item.accountName]), [['贵州茅台', '券商账户']])
    assert.deepEqual((await ctx.call('search_assets', { q: 'aapl' })).items.map((item) => item.currency), ['USD'])
    assert.equal((await ctx.call('search_assets', { q: '6005' })).items.length, 1)
    assert.equal((await ctx.call('search_assets', { q: '%' })).items.length, 0)
  } finally {
    await ctx.close()
  }
})

test('币种只收 ISO 4217；授权只能给自己所在的群组；list_grants 可用', async () => {
  const ctx = await setup()
  try {
    for (const currency of ['ABC', 'BTC', 'cny']) {
      await assert.rejects(() => ctx.call('create_account', { name: 'x', currency }), /currency/)
    }
    const card = await ctx.holding('卡', 'TWD', '1')
    assert.equal((await ctx.call('get_overview', {})).totals[0].currency, 'TWD')

    const foreign = await ctx.call('create_group', { name: '别人的群' }, ctx.spouse)
    await assert.rejects(() => ctx.call('put_grant', { accountId: card.accountId, groupId: foreign.id, capability: 'balance:read' }),
      /groups you belong to/)
    const mine = await ctx.call('create_group', { name: '我的群' })
    const grant = await ctx.call('put_grant', { accountId: card.accountId, groupId: mine.id, capability: 'history:read' })
    assert.deepEqual((await ctx.call('list_grants', { accountId: card.accountId })).items, [grant])
  } finally {
    await ctx.close()
  }
})

test('HTTP：查询串里的布尔值与日期照常生效', async () => {
  const ctx = await setup()
  await ctx.close().catch(() => {})
  const directory = await mkdtemp(join(tmpdir(), 'folio-ov-http-'))
  const file = join(directory, 'folio.yaml')
  await writeFile(file, config, 'utf8')
  const running = await start(file)
  try {
    const owner = (await running.service.users.list())[0]
    const token = (await running.service.tokens.create({ userId: owner.id, name: 't', expiresAt: null })).token
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
    const account = await (await fetch(running.url + '/api/v1/accounts', { method: 'POST', headers, body: JSON.stringify({ name: '卡', currency: 'CNY' }) })).json()
    await fetch(running.url + '/api/v1/accounts/' + account.id + '/archive', { method: 'POST', headers })
    const get = async (query) => (await fetch(running.url + '/api/v1/overview' + query, { headers })).json()
    assert.equal((await get('')).accounts.length, 0)
    assert.equal((await get('?includeArchived=true')).accounts.length, 1)
    assert.equal((await get('?includeArchived=false&through=2026-01-01')).through, '2026-01-01')
    const bad = await fetch(running.url + '/api/v1/overview?includeArchived=yes', { headers })
    assert.equal(bad.status, 400)
  } finally {
    await running.close()
    await rm(directory, { recursive: true, force: true })
  }
})
