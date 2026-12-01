import type { Env } from '../env'

/**
 * The single statement that marks a message as archived.
 *
 * Both sync paths (newly ingested messages and the pending-archive pass) must
 * record the backend next to the object key: an account can switch between R2
 * and Drive, and reading or pruning an archived body uses the driver that wrote
 * it. Keeping the SQL in one constant means a new path cannot forget a column.
 */
export const ARCHIVE_UPDATE_SQL =
  'UPDATE imap_messages SET archived = 1, archive_key = ?, archive_driver = ? WHERE id = ?'

/**
 * Prepared statement for one archived message. Both sync paths call this, so the
 * key, the driver and the id always travel together.
 */
export function archiveUpdateStatement(
  env: Env,
  input: { id: string; key: string; driver: string },
): D1PreparedStatement {
  return env.DB.prepare(ARCHIVE_UPDATE_SQL).bind(input.key, input.driver, input.id)
}

/**
 * Record the archived object in the independent index.
 *
 * It copies the identifying metadata from the mirror row in the same statement,
 * so the reference survives the row being deleted later (retention, prune,
 * UIDVALIDITY reset) and an account purge can still find the object. The
 * `(account_id, storage_key)` uniqueness keeps a re-archive idempotent.
 */
export const ARCHIVE_INDEX_SQL =
  "INSERT OR IGNORE INTO archived_messages (id, account_id, original_message_id, message_id, subject, from_email, sent_at, storage_driver, storage_key, archived_at, status) SELECT ?, ?, im.id, im.message_id, im.subject, im.from_email, im.sent_at, ?, ?, ?, 'stored' FROM imap_messages im WHERE im.id = ?"

export function archiveIndexStatement(
  env: Env,
  input: { accountId: string; id: string; key: string; driver: string },
): D1PreparedStatement {
  return env.DB.prepare(ARCHIVE_INDEX_SQL).bind(
    crypto.randomUUID(),
    input.accountId,
    input.driver,
    input.key,
    new Date().toISOString(),
    input.id,
  )
}
