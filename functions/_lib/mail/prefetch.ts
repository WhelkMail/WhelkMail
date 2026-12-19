import type { Folder } from '../../../shared/types'
import {
  bodyCacheAvailable,
  getCachedBody,
  MAX_CACHED_BODY_BYTES,
  putCachedBody,
} from '../body-cache'
import type { AccountRow } from '../db'
import type { Env } from '../env'
import { resolveFolderName, withImap } from './imap'
import { parseImapMessageId } from './ids'
import { resolveMirrorUidValidities, validityKey } from './validity'

export function validPrefetchCandidates<T extends { uidValidity: number }>(
  candidates: T[],
  currentValidity: number | null,
): T[] {
  if (currentValidity === null) {
    return []
  }
  return candidates.filter((item) => item.uidValidity === currentValidity)
}

export async function prefetchMessageBodies(
  env: Env,
  account: AccountRow,
  folder: Folder,
  ids: string[],
  limit = 3,
): Promise<void> {
  const rawCandidates: Array<{
    id: string
    uid: number
    uidValidity: number | undefined
  }> = []
  for (const id of ids) {
    if (rawCandidates.length >= limit) {
      break
    }
    const parsed = parseImapMessageId(id)
    if (!parsed || parsed.accountId !== account.id || parsed.folder !== folder) {
      continue
    }
    if (await getCachedBody(env, id)) {
      continue
    }
    rawCandidates.push({ id, uid: parsed.uid, uidValidity: parsed.uidValidity })
  }
  if (rawCandidates.length === 0 || !bodyCacheAvailable()) {
    return
  }
  const legacyRequests = rawCandidates
    .filter((item) => item.uidValidity === undefined)
    .map((item) => ({ accountId: account.id, folder, uid: item.uid }))
  const resolved = await resolveMirrorUidValidities(env, legacyRequests)
  const candidates: { id: string; uid: number; uidValidity: number }[] = []
  for (const item of rawCandidates) {
    const uidValidity =
      item.uidValidity ?? resolved.get(validityKey(account.id, folder, item.uid)) ?? null
    // Legacy ids without a mirror row cannot prove their identity: skip the
    // prefetch instead of guessing a UIDVALIDITY.
    if (uidValidity !== null) {
      candidates.push({ id: item.id, uid: item.uid, uidValidity })
    }
  }
  if (candidates.length === 0) {
    return
  }
  const sizes = new Map<string, number>()
  try {
    const placeholders = candidates.map(() => '?').join(', ')
    const rows = await env.DB.prepare(
      `SELECT id, size FROM imap_messages WHERE id IN (${placeholders})`,
    )
      .bind(...candidates.map((item) => item.id))
      .all<{ id: string; size: number }>()
    for (const row of rows.results) {
      sizes.set(row.id, row.size)
    }
  } catch {
    // The mirror may not contain the message yet; fetch it and let the cache decide.
  }
  const toFetch = candidates.filter((item) => {
    const size = sizes.get(item.id)
    return size === undefined || size <= MAX_CACHED_BODY_BYTES
  })
  if (toFetch.length === 0) {
    return
  }
  await withImap(env, account, async (connection) => {
    const target = await resolveFolderName(env, connection, account, folder)
    const details = await connection.selectWithDetails(target)
    // Every candidate must belong to the folder generation currently selected:
    // a mixed batch with an older UIDVALIDITY could fetch a different message
    // that now owns the same UID and cache it under the old id.
    const valid = validPrefetchCandidates(toFetch, details.uidValidity)
    if (valid.length === 0) {
      return
    }
    const bodies = await connection.fetchFullMany(valid.map((item) => item.uid))
    for (const item of valid) {
      const bytes = bodies.get(item.uid)
      if (bytes) {
        await putCachedBody(
          env,
          { messageId: item.id, accountId: account.id, folder, uid: item.uid },
          bytes,
        )
      }
    }
  })
}
