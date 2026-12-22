import type { IncomingMessage, ServerResponse } from 'node:http'
import { authOperations, authRedirects, operations } from '@folio-ledger/spec'
import type { AuthOperation, AuthRedirect, Operation } from '@folio-ledger/spec'
import { FolioError, invalid } from './errors.js'

type Method = string
interface Compiled<N extends string> { name: N; method: Method; pattern: RegExp }

function compile<N extends string>(table: Record<N, { method: Method; path: string }>): Compiled<N>[] {
  return (Object.entries(table) as [N, { method: Method; path: string }][]).map(([name, definition]) => ({
    name, method: definition.method,
    pattern: new RegExp('^/api/v1' + definition.path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)') + '$'),
  }))
}

function finder<N extends string>(routes: Compiled<N>[]) {
  // 把路径里的 {param} 提取成入参，再与 query/body 合并后交给同一套校验
  return (method: string, pathname: string): { name: N; params: Record<string, string> } | undefined => {
    for (const route of routes) {
      const found = route.method === method ? route.pattern.exec(pathname) : null
      if (found) {
        return { name: route.name, params: { ...found.groups } as Record<string, string> }
      }
    }
    return undefined
  }
}

export const matchOperation = finder<Operation>(compile(operations))
export const matchAuth = finder<AuthOperation>(compile(authOperations))
export const matchRedirect = finder<AuthRedirect>(compile(authRedirects))

export function send(response: ServerResponse, status: number, body: unknown, cookies: string[] = []): void {
  const payload = JSON.stringify(body)
  if (cookies.length) {
    response.setHeader('set-cookie', cookies)
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
  response.end(payload)
}

// POST 回调用 303，浏览器跟随时改成 GET，不会把表单再提交一遍
export function redirect(response: ServerResponse, location: string, cookies: string[] = [], status: 302 | 303 = 302): void {
  if (cookies.length) {
    response.setHeader('set-cookie', cookies)
  }
  response.writeHead(status, { location, 'content-length': 0 })
  response.end()
}

export function fail(response: ServerResponse, error: unknown, cookies: string[] = []): void {
  // 流式响应（如 MCP）中途出错时头已发出，只能断开
  if (response.headersSent) {
    response.end()
    return
  }
  if (error instanceof FolioError) {
    send(response, error.status, { error: { code: error.code, message: error.message } }, cookies)
    return
  }
  send(response, 500, { error: { code: 'internal', message: 'Internal server error' } }, cookies)
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname
  const max = /^\/(?:api\/v1\/(?:auth|mcp)|oauth)\//.test(path) ? 32768 : 1_000_000
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    length += buffer.length
    if (length > max) {
      throw new FolioError(413, 'body_too_large', 'Request body is too large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

export async function readJson(request: IncomingMessage): Promise<unknown> {
  const body = await readBody(request)
  if (!body.length) {
    return {}
  }
  try {
    return JSON.parse(body.toString('utf8').replace(/^﻿/, ''))
  } catch {
    throw invalid('Request body must be JSON')
  }
}

export async function readForm(request: IncomingMessage, strict = false): Promise<Record<string, string>> {
  const body = await readBody(request)
  if (!body.length) {
    return {}
  }
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers['content-type'] ?? '')) {
    throw invalid('Callback body must be application/x-www-form-urlencoded')
  }
  const params = new URLSearchParams(body.toString('utf8'))
  if (strict && new Set(params.keys()).size !== params.size) throw invalid('Duplicate parameters')
  return Object.fromEntries(params)
}

export function queryOf(url: URL): Record<string, unknown> {
  const query: Record<string, unknown> = Object.fromEntries(url.searchParams.entries())
  // 查询串里只有字符串，分页参数要转回数字才能过 schema
  for (const key of ['limit', 'offset']) {
    if (typeof query[key] === 'string') {
      query[key] = Number(query[key])
    }
  }
  return query
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(';') ?? []) {
    const separator = part.indexOf('=')
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim()
    }
  }
  return undefined
}

export interface CookieNames {
  session: string
  oauth: string
  secure: boolean
}

// HTTPS 下用 __Host- 前缀：禁止子域写入同名 Cookie，堵住会话固定
export function cookieNames(secure: boolean): CookieNames {
  const prefix = secure ? '__Host-' : ''
  return { session: prefix + 'folio_session', oauth: prefix + 'folio_oauth', secure }
}

// 默认 Lax：顶层 GET 回调会带上 Cookie，跨站 POST 不会。
// form_post 提供方的回调就是跨站 POST，绑定 Cookie 只能用 None；浏览器只接受带 Secure 的 None，启动时已保证 HTTPS
export function cookie(names: CookieNames, name: string, value: string, maxAgeSeconds: number, sameSite: 'Lax' | 'None' = 'Lax'): string {
  return name + '=' + value + '; Path=/; HttpOnly; SameSite=' + sameSite + '; Max-Age=' + maxAgeSeconds + (names.secure ? '; Secure' : '')
}
