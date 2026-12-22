import { z } from 'zod'

export const specVersion = '2.0.0'
export const pluginApi = '1'
export const archiveFormat = 'folio-archive'
export const archiveVersion = 1

// 可授予的能力，数值即强度；write 隐含 history:read，history:read 隐含 balance:read
export const capabilities = ['balance:read', 'history:read', 'write'] as const
export type Capability = typeof capabilities[number]
export type Access = Capability | 'manage'
export const accessRank: Record<Access, number> = {
  'balance:read': 1, 'history:read': 2, write: 3, manage: 4,
}

export interface Principal {
  readonly userId: string
  // CLI/Agent 用 token，浏览器用 session，本机命令行是 cli；CSRF 检查与审计都按来源区分
  readonly method: 'token' | 'session' | 'cli'
  readonly credentialId: string | null
  // 只读 Token：只能调用 GET 操作，交给 Agent 时用它把改账的口子关上
  readonly readOnly?: boolean
  // Delegated MCP calls have a distinct grant in addition to the Apple session.
  readonly mcpGrantId?: string
}

export const pluginId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(40)
export const pluginManifest = z.strictObject({
  kind: z.enum(['storage', 'feature', 'identity']),
  id: pluginId,
  displayName: z.string().min(1).max(128),
  pluginApi: z.string().regex(/^[1-9][0-9]*$/),
  capabilities: z.array(z.enum(['storage', 'identity', 'http', 'mcp', 'hooks', 'migrations'])),
  dependsOn: z.array(pluginId).optional(),
  // 只供本地开发：内核仅在纯本机部署时加载它，否则拒绝启动
  devOnly: z.boolean().optional(),
})
export type PluginManifest = z.infer<typeof pluginManifest> & { version: string }

export const id = z.uuid()
export const maxAttachmentBytes = 8 * 1024 * 1024

// ISO 4217 清单取自运行时 ICU。写入时严格校验，读出时只看格式：
// 换了 Node 版本 ICU 若少了某个旧币种，已存的数据也不能因此读不出来
const isoCurrencies = new Set(Intl.supportedValuesOf('currency'))
export const currencyCode = z.string().regex(/^[A-Z]{3}$/)
export const currency = currencyCode.refine((value) => isoCurrencies.has(value), 'Must be an ISO 4217 currency code')
const minorUnitCache = new Map<string, number>()
// 最小货币单位的小数位：CNY 2、JPY 0、KWD 3。金额字段都以它为单位
export function minorUnits(code: string): number {
  let digits = minorUnitCache.get(code)
  if (digits === undefined) {
    try {
      digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2
    } catch {
      digits = 2
    }
    minorUnitCache.set(code, digits)
  }
  return digits
}

// 整数最小货币单位，用字符串承载，避免超过 2^53
export const minor = z.string().regex(/^(0|-?[1-9]\d{0,18})$/)
export const timestamp = z.iso.datetime({ offset: true })
export const date = z.iso.date()
// 查询串里布尔值只能是字符串；HTTP 与 MCP/JSON 两种来源都要接住
const flag = z.union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')])
const label = z.string().trim().min(1).max(128)
export const assetCategory = z.enum(['liquid', 'investment', 'fixed', 'liability'])
export type AssetCategory = z.infer<typeof assetCategory>
const code = z.string().trim().min(1).max(32)
const page = {
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
}
const account = { accountId: id }
const asset = { ...account, assetId: id }
const group = { groupId: id }
const resultId = z.strictObject({ id })
const list = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item) })
const empty = z.strictObject({})
const access = z.enum(['balance:read', 'history:read', 'write', 'manage'])
const source = z.enum(['manual', 'plugin'])

export const ownerType = z.enum(['user', 'group'])

