import type { CoreClient, PluginManifest, Principal } from '@folio-ledger/spec'
export type Scalar = string | number | null
export type Row = Record<string, Scalar>
export interface Column {
  name: string
  type: 'text' | 'integer'
  nullable?: boolean
  default?: Scalar
}
export interface Reference {
  columns: string[]
  table: string
  target: string[]
  onDelete?: 'cascade' | 'restrict'
}
export interface Index {
  columns: string[]
  unique?: boolean
}
export interface Table {
  name: string
  columns: Column[]
  primaryKey: string[]
  references?: Reference[]
  indexes?: Index[]
}
export type SchemaChange =
  | { kind: 'createTable'; table: Table }
  | { kind: 'addColumn'; table: string; column: Column }
  | { kind: 'createIndex'; table: string; index: Index }
export interface Migration {
  version: number
  changes: SchemaChange[]
}

// 条件：裸值是等值（null 即 IS NULL）；对象里的多个运算符取与。
// contains 是子串匹配，只对 ASCII 字母忽略大小写；in 为空数组时什么都不匹配
export type Operators = {
  eq?: Scalar
  ne?: Scalar
  lt?: string | number
  lte?: string | number
  gt?: string | number
  gte?: string | number
  in?: (string | number)[]
  contains?: string
}
export type Condition = Scalar | Operators
export type Where = Record<string, Condition>

export interface Query {
  where?: Where
  // 行必须同时满足 where，且至少满足 any 里的一项；用于跨列的「或」
  any?: Where[]
  orderBy?: { column: string; descending?: boolean }[]
  limit?: number
  offset?: number
}

export interface DataSession {
  select(table: string, query?: Query): Promise<Row[]>
  insert(table: string, row: Row): Promise<void>
  update(table: string, where: Where, changes: Row): Promise<number>
  delete(table: string, where: Where): Promise<number>
}
export interface Namespace {
  name: string
  migrations: Migration[]
}
export interface StorageSnapshot {
  namespaces: Namespace[]
  tables: { name: string; rows: Row[] }[]
}
export interface StorageSession extends DataSession {
  purgeUserData(userId: string): Promise<void>
  migrate(namespace: string, migrations: Migration[]): Promise<void>
  snapshot(): Promise<StorageSnapshot>
}
export interface Storage {
  transaction<T>(work: (session: StorageSession) => Promise<T>): Promise<T>
  close(): Promise<void>
}
export interface StoragePlugin {
  open(config: Record<string, unknown>, context: { configDir: string }): Promise<Storage>
}

// 插件自己的数据只能在事务里读写：data 只认 `<命名空间>__*` 的表，core 以调用者身份调内核操作，权限照常检查。
// 两者在同一个存储事务里提交或回滚。不要在 work 里发网络请求：事务期间占着写锁
export interface PluginTransaction {
  data: DataSession
  core: CoreClient
}
export interface PluginCall {
  // 依赖插件可能在内部开启事务或联网，只能在本插件事务外调用。
  readDependency(tool: string, input: Record<string, unknown>): Promise<unknown>
  principal: Principal
  // 已按 inputSchema 校验过；路径参数也合并在里面
  input: Readonly<Record<string, unknown>>
  transaction<T>(work: (tx: PluginTransaction) => Promise<T>): Promise<T>
}
export interface PluginOperation {
  // ^[a-z][a-z0-9_]*$ 且不含 "__"；MCP 工具名为 `<pluginId>__<name>`
  name: string
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  // 相对 /api/v1/ext/<pluginId>，可含 {param}；GET 视为只读，其余视为写操作（只读 Token 不能调）
  path: string
  description: string
  // JSON Schema（draft-07），根必须是 object；缺省接受空对象。HTTP 与 MCP 共用
  inputSchema?: Record<string, unknown>
  // 声明了就会校验返回值，且 MCP 以 structuredContent 返回
  outputSchema?: Record<string, unknown>
  handler(call: PluginCall): unknown | Promise<unknown>
}
// 核心数据提交之后才派发；钩子失败只记日志和审计，不影响已提交的写入
export type HookEvent =
  | { name: 'valuation.written'; accountId: string; assetId: string; date: string; actorId: string }
  | { name: 'valuation.deleted'; accountId: string; assetId: string; date: string; actorId: string }
  | { name: 'account.changed'; action: 'created' | 'updated' | 'archived' | 'unarchived' | 'deleted' | 'restored'; accountId: string; actorId: string }
