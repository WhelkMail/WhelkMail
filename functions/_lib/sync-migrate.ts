import type { Folder } from '../../shared/types'
import type { Env } from './env'
import { imapMessageId } from './mail/ids'

/** Rows renamed in one D1 batch (each row updates its references too). */
const MIGRATION_BATCH_ROWS = 25
/** Work cap per sync run; a huge folder resumes on the following runs. */
export const MIGRATION_MAX_ROWS_PER_RUN = 400

export interface MigrationResult {
  migrated: number
  remaining: boolean
}

/**
 * Move mirror rows written before UIDVALIDITY became part of the id to the new
 * `<account>.<folder>.<uid>.<uidvalidity>` identity.
 *
 * Every table that references a message id follows the rename in the same
 * batch: labels, archive index, body cache, pending automation tasks, forward
 * log, deletion log and auto-reply log (which falls back to the mirror id when
 * the message has no Message-ID header). Rows are processed in small batches
 * with a per-run cap and the query only selects legacy ids, so an interrupted
 * or large migration resumes on the next sync instead of loading a whole
 * folder into memory.
 */
export async function migrateLegacyMessageIds(
  env: Env,
  accountId: string,
  folder: Folder,
  uidValidity: number | null,
  options: { maxRows?: number } = {},
): Promise<MigrationResult> {
  if (!uidValidity) {
    return { migrated: 0, remaining: false }
  }
  const maxRows = Math.max(1, options.maxRows ?? MIGRATION_MAX_ROWS_PER_RUN)
  let migrated = 0
  while (migrated < maxRows) {
    const limit = Math.min(MIGRATION_BATCH_ROWS, maxRows - migrated)
    const rows = await env.DB.prepare(
      `SELECT id, uid FROM imap_messages
        WHERE account_id = ? AND folder = ?
          AND length(id) - length(replace(id, '.', '')) < 3
        ORDER BY uid ASC LIMIT ?`,
    )
      .bind(accountId, folder, limit)
      .all<{ id: string; uid: number }>()
    const pending = rows.results
    if (pending.length === 0) {
      return { migrated, remaining: false }
    }
    const statements: D1PreparedStatement[] = []
    for (const row of pending) {
      const nextId = imapMessageId(accountId, folder, row.uid, uidValidity)
      if (nextId === row.id) {
        statements.push(
          env.DB.prepare('UPDATE imap_messages SET uid_validity = ? WHERE id = ?').bind(
            uidValidity,
            row.id,
          ),
        )
        continue
      }
      statements.push(
        env.DB.prepare(
          'UPDATE OR REPLACE message_labels SET message_id = ? WHERE message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE archived_messages SET original_message_id = ? WHERE original_message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE OR IGNORE imap_body_cache SET message_id = ? WHERE message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE OR REPLACE forward_log SET message_id = ? WHERE message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE OR REPLACE deletion_log SET message_id = ? WHERE message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE OR REPLACE auto_reply_log SET message_id = ? WHERE message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE OR REPLACE automation_tasks SET message_id = ? WHERE message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare('UPDATE imap_messages SET id = ?, uid_validity = ? WHERE id = ?').bind(
          nextId,
          uidValidity,
          row.id,
        ),
      )
    }
    await env.DB.batch(statements)
    migrated += pending.length
    if (pending.length < limit) {
      return { migrated, remaining: false }
    }
  }
  const more = await env.DB.prepare(
    `SELECT 1 AS one FROM imap_messages
      WHERE account_id = ? AND folder = ?
        AND length(id) - length(replace(id, '.', '')) < 3
      LIMIT 1`,
  )
    .bind(accountId, folder)
    .first<{ one: number }>()
  return { migrated, remaining: Boolean(more) }
}
