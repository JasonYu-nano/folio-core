import { z } from 'zod'

// 同 auth.ts：index 末尾 re-export 本文件，不能反过来从 index 取基础类型
const pluginId = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(40)

export const featureOperationRecord = z.strictObject({
  name: z.string(),
  // 只挂 HTTP 时为 null；只注册 MCP 工具时 path 为 null
  tool: z.string().nullable(),
  method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']),
  path: z.string().nullable(),
  description: z.string(),
  readOnly: z.boolean(),
})
export const featureRecord = z.strictObject({
  id: pluginId,
  displayName: z.string(),
  version: z.string(),
  operations: z.array(featureOperationRecord),
})

// 只读：列出本进程已加载的功能插件，前端据此决定展示哪些功能。插件集合只在启动时确定，没有写接口
export const systemOperations = {
  list_plugins: {
    method: 'GET' as const,
    path: '/plugins',
    input: z.strictObject({}),
    output: z.strictObject({ items: z.array(featureRecord) }),
  },
} as const

export type SystemOperation = keyof typeof systemOperations
