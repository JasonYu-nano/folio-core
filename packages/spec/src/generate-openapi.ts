import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { authOperations, authRedirects, descriptions, operations, specVersion, systemOperations } from './index.js'
import type { Operation } from './index.js'

const paths: Record<string, Record<string, unknown>> = {}
const credentials = [{ Token: [] }, { Session: [] }]
const errorResponse = { description: 'Error', content: { 'application/json': {
  schema: { $ref: '#/components/schemas/Error' },
} } }

function parametersOf(path: string, method: string, input: z.ZodObject) {
  const schema = z.toJSONSchema(input, { target: 'openapi-3.0', io: 'input' })
  const properties = (schema.properties ?? {}) as Record<string, unknown>
  const required = schema.required ?? []
  const pathFields = new Set(Array.from(path.matchAll(/\{(\w+)\}/g), (match) => match[1]))
  const query = method === 'GET'
  const parameters = Object.entries(properties)
    .filter(([key]) => pathFields.has(key) || query)
    .map(([key, property]) => ({
      name: key, in: pathFields.has(key) ? 'path' : 'query',
      required: pathFields.has(key) || required.includes(key), schema: property,
    }))
  const body = Object.entries(properties).filter(([key]) => !pathFields.has(key) && !query)
  const requestBody = body.length ? {
    requestBody: { required: body.some(([key]) => required.includes(key)), content: {
      'application/json': { schema: {
        type: 'object', properties: Object.fromEntries(body), additionalProperties: false,
        required: body.map(([key]) => key).filter((key) => required.includes(key)),
      } },
    } },
  } : {}
  return { parameters, ...requestBody }
}

function add(path: string, method: string, entry: Record<string, unknown>) {
  const full = '/api/v1' + path
  paths[full] ??= {}
  paths[full][method.toLowerCase()] = entry
}

for (const [name, operation] of Object.entries(operations)) {
  add(operation.path, operation.method, {
    operationId: name,
    summary: descriptions[name as Operation],
    'x-access': operation.access,
    security: credentials,
    ...parametersOf(operation.path, operation.method, operation.input),
    responses: {
      [operation.method === 'POST' ? 201 : 200]: { description: 'OK', content: { 'application/json': {
        schema: z.toJSONSchema(operation.output, { target: 'openapi-3.0' }),
      } } },
      default: errorResponse,
    },
  })
}

for (const [name, operation] of Object.entries(authOperations)) {
  add(operation.path, operation.method, {
    operationId: name,
    tags: ['auth'],
    security: operation.auth === 'public' ? [] : credentials,
    ...parametersOf(operation.path, operation.method, operation.input),
    responses: {
      200: { description: 'OK', content: { 'application/json': {
        schema: z.toJSONSchema(operation.output, { target: 'openapi-3.0' }),
      } } },
      default: errorResponse,
    },
  })
}

for (const [name, redirect] of Object.entries(authRedirects)) {
  add(redirect.path, redirect.method, {
    operationId: name,
    tags: ['auth'],
    security: [],
    ...parametersOf(redirect.path, redirect.method, redirect.input),
    ...(redirect.method === 'POST' && { requestBody: { required: false, content: {
      'application/x-www-form-urlencoded': { schema: { type: 'object', additionalProperties: { type: 'string' } } },
    } } }),
    responses: {
      [redirect.method === 'POST' ? 303 : 302]: { description: 'Browser redirect', headers: { Location: { schema: { type: 'string' } } } },
      default: errorResponse,
    },
  })
}

for (const [name, operation] of Object.entries(systemOperations)) {
  add(operation.path, operation.method, {
    operationId: name,
    tags: ['system'],
    security: credentials,
    ...parametersOf(operation.path, operation.method, operation.input),
    responses: {
      200: { description: 'OK', content: { 'application/json': {
        schema: z.toJSONSchema(operation.output, { target: 'openapi-3.0' }),
      } } },
      default: errorResponse,
    },
  })
}

// 功能插件的接口在运行时注册，静态文档里只占一个位置；实际清单看 GET /api/v1/plugins
paths['/api/v1/ext/{pluginId}/{path}'] = {
  description: 'Operations registered by enabled feature plugins. Discover them with GET /api/v1/plugins.',
}

const document = {
  openapi: '3.0.3',
  info: { title: 'Folio HTTP API', version: specVersion },
  paths,
  components: {
    securitySchemes: {
      Token: { type: 'http', scheme: 'bearer' },
      // 启用 HTTPS 时 Cookie 名为 __Host-folio_session
      Session: { type: 'apiKey', in: 'cookie', name: 'folio_session' },
    },
    schemas: { Error: {
      type: 'object', required: ['error'], properties: {
        error: { type: 'object', required: ['code', 'message'], properties: {
          code: { type: 'string' }, message: { type: 'string' },
        } },
      },
    } },
  },
}
await writeFile(new URL('../openapi.json', import.meta.url), '﻿' + JSON.stringify(document, null, 2) + '\n', 'utf8')
