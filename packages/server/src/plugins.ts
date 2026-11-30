import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pluginApi, pluginManifest } from '@folio-ledger/spec'
import type { PluginManifest } from '@folio-ledger/spec'

interface PackageJson {
  name?: string
  version?: string
  main?: string
  exports?: string | Record<string, string | Record<string, string>>
  folio?: unknown
}

async function readPackage(directory: string): Promise<PackageJson | undefined> {
  try {
    return JSON.parse((await readFile(join(directory, 'package.json'), 'utf8')).replace(/^﻿/, '')) as PackageJson
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

// 插件可能是本地路径、装在配置文件旁的 node_modules，或内核自己的依赖；按这个顺序找
async function locate(specifier: string, configDir: string): Promise<{ directory: string; manifest: PackageJson }> {
  const candidates = specifier.startsWith('.') || isAbsolute(specifier)
    ? [resolve(configDir, specifier)]
    : [join(configDir, 'node_modules', specifier)]
  for (const directory of candidates) {
    const manifest = await readPackage(directory)
    if (manifest) {
      return { directory, manifest }
    }
  }
  try {
    const file = createRequire(import.meta.url).resolve(specifier + '/package.json')
    const manifest = await readPackage(dirname(file))
    if (manifest) {
      return { directory: dirname(file), manifest }
    }
  } catch {
    // 落到下面统一报错
  }
  throw new Error('Plugin is not installed: ' + specifier)
}

function entryOf(directory: string, manifest: PackageJson): string {
  const root = typeof manifest.exports === 'object' ? manifest.exports['.'] ?? manifest.exports : manifest.exports
  const target = typeof root === 'string' ? root : root?.import ?? root?.default ?? manifest.main ?? 'index.js'
  return join(directory, target as string)
}

// 清单不对、插件 API 主版本不兼容、类型不符、开发专用插件出现在非本机部署里，都在启动时失败，不带病运行
export async function loadPlugin(
  specifier: string, configDir: string, kind: PluginManifest['kind'], options: { localOnly: boolean },
): Promise<{ module: { default?: unknown }; manifest: PluginManifest }> {
  const { directory, manifest } = await locate(specifier, configDir)
  const parsed = pluginManifest.safeParse(manifest.folio)
  if (!parsed.success) {
    throw new Error('Plugin ' + specifier + ' has no valid "folio" manifest in package.json')
  }
  if (parsed.data.kind !== kind) {
    throw new Error('Plugin ' + specifier + ' is a ' + parsed.data.kind + ' plugin, expected ' + kind)
  }
  if (parsed.data.pluginApi !== pluginApi) {
    throw new Error('Plugin ' + specifier + ' targets plugin API ' + parsed.data.pluginApi + ', server provides ' + pluginApi)
  }
  if (parsed.data.devOnly && !options.localOnly) {
    throw new Error('Plugin ' + specifier + ' is development-only; host, publicUrl, allowedHosts and allowedOrigins must all be loopback')
  }
  const module = await import(pathToFileURL(entryOf(directory, manifest)).href) as { default?: unknown }
  return { module, manifest: { ...parsed.data, version: manifest.version ?? '0.0.0' } }
}

export interface PluginInspection {
  installed: boolean
  manifest?: PluginManifest
  problem?: string
}

// 只读清单、不加载代码：给 folio plugin list/enable 用，查装没装、类型和插件 API 对不对
export async function inspectPlugin(specifier: string, configDir: string): Promise<PluginInspection> {
  let located
  try {
    located = await locate(specifier, configDir)
  } catch (error) {
    return { installed: false, problem: error instanceof Error ? error.message : String(error) }
  }
  const parsed = pluginManifest.safeParse(located.manifest.folio)
  if (!parsed.success) {
    return { installed: true, problem: 'package.json has no valid "folio" manifest' }
  }
  const manifest = { ...parsed.data, version: located.manifest.version ?? '0.0.0' }
  if (parsed.data.pluginApi !== pluginApi) {
    return { installed: true, manifest, problem: 'targets plugin API ' + parsed.data.pluginApi + ', server provides ' + pluginApi }
  }
  return { installed: true, manifest }
}
