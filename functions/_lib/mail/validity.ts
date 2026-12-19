import type { Folder } from '../../../shared/types'
import type { Env } from '../env'
import { isSchemaError } from '../schema'

export interface ValidityRequest {
  accountId: string
  folder: Folder
  uid: number
}

export function validityKey(accountId: string, folder: Folder, uid: number): string {
  return `${accountId}|${folder}|${uid}`
}

/**
 * Resolve the stored UIDVALIDITY of mirror rows for legacy references.
 *
 * Grouped by account/folder so each group is one `json_each` query instead of
 * one query per message. Unresolved entries are simply absent from the map,
 * which lets the caller reject them instead of operating on a guessed UID.
 */
export async function resolveMirrorUidValidities(
  env: Env,
  requests: ValidityRequest[],
): Promise<Map<string, number>> {
  const resolved = new Map<string, number>()
  const groups = new Map<string, { accountId: string; folder: Folder; uids: Set<number> }>()
  for (const request of requests) {
    if (!Number.isInteger(request.uid) || request.uid <= 0) {
      continue
    }
    const groupKey = `${request.accountId}|${request.folder}`
    const group = groups.get(groupKey) ?? {
      accountId: request.accountId,
      folder: request.folder,
      uids: new Set<number>(),
    }
    group.uids.add(request.uid)
    groups.set(groupKey, group)
  }
  for (const group of groups.values()) {
    try {
      const rows = await env.DB.prepare(
        `SELECT uid, uid_validity FROM imap_messages
          WHERE account_id = ? AND folder = ?
            AND uid IN (SELECT value FROM json_each(?))
            AND uid_validity IS NOT NULL`,
      )
        .bind(group.accountId, group.folder, JSON.stringify([...group.uids]))
        .all<{ uid: number; uid_validity: number }>()
      for (const row of rows.results) {
        if (Number.isInteger(row.uid_validity) && row.uid_validity > 0) {
          resolved.set(validityKey(group.accountId, group.folder, row.uid), row.uid_validity)
        }
      }
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
    }
  }
  return resolved
}
