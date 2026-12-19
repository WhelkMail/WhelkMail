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
 *
 * It also confirms an in-flight restore: when a restore request was interrupted
 * after registering the Message-ID (or its APPEND outcome was unknown), finding
 * the copy in the mailbox promotes the archive index row to `restored`.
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
      `SELECT restored_rfc_message_id, status FROM archived_messages
        WHERE account_id = ?
          AND status IN ('restored', 'restoring', 'restore_unknown')
          AND restored_rfc_message_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(accountId, JSON.stringify(normalizedIds))
      .all<{ restored_rfc_message_id: string; status: string }>()
    const matched: string[] = []
    let hasInFlight = false
    for (const row of rows.results) {
      if (!row.restored_rfc_message_id) {
        continue
      }
      const normalized = normalizeMessageId(row.restored_rfc_message_id)
      if (!normalized) {
        continue
      }
      restored.add(normalized)
      matched.push(normalized)
      if (row.status !== 'restored') {
        hasInFlight = true
      }
    }
    if (hasInFlight && matched.length > 0) {
      await env.DB.prepare(
        `UPDATE archived_messages
            SET status = 'restored',
                restored_at = COALESCE(restored_at, ?)
          WHERE account_id = ?
            AND status IN ('restoring', 'restore_unknown')
            AND restored_rfc_message_id IN (SELECT value FROM json_each(?))`,
      )
        .bind(new Date().toISOString(), accountId, JSON.stringify(matched))
        .run()
    }
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
  return restored
}