export const accountRecord = z.strictObject({
  id, ownerType, ownerId: id, name: label,
  archived: z.boolean(), deleted: z.boolean(), version: z.number().int().min(1),
  createdAt: timestamp, updatedAt: timestamp,
  access,
})
export const assetRecord = z.strictObject({
  id, accountId: id, name: label, code: code.nullable(),
  category: assetCategory, currency: currencyCode, createdAt: timestamp,
})
export const valuationRecord = z.strictObject({
  assetId: id, date, amountMinor: minor,
  source, recordedAt: timestamp, effectiveAt: timestamp.nullable(),
})
export const valueRecord = z.strictObject({
  assetId: id, currency: currencyCode, date, amountMinor: minor, source,
})
export const userRecord = z.strictObject({ id, name: label, createdAt: timestamp })
export const groupRecord = z.strictObject({
  id, name: label, role: z.enum(['admin', 'member']), createdAt: timestamp,
})
export const memberRecord = z.strictObject({
  groupId: id, userId: id, name: label, role: z.enum(['admin', 'member']),
})
export const grantRecord = z.strictObject({
  id, accountId: id, groupId: id,
  capability: z.enum(['balance:read', 'history:read', 'write']),
})
// 邀请码只在创建时返回一次，库里只存摘要
export const inviteCode = z.string().regex(/^[A-HJ-NP-Z2-9]{16}$/)
export const inviteRecord = z.strictObject({ id, code: inviteCode, groupId: id, expiresAt: timestamp })

// 总览里的单条资金。valued：有不晚于 through 的估值；unvalued：没有；restricted：只有 balance:read 却要看过去的值
export const overviewAssetRecord = z.strictObject({
  id, name: label, code: code.nullable(), category: assetCategory, currency: currencyCode,
  status: z.enum(['valued', 'unvalued', 'restricted']),
  amountMinor: minor.nullable(), date: date.nullable(), source: source.nullable(),
})
export const overviewRecord = z.strictObject({
  scope: z.union([z.strictObject({ type: z.literal('user') }), z.strictObject({ type: z.literal('group'), groupId: id })]),
  through: date.nullable(),
  // 不同币种永远不相加；要换算成一个数用汇率插件
  totals: z.array(z.strictObject({
    currency: currencyCode, minorUnits: z.number().int().min(0), amountMinor: z.string().regex(/^-?\d+$/), assets: z.number().int(),
  })),
  accounts: z.array(z.strictObject({
    id, name: label, ownerType, ownerId: id, archived: z.boolean(), access,
    assets: z.array(overviewAssetRecord),
  })),
  unvalued: z.number().int().min(0),
  restricted: z.number().int().min(0),
})
export const assetMatchRecord = assetRecord.extend({ accountName: label })

function operation<I extends z.ZodObject, O extends z.ZodType>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  access: Access,
  input: I,
  output: O,
) {
  return { method, path, access, input, output }
}

const valuationIn = {
  assetId: id, date, amountMinor: minor, source: z.enum(['manual', 'plugin']).default('manual'),
  recordedAt: timestamp.optional(), effectiveAt: timestamp.nullable().optional(),
}

