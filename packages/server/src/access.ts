import { timingSafeEqual } from 'node:crypto'

import { accessRank } from '@folio-ledger/spec'
import type { Access, Principal } from '@folio-ledger/spec'
import { forbidden } from './errors.js'

// 同一强度取并集：多条授权中最宽的那条生效
export function effectiveAccess(grants: readonly Access[]): Access | undefined {
  let best: Access | undefined
  for (const grant of grants) {
    if (!best || accessRank[grant] > accessRank[best]) {
      best = grant
    }
  }
  return best
}

export function authorize(access: Access | undefined, required: Access): void {
  if (!access || accessRank[access] < accessRank[required]) {
    throw forbidden()
  }
}

export function hasAccess(access: Access | undefined, required: Access): boolean {
  return access !== undefined && accessRank[access] >= accessRank[required]
}

export function sameDigest(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

export type { Principal }
