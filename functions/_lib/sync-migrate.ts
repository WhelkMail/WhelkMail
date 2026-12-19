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

const LEGACY_ID_FILTER = "length(id) - length(replace(id, '.', '')) < 3"

async function migrateLegacyRows(
  env: Env,
  accountId: string,
  folder: Folder,
  uidValidity: number,
  rows: { id: string; uid: number }[],
): Promise<void> {
  for (let index = 0; index < rows.length; index += MIGRATION_BATCH_ROWS) {
    const chunk = rows.slice(index, index + MIGRATION_BATCH_ROWS)
    const statements: D1PreparedStatement[] = []
    for (const row of chunk) {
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
  }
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
        WHERE account_id = ? AND folder = ? AND ${LEGACY_ID_FILTER}
        ORDER BY uid ASC LIMIT ?`,
    )
      .bind(accountId, folder, limit)
      .all<{ id: string; uid: number }>()
    const pending = rows.results
    if (pending.length === 0) {
      return { migrated, remaining: false }
    }
    await migrateLegacyRows(env, accountId, folder, uidValidity, pending)
    migrated += pending.length
    if (pending.length < limit) {
      return { migrated, remaining: false }
    }
  }
  const more = await env.DB.prepare(
    `SELECT 1 AS one FROM imap_messages
      WHERE account_id = ? AND folder = ? AND ${LEGACY_ID_FILTER}
      LIMIT 1`,
  )
    .bind(accountId, folder)
    .first<{ one: number }>()
  return { migrated, remaining: Boolean(more) }
}

/**
 * Migrate only the legacy rows for a specific set of UIDs.
 *
 * Used right before a sync upserts re-fetched messages (reset cursors, rescan,
 * backfill): the existing legacy row is renamed to the new id first, so the
 * insert updates that row instead of colliding on the unique
 * (account_id, folder, uid) index while the background migration is still
 * working through the rest of the folder.
 */
export async function migrateLegacyUids(
  env: Env,
  accountId: string,
  folder: Folder,
  uidValidity: number | null,
  uids: number[],
): Promise<number> {
  if (!uidValidity) {
    return 0
  }
  const unique = [...new Set(uids.filter((uid) => Number.isInteger(uid) && uid > 0))]
  let migrated = 0
  for (let index = 0; index < unique.length; index += 200) {
    const chunk = unique.slice(index, index + 200)
    const rows = await env.DB.prepare(
      `SELECT id, uid FROM imap_messages
        WHERE account_id = ? AND folder = ?
          AND uid IN (SELECT value FROM json_each(?))
          AND ${LEGACY_ID_FILTER}`,
    )
      .bind(accountId, folder, JSON.stringify(chunk))
      .all<{ id: string; uid: number }>()
    if (rows.results.length > 0) {
      await migrateLegacyRows(env, accountId, folder, uidValidity, rows.results)
      migrated += rows.results.length
    }
  }
  return migrated
}
