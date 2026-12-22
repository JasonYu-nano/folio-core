import type { Storage } from '@folio-ledger/plugin-sdk'
import { createApp } from './app.js'
import { TokenStore } from './auth.js'
import { isLocalOnly, readConfig } from './config.js'
import type { Config } from './config.js'
import { FeatureHost } from './features.js'
import { cookieNames } from './http.js'
import { IdentityService, loadProviders } from './identity.js'
import { loadPlugin } from './plugins.js'
import { coreMigrations } from './schema.js'
import { Authenticator } from './session.js'
import { registerUser, ensureOwner, listUsers } from './users.js'

// 存储插件按 storage.plugin 动态加载，内核不硬编具体驱动
async function openStorage(config: Config): Promise<Storage> {
  const { plugin: specifier, ...options } = config.storage
  const { module } = await loadPlugin(specifier, config.directory, 'storage', { localOnly: isLocalOnly(config) })
  const plugin = module.default as { open(options: Record<string, unknown>, context: { configDir: string }): Promise<Storage> } | undefined
  if (!plugin || typeof plugin.open !== 'function') {
    throw new Error('Storage plugin does not export open(): ' + specifier)
  }
  return plugin.open(options, { configDir: config.directory })
}

export async function createService(configFile: string) {
  const config = await readConfig(configFile)
  const tokens = new TokenStore(config.auth.tokensFile)
  await tokens.validate()
  const loaded = await loadProviders(config)
  if (config.production && !loaded.providers.get('apple')?.provider.revokeGrant) throw new Error('Apple revocation is required')
  if (config.mcp.oauth && !loaded.providers.get('apple')?.provider.webLogin) {
    throw new Error('MCP OAuth requires Apple web sign-in')
  }
  const storage = await openStorage(config)
  const cookies = cookieNames(Boolean(config.tls) || config.publicUrl?.startsWith('https:') === true)
  const app = createApp(storage)
  let features
  try {
    // 核心迁移必须在任何业务读写之前完成；功能插件的迁移排在它后面
    await storage.transaction((session) => session.migrate('core', coreMigrations))
    await storage.transaction((session) => ensureOwner(session, config.owner))
    for (const { id, provider } of loaded.providers.values()) {
      // 跨站 POST 回调需要 SameSite=None 的绑定 Cookie，而浏览器只接受带 Secure 的 None；没有 HTTPS 就一定登不上
      if (provider.responseMode === 'form_post' && !cookies.secure) {
        throw new Error('Identity provider ' + id + ' posts its callback cross-site and requires HTTPS (tls or an https publicUrl)')
      }
    }
    features = await FeatureHost.load(config, storage, app)
  } catch (error) {
    await storage.close()
    throw error
  }
  const users = {
    list: () => storage.transaction((session) => listUsers(session)),
    create: (name: string) => storage.transaction((session) => registerUser(session, name)),
  }
  return {
    config, storage, tokens, users, cookies, app, features,
    authenticator: new Authenticator(storage, tokens, cookies),
    identity: new IdentityService(storage, loaded.providers, tokens, config, loaded.secrets),
  }
}

export type Service = Awaited<ReturnType<typeof createService>>
