import { readFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { authOperations, systemOperations } from '@folio-ledger/spec'
import { handleAuth, handleRedirect } from './auth-routes.js'
import { FolioError, report, unauthorized } from './errors.js'
import { preflight, requireOriginForSession, RequestGuard, securityHeaders } from './guard.js'
import { fail, matchAuth, matchOperation, matchRedirect, queryOf, readJson, send } from './http.js'
import { maintenance } from './deletion.js'
import { createMcpServer } from './mcp.js'
import { createService, type Service } from './service.js'

// 无状态 Streamable HTTP：每个请求单独鉴权、单独建一个绑定该主体的 MCP 服务，不在进程里留会话
async function handleMcp(service: Service, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST')
    throw new FolioError(405, 'method_not_allowed', 'MCP is served statelessly; only POST is supported')
  }
  // 只认 Bearer Token：Cookie 会被浏览器自动带上，让网页能替用户调写工具
  if (request.headers.authorization === undefined) {
    response.setHeader('www-authenticate', 'Bearer')
    throw unauthorized()
  }
  const principal = await service.authenticator.authenticate(request.headers)
  const body = await readJson(request)
  const server = createMcpServer(service.app, principal, service.features)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  response.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(request, response, body)
}

export function createHandler(service: Service): RequestListener {
  const guard = new RequestGuard(service.config)
  const { app, authenticator } = service

  return async (request: IncomingMessage, response: ServerResponse) => {
    const started = Date.now()
    const method = request.method ?? 'GET'
    securityHeaders(response)
    try {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const redirectRoute = matchRedirect(method, url.pathname)
      const callback = redirectRoute?.name === 'finish_login' || redirectRoute?.name === 'finish_login_form'
      const { origin, cross } = guard.check(request, response, { anyOrigin: callback })
      if (method === 'OPTIONS') {
        if (!cross) {
          throw new FolioError(403, 'invalid_origin', 'Preflight requires an allowed cross-origin Origin')
        }
        preflight(response)
        return
      }

      if (redirectRoute) {
        await handleRedirect(service, redirectRoute.name, redirectRoute.params, url, request, response)
        report('request', { route: redirectRoute.name, status: response.statusCode, durationMs: Date.now() - started })
        return
      }

      if (service.config.mcp.enabled && url.pathname === service.config.mcp.path) {
        await handleMcp(service, request, response)
        report('request', { route: 'mcp', status: response.statusCode, durationMs: Date.now() - started })
        return
      }

      // 功能插件的路由与系统接口：同样先鉴权、同样的 CSRF 规则，再交给插件宿主
      const feature = service.features.match(method, url.pathname)
      const listPlugins = method === 'GET' && url.pathname === '/api/v1' + systemOperations.list_plugins.path
      if (feature || listPlugins) {
        const principal = await authenticator.authenticate(request.headers)
        requireOriginForSession(method, principal.method, origin)
        if (listPlugins) {
          send(response, 200, systemOperations.list_plugins.output.parse({ items: service.features.summary() }))
        } else {
          const body = method === 'GET' ? {} : await readJson(request)
          const query = Object.fromEntries(url.searchParams.entries())
          const input = { ...query, ...feature!.params, ...(typeof body === 'object' && body && !Array.isArray(body) ? body : {}) }
          const output = await service.features.call(feature!.operation, input, principal, { fromQuery: method === 'GET' })
          send(response, method === 'POST' ? 201 : 200, output)
        }
        report('request', {
          route: listPlugins ? 'list_plugins' : feature!.operation.tool, status: response.statusCode,
          durationMs: Date.now() - started, userId: principal.userId, method: principal.method,
        })
        return
      }

      const authRoute = matchAuth(method, url.pathname)
      const route = authRoute ? undefined : matchOperation(method, url.pathname)
      if (!authRoute && !route) {
        send(response, 404, { error: { code: 'not_found', message: 'No such route' } })
        return
      }
      // 只接受原生客户端的 JSON 请求，防止通过跨站表单植入会话或把 verifier 放入 URL。
      if (authRoute?.name === 'exchange_mobile_code'
        && (url.search || cross || !origin || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? ''))) {
        throw new FolioError(400, 'invalid_request', 'Expected same-origin JSON body')
      }
      if (authRoute?.name === 'provider_notification'
        && (url.search || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? ''))) {
        throw new FolioError(400, 'invalid_request', 'Expected a JSON notification body')
      }
      if ((authRoute?.name === 'delete_me' || authRoute?.name === 'deletion_challenge') &&
        (url.search || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? ''))) {
        throw new FolioError(400, 'invalid_request', 'Expected JSON body')
      }
      const isPublic = authRoute !== undefined && authOperations[authRoute.name].auth === 'public'
      const principal = isPublic ? undefined : await authenticator.authenticate(request.headers)
      if (principal) {
        requireOriginForSession(method, principal.method, origin)
      }
      const body = await readJson(request)
      if (authRoute?.name === 'provider_notification' && body && typeof body === 'object' && 'provider' in body) {
        throw new FolioError(400, 'invalid_request', 'Notification provider must come from the path')
      }
      const input = { ...queryOf(url), ...(authRoute ?? route)!.params, ...(typeof body === 'object' && body ? body : {}) }

      if (authRoute) {
        await handleAuth(service, authRoute.name, input, principal, response)
      } else {
        const output = await app.call(route!.name, input, principal!)
        send(response, method === 'POST' ? 201 : 200, output)
      }
      report('request', {
        route: (authRoute ?? route)!.name, status: response.statusCode, durationMs: Date.now() - started,
        ...(principal && { userId: principal.userId, method: principal.method }),
      })
    } catch (error) {
      fail(response, error)
      report('request.error', {
        status: response.statusCode,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

export interface RunningServer {
  server: Server
  url: string
  service: Service
  close(): Promise<void>
}

export async function start(configFile: string, options: { signals?: boolean } = {}): Promise<RunningServer> {
  const service = await createService(configFile)
  const { config, storage } = service
  const handler = createHandler(service)
  let server: Server
  try {
    server = config.tls
      ? createHttpsServer({ cert: await readFile(config.tls.certFile), key: await readFile(config.tls.keyFile) }, handler)
      : createHttpServer(handler)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => resolve())
    })
  } catch (error) {
    await storage.close()
    throw error
  }
  const address = server.address() as AddressInfo
  const host = address.family === 'IPv6' ? '[' + address.address + ']' : address.address
  const url = (config.tls ? 'https' : 'http') + '://' + host + ':' + address.port
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try { await maintenance(service) } catch { report('maintenance.failed') } finally { running = false }
  }, 60000).unref()
  let closing: Promise<void> | undefined
  const close = () => closing ??= new Promise<void>((resolve) => {
    clearInterval(timer)
    server.close(() => resolve())
    server.closeAllConnections?.()
  }).then(() => storage.close())
  if (options.signals) {
    process.once('SIGINT', () => { void close().then(() => process.exit(0)) })
    process.once('SIGTERM', () => { void close().then(() => process.exit(0)) })
  }
  report('listening', { url })
  return { server, url, service, close }
}

export async function serve(configFile: string): Promise<void> {
  await start(configFile, { signals: true })
}
