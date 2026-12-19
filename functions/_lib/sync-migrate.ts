import type { Folder } from '../../shared/types'
import type { Env } from './env'
import { imapMessageId, parseImapMessageId } from './mail/ids'

/**
 * Move mirror rows written before UIDVALIDITY became part of the id to the new
 * `<account>.<folder>.<uid>.<uidvalidity>` identity.
 *
 * Runs once per folder after the SELECT: the row id is the primary key used by
 * labels, archive index and body cache, so all of them follow the rename in
 * the same batch. Existing provider state is unchanged.
 */
export async function migrateLegacyMessageIds(
  env: Env,
  accountId: string,
  folder: Folder,
  uidValidity: number | null,
): Promise<void> {
  if (!uidValidity) {
    return
  }
  const rows = await env.DB.prepare(
    `SELECT id, uid FROM imap_messages
      WHERE account_id = ? AND folder = ?
        AND length(id) - length(replace(id, '.', '')) < 3`,
  )
    .bind(accountId, folder)
    .all<{ id: string; uid: number }>()
  const pending = rows.results.filter((row) => !parseImapMessageId(row.id)?.uidValidity)
  if (pending.length === 0) {
    return
  }
  for (let index = 0; index < pending.length; index += 50) {
    const chunk = pending.slice(index, index + 50)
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
        env.DB.prepare('UPDATE message_labels SET message_id = ? WHERE message_id = ?').bind(
          nextId,
          row.id,
        ),
        env.DB.prepare(
          'UPDATE archived_messages SET original_message_id = ? WHERE original_message_id = ?',
        ).bind(nextId, row.id),
        env.DB.prepare(
          'UPDATE OR IGNORE imap_body_cache SET message_id = ? WHERE message_id = ?',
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
