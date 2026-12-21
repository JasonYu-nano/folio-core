import { isIP } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FolioError } from './errors.js'

export function clientAddress(request: IncomingMessage, production: boolean) {
  const peer = request.socket.remoteAddress ?? 'unknown'
  const forwarded = request.headers['x-folio-client-ip']
  return production && peer === '127.0.0.1' && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer
}

export class Limits {
  private counters = new Map<string, { count: number; until: number }>()
  private sweepAt = 0
  constructor(private capacity = 30000) {}

  check(response: ServerResponse, key: string, limit: number, seconds = 60, now = Date.now()) {
    if (this.sweepAt <= now) {
      for (const [k, bucket] of this.counters) if (bucket.until <= now) this.counters.delete(k)
      this.sweepAt = now + 15000
    }
    let bucket = this.counters.get(key)
    if (!bucket || bucket.until <= now) {
      if (!bucket && this.counters.size >= this.capacity) this.reject(response, 15)
      bucket = { count: 0, until: now + seconds * 1000 }
      this.counters.set(key, bucket)
    }
    if (++bucket.count > limit) this.reject(response, Math.ceil((bucket.until - now) / 1000))
  }

  private reject(response: ServerResponse, seconds: number): never {
    response.setHeader('retry-after', seconds)
    throw new FolioError(429, 'rate_limited', 'Retry later')
  }

  user(response: ServerResponse, id: string, method: string, route: string) {
    if (method === 'GET') return this.check(response, 'read:' + id, 300)
    if (route === 'budget__create_expense') return this.check(response, 'expenses:' + id, 300)
    this.check(response, 'write:' + id, 60)
    if (route === 'create_invite') this.check(response, 'invite:' + id, 20, 3600)
    if (route === 'preview_group_invite' || route === 'join_group') this.check(response, 'join:' + id, 10)
    if (route === 'update_me') this.check(response, 'profile:' + id, 10)
    if (route === 'deletion_challenge' || route === 'delete_me') this.check(response, route + ':' + id, 3, 3600)
  }
}
