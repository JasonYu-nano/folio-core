import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { IdentityPlugin, IdentityProfile, IdentityProvider, SecretRef, Storage, StorageSession } from '@folio-ledger/plugin-sdk'
import type { Principal } from '@folio-ledger/spec'
import { audit, actor } from './audit.js'
import type { TokenStore } from './auth.js'
import { isLocalOnly } from './config.js'
import type { Config } from './config.js'
import { conflict, FolioError, invalid, missing, report, unauthorized } from './errors.js'
import { loadPlugin } from './plugins.js'
import { tables } from './schema.js'
import { createSession, digestOf } from './session.js'
import { selectOne, uuid } from './store.js'
import { registerUser } from './users.js'

const stateTtl = 10 * 60 * 1000
const loginKey = (provider: string, subject: string) => digestOf(JSON.stringify([provider, subject]))
const invalidState = () => new FolioError(400, 'invalid_state', 'Login state is missing, expired or belongs to another browser')
const unnamedUser = '用户'

function profileName(value: string | null | undefined): string | null {
  const name = value?.trim().slice(0, 128)
  return name && !/\p{Cc}/u.test(name) ? name : null
}

// 只有原登录渠道可以补全自动注册的默认名。即使用户主动改回了「用户」，也保留其选择。
async function fillDefaultName(session: StorageSession, userId: string, provider: string, name: string) {
  const where = { id: userId, name: unnamedUser }
  if (name === unnamedUser || !await selectOne(session, tables.users, where)) return
  const actor = { user_id: userId, outcome: 'ok' }
  if (!await selectOne(session, tables.audit, { ...actor, action: 'auth.register', target: provider })
    || await selectOne(session, tables.audit, { ...actor, action: 'auth.update_me' })) return
  await session.update(tables.users, where, { name })
  await audit(session, { userId, action: 'auth.fill_default_name', target: provider, outcome: 'ok' })
}

export interface LoadedProvider {
  id: string
  displayName: string
  provider: IdentityProvider
}

export async function readSecret(ref: SecretRef, configDir: string): Promise<string> {
  if ((ref.file === undefined) === (ref.env === undefined)) {
    throw new Error('A secret must reference exactly one of file or env')
  }
  let value: string | undefined
  if (ref.file !== undefined) {
    value = (await readFile(isAbsolute(ref.file) ? ref.file : resolve(configDir, ref.file), 'utf8')).replace(/^﻿/, '')
  } else {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref.env!)) {
      throw new Error('Invalid environment variable name for secret')
    }
    value = process.env[ref.env!]
  }
  value = value?.trim()
  if (!value) {
    throw new Error('Secret is empty: ' + (ref.file ?? ref.env))
  }
  return value
}

// 任一已启用的登录方式加载失败都让服务起不来，不悄悄少一个登录入口
export async function loadProviders(config: Config): Promise<{ providers: Map<string, LoadedProvider>; secrets: Set<string> }> {
  const loaded = new Map<string, LoadedProvider>()
  // 记下经内核发放的密钥：插件报错时可能把它拼进消息，落审计前要按值抹掉
  const secrets = new Set<string>()
  const localOnly = isLocalOnly(config)
  for (const [id, entry] of Object.entries(config.auth.providers)) {
    if (!entry.enabled) {
      continue
    }
    const { module, manifest } = await loadPlugin(entry.package, config.directory, 'identity', { localOnly })
    if (manifest.devOnly) {
      // 开发专用的登录方式不验证任何人，每次启动都在日志里亮出来，免得被忘在配置里
      report('auth.dev_provider_enabled', { provider: id })
    }
    const plugin = module.default as IdentityPlugin | undefined
    if (!plugin || typeof plugin.open !== 'function') {
      throw new Error('Identity plugin does not export open(): ' + entry.package)
    }
    const provider = await plugin.open(entry.config, {
      configDir: config.directory,
      fetch: globalThis.fetch,
      readSecret: async (ref) => {
        const value = await readSecret(ref, config.directory)
        secrets.add(value)
        return value
      },
    })
    if (typeof provider?.authorizationUrl !== 'function' || typeof provider.exchange !== 'function') {
      throw new Error('Identity plugin returned an invalid provider: ' + entry.package)
    }
    loaded.set(id, { id, displayName: manifest.displayName, provider })
  }
  return { providers: loaded, secrets }
}

