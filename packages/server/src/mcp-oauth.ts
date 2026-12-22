import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { FolioError } from './errors.js'
import { cookie, readCookie, readForm, readJson, redirect, send } from './http.js'
import { Limits } from './limits.js'
import { consent, loginFailure } from './mcp-consent.js'
import { readScope, editScope, editScopes, parseScopes, type McpScopes } from './mcp-permissions.js'
import { challenge, currentIdentity, issue, revoke, rotate, secret, type AppleLogin } from './mcp-tokens.js'
import { tables as t } from './schema.js'
import type { Service } from './service.js'
import { digestOf } from './session.js'
import { now, selectOne, uuid } from './store.js'

const callback = '/oauth/apple/callback'
const discovery = '/.well-known/oauth-protected-resource'
const metadata = '/.well-known/oauth-authorization-server'
const registration = z.object({
  client_name: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u).default('MCP Client'),
  redirect_uris: z.array(z.string().max(256)).min(1).max(16),
  token_endpoint_auth_method: z.literal('none').optional(),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
  response_types: z.array(z.literal('code')).optional(),
  scope: z.string().refine(value => !!parseScopes(value)).default(readScope),
})

// Exact HTTPS destinations from https://cursor.com/oauth/mcp-client.json.
// Grok Bot can submit legacy app schemes together with its web and desktop URLs.
// Omit those entries from the registered metadata. Never send codes to them.
const grokCallbacks = new Set([
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://www.cursor.com/bot/mcp/oauth/callback',
  'https://grok.com/connectors-oauth-exchange-code/',
])
const companionSchemes = new Set([
  'cursor://anysphere.cursor-mcp/oauth/callback',
  'grokbot://mcp/oauth/callback',
])

function registeredRedirects(uris: string[], grokBot: boolean) {
  const cloud = grokBot && uris.some(uri => grokCallbacks.has(uri))
  if (!cloud && uris.length > 5) return
  const accepted = new Set<string>()
  for (const uri of uris) {
    if (loopback(uri) || (cloud && grokCallbacks.has(uri))) accepted.add(uri)
    else if (!cloud || !companionSchemes.has(uri)) return
  }
  return accepted.size ? [...accepted] : undefined
}

function loopback(raw: string) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}\/[\w./~-]*$/.test(raw)) return false
  try {
    const url = new URL(raw)
    return url.href === raw && Number(url.port) >= 1024
  } catch { return false }
}

type Flow = {
  client: string; name: string; redirect: string; state: string; challenge: string
  started: string; nonce: string; binding: string; canChooseEdit: boolean
}
type Approved = Flow & { login: AppleLogin }
type Pending = { kind: 'apple'; flow: Flow } | { kind: 'decision'; flow: Approved }
  | { kind: 'code'; flow: Approved & { granted: McpScopes } }
const bad = (response: ServerResponse, error = 'invalid_request') => send(response, 400, { error })

export class McpOAuth {
  // Per-process, single-use browser transactions. Restarts discard incomplete logins.
  private readonly pending = new Map<string, Pending & { until: number }>()
  private readonly limits = new Limits()
  private readonly origin: string
  private readonly resource: string
  private readonly cookieName: string
  constructor(private readonly service: Service) {
    this.origin = service.config.publicUrl!
    this.resource = this.origin + '/mcp'
    this.cookieName = (service.cookies.secure ? '__Host-' : '') + 'folio_mcp'
  }

  get authenticate() {
    return 'Bearer resource_metadata="' + this.origin + discovery + '/mcp", scope="' + readScope + '"'
  }

  private put(item: Pending) {
    const value = secret()
    this.pending.set(digestOf(value), { ...item, until: Date.now() + (item.kind === 'code' ? 60000 : 300000) })
    return value
  }

  private take(key: string, kind: Pending['kind'], request?: IncomingMessage) {
    const digest = digestOf(key)
    const item = this.pending.get(digest)
    if (!item || item.kind !== kind || item.until <= Date.now()) return
    if (request && item.flow.binding !== digestOf(readCookie(request.headers.cookie, this.cookieName) ?? '')) return
    this.pending.delete(digest)
    return item
  }

