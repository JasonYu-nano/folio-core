import { Ajv } from 'ajv'
import type { ValidateFunction } from 'ajv'
import formats from 'ajv-formats'
import type {
  DataSession, FeatureContext, FeaturePlugin, HookEvent, HookName, Migration, PluginOperation, PluginTransaction, Query, Row,
  Storage, StorageSession,
} from '@folio-ledger/plugin-sdk'
import { operations } from '@folio-ledger/spec'
import type { CoreClient, Operation, PluginManifest, Principal } from '@folio-ledger/spec'
import type { App } from './app.js'
import { mayWrite } from './mcp-permissions.js'
import { requireActiveSession } from './session.js'
import { actor, audit } from './audit.js'
import { isLocalOnly } from './config.js'
import type { Config } from './config.js'
import { FolioError, forbidden, invalid, report } from './errors.js'
import { loadPlugin } from './plugins.js'

// core 是内核自己的命名空间；插件 id 撞上它就能读写内核表
const reservedIds = new Set(['core'])
const operationName = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const pathTemplate = /^(?:\/(?:[a-z0-9-]+|\{[A-Za-z][A-Za-z0-9]*\}))+$/
const methods = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])

export const namespaceOf = (id: string) => id.replaceAll('-', '_')

// 拓扑排序：依赖未启用或成环都直接失败。CLI 的 config check 也用它
export function orderFeatures<T extends { id: string; dependsOn?: readonly string[] }>(features: T[]): T[] {
  const byId = new Map(features.map((feature) => [feature.id, feature]))
  const ordered: T[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (feature: T, trail: string[]) => {
    if (state.get(feature.id) === 'done') {
      return
    }
    if (state.get(feature.id) === 'visiting') {
      throw new Error('Feature plugins depend on each other in a cycle: ' + [...trail, feature.id].join(' -> '))
    }
    state.set(feature.id, 'visiting')
    for (const dependency of feature.dependsOn ?? []) {
      const target = byId.get(dependency)
      if (!target) {
        throw new Error('Feature plugin ' + feature.id + ' requires ' + dependency + ', which is not enabled')
      }
      visit(target, [...trail, feature.id])
    }
    state.set(feature.id, 'done')
    ordered.push(feature)
  }
  for (const feature of features) {
    visit(feature, [])
  }
  return ordered
}

// 约束插件只碰自己的表；进程内插件是受信任代码，这是契约护栏而不是沙箱
function scopedData(session: StorageSession, namespace: string): DataSession {
  const check = (table: string) => {
    if (typeof table !== 'string' || !table.startsWith(namespace + '__')) {
      throw new Error('Plugin ' + namespace + ' may only access tables named ' + namespace + '__*, not ' + String(table))
    }
    return table
  }
  return {
    select: (table: string, query?: Query) => session.select(check(table), query),
    insert: (table: string, row: Row) => session.insert(check(table), row),
    update: (table: string, where: Row, changes: Row) => session.update(check(table), where, changes),
    delete: (table: string, where: Row) => session.delete(check(table), where),
  }
}

const ajv = new Ajv({ allErrors: false, strict: false })
// ajv-formats 是 CJS：NodeNext 下默认导入在类型上是模块对象，运行时却是函数本身
const addFormats = ((formats as unknown as { default?: unknown }).default ?? formats) as unknown as (instance: Ajv) => void
addFormats(ajv)

function compile(schema: Record<string, unknown>, label: string): ValidateFunction {
  try {
    return ajv.compile(schema)
  } catch (error) {
    throw new Error(label + ' is not a valid JSON Schema: ' + (error instanceof Error ? error.message : String(error)))
  }
}

function explain(validate: ValidateFunction): string {
  const issue = validate.errors?.[0]
  if (!issue) {
    return 'input: invalid'
  }
  const path = issue.instancePath.replace(/^\//, '').replaceAll('/', '.')
  const missing = (issue.params as { missingProperty?: string }).missingProperty
  return (missing ?? (path || 'input')) + ': ' + (issue.message ?? 'invalid')
}

// 查询串只有字符串：按 schema 声明的类型把数字、布尔转回来，再交给同一份校验
function coerceQuery(input: Record<string, unknown>, schema: Record<string, unknown>): Record<string, unknown> {
  const properties = (schema.properties ?? {}) as Record<string, { type?: string }>
  const result = { ...input }
  for (const [key, value] of Object.entries(result)) {
    const type = properties[key]?.type
    if (typeof value !== 'string') {
      continue
    }
    if ((type === 'integer' || type === 'number') && value.trim() !== '' && !Number.isNaN(Number(value))) {
      result[key] = Number(value)
    } else if (type === 'boolean' && (value === 'true' || value === 'false')) {
      result[key] = value === 'true'
    }
  }
  return result
}

// 插件按约定抛 { status, code, message }；按字段识别，插件自带的 SDK 副本版本不同也能认出来
function asFolioError(error: unknown): FolioError | undefined {
  if (error instanceof FolioError) {
    return error
  }
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown }
  if (typeof candidate?.status === 'number' && candidate.status >= 400 && candidate.status < 500
    && typeof candidate.code === 'string' && /^[a-z][a-z0-9_]*$/.test(candidate.code)) {
    return new FolioError(candidate.status, candidate.code, String(candidate.message ?? candidate.code))
  }
  return undefined
}

export interface FeatureOperation {
  feature: LoadedFeature
  definition: PluginOperation
  tool: string
  http: boolean
  mcp: boolean
  pattern: RegExp
  validateInput: ValidateFunction
  validateOutput?: ValidateFunction
  inputSchema: Record<string, unknown>
}

interface LoadedFeature {
  id: string
  namespace: string
  manifest: PluginManifest
  operations: FeatureOperation[]
  hooks: Map<HookName, ((event: never, tx: { data: DataSession }) => Promise<void> | void)[]>
}

export interface FeatureSummary {
  id: string
  displayName: string
  version: string
  operations: { name: string; tool: string | null; method: string; path: string | null; description: string; readOnly: boolean }[]
}

export class FeatureHost {
  private constructor(
    private readonly storage: Storage,
    private readonly app: App,
    readonly features: LoadedFeature[],
  ) {}

  // 依赖顺序加载：清单与能力核对 → register 声明 → 执行尚未完成的迁移；任何一步失败服务都不启动
  static async load(config: Config, storage: Storage, app: App): Promise<FeatureHost> {
    const enabled = Object.entries(config.plugins).filter(([, entry]) => entry.enabled)
    const localOnly = isLocalOnly(config)
    const candidates: { id: string; dependsOn?: readonly string[]; entry: (typeof enabled)[number][1]; manifest: PluginManifest; plugin: FeaturePlugin }[] = []
    for (const [id, entry] of enabled) {
      if (reservedIds.has(id)) {
        throw new Error('Feature plugin id ' + id + ' is reserved')
      }
      const { module, manifest } = await loadPlugin(entry.package, config.directory, 'feature', { localOnly })
      if (manifest.id !== id) {
        throw new Error('Feature plugin ' + entry.package + ' declares id ' + manifest.id + ' but is configured as ' + id)
      }
      const plugin = module.default as FeaturePlugin | undefined
      if (!plugin || typeof plugin.register !== 'function') {
        throw new Error('Feature plugin does not export register(): ' + entry.package)
      }
      candidates.push({ id, dependsOn: manifest.dependsOn, entry, manifest, plugin })
    }

    const features: LoadedFeature[] = []
    for (const candidate of orderFeatures(candidates)) {
      const feature = await FeatureHost.register(candidate.id, candidate.manifest, candidate.entry.config, candidate.plugin)
      features.push(feature.loaded)
      if (feature.migrations.length) {
        await storage.transaction((session) => session.migrate(feature.loaded.namespace, feature.migrations))
      }
      if (candidate.manifest.devOnly) {
        report('plugin.dev_feature_enabled', { plugin: candidate.id })
      }
    }
    const host = new FeatureHost(storage, app, features)
    app.onEvents((events) => host.dispatch(events))
    return host
  }

  private static async register(id: string, manifest: PluginManifest, config: Record<string, unknown>, plugin: FeaturePlugin) {
    const namespace = namespaceOf(id)
    const capabilities = new Set(manifest.capabilities)
    const require = (capability: string, what: string) => {
      if (!capabilities.has(capability as never)) {
        throw new Error('Feature plugin ' + id + ' ' + what + " but its manifest does not declare the '" + capability + "' capability")
      }
    }
    const loaded: LoadedFeature = { id, namespace, manifest, operations: [], hooks: new Map() }
    let migrations: Migration[] = []
    let open = true
    const guard = () => {
      if (!open) {
        throw new Error('Feature plugin ' + id + ' tried to register after startup')
      }
    }
    const context: FeatureContext = {
      manifest, config, namespace,
      migrations(list) {
        guard()
        require('migrations', 'registered migrations')
        migrations = list
      },
      operation(definition) {
        guard()
        const http = capabilities.has('http')
        const mcp = capabilities.has('mcp')
        if (!http && !mcp) {
          require('http', 'registered an operation')
        }
        if (!operationName.test(definition.name) || definition.name.includes('__')) {
          throw new Error('Feature plugin ' + id + ' operation name must be snake_case without "__": ' + definition.name)
        }
        if (!methods.has(definition.method) || !pathTemplate.test(definition.path)) {
          throw new Error('Feature plugin ' + id + ' operation ' + definition.name + ' has an invalid method or path')
        }
        if (typeof definition.handler !== 'function' || !definition.description?.trim()) {
          throw new Error('Feature plugin ' + id + ' operation ' + definition.name + ' needs a description and a handler')
        }
        if (loaded.operations.some((other) => other.definition.name === definition.name
          || (other.definition.method === definition.method && other.definition.path === definition.path))) {
          throw new Error('Feature plugin ' + id + ' registered ' + definition.name + ' twice')
        }
        const inputSchema = definition.inputSchema ?? { type: 'object', additionalProperties: false }
        if (inputSchema.type !== 'object') {
          throw new Error('Feature plugin ' + id + ' operation ' + definition.name + ' inputSchema must have type "object"')
        }
        const tool = id + '__' + definition.name
        if (mcp && tool.length > 64) {
          throw new Error('MCP tool name is longer than 64 characters: ' + tool)
        }
        const pattern = new RegExp('^/api/v1/ext/' + id + definition.path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)') + '$')
        loaded.operations.push({
          feature: loaded, definition, tool, http, mcp, pattern, inputSchema,
          validateInput: compile(inputSchema, tool + ' inputSchema'),
          ...(definition.outputSchema && { validateOutput: compile(definition.outputSchema, tool + ' outputSchema') }),
        })
      },
      hook(event, handler) {
        guard()
        require('hooks', 'registered a hook')
        if (event !== 'valuation.written' && event !== 'account.changed') {
          throw new Error('Feature plugin ' + id + ' registered an unknown hook: ' + String(event))
        }
        const list = loaded.hooks.get(event) ?? []
        list.push(handler as never)
        loaded.hooks.set(event, list)
      },
    }
    await plugin.register(context)
    open = false
    return { loaded, migrations }
  }

  get operations(): FeatureOperation[] {
    return this.features.flatMap((feature) => feature.operations)
  }

  match(method: string, pathname: string): { operation: FeatureOperation; params: Record<string, string> } | undefined {
    for (const operation of this.operations) {
      const found = operation.http && operation.definition.method === method ? operation.pattern.exec(pathname) : null
      if (found) {
        return { operation, params: { ...found.groups } as Record<string, string> }
      }
    }
    return undefined
  }

  tool(name: string): FeatureOperation | undefined {
    return this.operations.find((operation) => operation.mcp && operation.tool === name)
  }

  // CLI 不受 http/mcp 能力限制：本机管理员可以调用任何已注册的插件操作
  byName(name: string): FeatureOperation | undefined {
    return this.operations.find((operation) => operation.tool === name)
  }

  summary(): FeatureSummary[] {
    return this.features.map((feature) => ({
      id: feature.id, displayName: feature.manifest.displayName, version: feature.manifest.version,
      operations: feature.operations.map((operation) => ({
        name: operation.definition.name,
        tool: operation.mcp ? operation.tool : null,
        method: operation.definition.method,
        path: operation.http ? '/api/v1/ext/' + feature.id + operation.definition.path : null,
        description: operation.definition.description,
        readOnly: operation.definition.method === 'GET',
      })),
    }))
  }

  // HTTP 和 MCP 都走这里：校验入参 → 只读检查 → 执行 → 校验出参 → 审计
  async call(operation: FeatureOperation, rawInput: Record<string, unknown>, principal: Principal, options: { fromQuery?: boolean } = {}): Promise<unknown> {
    const { definition, feature } = operation
    const action = 'ext.' + feature.id + '.' + definition.name
    const writes = definition.method !== 'GET'
    const input = options.fromQuery ? coerceQuery(rawInput, operation.inputSchema) : rawInput
    if (!operation.validateInput(input)) {
      throw invalid(explain(operation.validateInput))
    }
    try {
      if (writes && !mayWrite(principal, operation.tool)) {
        throw forbidden(principal.readOnly ? 'This token is read-only' : 'This action is outside the granted permissions')
      }
      let active = false
      const transaction = async <T>(work: (tx: PluginTransaction) => Promise<T>): Promise<T> => {
        if (active) {
          throw new Error('Plugin ' + feature.id + ' opened a transaction inside another one; that would deadlock the store')
        }
        active = true
        const events: HookEvent[] = []
        try {
          const result = await this.storage.transaction(async (session) => {
            await requireActiveSession(session, principal)
            return work({
              data: scopedData(session, feature.namespace),
              core: this.coreClient(session, principal, events),
            })
          })
          await this.app.emit(events)
          return result
        } finally {
          active = false
        }
      }
      const readDependency = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
        const target = this.byName(tool)
        if (!target || !feature.manifest.dependsOn?.includes(target.feature.id) || target.definition.method !== 'GET') {
          throw forbidden('Only read operations of declared dependencies can be called')
        }
        if (active) {
          throw new Error('Call plugin dependencies outside a transaction')
        }

        active = true
        try {
          return await this.call(target, args, principal)
        } finally {
          active = false
        }
      }

      const result = await definition.handler({ principal, input: Object.freeze({ ...input }), transaction, readDependency })
      if (operation.validateOutput && !operation.validateOutput(result)) {
        throw new Error('Plugin ' + feature.id + ' returned output that does not match its outputSchema: ' + explain(operation.validateOutput))
      }
      if (writes) {
        await this.storage.transaction((session) => audit(session, { ...actor(principal), action, outcome: 'ok' }))
      }
      return result ?? {}
    } catch (error) {
      const known = asFolioError(error)
      if (known?.status === 403) {
        await this.storage.transaction((session) => audit(session, { ...actor(principal), action, outcome: 'denied' })).catch(() => {})
      }
      if (known) {
        throw known
      }
      report('plugin.error', { plugin: feature.id, operation: definition.name })
      throw new FolioError(500, 'plugin_failed', 'Plugin ' + feature.id + ' failed')
    }
  }

  private coreClient(session: StorageSession, principal: Principal, events: HookEvent[]): CoreClient {
    const client: Record<string, (input: unknown) => Promise<unknown>> = {}
    for (const name of Object.keys(operations) as Operation[]) {
      client[name] = (input) => this.app.run(session, name, input, principal, events)
    }
    return client as unknown as CoreClient
  }

  // 已提交之后才派发，按依赖顺序；每个钩子独立事务，失败只影响它自己
  private async dispatch(events: HookEvent[]): Promise<void> {
    for (const event of events) {
      for (const feature of this.features) {
        for (const handler of feature.hooks.get(event.name) ?? []) {
          try {
            await this.storage.transaction(async (session) => handler(event as never, { data: scopedData(session, feature.namespace) }))
          } catch (error) {
            const message = 'Hook failed'
            report('plugin.hook_failed', { plugin: feature.id, hook: event.name, message })
            await this.storage.transaction((session) => audit(session, {
              userId: event.actorId, action: 'ext.' + feature.id + '.hook.' + event.name, target: event.accountId,
              outcome: 'failed', detail: message,
            })).catch(() => {})
          }
        }
      }
    }
  }
}
