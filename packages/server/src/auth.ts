import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import { id, timestamp } from '@folio-ledger/spec'
import { sameDigest } from './access.js'

const name = z.string().trim().min(1).max(128)
// expiresAt 缺省表示永不过期，只有显式 --expires never 才会这样签发
const token = z.strictObject({
  id, userId: id, name, createdAt: timestamp, expiresAt: timestamp.optional(),
  readOnly: z.boolean().optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
})
const tokens = z.array(token)
type Tokens = z.infer<typeof tokens>

export const tokenPattern = /^folio_[A-Za-z0-9_-]{43}$/
const hash = (value: string) => createHash('sha256').update(value).digest()
const expired = (record: { expiresAt?: string }, now = Date.now()) =>
  record.expiresAt !== undefined && Date.parse(record.expiresAt) <= now

async function load(filename: string, allowMissing = false): Promise<Tokens> {
  try {
    const text = await readFile(filename, 'utf8')
    return tokens.parse(JSON.parse(text.replace(/^﻿/, '')))
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
}

// Token 只存哈希；用户本身在数据库里，这里只记 Token 归属哪个用户
export class TokenStore {
  constructor(private readonly filename: string) {}

  async validate(): Promise<void> {
    await load(this.filename, true)
  }

  async verify(raw: string): Promise<{ id: string; userId: string; readOnly: boolean } | undefined> {
    if (!tokenPattern.test(raw)) {
      return undefined
    }
    const digest = hash(raw)
    const found = (await load(this.filename, true)).find((candidate) => sameDigest(digest, Buffer.from(candidate.digest, 'hex')))
    if (!found || expired(found)) {
      return undefined
    }
    return { id: found.id, userId: found.userId, readOnly: found.readOnly === true }
  }

  async create(input: { userId: string; name: string; expiresAt: string | null; readOnly?: boolean }) {
    const options = z.strictObject({
      userId: id, name, expiresAt: timestamp.nullable(), readOnly: z.boolean().optional(),
    }).parse(input)
    const value = 'folio_' + randomBytes(32).toString('base64url')
    const record = {
      id: randomUUID(), userId: options.userId, name: options.name, createdAt: new Date().toISOString(),
      ...(options.expiresAt && { expiresAt: options.expiresAt }),
      ...(options.readOnly && { readOnly: true }),
      digest: hash(value).toString('hex'),
    }
    await this.edit((previous) => [...previous, record])
    return { id: record.id, token: value, expiresAt: record.expiresAt ?? null, readOnly: record.readOnly === true }
  }

  async list() {
    const now = Date.now()
    return (await load(this.filename, true)).map(({ digest: _digest, ...rest }) => ({
      ...rest, expiresAt: rest.expiresAt ?? null, readOnly: rest.readOnly === true, expired: expired(rest, now),
    }))
  }

  async activeFor(userId: string): Promise<number> {
    const now = Date.now()
    return (await load(this.filename, true)).filter((record) => record.userId === userId && !expired(record, now)).length
  }

  async revoke(tokenId: string): Promise<{ userId: string }> {
    const parsed = id.parse(tokenId)
    let owner = ''
    await this.edit((previous) => {
      const found = previous.find((candidate) => candidate.id === parsed)
      if (!found) {
        throw new Error('Token ID was not found')
      }
      owner = found.userId
      return previous.filter((candidate) => candidate.id !== parsed)
    })
    return { userId: owner }
  }

  // 加锁 + 临时文件 + 原子改名，避免并发写互相截断
  private async edit(change: (previous: Tokens) => Tokens): Promise<void> {
    await mkdir(dirname(this.filename), { recursive: true, mode: 0o700 })
    const lockName = this.filename + '.lock'
    const temporary = this.filename + '.' + randomUUID() + '.tmp'
    const lock = await open(lockName, 'wx', 0o600)
    try {
      const next = change(await load(this.filename, true))
      await writeFile(temporary, '﻿' + JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporary, this.filename)
    } finally {
      await unlink(temporary).catch(() => {})
      await lock.close()
      await unlink(lockName)
    }
  }
}
