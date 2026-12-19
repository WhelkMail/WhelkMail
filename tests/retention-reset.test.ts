import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { pruneMirroredMetadata, resetMirrorCursors, METADATA_RETENTION_KEY } from '../functions/_lib/retention'
import { imapMessageId } from '../functions/_lib/mail/ids'

let database: SqliteDatabase
let env: Env
const now = '2026-12-19T12:00:00.000Z'

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
  database
    .prepare(
      "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES ('acc', 'me@example.com', 'Me', 'imap', ?)",
    )
    .bind(now)
    .executeSync()
})

afterEach(() => {
  database.close()
})

function seedMessage(uid: number, sentAt: string, restored: number): void {
  database
    .prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, restored_from_archive, created_at, updated_at)
       VALUES (?, 'acc', 'inbox', ?, 55, ?, 'sender@example.com', '[]', 'Old', ?, ?, ?, ?)`,
    )
    .bind(imapMessageId('acc', 'inbox', uid, 55), uid, `key-${uid}`, sentAt, restored, now, now)
    .executeSync()
}

describe('sync cursor reset', () => {
  it('resets cursors in place and preserves UIDVALIDITY and mirror rows', async () => {
    database
      .prepare(
        `INSERT INTO imap_sync
          (account_id, folder, uid_validity, max_uid, min_uid, backfill_done, status, error, total, synced, last_synced_at, retention_pruned, retention_cutoff, notified_uid, automation_ready, updated_at)
         VALUES ('acc', 'inbox', 55, 100, 10, 1, 'done', 'old error', 100, 100, ?, 5, ?, 80, 1, ?)`,
      )
      .bind(now, now, now)
      .executeSync()
    seedMessage(50, now, 0)

    expect(await resetMirrorCursors(env, 'acc')).toBe(1)

    const sync = database
      .prepare("SELECT * FROM imap_sync WHERE account_id = 'acc' AND folder = 'inbox'")
      .executeSync<{
        uid_validity: number
        max_uid: number
        min_uid: number
        backfill_done: number
        status: string
        error: string | null
        retention_pruned: number
        retention_cutoff: string | null
        notified_uid: number
        automation_ready: number
        last_synced_at: string | null
      }>().results[0]
    expect(sync.uid_validity).toBe(55)
    expect(sync.max_uid).toBe(0)
    expect(sync.min_uid).toBe(0)
    expect(sync.backfill_done).toBe(0)
    expect(sync.status).toBe('idle')
    expect(sync.error).toBeNull()
    expect(sync.retention_pruned).toBe(0)
    expect(sync.retention_cutoff).toBeNull()
    expect(sync.notified_uid).toBe(0)
    expect(sync.automation_ready).toBe(0)
    expect(sync.last_synced_at).toBeNull()
    const mirror =
      database
        .prepare("SELECT COUNT(*) AS count FROM imap_messages WHERE account_id = 'acc'")
        .executeSync<{ count: number }>().results[0]?.count ?? 0
    expect(mirror).toBe(1)
  })
})

describe('metadata retention protection', () => {
  it('does not prune messages restored from the archive', async () => {
    database
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)')
      .bind(METADATA_RETENTION_KEY, '30')
      .executeSync()
    const oldDate = '2025-01-01T00:00:00.000Z'
    seedMessage(1, oldDate, 1)
    seedMessage(2, oldDate, 0)

    const result = await pruneMirroredMetadata(env, Date.parse(now))

    expect(result.deleted).toBe(1)
    const ids = database
      .prepare("SELECT id FROM imap_messages WHERE account_id = 'acc'")
      .executeSync<{ id: string }>().results
    expect(ids).toEqual([{ id: imapMessageId('acc', 'inbox', 1, 55) }])
  })
})
