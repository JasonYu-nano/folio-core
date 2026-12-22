import { createRequire } from 'node:module'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { descriptions, operations } from '@folio-ledger/spec'
import type { Operation, Principal } from '@folio-ledger/spec'
import type { createApp } from './app.js'
import type { FeatureHost } from './features.js'
import { mayWrite } from './mcp-permissions.js'
import { FolioError, report } from './errors.js'

const version = (createRequire(import.meta.url)('../package.json') as { version: string }).version

// SDK 客户端用 Ajv 默认的 draft-07 校验 outputSchema，按 draft-7 生成并去掉 $schema 免得撞上不认识的方言
function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): Tool['inputSchema'] {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { target: 'draft-7', io }) as Record<string, unknown>
  return rest as Tool['inputSchema']
}

// 工具与 HTTP 操作一一对应：同名、同一份入参出参 schema，背后是同一个 app.call
const tools: (Tool & { name: Operation; writes: boolean })[] = (Object.keys(operations) as Operation[]).map((name) => {
  const operation = operations[name]
  return {
    name,
    description: descriptions[name],
    inputSchema: jsonSchema(operation.input, 'input'),
    outputSchema: jsonSchema(operation.output, 'output'),
    annotations: {
      readOnlyHint: operation.method === 'GET',
      destructiveHint: operation.method === 'DELETE',
      idempotentHint: operation.method !== 'POST',
      openWorldHint: false,
    },
    writes: operation.method !== 'GET',
  }
})

const instructions = [
  'Folio is a personal finance ledger. Accounts group assets; each asset has a valuation history.',
  'Start with get_overview: one call returns every asset\'s latest value and a total per currency.',
  'Money amounts are integer minor units encoded as strings; minorUnits (or the currency) tells the decimal places ("12345" CNY = 123.45 yuan, "12345" JPY = 12345 yen). Never use floats.',
  'Totals in different currencies are never added together by the core. If an fx__* tool is available, use it to convert; otherwise report each currency separately.',
  'Dates are YYYY-MM-DD. An asset\'s value on a date is its latest valuation on or before that date.',
  'Use write_valuations when several assets change together, such as a transfer, so the change is atomic.',
].join('\n')

type App = ReturnType<typeof createApp>

const failure = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] })

// 插件工具：名字是 `<pluginId>__<操作名>`，内核工具名里永远不会出现 "__"，不会撞名
function featureTools(features: FeatureHost | undefined): (Tool & { writes: boolean })[] {
  return (features?.operations ?? []).filter((operation) => operation.mcp).map((operation) => {
    const { definition } = operation
    return {
      name: operation.tool,
      description: '[' + operation.feature.manifest.displayName + '] ' + definition.description,
      inputSchema: withoutDialect(operation.inputSchema) as Tool['inputSchema'],
      ...(definition.outputSchema && { outputSchema: withoutDialect(definition.outputSchema) as Tool['outputSchema'] }),
      annotations: {
        readOnlyHint: definition.method === 'GET',
        destructiveHint: definition.method === 'DELETE',
        idempotentHint: definition.method !== 'POST',
        // 插件可能联网取数（行情、汇率），不能假定是封闭世界
        openWorldHint: true,
      },
      writes: definition.method !== 'GET',
    }
  })
}

function withoutDialect(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = schema
  return rest
}

// 每个连接绑定一个已鉴权的主体；MCP 层不做业务判断，权限仍由 app.call 按账户执法
export function createMcpServer(app: App, principal: Principal, features?: FeatureHost): Server {
  const server = new Server({ name: 'folio', version }, { capabilities: { tools: {} }, instructions })

  // 只读 Token 根本看不到写工具，免得 Agent 反复试探
  const visible = [...tools, ...featureTools(features)].filter((tool) => !tool.writes || mayWrite(principal, tool.name))
    .map(({ writes: _writes, ...tool }) => tool)

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: visible }))

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const name = request.params.name
    const plugin = features?.tool(name)
    if (!plugin && !Object.hasOwn(operations, name)) {
      throw new McpError(ErrorCode.InvalidParams, 'Unknown tool: ' + name)
    }
    try {
      const args = request.params.arguments ?? {}
      const output = plugin
        ? await features!.call(plugin, args, principal)
        : await app.call(name as Operation, args, principal)
      // 没声明 outputSchema 的插件工具只回文本：structuredContent 必须对得上声明，不声明就不给
      const structured = !plugin || plugin.definition.outputSchema
      return {
        content: [{ type: 'text', text: JSON.stringify(output) }],
        ...(structured && { structuredContent: output as Record<string, unknown> }),
      }
    } catch (error) {
      // 业务错误交给模型自己读懂并改正，而不是变成协议错误
      if (error instanceof FolioError) {
        return failure(error.code + ': ' + error.message)
      }
      report('mcp.error', { tool: name, message: error instanceof Error ? error.message : String(error) })
      return failure('internal: The tool failed unexpectedly')
    }
  })

  return server
}
