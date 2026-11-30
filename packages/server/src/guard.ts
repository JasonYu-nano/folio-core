import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Config } from './config.js'
import { FolioError } from './errors.js'

const loopback = ['localhost', '127.0.0.1', '[::1]']
const wildcard = new Set(['0.0.0.0', '::', '[::]'])

function hostnameOf(value: string): string | undefined {
  try {
    return new URL('http://' + value).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

const bracket = (host: string) => host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host

// Host 与 Origin 都要校验：前者挡 DNS rebinding，后者挡跨站页面借用浏览器里的 Cookie
export class RequestGuard {
  private readonly hosts: Set<string>
  private readonly crossOrigins: Set<string>
  private readonly selfOrigins: Set<string>
  private readonly scheme: string

  constructor(config: Pick<Config, 'host' | 'publicUrl' | 'allowedHosts' | 'allowedOrigins' | 'tls'>) {
    this.scheme = config.tls ? 'https' : 'http'
    const hosts = [...loopback, ...config.allowedHosts]
    if (!wildcard.has(config.host)) {
      hosts.push(bracket(config.host))
    }
    if (config.publicUrl) {
      hosts.push(new URL(config.publicUrl).host)
    }
    this.hosts = new Set(hosts.map(hostnameOf).filter((value): value is string => Boolean(value)))
    this.crossOrigins = new Set(config.allowedOrigins)
    this.selfOrigins = new Set(config.publicUrl ? [config.publicUrl] : [])
  }

  // anyOrigin 只给 OAuth 回调：它本就来自提供方的域名，靠一次性 state + 浏览器绑定 Cookie 防伪造，不靠 Origin
  check(request: IncomingMessage, response: ServerResponse, options: { anyOrigin?: boolean } = {}): { origin?: string; cross: boolean } {
    const host = request.headers.host
    const hostname = host ? hostnameOf(host) : undefined
    if (!hostname || !this.hosts.has(hostname)) {
      throw new FolioError(403, 'invalid_host', 'Host header is not allowed')
    }
    const origin = request.headers.origin
    if (origin === undefined || options.anyOrigin) {
      return { cross: false }
    }
    if (this.selfOrigins.has(origin) || origin === this.scheme + '://' + host) {
      return { origin, cross: false }
    }
    if (this.crossOrigins.has(origin)) {
      response.setHeader('access-control-allow-origin', origin)
      response.setHeader('access-control-allow-credentials', 'true')
      response.setHeader('vary', 'Origin')
      return { origin, cross: true }
    }
    throw new FolioError(403, 'invalid_origin', 'Origin is not allowed')
  }
}

export function preflight(response: ServerResponse): void {
  response.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE')
  response.setHeader('access-control-allow-headers', 'authorization, content-type')
  response.setHeader('access-control-max-age', '600')
  response.writeHead(204)
  response.end()
}

export function securityHeaders(response: ServerResponse): void {
  // 财务数据不进任何缓存；跳转出去时不带 Referer，免得 URL 里的票据外泄
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.setHeader('referrer-policy', 'no-referrer')
}

// Cookie 会被浏览器自动带上，所以会话凭据的写请求必须带 Origin；Token 不会被自动携带，不受此限
export function requireOriginForSession(method: string, principalMethod: string, origin: string | undefined): void {
  if (principalMethod === 'session' && method !== 'GET' && method !== 'HEAD' && origin === undefined) {
    throw new FolioError(403, 'invalid_origin', 'Origin header is required for cookie-authenticated writes')
  }
}
