import type { Folder } from '../../../shared/types'
import type { Env } from '../env'
import { isSchemaError } from '../schema'
import { imapMessageId } from './ids'

export interface ValidityRequest {
  accountId: string
  folder: Folder
  uid: number
}

export function validityKey(accountId: string, folder: Folder, uid: number): string {
  return `${accountId}|${folder}|${uid}`
}

/**
 * Resolve the historical UIDVALIDITY of a legacy reference.
 *
 * A legacy reference (an id/pointer without UIDVALIDITY) only proves which
 * message it names while the mirror row written for that same legacy id still
 * exists. Looking up by account/folder/UID alone would attach a stale
 * reference to a new message that reused the UID after the provider recreated
 * the folder. If the legacy row is gone (migrated or wiped by a reset), the
 * reference cannot be verified and is left unresolved so the caller rejects it.
 */
export async function resolveMirrorUidValidities(
  env: Env,
  requests: ValidityRequest[],
): Promise<Map<string, number>> {
  const resolved = new Map<string, number>()
  const keyByLegacyId = new Map<string, string>()
  for (const request of requests) {
    if (!Number.isInteger(request.uid) || request.uid <= 0) {
      continue
    }
    const legacyId = imapMessageId(request.accountId, request.folder, request.uid)
    keyByLegacyId.set(
      legacyId,
      validityKey(request.accountId, request.folder, request.uid),
    )
  }
  const legacyIds = [...keyByLegacyId.keys()]
  for (let index = 0; index < legacyIds.length; index += 500) {
    const chunk = legacyIds.slice(index, index + 500)
    try {
      const rows = await env.DB.prepare(
        `SELECT id, uid_validity FROM imap_messages
          WHERE id IN (SELECT value FROM json_each(?))
            AND uid_validity IS NOT NULL`,
      )
        .bind(JSON.stringify(chunk))
        .all<{ id: string; uid_validity: number }>()
      for (const row of rows.results) {
        const key = keyByLegacyId.get(row.id)
        if (
          key &&
          Number.isInteger(row.uid_validity) &&
          row.uid_validity > 0
        ) {
          resolved.set(key, row.uid_validity)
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