export const operations = {
  get_overview: operation('GET', '/overview', 'balance:read',
    z.strictObject({ groupId: id.optional(), through: date.optional(), includeArchived: flag.optional() }), overviewRecord),
  search_assets: operation('GET', '/assets', 'balance:read',
    z.strictObject({ q: z.string().trim().min(1).max(64), limit: page.limit }), list(assetMatchRecord)),

  list_accounts: operation('GET', '/accounts', 'balance:read',
    z.strictObject({ ...page, deleted: flag.optional() }), list(accountRecord)),
  create_account: operation('POST', '/accounts', 'manage',
    z.strictObject({ name: label, groupId: id.optional(), createdAt: timestamp.optional() }),
    accountRecord),
  get_account: operation('GET', '/accounts/{accountId}', 'balance:read', z.strictObject(account), accountRecord),
  update_account: operation('PATCH', '/accounts/{accountId}', 'manage',
    z.strictObject({ ...account, name: label.optional() }), accountRecord),
  archive_account: operation('POST', '/accounts/{accountId}/archive', 'manage', z.strictObject(account), accountRecord),
  unarchive_account: operation('POST', '/accounts/{accountId}/unarchive', 'manage', z.strictObject(account), accountRecord),
  delete_account: operation('DELETE', '/accounts/{accountId}', 'manage', z.strictObject(account), resultId),
  restore_account: operation('POST', '/accounts/{accountId}/restore', 'manage', z.strictObject(account), accountRecord),

  list_assets: operation('GET', '/accounts/{accountId}/assets', 'balance:read', z.strictObject({ ...account, ...page }), list(assetRecord)),
  create_asset: operation('POST', '/accounts/{accountId}/assets', 'write',
    z.strictObject({ ...account, name: label, currency, code: code.optional(), category: assetCategory, createdAt: timestamp.optional() }), assetRecord),
  get_asset: operation('GET', '/accounts/{accountId}/assets/{assetId}', 'balance:read', z.strictObject(asset), assetRecord),
  update_asset: operation('PATCH', '/accounts/{accountId}/assets/{assetId}', 'manage',
    z.strictObject({ ...asset, name: label.optional(), currency: currency.optional(), code: code.nullable().optional(), category: assetCategory.optional() }), assetRecord),
  delete_asset: operation('DELETE', '/accounts/{accountId}/assets/{assetId}', 'manage', z.strictObject(asset), resultId),

  get_value: operation('GET', '/accounts/{accountId}/assets/{assetId}/value', 'balance:read',
    z.strictObject({ ...asset, through: date.optional() }), valueRecord),
  list_valuations: operation('GET', '/accounts/{accountId}/assets/{assetId}/valuations', 'history:read',
    z.strictObject({ ...asset, from: date.optional(), through: date.optional(), ...page }), list(valuationRecord)),
  // 同资产同日只保留一条，重复写即覆盖；插件写不得覆盖 manual
  put_valuation: operation('PUT', '/accounts/{accountId}/assets/{assetId}/valuations/{date}', 'write',
    z.strictObject({ accountId: id, ...valuationIn }), valuationRecord),
  // 转账等需要同时改多个资金时用它，一个事务内提交
  write_valuations: operation('POST', '/valuations', 'write',
    z.strictObject({ items: z.array(z.strictObject(valuationIn)).min(1).max(100) }), list(valuationRecord)),
  delete_valuation: operation('DELETE', '/accounts/{accountId}/assets/{assetId}/valuations/{date}', 'write',
    z.strictObject({ ...asset, date }), z.strictObject({ assetId: id, date })),

  list_groups: operation('GET', '/groups', 'balance:read', z.strictObject(page), list(groupRecord)),
  create_group: operation('POST', '/groups', 'manage', z.strictObject({ name: label }), groupRecord),
  get_group: operation('GET', '/groups/{groupId}', 'balance:read', z.strictObject(group), groupRecord),
  list_members: operation('GET', '/groups/{groupId}/members', 'balance:read', z.strictObject(group), list(memberRecord)),
  // 不提供按用户 id 直接拉人：那需要一个用户目录，多用户部署下会泄露谁注册了。本机管理员可用 folio group add-member
  list_invites: operation('GET', '/groups/{groupId}/invites', 'manage', z.strictObject(group),
    list(z.strictObject({ id, createdAt: timestamp, expiresAt: timestamp }))),
  revoke_invite: operation('DELETE', '/groups/{groupId}/invites/{inviteId}', 'manage',
    z.strictObject({ ...group, inviteId: id }), resultId),
  create_invite: operation('POST', '/groups/{groupId}/invites', 'manage',
    z.strictObject({ ...group, expiresInDays: z.literal(1).default(1) }), inviteRecord),
  join_group: operation('POST', '/groups/join', 'balance:read', z.strictObject({ code: inviteCode }), groupRecord),
  preview_group_invite: operation('POST', '/groups/invites/preview', 'balance:read',
    z.strictObject({ code: inviteCode }), z.strictObject({ name: label })),
  remove_member: operation('DELETE', '/groups/{groupId}/members/{userId}', 'manage',
    z.strictObject({ ...group, userId: id }), resultId),
  leave_group: operation('POST', '/groups/{groupId}/leave', 'balance:read', z.strictObject(group), empty),
  transfer_admin: operation('POST', '/groups/{groupId}/admin', 'manage', z.strictObject({ ...group, userId: id }), memberRecord),
  dissolve_group: operation('DELETE', '/groups/{groupId}', 'manage', z.strictObject(group), resultId),

  list_grants: operation('GET', '/accounts/{accountId}/grants', 'manage', z.strictObject(account), list(grantRecord)),
  put_grant: operation('PUT', '/accounts/{accountId}/grants', 'manage',
    z.strictObject({ ...account, groupId: id,
      capability: z.enum(['balance:read', 'history:read', 'write']) }), grantRecord),
  delete_grant: operation('DELETE', '/accounts/{accountId}/grants/{grantId}', 'manage',
    z.strictObject({ ...account, grantId: id }), resultId),
} as const

export type Operation = keyof typeof operations

