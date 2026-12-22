import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { report } from './errors.js'
import { createMcpServer } from './mcp.js'
import { createService } from './service.js'

// stdio 下 stdout 是协议通道，任何日志都只能走 stderr（report 已是如此）
function tokenFromEnv(): string {
  const token = process.env.FOLIO_TOKEN?.trim()
  if (!token) {
    throw new Error('Set FOLIO_TOKEN to a Folio token, e.g. one from "folio token create agent --read-only"')
  }
  return token
}

function untilClosed(transport: { onclose?: () => void }, cleanup: () => Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (!done) {
        done = true
        void cleanup().finally(resolve)
      }
    }
    transport.onclose = finish
    process.stdin.once('end', finish)
    process.once('SIGINT', finish)
    process.once('SIGTERM', finish)
  })
}

// 本机模式：进程内直接打开存储，与 folio serve 共用同一套鉴权和 app.call；仍要求 Token，好让只读范围和审计照常生效
export async function serveStdio(configFile: string): Promise<void> {
  const token = tokenFromEnv()
  const service = await createService(configFile)
  try {
    if (service.config.production) throw new Error('Production MCP requires HTTP OAuth')
    if (!service.config.mcp.enabled) {
      throw new Error('MCP is disabled in ' + service.config.filename + ' (mcp.enabled: false)')
    }
    const principal = await service.authenticator.authenticate({ authorization: 'Bearer ' + token })
    const server = createMcpServer(service.app, principal, service.features)
    const transport = new StdioServerTransport()
    await server.connect(transport)
    report('mcp.stdio', { userId: principal.userId, readOnly: principal.readOnly ? 1 : 0 })
    await untilClosed(transport, async () => {
      await server.close().catch(() => {})
    })
  } finally {
    await service.storage.close()
  }
}

// 远程模式：把桌面 Agent 的 stdio 原样转发到远端 /mcp，适合服务跑在 NAS 或云上
export async function bridgeStdio(target: string): Promise<void> {
  const token = tokenFromEnv()
  const url = new URL(target)
  if (url.pathname === '/' || url.pathname === '') {
    url.pathname = '/mcp'
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Refusing to send a token over plain HTTP to ' + url.host + '; use https')
  }
  const remote = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer ' + token } } })
  const local = new StdioServerTransport()

  local.onmessage = (message: JSONRPCMessage) => {
    remote.send(message).catch((error: unknown) => {
      // 远端失败时给请求回一个错误，否则 Agent 会一直等不到响应
      if (isJSONRPCRequest(message)) {
        void local.send({
          jsonrpc: '2.0', id: message.id,
          error: { code: -32000, message: 'Folio server request failed: ' + (error instanceof Error ? error.message : String(error)) },
        })
      }
    })
  }
  remote.onmessage = (message: JSONRPCMessage) => {
    void local.send(message)
  }
  remote.onerror = (error: Error) => report('mcp.bridge_error', { message: error.message })

  await remote.start()
  await local.start()
  report('mcp.bridge', { url: url.origin + url.pathname })
  await untilClosed(local, async () => {
    await remote.close().catch(() => {})
  })
}
