import type { StorageSession } from '@folio-ledger/plugin-sdk'
import { createAccount } from './accounts.js'
import { tables } from './schema.js'
import { uuid } from './store.js'

export interface User {
  id: string
  name: string
  createdAt: string
}

export async function listUsers(session: StorageSession): Promise<User[]> {
  const rows = await session.select(tables.users, { orderBy: [{ column: 'created_at' }, { column: 'id' }] })
  return rows.map((row) => ({ id: row.id as string, name: row.name as string, createdAt: row.created_at as string }))
}

// 显示名来自第三方资料，允许重名；用户只按 id 区分
export async function createUser(session: StorageSession, name: string): Promise<User> {
  const user = { id: uuid(), name: name.trim().slice(0, 128) || 'user', createdAt: new Date().toISOString() }
  await session.insert(tables.users, { id: user.id, name: user.name, created_at: user.createdAt })
  return user
}

// 注册与默认账户在同一事务完成。绑定已有用户、再次登录和初始化系统所有者都不补建账户。
export async function registerUser(session: StorageSession, name: string): Promise<User> {
  const user = await createUser(session, name)
  await createAccount(session, { userId: user.id },
    { name: '默认账户' })
  return user
}

// 首次启动保证至少有一个用户，否则无法签发 Token
export async function ensureOwner(session: StorageSession, name: string): Promise<User> {
  const existing = await listUsers(session)
  return existing[0] ?? createUser(session, name)
}