export type HookName = HookEvent['name']
export interface HookTransaction {
  data: DataSession
}
export interface FeatureContext {
  manifest: Readonly<PluginManifest>
  config: Readonly<Record<string, unknown>>
  // 表名必须以 `<命名空间>__` 开头；命名空间是插件 id 把 "-" 换成 "_"
  namespace: string
  migrations(migrations: Migration[]): void
  // HTTP 与 MCP 两扇门：清单里声明 'http' 才挂路由，声明 'mcp' 才注册工具
  operation(operation: PluginOperation): void
  hook<N extends HookName>(event: N, handler: (event: Readonly<Extract<HookEvent, { name: N }>>, tx: HookTransaction) => Promise<void> | void): void
}
export interface FeaturePlugin {
  register(context: FeatureContext): Promise<void> | void
}

// 身份插件只负责和第三方说话；state、PKCE、绑定用户、签发会话都由内核做，插件碰不到
export interface SecretRef {
  file?: string
  env?: string
}
export interface IdentityContext {
  configDir: string
  fetch: typeof fetch
  // 密钥只能按引用读取（文件相对配置目录，或环境变量名），不接受明文写进配置
  readSecret(ref: SecretRef): Promise<string>
}
export interface AuthorizeRequest {
  redirectUri: string
  // 64 位十六进制，满足微信等只接受 [a-zA-Z0-9] 的平台
  state: string
  nonce: string
  // S256；不支持 PKCE 的平台忽略即可
  codeChallenge: string
}
export interface CallbackRequest {
  redirectUri: string
  params: Readonly<Record<string, string>>
  codeVerifier: string
  nonce: string
}
export interface IdentityProfile {
  sealedGrant?: string
  // 在该提供方内稳定且唯一；换了它就等于换了一个人
  subject: string
  email?: string
  emailVerified?: boolean
  name?: string
  avatarUrl?: string
}
export interface IdentityProvider {
  // Browser authentication for delegated MCP access. Never substitutes for native app login.
  webLogin?: Pick<IdentityProvider, 'authorizationUrl' | 'exchange'>
  verifyDeletion?(token: string, nonce: string): Promise<string>
  exchangeGrant?(code: string, subject: string, nonce: string): Promise<string>
  revokeGrant?(sealed: string): Promise<void>
  // form_post：提供方从它的域名跨站 POST 回调（如 Apple 请求 name/email 时），内核据此放宽绑定 Cookie 的 SameSite
  // native：仅允许带 mobileChallenge 的原生登录，凭据只经 POST 表单返回
  responseMode?: 'query' | 'form_post' | 'native'
  authorizationUrl(request: AuthorizeRequest): string | Promise<string>
  // 用户拒绝授权时抛出 code 为 'access_denied' 的错误，其他失败直接抛
  exchange(request: CallbackRequest): Promise<IdentityProfile>
  // 验证提供方签名后返回被撤销的身份和时间（Unix 毫秒）。其他合法事件返回 null。
  verifyNotification?(payload: string): Promise<{ subject: string; revokedAt: number } | null>
}
export interface IdentityPlugin {
  open(config: Record<string, unknown>, context: IdentityContext): IdentityProvider | Promise<IdentityProvider>
}

// 业务错误（参数不对、冲突、找不到）用它抛出，内核按 status/code 原样返回给调用方；其他异常一律当 500。
// 内核按字段识别而不是 instanceof，插件自带的 SDK 副本版本不同也照样生效
export class PluginError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 422, readonly code: string, message: string) {
    super(message)
  }
}
