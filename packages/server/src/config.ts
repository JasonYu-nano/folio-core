import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parse, parseDocument } from 'yaml'
import type { Document } from 'yaml'
import { z } from 'zod'
import { pluginId } from '@folio-ledger/spec'

const feature = z.strictObject({
  package: z.string().min(1),
  enabled: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).default({}),
})
const origin = z.url({ protocol: /^https?$/ }).refine((value) => new URL(value).origin === value, 'Must be an origin without a path')

const schema = z.strictObject({
  production: z.boolean().default(false),
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(7480),
  // 对外访问地址；拼 OAuth 回调地址、判断 Cookie 是否带 Secure 都靠它
  publicUrl: origin.optional(),
  auth: z.strictObject({
    tokensFile: z.string().min(1).default('./data/tokens.json'),
    // closed：未绑定的第三方身份不会自动建号，要先用已有凭据绑定；自托管默认不对外开放注册
    registration: z.enum(['closed', 'open']).default('closed'),
    // Only deployment configuration may choose a native return URI. No caller-provided redirect.
    mobileCallback: z.string().regex(/^[a-z][a-z0-9+.-]*\.[a-z0-9.-]+:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_/-]+$/).optional(),
    sessionTtlDays: z.number().int().min(1).max(365).default(30),
    tokenTtlDays: z.number().int().min(1).max(3650).default(90),
    providers: z.record(pluginId, feature).default({}),
  }).prefault({}),
  // 单用户自托管时的默认用户；首次启动用来建 owner
  owner: z.string().trim().min(1).max(128).default('owner'),
  attachments: z.strictObject({ path: z.string().min(1).default('./data/attachments') })
    .default(() => ({ path: './data/attachments' })),
  storage: z.object({ plugin: z.string().min(1).default('@folio-ledger/storage-sqlite') }).catchall(z.unknown())
    .default(() => ({ plugin: '@folio-ledger/storage-sqlite' })),
  plugins: z.record(pluginId, feature).default({}),
  mcp: z.strictObject({
    oauth: z.boolean().default(false),
    grokBot: z.boolean().default(false),
    enabled: z.boolean().default(true),
    path: z.string().regex(/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/).default('/mcp'),
  }).default(() => ({ oauth: false, grokBot: false, enabled: true, path: '/mcp' })),
  tls: z.strictObject({ certFile: z.string().min(1), keyFile: z.string().min(1) }).optional(),
  allowedOrigins: z.array(origin).default([]),
  allowedHosts: z.array(z.string().min(1)).default([]),
})

export type Config = z.output<typeof schema> & {
  filename: string
  directory: string
}

const wildcardHosts = new Set(['0.0.0.0', '::', '[::]'])
const loopbackNames = new Set(['localhost', '127.0.0.1', '[::1]'])

function isLoopback(value: string, asOrigin = false): boolean {
  try {
    return loopbackNames.has(new URL(asOrigin ? value : 'http://' + value).hostname.toLowerCase())
  } catch {
    return false
  }
}

// 纯本机部署：只监听回环地址，且对外地址、可信 Host、跨域来源都指向本机。
// 隧道或反向代理转发到 127.0.0.1 时 Host 是外部域名，必须写进 allowedHosts 才放行，所以这里能识别出来
export function isLocalOnly(config: Pick<Config, 'host' | 'publicUrl' | 'allowedHosts' | 'allowedOrigins'>): boolean {
  return isLoopback(config.host.includes(':') && !config.host.startsWith('[') ? '[' + config.host + ']' : config.host)
    && (!config.publicUrl || isLoopback(config.publicUrl, true))
    && config.allowedHosts.every((host) => isLoopback(host))
    && config.allowedOrigins.every((origin) => isLoopback(origin, true))
}

export async function readConfig(filename: string): Promise<Config> {
  const absolute = resolve(filename)
  return parseConfig(await readFile(absolute, 'utf8'), absolute)
}

