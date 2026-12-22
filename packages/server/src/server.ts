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
import { Limits, clientAddress } from './limits.js'
import { tables } from './schema.js'
import { McpOAuth } from './mcp-oauth.js'
import { mcpPrincipal } from './mcp-tokens.js'
import { createMcpServer } from './mcp.js'
import { createService, type Service } from './service.js'

// Only fixed labels and HTTP outcomes. OAuth URLs and forms contain credentials.
const oauthRoutes = new Map([
  ['/oauth/authorize', 'mcp.authorize'],
  ['/oauth/apple/callback', 'mcp.apple'],
  ['/oauth/decision', 'mcp.decision'],
  ['/oauth/token', 'mcp.token'],
])

// 无状态 Streamable HTTP：每个请求单独鉴权、单独建一个绑定该主体的 MCP 服务，不在进程里留会话
async function handleMcp(service: Service, request: IncomingMessage, response: ServerResponse,
  limits: Limits, oauth?: McpOAuth): Promise<void> {
  if (!request.headers.authorization) {
    response.setHeader('www-authenticate', oauth?.authenticate ?? 'Bearer')
    throw unauthorized()
  }
  const principal = await (oauth ? mcpPrincipal(service, request.headers.authorization)
    : service.authenticator.authenticate(request.headers)).catch(error => {
      if (error instanceof FolioError && error.status === 401) response.setHeader('www-authenticate', oauth?.authenticate ?? 'Bearer')
      throw error
    })
  if (oauth) limits.check(response, 'mcp-user:' + principal.userId, 180)
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST')
    throw new FolioError(405, 'method_not_allowed', 'MCP is served statelessly; only POST is supported')
  }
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
  const limits = new Limits()
  const notifications = new Limits(2000)
  const prod = service.config.production
  const oauth = service.config.mcp.enabled && service.config.mcp.oauth ? new McpOAuth(service) : undefined
  const inflight = { requests: 0, notifications: 0 }
  const guard = new RequestGuard(service.config)
  const { app, authenticator } = service

  return async (request: IncomingMessage, response: ServerResponse) => {
    const started = Date.now()
    const method = request.method ?? 'GET'
    const notify = request.url === '/api/v1/auth/apple/notifications' && method === 'POST'
    let login = false
    let oauthRoute: string | undefined
    const pool = notify ? 'notifications' : 'requests'
    inflight[pool]++
    securityHeaders(response)
    try {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (oauth) oauthRoute = oauthRoutes.get(url.pathname)
      login = /^\/api\/v1\/auth\/(apple\/(start|callback|finish)|mobile\/exchange)$/.test(url.pathname)
      const ip = clientAddress(request, prod || !!oauth)
      if (method === 'GET' && ['/internal/live', '/internal/ready'].includes(url.pathname)
        && request.socket.remoteAddress === '127.0.0.1' && request.headers.host?.split(':')[0] === '127.0.0.1'
        && !request.headers['x-folio-client-ip']) {
        if (url.pathname === '/internal/ready') await service.storage.transaction(db => db.select(tables.users, { limit: 1 }))
        send(response, 200, { ok: true })
        return
      }
      const applePost = !!oauth && url.pathname === '/oauth/apple/callback' && method === 'POST'
      if (prod) {
        if (inflight[pool] > (notify ? 12 : 128)) {
          response.setHeader('retry-after', 2)
          throw new FolioError(503, 'busy', 'Retry later')
        }
        if (notify) notifications.check(response, ip, 120)
        else limits.check(response, 'ip:' + ip, 1200)
        const origin = request.headers.origin
        if (origin !== undefined && origin !== service.config.publicUrl &&
            !(applePost && (origin === 'https://appleid.apple.com' || origin === 'null'))) {
          throw new FolioError(403, 'invalid_origin', 'Expected production origin')
        }
      }
      if ((prod || oauth) && request.headers.authorization !== undefined && !(oauth && url.pathname === '/mcp')) {
        throw unauthorized()
      }
      const redirectRoute = matchRedirect(method, url.pathname)
      const callback = redirectRoute?.name === 'finish_login' || redirectRoute?.name === 'finish_login_form'
      const { origin, cross } = guard.check(request, response, { anyOrigin: callback || applePost })
      if (oauth && await oauth.handle(request, response, url, ip)) {
        if (oauthRoute) report('request', { route: oauthRoute, status: response.statusCode, durationMs: Date.now() - started })
        return
      }
      if (method === 'OPTIONS') {
        if (!cross) {
          throw new FolioError(403, 'invalid_origin', 'Preflight requires an allowed cross-origin Origin')
        }
        preflight(response)
        return
      }

      if (redirectRoute) {
        if (prod) {
          limits.check(response, (callback ? 'callback:' : 'start:') + ip, 20)
          if (redirectRoute.params.provider !== 'apple' || url.searchParams.has('ticket') ||
            url.searchParams.get('mode') === 'link') throw new FolioError(404, 'not_found', 'No such route')
        }
        await handleRedirect(service, redirectRoute.name, redirectRoute.params, url, request, response,
          prod ? () => limits.check(response, 'signup:' + ip, 10, 3600) : undefined)
        report('request', { route: redirectRoute.name, status: response.statusCode, durationMs: Date.now() - started })
        return
      }

      if (service.config.mcp.enabled && url.pathname === service.config.mcp.path) {
        if (oauth) limits.check(response, 'mcp-ip:' + ip, 360)
        await handleMcp(service, request, response, limits, oauth)
        report('request', { route: 'mcp', status: response.statusCode, durationMs: Date.now() - started })
        return
      }

      // 功能插件的路由与系统接口：同样先鉴权、同样的 CSRF 规则，再交给插件宿主
      const feature = service.features.match(method, url.pathname)
      const listPlugins = method === 'GET' && url.pathname === '/api/v1' + systemOperations.list_plugins.path
      if (feature || listPlugins) {
        const principal = await authenticator.authenticate(request.headers)
        requireOriginForSession(method, principal.method, origin)
        if (prod) {
          limits.user(response, principal.userId, method, feature?.operation.tool ?? 'list_plugins')
          if (feature?.operation.tool === 'fx__refresh') throw new FolioError(403, 'forbidden', 'Background only')
        }
        if (listPlugins) {
          send(response, 200, systemOperations.list_plugins.output.parse({ items: service.features.summary() }))
        } else {
          const body = method === 'GET' ? {} : await readJson(request)
          const query = Object.fromEntries(url.searchParams.entries())
          const input = { ...query, ...(typeof body === 'object' && body && !Array.isArray(body) ? body : {}), ...feature!.params }
          const output = await service.features.call(feature!.operation, input, principal, { fromQuery: method === 'GET' })
          send(response, method === 'POST' ? 201 : 200, output)
        }
        report('request', {
          route: listPlugins ? 'list_plugins' : feature!.operation.tool, status: response.statusCode,
          durationMs: Date.now() - started, method: principal.method,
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
      if (prod && authRoute) {
        if (['create_link_ticket','delete_identity'].includes(authRoute.name)) throw new FolioError(404, 'not_found', 'No such route')
        if (authRoute.name === 'list_providers') limits.check(response, 'providers:' + ip, 60)
        if (authRoute.name === 'exchange_mobile_code') limits.check(response, 'exchange:' + ip, 10)
      }
      if ((authRoute?.name === 'delete_me' || authRoute?.name === 'deletion_challenge') &&
        (url.search || !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? ''))) {
        throw new FolioError(400, 'invalid_request', 'Expected JSON body')
      }
      const isPublic = authRoute !== undefined && authOperations[authRoute.name].auth === 'public'
      const principal = isPublic ? undefined : await authenticator.authenticate(request.headers)
      if (principal) {
        if (prod) limits.user(response, principal.userId, method, (authRoute ?? route)!.name)
        requireOriginForSession(method, principal.method, origin)
      }
      const body = await readJson(request)
      if (authRoute?.name === 'provider_notification' && body && typeof body === 'object' && 'provider' in body) {
        throw new FolioError(400, 'invalid_request', 'Notification provider must come from the path')
      }
      const input = { ...queryOf(url), ...(typeof body === 'object' && body ? body : {}), ...(authRoute ?? route)!.params }

      if (authRoute) {
        await handleAuth(service, authRoute.name, input, principal, response)
      } else {
        const output = await app.call(route!.name, input, principal!)
        send(response, method === 'POST' ? 201 : 200, output)
      }
      report('request', {
        route: (authRoute ?? route)!.name, status: response.statusCode, durationMs: Date.now() - started,
        ...(principal && { method: principal.method }),
      })
    } catch (error) {
      fail(response, error)
      report('request.error', {
        ...(login ? { route: 'login' } : oauthRoute ? { route: oauthRoute } : {}),
        status: response.statusCode,
        code: error instanceof FolioError ? error.code : 'internal', durationMs: Date.now() - started,
      })
    } finally {
      inflight[pool]--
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
    server.headersTimeout = 10000
    server.requestTimeout = 30000
    server.keepAliveTimeout = 5000
    server.maxConnections = 256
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