const hex = (bytes: number) => randomBytes(bytes).toString('hex')

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

export interface StartResult { location: string; binding: string; crossSite: boolean }
export interface FinishResult { location: string; session?: { secret: string; maxAge: number } }

export class IdentityService {
  private readonly publicOrigin: string

  constructor(
    private readonly storage: Storage,
    private readonly providers: Map<string, LoadedProvider>,
    private readonly tokens: TokenStore,
    private readonly config: Pick<Config, 'publicUrl' | 'allowedOrigins' | 'auth'>,
    private readonly secrets: ReadonlySet<string> = new Set(),
  ) {
    this.publicOrigin = config.publicUrl ?? 'http://localhost'
  }

  private redact(message: string): string {
    let text = message
    for (const secret of this.secrets) {
      text = text.split(secret).join('[redacted]')
    }
    return text
  }

  list() {
    return [...this.providers.values()].map(({ id, displayName }) => ({ id, displayName }))
  }

  async receiveNotification(providerId: string, payload: string): Promise<void> {
    const { provider } = this.provider(providerId)
    if (!provider.verifyNotification) throw missing('Notification endpoint')
    // 先验签，再进事务。通知不使用浏览器登录态，也不能由客户端指定要退出的用户。
    const event = await provider.verifyNotification(payload).catch((error: unknown) => {
      if ((error as { code?: string })?.code === 'invalid_notification') throw invalid('Invalid identity notification')
      throw new FolioError(503, 'provider_unavailable', 'Unable to verify identity notification')
    })
    if (!event) return
    if (!event.subject || event.subject.length > 255 || !Number.isSafeInteger(event.revokedAt)
      || event.revokedAt <= 0 || event.revokedAt > Date.now() + 60_000) {
      throw invalid('Invalid identity notification')
    }
    const id = loginKey(providerId, event.subject)
    const revokedAt = new Date(event.revokedAt).toISOString()
    await this.storage.transaction(async (session) => {
      // 每个提供方身份只存最新撤销时间，重复或延迟通知不能影响重新授权后的登录。
      const last = await selectOne(session, tables.revocations, { id })
      if (last && (last.revoked_at as string) >= revokedAt) return
      if (last) await session.update(tables.revocations, { id }, { revoked_at: revokedAt })
      else await session.insert(tables.revocations, { id, revoked_at: revokedAt })
      const where = { login_key: id, login_started_at: { lte: revokedAt } }
      await session.delete(tables.mobileCodes, where)
      await session.delete(tables.sessions, where)
      const identity = await selectOne(session, tables.identities, { provider: providerId, subject: event.subject })
      if (identity) {
        await audit(session, { userId: identity.user_id as string, action: 'auth.consent_revoked', target: providerId, outcome: 'ok' })
      }
    })
  }

  private provider(id: string): LoadedProvider {
    const found = this.providers.get(id)
    if (!found) {
      throw missing('Identity provider')
    }
    return found
  }

  private redirectUri(provider: string): string {
    return this.publicOrigin + '/api/v1/auth/' + provider + '/callback'
  }

  // 只允许跳回本站或 allowedOrigins，防开放重定向
  returnTo(value: string | null | undefined): string {
    const fallback = this.publicOrigin + '/'
    if (!value) {
      return fallback
    }
    try {
      const url = new URL(value, this.publicOrigin)
      if (url.origin === this.publicOrigin || this.config.allowedOrigins.includes(url.origin)) {
        return url.href
      }
    } catch {
      // 非法 URL 一律回到首页
    }
    return fallback
  }

