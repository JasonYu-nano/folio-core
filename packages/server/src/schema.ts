import type { Column, Index, Migration, Reference, SchemaChange } from '@folio-ledger/plugin-sdk'

const text = (name: string, nullable = false): Column => ({ name, type: 'text', nullable })
const integer = (name: string): Column => ({ name, type: 'integer' })
const index = (...columns: string[]): Index => ({ columns })
const unique = (...columns: string[]): Index => ({ columns, unique: true })

export const tables = {
  users: 'core__users',
  groups: 'core__groups',
  members: 'core__members',
  accounts: 'core__accounts',
  assets: 'core__assets',
  valuations: 'core__valuations',
  grants: 'core__grants',
  identities: 'core__identities',
  sessions: 'core__sessions',
  mobileCodes: 'core__mobile_codes',
  revocations: 'core__revocations',
  loginStates: 'core__login_states',
  linkTickets: 'core__link_tickets',
  invites: 'core__invites',
  audit: 'core__audit',
  appleTokens: 'core__apple_tokens',
  pendingRevokes: 'core__pending_revokes',
  deletions: 'core__deletions',
  challenges: 'core__deletion_challenges',
  mcpClients: 'core__mcp_clients',
  mcpGrants: 'core__mcp_grants',
  mcpSpent: 'core__mcp_spent',
} as const

function reference(columns: string[], table: string, cascade = true): Reference {
  return { columns, table, target: ['id'], onDelete: cascade ? 'cascade' : 'restrict' }
}

function table(name: string, columns: Column[], indexes: Index[], references: Reference[] = [],
  primaryKey = ['id']): SchemaChange {
  return { kind: 'createTable', table: { name, columns, primaryKey, indexes, references } }
}

