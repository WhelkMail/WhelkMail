import type { Env } from './env'
import { isSchemaError } from './schema'

/**
 * Dedicated X-WhelkMail-Restore tokens of mirrored messages that were restored
 * from the archive.
 *
 * Matching the token (and destination folder) instead of the original
 * Message-ID guarantees that another copy of the same email (for example one
 * still in Trash) can never be mistaken for the restored copy. Finding the
 * token promotes an in-flight restore (`restoring` / `restore_unknown`) to
 * `restored`; the mirror row is then flagged `restored_from_archive` so cron
 * and sync skip re-archiving it, delete_after_archive cleanup, notifications,
 * forwards and auto-replies.
 */
export async function findRestoredMessageIds(
  env: Env,
  accountId: string,
  folder: string,
  restoreTokens: Array<string | null | undefined>,
): Promise<Set<string>> {
  const restored = new Set<string>()
  const tokens = [
    ...new Set(
      restoreTokens
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length > 0),
    ),
  ]
  if (tokens.length === 0) {
    return restored
  }
  try {
    const rows = await env.DB.prepare(
      `SELECT restore_token, status FROM archived_messages
        WHERE account_id = ?
          AND status IN ('restored', 'restoring', 'restore_unknown')
          AND restore_token IN (SELECT value FROM json_each(?))
          AND (
            status = 'restored'
            OR restore_folder IS NULL
            OR restore_folder = ?
          )`,
    )
      .bind(accountId, JSON.stringify(tokens), folder)
      .all<{ restore_token: string; status: string }>()
    const matched: string[] = []
    let hasInFlight = false
    for (const row of rows.results) {
      if (!row.restore_token) {
        continue
      }
      restored.add(row.restore_token)
      matched.push(row.restore_token)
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
            AND (restore_folder IS NULL OR restore_folder = ?)
            AND restore_token IN (SELECT value FROM json_each(?))`,
      )
        .bind(new Date().toISOString(), accountId, folder, JSON.stringify(matched))
        .run()
    }
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
  return restored
}