// 给 Agent 看的工具说明，也写进 OpenAPI 的 summary；Record 保证每个操作都有
export const descriptions: Record<Operation, string> = {
  get_overview: 'Net worth in one call: every asset\'s latest value and a total per currency. Defaults to the caller\'s own accounts. Pass groupId to include all members’ private accounts and the group’s public account. Totals are never converted across currencies (minorUnits tells how many decimal places amountMinor has). Liabilities are negative values. Archived accounts are left out unless includeArchived is true; `through` looks at a past date.',
  search_assets: 'Find assets by name or ticker code across all accounts the caller can see.',
  list_accounts: 'List visible accounts including group members’ private accounts and the public account of each group. deleted=true lists restorable accounts.',
  create_account: 'Create an account. The account starts empty; assets are created separately with their own required category and currency. createdAt may be supplied for imports. Groups already have one public account. Creating another is rejected.',
  get_account: 'Get one account, including the caller\'s effective access level on it.',
  update_account: 'Rename an account. Requires manage access.',
  archive_account: 'Archive an account. Its history stays readable. Requires manage access.',
  unarchive_account: 'Undo archive_account.',
  delete_account: 'Soft-delete an account so it is no longer visible. It can be restored with restore_account.',
  restore_account: 'Restore a soft-deleted account. Only its owner can, and accounts of a dissolved group cannot be restored.',
  list_assets: 'List the assets (holdings, balances) inside an account.',
  create_asset: 'Add an asset to an account, e.g. a stock with its ticker code. Category is required: liquid, investment, fixed or liability. Currency is required and must be an ISO 4217 code. createdAt may be supplied for imports.',
  get_asset: 'Get one asset.',
  update_asset: 'Update an asset\'s name, code, category, or currency. Changing currency reinterprets all valuations in the new currency and preserves their integer minor-unit amounts.',
  delete_asset: 'Soft-delete an asset. The account may be left empty.',
  get_value: 'Get an asset\'s value: the latest valuation on or before `through` (default: latest). Looking at a date before the latest valuation needs history access. Amounts are integer minor units as strings, e.g. "12345" CNY = 123.45 yuan.',
  list_valuations: 'List an asset\'s valuation history, optionally between `from` and `through` dates. Requires history access.',
  put_valuation: 'Record what an asset was worth on a date. A second valuation for the same asset and date replaces the first. amountMinor is an integer string in minor units. Imports may supply recordedAt (record creation time) and effectiveAt (original valuation timestamp); date controls the valuation day.',
  write_valuations: 'Record several valuations atomically, e.g. both sides of a transfer between two assets. All succeed or none do.',
  delete_valuation: 'Delete the valuation recorded for an asset on a date.',
  list_groups: 'List groups the caller belongs to and their role in each.',
  create_group: 'Create a group and its public account. The caller becomes administrator.',
  get_group: 'Get one group the caller belongs to.',
  list_members: 'List the members of a group.',
  list_invites: 'List active invitations without their codes. Admins only.',
  revoke_invite: 'Revoke an unused invitation. Admins only.',
  create_invite: 'Create a single-use, 16-character code for joining this group. Admins only. The code is shown only once.',
  join_group: 'Join a group with a one-time code. Members see each other’s current assets and balances. Private history requires owner opt-in. The public account defaults to valuation write access including history.',
  preview_group_invite: 'Verify a group invite and show its name without joining or sharing any assets.',
  remove_member: 'Remove a member from a group. Admins only; the administrator cannot be removed.',
  leave_group: 'Leave a group. The administrator must transfer the role first.',
  transfer_admin: 'Make another member the group administrator. Admins only.',
  dissolve_group: 'Dissolve a group and soft-delete the accounts it owns. Admins only.',
  list_grants: 'List explicit group permissions. Defaults are balance:read for members’ private accounts and write for the public account. Requires manage access.',
  put_grant: 'Share an account with a group: balance:read (current value only), history:read (full history), or write (add assets and record valuations; group-owned accounts only). Replaces any existing grant for that group.',
  delete_grant: 'Reset permission to the group default for a member’s private account or its own public account. Otherwise remove access.',
}
export type Input<K extends Operation> = z.output<typeof operations[K]['input']>
export type Output<K extends Operation> = z.output<typeof operations[K]['output']>
export type CoreClient = { readonly [K in Operation]: (input: Input<K>) => Promise<Output<K>> }

export * from './auth.js'
export * from './system.js'