  private withError(location: string, code: string): string {
    const url = new URL(location)
    url.searchParams.set('auth_error', code)
    return url.href
  }

  async start(
    input: { provider: string; mode: 'login' | 'link'; ticket?: string; returnTo?: string; mobileChallenge?: string },
    current: Principal | undefined,
  ): Promise<StartResult> {
    const { provider } = this.provider(input.provider)
    const mobileCallback = this.config.auth.mobileCallback
    if (input.mobileChallenge && !mobileCallback) {
      throw invalid('Mobile sign-in is not configured')
    }
    if (provider.responseMode === 'native' && !input.mobileChallenge) {
      throw invalid('This provider requires native mobile sign-in')
    }
    if (input.mobileChallenge && (input.mode !== 'login' || input.ticket || input.returnTo)) {
      throw invalid('Mobile sign-in cannot be combined with linking or a web redirect')
    }
    const now = Date.now()
    const state = hex(32)
    const binding = hex(32)
    const codeVerifier = randomBytes(32).toString('base64url')
    const nonce = hex(16)
    await this.storage.transaction(async (session) => {
      let linkUser: string | null = null
      let returnTo = input.returnTo
      if (input.ticket) {
        // 票据一次性：查到即删，过期或换了提供方都作废
        const ticket = await selectOne(session, tables.linkTickets, { digest: digestOf(input.ticket) })
        if (ticket) {
          await session.delete(tables.linkTickets, { id: ticket.id as string })
        }
        if (!ticket || ticket.provider !== input.provider || Date.parse(ticket.expires_at as string) <= now) {
          throw new FolioError(400, 'invalid_ticket', 'Link ticket is invalid or expired')
        }
        linkUser = ticket.user_id as string
        returnTo ??= (ticket.return_to as string | null) ?? undefined
      } else if (input.mode === 'link') {
        if (!current) {
          throw unauthorized()
        }
        linkUser = current.userId
      }
      for (const row of await session.select(tables.loginStates)) {
        if (Date.parse(row.expires_at as string) <= now) {
          await session.delete(tables.loginStates, { id: row.id as string })
        }
      }
      await session.insert(tables.loginStates, {
        id: state, provider: input.provider, binding: digestOf(binding), mode: linkUser ? 'link' : 'login',
        user_id: linkUser, code_verifier: codeVerifier, nonce,
        return_to: input.mobileChallenge
          ? mobileCallback + '?state=' + input.mobileChallenge
          : this.returnTo(returnTo),
        created_at: new Date(now).toISOString(), expires_at: new Date(now + stateTtl).toISOString(),
      })
    })
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const location = await provider.authorizationUrl({
      redirectUri: this.redirectUri(input.provider), state, nonce, codeChallenge,
    })
    return { location, binding, crossSite: provider.responseMode === 'form_post' }
  }