  private async register(request: IncomingMessage, response: ServerResponse) {
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) return bad(response)
    const parsed = registration.safeParse(await readJson(request))
    if (!parsed.success) return bad(response, 'invalid_client_metadata')
    const { client_name } = parsed.data
    const redirect_uris = registeredRedirects(parsed.data.redirect_uris, this.service.config.mcp.grokBot)
    if (!redirect_uris) return bad(response, 'invalid_redirect_uri')
    const scope = parseScopes(parsed.data.scope)!
    const id = uuid()
    const expires = new Date(Date.now() + 30 * 86400000).toISOString()
    await this.service.storage.transaction(db => db.insert(t.mcpClients, {
      id, name: client_name, scope, redirects: JSON.stringify(redirect_uris), expires_at: expires,
    }))
    send(response, 201, { client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name, redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none', response_types: ['code'], scope })
  }

  private async authorize(response: ServerResponse, params: URLSearchParams) {
    const p = Object.fromEntries(params)
    if (new Set(params.keys()).size !== params.size || p.response_type !== 'code' ||
        !p.client_id || !p.redirect_uri || !p.state || p.state.length > 1024 ||
        p.code_challenge_method !== 'S256' || !p.code_challenge || !/^[\w-]{43}$/.test(p.code_challenge)) return bad(response)
    if (p.resource !== this.resource) return bad(response, 'invalid_target')
    const requested = parseScopes(p.scope ?? readScope)
    if (!requested) return bad(response, 'invalid_scope')
    const client = await this.service.storage.transaction(db => selectOne(db, t.mcpClients,
      { id: p.client_id!, expires_at: { gt: now() } }))
    if (!client || !registeredRedirects(JSON.parse(String(client.redirects)), this.service.config.mcp.grokBot)
      ?.includes(p.redirect_uri)) return bad(response)
    if (requested === editScopes && client.scope !== editScopes) return bad(response, 'invalid_scope')
    // Grok uses the initial read-only challenge even for interactive sign-in.
    // Only the owner can choose a wider grant, on the bound consent form
    // for an exact registered cloud callback (RFC 6749 §3.3). Never on refresh.
    const canChooseEdit = requested === editScopes ||
      (this.service.config.mcp.grokBot && grokCallbacks.has(p.redirect_uri))
    if (this.pending.size >= 2048) return send(response, 503, { error: 'temporarily_unavailable' })
    const binding = secret()
    const nonce = secret()
    const state = this.put({ kind: 'apple', flow: {
      canChooseEdit, client: p.client_id, name: String(client.name), redirect: p.redirect_uri, state: p.state,
      challenge: p.code_challenge, nonce, binding: digestOf(binding), started: now(),
    } })
    const web = this.service.identity.provider('apple').provider.webLogin!
    const location = await web.authorizationUrl({ redirectUri: this.origin + callback, state, nonce, codeChallenge: '' })
    redirect(response, location, [cookie(this.service.cookies, this.cookieName, binding, 300, this.service.cookies.secure ? 'None' : 'Lax')])
  }

  private finish(response: ServerResponse, flow: Flow, code?: string, browserReturn = false) {
    const url = new URL(flow.redirect)
    url.searchParams.set('state', flow.state)
    if (code) url.searchParams.set('code', code)
    else url.searchParams.set('error', 'access_denied')
    const clear = [cookie(this.service.cookies, this.cookieName, '', 0)]
    // Only a bound approval for an exact cloud callback can opt into a
    // same-origin response. Never take a destination from the decision body.
    if (browserReturn && code && grokCallbacks.has(flow.redirect)) {
      return send(response, 200, { redirect: url.href }, clear)
    }
    redirect(response, url.href, clear, 303)
  }

  private async apple(request: IncomingMessage, response: ServerResponse, form: Record<string, string>) {
    const item = this.take(form.state ?? '', 'apple', request)
    if (!item) return loginFailure(response, this.service.config.production, '本次授权已失效，请回到应用重新连接。')
    const { flow } = item
    if (form.error || !form.code) return this.finish(response, flow)
    const web = this.service.identity.provider('apple').provider.webLogin!
    const profile = await web.exchange({ redirectUri: this.origin + callback, params: { code: form.code },
      nonce: flow.nonce, codeVerifier: '' }).catch(() => undefined)
    if (!profile?.subject) return loginFailure(response, this.service.config.production, 'Apple 登录未完成，请回到应用重新连接。')
    // Match only a verified subject, never an email, name or caller-supplied account ID.
    const found = await this.service.storage.transaction(async db => {
      const identity = await selectOne(db, t.identities, { provider: 'apple', subject: profile.subject })
      if (!identity || String(identity.created_at) > flow.started) return
      const login = { identityId: String(identity.id), started: flow.started }
      const owner = await currentIdentity(db, login)
      const user = owner && await selectOne(db, t.users, { id: owner.userId })
      if (user) return { login, user: String(user.name) }
    })
    if (!found) return loginFailure(response, this.service.config.production,
      this.service.config.production ? '请先用同一个 Apple 账户登录有数，再回来连接。' : '请先用同一个 Apple 账户登录有数测试版，再回来连接。')
    const ticket = this.put({ kind: 'decision', flow: { ...flow, login: found.login } })
    consent(response, this.service.config.production, found.user, flow.name, flow.redirect, ticket, flow.canChooseEdit)
  }

  private async token(response: ServerResponse, form: Record<string, string>) {
    if (!form.client_id || form.client_secret !== undefined) return bad(response, 'invalid_client')
    if (form.resource !== this.resource && !(form.grant_type === 'refresh_token' && form.resource === undefined)) return bad(response, 'invalid_target')
    const requested = form.scope === undefined ? undefined : parseScopes(form.scope)
    if (form.scope !== undefined && !requested) return bad(response, 'invalid_scope')
    const client = form.client_id
    if (form.grant_type !== 'authorization_code' && form.grant_type !== 'refresh_token') return bad(response, 'unsupported_grant_type')
    const result = await this.service.storage.transaction(async db => {
      if (!await selectOne(db, t.mcpClients, { id: client, expires_at: { gt: now() } })) return
      if (form.grant_type === 'refresh_token') {
        if (form.refresh_token) return rotate(db, client, this.resource, form.refresh_token, requested)
        return
      }
      const item = this.take(form.code ?? '', 'code')
      if (item?.kind !== 'code' || item.flow.client !== client || item.flow.redirect !== form.redirect_uri ||
          !form.code_verifier || !/^[\w.~\-]{43,128}$/.test(form.code_verifier) ||
          challenge(form.code_verifier) !== item.flow.challenge) return
      if (requested === editScopes && item.flow.granted !== editScopes) return 'invalid_scope'
      return issue(db, client, this.resource, item.flow.login, requested ?? item.flow.granted)
    })
    if (result === 'invalid_scope') return bad(response, result)
    if (!result) return bad(response, 'invalid_grant')
    send(response, 200, result)
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL, ip: string) {
    const path = url.pathname
    const base = this.origin
    if (request.method === 'GET' && [discovery, discovery + '/mcp'].includes(path)) {
      send(response, 200, { resource: this.resource, authorization_servers: [base], scopes_supported: [readScope],
        bearer_methods_supported: ['header'] })
      return true
    }
    if (request.method === 'GET' && path === metadata) {
      send(response, 200, { issuer: base, authorization_endpoint: base + '/oauth/authorize',
        registration_endpoint: base + '/oauth/register', token_endpoint: base + '/oauth/token',
        revocation_endpoint: base + '/oauth/revoke', scopes_supported: [readScope, editScope], response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'] })
      return true
    }
    if (!path.startsWith('/oauth/')) return false
    const route = request.method + ' ' + path
    this.limits.check(response, 'all:' + ip, 120)
    if (path === '/oauth/register') this.limits.check(response, 'register:' + ip, 10)
    if (path === '/oauth/token') this.limits.check(response, 'token:' + ip, 45)
    if (path === '/oauth/authorize') this.limits.check(response, 'authorize:' + ip, 20)
    for (const [key, value] of this.pending) if (value.until <= Date.now()) this.pending.delete(key)
    try {
      if (request.headers.authorization || (url.search && route !== 'GET /oauth/authorize')) bad(response)
      else if (route === 'GET /oauth/authorize') await this.authorize(response, url.searchParams)
      else if (route === 'POST /oauth/register') await this.register(request, response)
      else if (request.method === 'POST') {
        const form = await readForm(request, true)
        if (path === callback) await this.apple(request, response, form)
        else if (path === '/oauth/decision') {
          if (request.headers.origin !== base) { send(response, 403, { error: 'access_denied' }); return true }
          const item = this.take(form.ticket ?? '', 'decision', request)
          if (item?.kind !== 'decision') loginFailure(response, this.service.config.production, '本次授权已失效，请回到应用重新连接。')
          else if (form.decision !== 'allow') this.finish(response, item.flow)
          else {
            if (form.access === 'edit' && !item.flow.canChooseEdit) {
              bad(response, 'invalid_scope')
              return true
            }
            const granted = form.access === 'edit' ? editScopes : readScope
            const code = this.put({ kind: 'code', flow: { ...item.flow, granted } })
            this.finish(response, item.flow, code, request.headers['x-folio-return'] === 'navigation')
          }
        } else if (path === '/oauth/token') await this.token(response, form)
        else if (path === '/oauth/revoke' && form.client_id && form.token) {
          await this.service.storage.transaction(db => revoke(db, form.client_id!, form.token!))
          send(response, 200, {})
        } else bad(response)
      } else send(response, 404, { error: 'not_found' })
    } catch (error) {
      if (error instanceof FolioError && error.status === 400) bad(response)
      else throw error
    }
    return true
  }
}
