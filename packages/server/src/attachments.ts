import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { maxAttachmentBytes } from '@folio-ledger/spec'
import { invalid } from './errors.js'

export const digestBytes = (data: Buffer) => createHash('sha256').update(data).digest('hex')

export function decodeAttachment(value: string): Buffer {
  const data = Buffer.from(value, 'base64')
  if (data.length > maxAttachmentBytes || data.toString('base64') !== value) {
    throw invalid('Attachment must be canonical Base64 and at most 8 MiB')
  }
  return data
}

export class Attachments {
  constructor(private readonly directory: string) {}

  async put(data: Buffer): Promise<string> {
    const digest = digestBytes(data)
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const target = this.path(digest)
    const temp = join(this.directory, '.' + randomUUID() + '.tmp')
    try {
      await writeFile(temp, data, { flag: 'wx', mode: 0o600, flush: true })
      try {
        await link(temp, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error
        }
        await this.get(digest)
      }
    } finally {
      await unlink(temp).catch(() => {})
    }
    return digest
  }

  async get(digest: string): Promise<Buffer> {
    const content = await readFile(this.path(digest))
    if (digestBytes(content) !== digest) {
      throw new Error('Attachment content integrity check failed')
    }
    return content
  }

  private path(digest: string): string {
    if (!/^[a-f0-9]{64}$/.test(digest)) {
      throw new Error('Invalid attachment digest')
    }
    return join(this.directory, digest)
  }
}