  async finish(providerId: string, params: Record<string, string>, binding: string | undefined, formOnly: boolean): Promise<FinishResult> {
    const { provider } = this.provider(providerId)
    if (provider.responseMode === 'native' && !formOnly) {
      throw invalid('Native credentials must be posted in the form body')
    }
    const state = params.state
    if (!state || !/^[a-f0-9]{64}$/.test(state) || !binding || !/^[a-f0-9]{64}$/.test(binding)) {
      throw invalidState()
    }
    // 先消费 state 再联网：网络调用不能占着 SQLite 的写锁
    const row = await this.storage.transaction(async (session) => {
      const found = await selectOne(session, tables.loginStates, { id: state })
      if (found) {
        await session.delete(tables.loginStates, { id: state })
      }
      return found
    })
    if (!row || row.provider !== providerId || Date.parse(row.expires_at as string) <= Date.now()
      || !sameHex(digestOf(binding), row.binding as string)) {
      throw invalidState()
    }
    const mode = row.mode as 'login' | 'link'
    const linkUser = (row.user_id as string | null) ?? null
    const location = row.return_to as string
    const mobileCallback = this.config.auth.mobileCallback
    const mobile = mobileCallback && location.startsWith(mobileCallback + '?state=')
    if (!mobile && !/^https?:/.test(location)) throw invalidState()
    if (provider.responseMode === 'native' && (mode !== 'login' || !mobile)) {
      throw invalidState()
    }
    const action = mode === 'link' ? 'auth.link' : 'auth.login'

    let profile: IdentityProfile
    try {
      profile = await provider.exchange({
        redirectUri: this.redirectUri(providerId), params,
        codeVerifier: row.code_verifier as string, nonce: row.nonce as string,
      })
    } catch (error) {
      const denied = (error as { code?: unknown }).code === 'access_denied'
      await this.record({ userId: linkUser, action, target: providerId, outcome: denied ? 'denied' : 'failed',
        detail: this.redact(error instanceof Error ? error.message : String(error)) })
      return { location: this.withError(location, denied ? 'access_denied' : 'provider_error') }
    }
    if (typeof profile?.subject !== 'string' || !profile.subject || profile.subject.length > 255) {
      await this.record({ userId: linkUser, action, target: providerId, outcome: 'failed', detail: 'Provider returned no subject' })
      return { location: this.withError(location, 'provider_error') }
    }

    const login = { key: loginKey(providerId, profile.subject), startedAt: row.created_at as string }
    return this.storage.transaction(async (session) => {
      // 通知可能在第三方授权或验签期间到达。撤销前发起的流程不能再创建账户或签发凭据。
      const revoked = await selectOne(session, tables.revocations, { id: login.key })
      if (revoked && (revoked.revoked_at as string) >= login.startedAt) throw invalidState()
      const identity = await selectOne(session, tables.identities, { provider: providerId, subject: profile.subject })
      // Apple 可能只在授权时提供一次姓名，后续空回调不能清掉已保存的姓名。
      const name = profileName(profile.name) ?? profileName(identity?.name as string | null | undefined)
      let userId: string
      if (mode === 'link') {
        if (!linkUser || !await selectOne(session, tables.users, { id: linkUser })) {
          return { location: this.withError(location, 'invalid_state') }
        }
        if (identity && identity.user_id !== linkUser) {
          await audit(session, { userId: linkUser, action, target: providerId, outcome: 'denied', detail: 'Identity belongs to another user' })
          return { location: this.withError(location, 'identity_in_use') }
        }
        userId = linkUser
      } else if (identity) {
        userId = identity.user_id as string
        if (name) await fillDefaultName(session, userId, providerId, name)
      } else if (this.config.auth.registration === 'open') {
        userId = (await registerUser(session, name ?? unnamedUser)).id
        await audit(session, { userId, action: 'auth.register', target: providerId, outcome: 'ok' })
      } else {
        await audit(session, { action, target: providerId, outcome: 'denied', detail: 'Identity is not linked to any user' })
        return { location: this.withError(location, 'not_linked') }
      }

      const stamp = new Date().toISOString()
      const details = { email: profile.email ?? null, name, last_used_at: stamp }
      if (identity) {
        await session.update(tables.identities, { id: identity.id as string }, details)
      } else {
        await session.insert(tables.identities, {
          id: uuid(), user_id: userId, provider: providerId, subject: profile.subject, created_at: stamp, ...details,
        })
      }
      // 系统浏览器和原生客户端不共享 Cookie。回调只携带短效授权码，客户端另行证明持有 verifier。
      if (mobile) {
        const code = hex(32)
        const now = Date.now()
        for (const old of await session.select(tables.mobileCodes)) {
          if (Date.parse(old.expires_at as string) <= now) {
            await session.delete(tables.mobileCodes, { id: old.id as string })
          }
        }
        await session.insert(tables.mobileCodes, {
          id: digestOf(code), user_id: userId, provider: providerId,
          login_key: login.key, login_started_at: login.startedAt,
          challenge: new URL(location).searchParams.get('state')!, expires_at: new Date(now + 60_000).toISOString(),
        })
        return { location: location + '&code=' + code }
      }
      // 每次登录都换新会话，不复用旧的，避免会话固定
      const created = await createSession(session, userId, providerId, this.config.auth.sessionTtlDays, login)
      await audit(session, { userId, method: 'session', credentialId: created.id, action, target: providerId, outcome: 'ok' })
      return { location, session: { secret: created.secret, maxAge: created.maxAge } }
    })
  }