function parseConfig(text: string, absolute: string): Config {
  const directory = dirname(absolute)
  const config = schema.parse(parse(text) ?? {})
  if (config.production || config.publicUrl === 'https://thefolio.cn') {
    const apple = config.auth.providers.apple
    const enabled = Object.entries(config.auth.providers).filter(([, entry]) => entry.enabled)
    const grants = apple?.config.revocation as { teamId?: string; keyId?: { file?: string }; privateKey?: { file?: string }; tokenKey?: { file?: string } } | undefined
    const credential = (name: string) => '/run/credentials/folio-prod.service/' + name
    const encryption = config.storage.encryption as { enabled?: boolean; keyFile?: string } | undefined
    if (!config.production || config.publicUrl !== 'https://thefolio.cn' || config.host !== '127.0.0.1' ||
      config.port !== 7480 || config.allowedOrigins.length || config.allowedHosts.length ||
      (config.mcp.enabled && (!config.mcp.oauth || apple?.config.webClientId !== 'cn.thefolio.app.mcp')) ||
      config.auth.mobileCallback !== 'cn.thefolio.app://auth/callback' || config.auth.registration !== 'open' ||
      config.auth.sessionTtlDays > 30 || enabled.length !== 1 || !apple?.enabled ||
      apple.config.nativeBundleId !== 'cn.thefolio.app' || grants?.teamId !== '75W4TJYVAM' || grants?.privateKey?.file !== credential('apple.p8') ||
      grants?.tokenKey?.file !== credential('token.key') || grants?.keyId?.file !== credential('apple-id') ||
      apple.package !== '../official_plugins/folio-auth-apple' || config.storage.plugin !== '../official_plugins/folio-storage-sqlite' ||
      !encryption?.enabled || encryption.keyFile !== '/run/credentials/folio-prod.service/db.key' ||
      config.storage.path !== '/var/lib/folio-prod/folio.db' || config.auth.tokensFile !== '/var/lib/folio-prod/tokens.json' ||
      config.attachments.path !== '/var/lib/folio-prod/attachments' ||
      !['allocation', 'budget', 'dca', 'fire', 'fx'].every(id => config.plugins[id]?.enabled) ||
      Object.entries(config.plugins).some(([id, entry]) => entry.enabled &&
        (!['allocation', 'budget', 'dca', 'fire', 'fx'].includes(id) || entry.package !== '../official_plugins/folio-plugin-' + id))) {
      throw new Error('Unsafe production configuration')
    }
  }
  if (config.mcp.grokBot && !config.mcp.oauth) {
    throw new Error('Grok Bot requires MCP OAuth')
  }
  if (config.mcp.oauth && (!config.mcp.enabled || config.mcp.path !== '/mcp' ||
      !config.publicUrl || (!config.publicUrl.startsWith('https://') && !isLoopback(config.publicUrl, true)))) {
    throw new Error('MCP OAuth requires /mcp and an HTTPS publicUrl or loopback origin')
  }
  if (config.publicUrl === 'https://staging.thefolio.cn' && config.mcp.enabled && !config.mcp.oauth) {
    throw new Error('Staging MCP requires restricted OAuth mode')
  }
  if (config.mcp.path === '/api' || config.mcp.path.startsWith('/api/')) {
    throw new Error('MCP must be mounted outside /api')
  }
  if (Object.values(config.auth.providers).some((provider) => provider.enabled) && !config.publicUrl) {
    throw new Error('auth.providers requires publicUrl to build OAuth redirect URIs')
  }
  // 监听全部网卡却不声明合法 Host，等于放开 DNS rebinding；宁可起不来
  if (wildcardHosts.has(config.host) && !config.allowedHosts.length && !config.publicUrl) {
    throw new Error('host ' + config.host + ' listens on every interface; set allowedHosts or publicUrl')
  }
  return {
    ...config,
    auth: { ...config.auth, tokensFile: resolve(directory, config.auth.tokensFile) },
    attachments: { path: resolve(directory, config.attachments.path) },
    ...(config.tls && { tls: {
      certFile: resolve(directory, config.tls.certFile),
      keyFile: resolve(directory, config.tls.keyFile),
    } }),
    filename: absolute,
    directory,
  }
}

// 改配置文件而不是改进程：保留注释、BOM 和换行风格；改完的内容先完整校验，不合法就不落盘
export async function editConfig(filename: string, edit: (document: Document) => void): Promise<Config> {
  const absolute = resolve(filename)
  const original = await readFile(absolute, 'utf8')
  const bom = original.startsWith('﻿')
  const crlf = original.includes('\r\n')
  const document = parseDocument(bom ? original.slice(1) : original)
  if (document.errors.length) {
    throw new Error('Cannot edit ' + absolute + ': ' + document.errors[0]!.message)
  }
  edit(document)
  let text = document.toString()
  if (crlf) {
    text = text.replace(/\r?\n/g, '\r\n')
  }
  const config = parseConfig(text, absolute)
  const temporary = absolute + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, (bom ? '﻿' : '') + text, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, absolute)
  } finally {
    await unlink(temporary).catch(() => {})
  }
  return config
}
