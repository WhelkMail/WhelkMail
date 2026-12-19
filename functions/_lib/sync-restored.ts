import type { Env } from './env'
import { normalizeMessageId } from './mail/thread-key'
import { isSchemaError } from './schema'

/**
 * RFC Message-IDs of mirrored messages that were restored from the archive.
 *
 * A restored copy is appended to a mailbox and then discovered by the next
 * sync. Matching its normalized Message-ID against the archive index lets the
 * mirror flag that row (`restored_from_archive`) so the cron and sync skip
 * re-archiving it, delete_after_archive cleanup, notifications, forwards and
 * auto-replies, while still showing it in the folder.
 */
export async function findRestoredMessageIds(
  env: Env,
  accountId: string,
  messageIds: Array<string | null | undefined>,
): Promise<Set<string>> {
  const restored = new Set<string>()
  const normalizedIds = [
    ...new Set(
      messageIds
        .map((value) => normalizeMessageId(value))
        .filter((value) => value.length > 0),
    ),
  ]
  if (normalizedIds.length === 0) {
    return restored
  }
  try {
    const rows = await env.DB.prepare(
      `SELECT restored_rfc_message_id FROM archived_messages
        WHERE account_id = ? AND status = 'restored'
          AND restored_rfc_message_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(accountId, JSON.stringify(normalizedIds))
      .all<{ restored_rfc_message_id: string }>()
    for (const row of rows.results) {
      if (row.restored_rfc_message_id) {
        restored.add(normalizeMessageId(row.restored_rfc_message_id))
      }
    }
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
  return restored
}