  async exchangeMobileCode(code: string, verifier: string) {
    return this.storage.transaction(async (session) => {
      const id = digestOf(code)
      const row = await selectOne(session, tables.mobileCodes, { id })
      if (!row || !row.login_key || !row.login_started_at || Date.parse(row.expires_at as string) <= Date.now()
        || !sameHex(row.challenge as string, digestOf(verifier))
        || !await session.delete(tables.mobileCodes, { id })) {
        throw invalidState()
      }
      const userId = row.user_id as string
      const provider = row.provider as string
      const created = await createSession(session, userId, provider, this.config.auth.sessionTtlDays,
        { key: row.login_key as string, startedAt: row.login_started_at as string })
      await audit(session, { userId, method: 'session', credentialId: created.id,
        action: 'auth.login', target: provider, outcome: 'ok' })
      return created
    })
  }

  async listIdentities(principal: Principal) {
    return this.storage.transaction(async (session) => {
      const rows = await session.select(tables.identities, { where: { user_id: principal.userId }, orderBy: [{ column: 'created_at' }] })
      return rows.map((row) => ({
        id: row.id as string, provider: row.provider as string,
        email: (row.email as string | null) ?? null, name: (row.name as string | null) ?? null,
        createdAt: row.created_at as string, lastUsedAt: (row.last_used_at as string | null) ?? null,
      }))
    })
  }

  // 至少留一种登录方式：最后一个身份只有在还有有效 Token 时才能解绑
  async deleteIdentity(principal: Principal, identityId: string): Promise<void> {
    const activeTokens = await this.tokens.activeFor(principal.userId)
    await this.storage.transaction(async (session) => {
      const row = await selectOne(session, tables.identities, { id: identityId, user_id: principal.userId })
      if (!row) {
        throw missing('Identity')
      }
      const all = await session.select(tables.identities, { where: { user_id: principal.userId } })
      if (all.length <= 1 && activeTokens === 0) {
        throw conflict('Cannot remove the last sign-in method')
      }
      await session.delete(tables.identities, { id: identityId })
      await audit(session, { ...actor(principal), action: 'auth.unlink', target: row.provider as string, outcome: 'ok' })
    })
  }

  async createLinkTicket(principal: Principal | { userId: string; method: string; credentialId: string | null },
    provider: string, returnTo?: string) {
    this.provider(provider)
    const ticket = hex(32)
    const now = Date.now()
    const expiresAt = new Date(now + stateTtl).toISOString()
    await this.storage.transaction(async (session) => {
      await session.insert(tables.linkTickets, {
        id: uuid(), digest: digestOf(ticket), user_id: principal.userId, provider,
        return_to: returnTo ?? null, created_at: new Date(now).toISOString(), expires_at: expiresAt,
      })
      await audit(session, {
        userId: principal.userId, method: principal.method, credentialId: principal.credentialId,
        action: 'auth.link_ticket', target: provider, outcome: 'ok',
      })
    })
    const url = this.publicOrigin + '/api/v1/auth/' + provider + '/start?ticket=' + ticket
    return { url, expiresAt }
  }

  private async record(entry: Parameters<typeof audit>[1]): Promise<void> {
    await this.storage.transaction((session) => audit(session, entry)).catch(() => {})
  }
}
