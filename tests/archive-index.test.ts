import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { archiveIndexStatement } from '../functions/_lib/mail/archive-update'

const now = '2026-01-01T00:00:00.000Z'

let database: SqliteDatabase
let env: Env

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
})

afterEach(() => {
  database.close()
})

function seedMessage(id: string): void {
  database
    .prepare(
      `INSERT INTO imap_messages (id, account_id, folder, uid, uid_validity, stable_key, message_id, subject, from_email, to_json, sent_at, created_at, updated_at)
       VALUES (?, 'acc', 'inbox', 1, 1, ?, 'mid-1', 'Subject', 'a@example.com', '[]', ?, ?, ?)`,
    )
    .bind(id, `key-${id}`, now, now, now)
    .executeSync()
}

function archivedCount(): number {
  return (
    database
      .prepare('SELECT COUNT(*) AS count FROM archived_messages')
      .executeSync<{ count: number }>().results[0]?.count ?? 0
  )
}

describe('archived message index', () => {
  it('records the archive reference and metadata from the mirror row', async () => {
    seedMessage('m1')

    await archiveIndexStatement(env, {
      accountId: 'acc',
      id: 'm1',
      key: 'imap/acc/inbox/1/inbox-1.eml',
      driver: 'r2',
    }).run()

    const row = database
      .prepare('SELECT * FROM archived_messages WHERE account_id = ?')
      .bind('acc')
      .executeSync<{
        original_message_id: string
        message_id: string
        storage_driver: string
        storage_key: string
      }>().results[0]
    expect(row.original_message_id).toBe('m1')
    expect(row.message_id).toBe('mid-1')
    expect(row.storage_driver).toBe('r2')
    expect(row.storage_key).toBe('imap/acc/inbox/1/inbox-1.eml')
  })

  it('is idempotent for the same object', async () => {
    seedMessage('m1')
    const input = { accountId: 'acc', id: 'm1', key: 'k1', driver: 'r2' }

    await archiveIndexStatement(env, input).run()
    await archiveIndexStatement(env, input).run()

    expect(archivedCount()).toBe(1)
  })

  it('keeps the reference after the mirror row is deleted', async () => {
    seedMessage('m1')
    await archiveIndexStatement(env, {
      accountId: 'acc',
      id: 'm1',
      key: 'k1',
      driver: 'drive',
    }).run()

    // Retention, prune or a UIDVALIDITY reset delete the mirror row.
    database.prepare('DELETE FROM imap_messages WHERE id = ?').bind('m1').executeSync()

    expect(archivedCount()).toBe(1)
  })
})
