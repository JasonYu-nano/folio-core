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
    const account = extra.groupId
      ? (await call('get_overview', { groupId: extra.groupId }, principal)).accounts.find(a => a.ownerType === 'group')
      : await call('create_account', { name, ...extra }, principal)
    const assetId = (await call('create_asset', { accountId: account.id, name, currency, category: 'liquid' }, principal)).id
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

test('家庭成员默认互见资产和余额，个人总览只算自己的，公共账户可写', async () => {
  const ctx = await setup()
  try {
    const group = await ctx.family()
    await ctx.holding('我的卡', 'CNY', '100000')
    const theirs = await ctx.holding('配偶的卡', 'CNY', '300000', ctx.spouse)
    await ctx.call('put_grant', { accountId: theirs.accountId, groupId: group.id, capability: 'balance:read' }, ctx.spouse)
    await ctx.holding('家庭公共', 'CNY', '50000', ctx.me, '2026-11-01', { groupId: group.id })
    const automatic = await ctx.holding('配偶新卡', 'CNY', '7', ctx.spouse)

    const mine = await ctx.call('get_overview', {})
    assert.deepEqual(mine.totals.map((total) => total.amountMinor), ['100000'])

    const household = await ctx.call('get_overview', { groupId: group.id })
    assert.deepEqual(household.scope, { type: 'group', groupId: group.id })
    assert.deepEqual(household.accounts.map(a => a.name).sort(), ['公共账户', '我的卡', '配偶新卡', '配偶的卡', '默认账户'].sort())
    assert.equal(household.totals[0].amountMinor, '450007')
    assert.equal(household.accounts.find(a => a.id === automatic.accountId).access, 'balance:read')

    const spouseView = await ctx.call('get_overview', { groupId: group.id }, ctx.spouse)
    assert.equal(spouseView.totals[0].amountMinor, '450007')
    assert.equal(spouseView.accounts.find(a => a.name === '公共账户').access, 'write')
    assert.equal(spouseView.accounts.find(a => a.name === '我的卡').access, 'balance:read')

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
    const restricted = past.accounts.find(a => a.id === theirs.accountId).assets[0]
    assert.equal(restricted.status, 'restricted')
    assert.equal(restricted.amountMinor, null)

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
      await ctx.call('create_account', { name: '别人的' + index }, ctx.spouse)
    }
    for (let index = 0; index < 7; index++) {
      await ctx.call('create_account', { name: '我的' + index })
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
    const invite = await ctx.call('create_invite', { groupId: group.id, expiresInDays: 1 })
    assert.match(invite.code, /^[A-HJ-NP-Z2-9]{16}$/)
    assert.ok(Date.parse(invite.expiresAt) - Date.now() <= 86_400_000)

    const joined = await ctx.call('join_group', { code: invite.code }, ctx.spouse)
    assert.deepEqual([joined.id, joined.role], [group.id, 'member'])
    const third = { userId: (await ctx.service.users.create('third')).id, method: 'token', credentialId: null }
    await assert.rejects(() => ctx.call('join_group', { code: invite.code }, third), /invalid, used or expired/)
    await assert.rejects(() => ctx.call('create_invite', { groupId: group.id }, ctx.spouse), /does not grant/)
    await assert.rejects(() => ctx.call('join_group', { code: 'X'.repeat(16) }, third), /invalid, used or expired/)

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
    await ctx.call('create_asset', { category: 'investment', accountId: card.accountId, name: '贵州茅台', code: '600519', currency: 'CNY' })
    await ctx.call('create_asset', { category: 'investment', accountId: card.accountId, name: 'Apple Inc.', code: 'AAPL', currency: 'USD' })
    const theirs = await ctx.holding('配偶券商', 'CNY', null, ctx.spouse)
    await ctx.call('create_asset', { category: 'investment', accountId: theirs.accountId, name: '茅台（配偶）', code: '600519', currency: 'CNY' }, ctx.spouse)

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
    const testAccount = await ctx.call('create_account', { name: 'x' })
    for (const currency of ['ABC', 'BTC', 'cny']) {
      await assert.rejects(() => ctx.call('create_asset', { name: 'x', accountId: testAccount.id, category: 'fixed', currency }), /currency/)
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
    const account = await (await fetch(running.url + '/api/v1/accounts', { method: 'POST', headers, body: JSON.stringify({ name: '卡' }) })).json()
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

test('组邀请码预览不入组，单次领取后互见现有与新资产，私有历史仅本人可开放，退组即失效', async () => {
  const ctx = await setup()
  const { call, me, spouse, service } = ctx
  try {
    const personal = await ctx.holding('私有账户', 'CNY', '200', spouse)
    const { id: groupId } = await call('create_group', { name: '旅行' })
    const { code } = await call('create_invite', { groupId, expiresInDays: 1 })
    assert.match(code, /^[A-HJ-NP-Z2-9]{16}$/)
    assert.deepEqual(await call('preview_group_invite', { code }, spouse), { name: '旅行' })
    assert.equal((await call('list_groups', {}, spouse)).items.length, 0)
    await assert.rejects(call('get_account', { accountId: personal.accountId }), { code: 'forbidden' })
    await assert.rejects(call('join_group', { code }, me), { code: 'conflict' })
    await call('join_group', { code }, spouse)
    await assert.rejects(call('preview_group_invite', { code }, spouse), { code: 'invalid_invite' })
    assert.equal((await call('get_value', personal)).amountMinor, '200')
    assert.equal((await call('search_assets', { q: '私有账户' })).items.length, 1)
    await assert.rejects(call('list_valuations', personal), { code: 'forbidden' })
    const optIn = { accountId: personal.accountId, groupId, capability: 'history:read' }
    await assert.rejects(call('put_grant', optIn), { code: 'forbidden' })
    await assert.rejects(call('put_grant', { ...optIn, capability: 'write' }, spouse), { code: 'conflict' })
    const grant = await call('put_grant', optIn, spouse)
    assert.equal((await call('list_valuations', personal)).items.length, 1)
    await assert.rejects(call('put_valuation', { ...personal, date: '2026-11-02', amountMinor: '9' }), { code: 'forbidden' })
    await call('delete_grant', { accountId: personal.accountId, grantId: grant.id }, spouse)
    await assert.rejects(call('list_valuations', personal), { code: 'forbidden' })
    assert.equal((await call('get_value', personal)).amountMinor, '200')
    await call('put_grant', optIn, spouse)
    const shared = await ctx.holding('公共资产', 'CNY', '300', spouse, '2026-11-01', { groupId })
    assert.equal((await call('list_valuations', shared, spouse)).items.length, 1)
    assert.equal((await call('get_overview', { groupId }, spouse)).totals[0].amountMinor, '500')
    await call('leave_group', { groupId }, spouse)
    await assert.rejects(call('get_value', personal), { code: 'forbidden' })
    await assert.rejects(call('get_value', shared, spouse), { code: 'forbidden' })
    const next = await call('create_invite', { groupId })
    await call('join_group', { code: next.code }, spouse)
    await assert.rejects(call('list_valuations', personal), { code: 'forbidden' })
    await call('dissolve_group', { groupId })
    await assert.rejects(call('get_value', personal), { code: 'forbidden' })
    assert.equal((await call('search_assets', { q: '私有账户' })).items.length, 0)
    const audit = await service.storage.transaction(s => s.select('core__audit'))
    assert.equal(JSON.stringify(audit).includes(code), false)
  } finally { await ctx.close() }
})

test('同一个组邀请码最多允许一个用户加入', async () => {
  const ctx = await setup()
  try {
    const { id: groupId } = await ctx.call('create_group', { name: '旅行' })
    const { code } = await ctx.call('create_invite', { groupId })
    const third = { ...ctx.me, userId: (await ctx.service.users.create('third')).id }
    const results = await Promise.allSettled([ctx.spouse, third].map(p => ctx.call('join_group', { code }, p)))
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'invalid_invite')
    assert.equal((await ctx.call('list_members', { groupId })).items.length, 2)
  } finally { await ctx.close() }
})

test('组间隔离：公共账户不能跨组共享，私有历史只向指定组开放，移除成员立即撤销访问', async () => {
  const ctx = await setup()
  const { call, spouse, service } = ctx
  try {
    const third = { ...spouse, userId: (await service.users.create('third')).id }
    const first = await ctx.family()
    const second = await call('create_group', { name: '第二组' })
    const { code } = await call('create_invite', { groupId: second.id })
    await call('join_group', { code }, third)
    const mine = await ctx.holding('个人', 'CNY', '100')
    const shared = await ctx.holding('公共资产', 'CNY', '200', ctx.me, '2026-01-01', { groupId: first.id })
    await call('put_grant', { groupId: first.id, accountId: mine.accountId, capability: 'history:read' })
    await assert.rejects(call('put_grant', { groupId: second.id, accountId: shared.accountId, capability: 'write' }),
      { code: 'conflict' })
    assert.equal((await call('list_valuations', mine, spouse)).items.length, 1)
    await assert.rejects(call('list_valuations', mine, third), { code: 'forbidden' })
    await assert.rejects(call('get_value', shared, third), { code: 'forbidden' })
    assert.equal((await call('get_overview', { groupId: second.id }, third)).totals[0].amountMinor, '100')
    await call('remove_member', { groupId: first.id, userId: spouse.userId })
    await assert.rejects(call('get_value', mine, spouse), { code: 'forbidden' })
    await assert.rejects(call('get_value', shared, spouse), { code: 'forbidden' })
    assert.equal((await call('get_value', mine, third)).amountMinor, '100')
  } finally { await ctx.close() }
})

test('five invitations per family, sanitized list, concurrent issuance, admin-only revocation and transfer', async () => {
  const ctx = await setup()
  try {
    const { id: groupId } = await ctx.family()
    const outcomes = await Promise.allSettled(Array.from({length: 6}, () => ctx.call('create_invite', { groupId })))
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 5)
    assert.equal(outcomes.find(r => r.status === 'rejected').reason.code, 'invite_limit')
    const { items } = await ctx.call('list_invites', { groupId })
    assert.equal(items.length, 5)
    assert.ok(items.every(i => !i.code && !i.digest && Date.parse(i.expiresAt) - Date.parse(i.createdAt) === 86400000))
    const first = outcomes.find(r => r.status === 'fulfilled').value
    const input = { groupId, inviteId: first.id }
    await assert.rejects(ctx.call('revoke_invite', input, ctx.spouse), /does not grant/)
    await ctx.call('revoke_invite', input)
    await assert.rejects(ctx.call('preview_group_invite', { code: first.code }), /invalid, used/)
    await ctx.call('transfer_admin', { groupId, userId: ctx.spouse.userId })
    assert.deepEqual((await ctx.call('list_invites', { groupId }, ctx.spouse)).items, [])
  } finally { await ctx.close() }
})

test('delete only after fresh matching Apple proof and unchanged group impact, retry revocation, preserve other users', async () => {
  const ctx = await setup()
  const { service, me, spouse } = ctx
  const { deletionPreview, deletionChallenge, deleteMe, revokePending } = await import('../dist/deletion.js')
  const { createSession, digestOf } = await import('../dist/session.js')
  const { randomUUID } = await import('node:crypto')
  const tx = work => service.storage.transaction(work)
  const userId = me.userId
  const login = { key: digestOf(JSON.stringify(['apple','mine'])), startedAt: new Date().toISOString() }
  let expected = ''
  let attempts = 0
  service.identity.provider = () => ({ provider: {
    verifyDeletion: async (token, nonce) => token === 'valid' && nonce === expected ? 'mine' : 'other',
    exchangeGrant: async () => assert.fail("already has a grant"),
    revokeGrant: async value => { assert.equal(value,'sealed'); if (++attempts === 1) throw new Error('offline') },
  } })
  try {
    const { id: groupId } = await ctx.family()
    await ctx.holding('personal', 'CNY', '123', me)
    await ctx.holding('shared', 'CNY', '456', me, '2026-11-01', {groupId})
    const other = await ctx.holding('other', 'CNY', '100', spouse)
    const auth = await tx(async db => {
      await db.insert('core__identities', {id: randomUUID(), user_id: userId, provider:'apple', subject:'mine', created_at: login.startedAt})
      await db.insert('core__apple_tokens', {id:userId, sealed:'sealed'})
      await db.migrate('sample',[{version:1,changes:[{kind:'createTable',table:{name:'sample__items',columns:[{name:'user_id',type:'text'}],primaryKey:['user_id']}}]}])
      for (const user of [userId, spouse.userId]) await db.insert('sample__items', {user_id:user})
      let s
      for (let i = 0; i < 11; i++) s = await createSession(db, userId, 'apple', 30, login)
      assert.equal((await db.select('core__sessions')).length,10)
      return {userId, method:'session', credentialId:s.id}
    })
    const challenge = async () => {
      const preview = await tx(db => deletionPreview(db, auth))
      const challenge = await deletionChallenge(service, auth, preview.revision)
      assert.equal(challenge.needsAuthorizationCode, false)
      expected = challenge.nonce
    }
    await assert.rejects(tx(db => deletionPreview(db, me)))
    await challenge()
    await assert.rejects(deleteMe(service, auth, 'other'))
    await assert.rejects(deleteMe(service, auth, 'valid'))
    await challenge()
    await ctx.call('leave_group',{groupId},spouse)
    await assert.rejects(deleteMe(service, auth, 'valid'), {code:'deletion_changed'})
    await challenge()
    await deleteMe(service, auth, 'valid', 'unused')
    assert.equal(attempts, 1)
    await assert.rejects(deleteMe(service, auth, 'valid'), {status:403})
    await new Promise(resolve => setImmediate(resolve))
    await tx(async db => {
      for (const name of ['groups','sessions','members','identities','apple_tokens','invites']) {
        assert.equal((await db.select('core__'+name)).length, 0, name)
      }
      assert.deepEqual(await db.select('sample__items'), [{user_id:spouse.userId}])
      assert.deepEqual((await db.select('core__assets')).map(a => a.id),[other.assetId])
      assert.equal((await db.select('core__deletions')).length,1)
      const [job] = await db.select('core__pending_revokes')
      assert.equal(job.attempts, 1)
      await db.update('core__pending_revokes',{id:job.id},{next_at:login.startedAt})
    })
    await revokePending(service)
    assert.equal(attempts,2)
    assert.equal((await tx(db => db.select('core__pending_revokes'))).length,0)
  } finally { await ctx.close() }
})

test('request counters are bounded, reject with retry-after and reset on expiry', async () => {
  const { Limits, clientAddress } = await import('../dist/limits.js')
  const response = { setHeader: (name, value) => { response[name] = value } }
  const limits = new Limits(1)
  limits.check(response,'a',1,60,100)
  assert.throws(() => limits.check(response,'a',1,60,1100),{status:429})
  assert.equal(response['retry-after'],59)
  assert.throws(() => limits.check(response,'b',1,60,1100),{status:429})
  limits.check(response,'b',1,60,60200)
  const req = {headers:{'x-folio-client-ip':'203.0.113.1'},socket:{remoteAddress:'127.0.0.1'}}
  assert.equal(clientAddress(req,true),'203.0.113.1')
  req.socket.remoteAddress = '192.0.2.1'
  assert.equal(clientAddress(req,true),'192.0.2.1')
})

test('普通成员注销保留公共账本，删除事务失败完整回滚', async () => {
  const ctx = await setup()
  const { eraseRecords } = await import('../dist/deletion.js')
  const tx = work => ctx.service.storage.transaction(work)
  try {
    const { id: groupId } = await ctx.family()
    const shared = await ctx.holding('shared', 'CNY', '900', ctx.me, '2026-11-01', { groupId })
    const personal = await ctx.holding('personal', 'CNY', '100', ctx.spouse)
    await assert.rejects(tx(async db => {
      await eraseRecords(db, ctx.me.userId, [groupId])
      throw new Error('injected failure')
    }), /injected failure/)
    const members = () => ctx.call('list_members', {groupId})
    assert.equal((await members()).items.length, 2)
    const assets = () => tx(async db => (await db.select('core__assets')).map(a=>a.id).sort())
    assert.deepEqual(await assets(), [shared.assetId,personal.assetId].sort())
    await tx(db => eraseRecords(db, ctx.spouse.userId, []))
    assert.deepEqual((await members()).items.map(m=>m.userId), [ctx.me.userId])
    assert.deepEqual(await assets(), [shared.assetId])
  } finally { await ctx.close() }
})

test('Apple deletion without a saved grant uses a fresh code only for the authenticated subject', async () => {
  const { deletionPreview, deletionChallenge, deleteMe } = await import('../dist/deletion.js')
  const { createSession, digestOf } = await import('../dist/session.js')
  const { randomUUID } = await import('node:crypto')
  for (const mode of ['success', 'unavailable', 'missing']) {
    const ctx = await setup()
    const { service, spouse: { userId } } = ctx
    const tx = work => service.storage.transaction(work)
    const received = []
    const revoked = []
    service.identity.provider = () => ({ provider: {
      verifyDeletion: async token => token,
      exchangeGrant: async (...args) => {
        received.push(args)
        if (mode === 'unavailable') throw Error()
        return 'sealed'
      },
      revokeGrant: async value => {
        await new Promise(resolve => setImmediate(resolve))
        revoked.push(value)
      },
    } })
    try {
      const auth = await tx(async db => {
        const startedAt = new Date().toISOString()
        const key = digestOf(JSON.stringify(['apple','mine']))
        await db.insert('core__identities', { id: randomUUID(), user_id: userId, provider: 'apple', subject: 'mine', created_at: startedAt })
        const session = await createSession(db, userId, 'apple', 30, { key, startedAt })
        return { userId, method:'session', credentialId:session.id }
      })
      const { revision } = await tx(db => deletionPreview(db, auth))
      await deletionChallenge(service, auth, revision)
      await assert.rejects(deleteMe(service, auth, 'other', 'code'), {status:403})
      assert.deepEqual(received, [])
      const challenge = await deletionChallenge(service, auth, revision)
      assert.equal(challenge.needsAuthorizationCode, true)
      await deleteMe(service, auth, 'mine', mode === 'missing' ? undefined : 'code')
      assert.deepEqual(received, mode === 'missing' ? [] : [['code','mine',challenge.nonce]])
      assert.deepEqual(revoked, mode === 'success' ? ['sealed'] : [])
      assert.equal((await service.users.list()).some(u => u.id === userId), false)
      assert.deepEqual(await tx(db => db.select('core__pending_revokes')), [])
    } finally { await ctx.close() }
  }
})