// v1 尚未发布到任何库，所以原地修改；首次提交之后迁移只能追加
export const coreMigrations: Migration[] = [{
  version: 1,
  changes: [
    // 显示名来自第三方资料，必然重名，所以不加唯一约束
    table(tables.users, [text('id'), text('name'), text('created_at')],
      [index('created_at')]),
    table(tables.groups, [text('id'), text('name'), text('created_at'), text('deleted_at', true)],
      [index('deleted_at')]),
    table(tables.members, [text('group_id'), text('user_id'), text('role')],
      [index('user_id')], [reference(['group_id'], tables.groups), reference(['user_id'], tables.users)],
      ['group_id', 'user_id']),
    // 归属用 owner_type + owner_id：owner 可能是用户，也可能是群组，不做外键
    table(tables.accounts, [text('id'), text('owner_type'), text('owner_id'), text('name'),
      integer('archived'), integer('version'),
      text('created_at'), text('updated_at'), text('deleted_at', true)],
      [index('owner_type', 'owner_id'), index('deleted_at')]),
    table(tables.assets, [text('id'), text('account_id'), text('name'), text('code', true),
      text('category'), text('currency'), text('created_at'), text('deleted_at', true)],
      [index('account_id')], [reference(['account_id'], tables.accounts)]),
    table(tables.valuations, [text('id'), text('asset_id'), text('date'), text('amount_minor'),
      text('source'), text('recorded_at'), text('effective_at', true)],
      [unique('asset_id', 'date'), index('date')], [reference(['asset_id'], tables.assets)]),
    // 授权以群组为单位：同一账户在不同群组里可以有不同的能力
    table(tables.grants, [text('id'), text('account_id'), text('group_id'), text('capability')],
      [unique('account_id', 'group_id'), index('group_id')],
      [reference(['account_id'], tables.accounts), reference(['group_id'], tables.groups)]),
    table(tables.identities, [text('id'), text('user_id'), text('provider'), text('subject'),
      text('email', true), text('name', true), text('created_at'), text('last_used_at', true)],
      [unique('provider', 'subject'), index('user_id')], [reference(['user_id'], tables.users)]),
    // 只存会话密钥的摘要；按摘要等值查，库泄漏也拿不到可用的 Cookie
    table(tables.sessions, [text('id'), text('user_id'), text('digest'), text('provider', true),
      text('created_at'), text('expires_at'), text('last_used_at')],
      [unique('digest'), index('user_id')], [reference(['user_id'], tables.users)]),
    // 一次性：回调时无论成败都删；binding 绑定发起登录的浏览器，防登录 CSRF
    table(tables.loginStates, [text('id'), text('provider'), text('binding'), text('mode'),
      text('user_id', true), text('code_verifier'), text('nonce'), text('return_to'),
      text('created_at'), text('expires_at')], [index('expires_at')]),
    table(tables.linkTickets, [text('id'), text('digest'), text('user_id'), text('provider'),
      text('return_to', true), text('created_at'), text('expires_at')],
      [unique('digest')], [reference(['user_id'], tables.users)]),
    // 登录失败等事件没有确定的用户，所以 user_id 可空
    table(tables.audit, [text('id'), text('occurred_at'), text('user_id', true), text('method', true),
      text('credential_id', true), text('action'), text('target', true), text('outcome'), text('detail', true)],
      [index('user_id', 'occurred_at'), index('occurred_at')]),
  ],
}, {
  // 已提交的迁移不能改，只能追加
  version: 2,
  changes: [
    // 只存邀请码摘要；used_at 非空即作废
    table(tables.invites, [text('id'), text('group_id'), text('digest'), text('created_by'), text('created_at'),
      text('expires_at'), text('used_at', true), text('used_by', true)],
      [unique('digest'), index('group_id')], [reference(['group_id'], tables.groups)]),
  ],
}, {
  version: 3,
  changes: [
    table(tables.mobileCodes, [text('id'), text('user_id'), text('provider'), text('challenge'), text('expires_at')],
      [index('expires_at')], [reference(['user_id'], tables.users)]),
  ],
}, {
  version: 4,
  changes: [
    table(tables.revocations, [text('id'), text('revoked_at')], []),
    ...[tables.sessions, tables.mobileCodes].flatMap((table): SchemaChange[] => [
      { kind: 'addColumn', table, column: text('login_key', true) },
      { kind: 'addColumn', table, column: text('login_started_at', true) },
      { kind: 'createIndex', table, index: index('login_key', 'login_started_at') },
    ]),
  ],
}, {
  version: 5,
  changes: [
    table(tables.appleTokens, [text('id'), text('sealed')], [], [reference(['id'], tables.users)]),
    table(tables.pendingRevokes, [text('id'), text('sealed'), text('expires_at'), text('next_at'), integer('attempts')], [index('next_at')]),
    table(tables.deletions, [text('id'), text('groups_json'), text('created_at')], [index('created_at')]),
    table(tables.challenges, [text('id'), text('user_id'), text('nonce'), text('revision'), text('expires_at')],
      [index('expires_at')], [reference(['user_id'], tables.users), reference(['id'], tables.sessions)]),
    ...[tables.linkTickets, tables.sessions, tables.invites].map((table): SchemaChange =>
      ({ kind: 'createIndex', table, index: index('expires_at') })),
  ],
}, {
  version: 6,
  changes: [
    table(tables.mcpClients, [text('id'), text('name'), text('redirects'), text('expires_at')], [index('expires_at')]),
    // The approving Apple session owns the grant. Logout or deletion cascades to every token.
    table(tables.mcpGrants, [text('id'), text('client_id'), text('session_id'), text('identity_id'), text('resource'),
      text('access_digest'), text('refresh_digest'), text('access_until'), text('expires_at')],
      [unique('access_digest'), unique('refresh_digest'), index('session_id'), index('client_id'), index('expires_at')],
      [reference(['session_id'], tables.sessions), reference(['client_id'], tables.mcpClients), reference(['identity_id'], tables.identities)]),
    table(tables.mcpSpent, [text('id'), text('grant_id')], [index('grant_id')], [reference(['grant_id'], tables.mcpGrants)]),
  ],
}, {
  version: 7,
  changes: [tables.mcpClients, tables.mcpGrants].map((table): SchemaChange => ({
    kind: 'addColumn', table, column: { name: 'scope', type: 'text', default: 'folio.read' },
  })),
}]
