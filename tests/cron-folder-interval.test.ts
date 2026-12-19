import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { encryptString } from '../functions/_lib/crypto'
import { runScheduledTasks } from '../functions/api/cron/notifications'

let database: SqliteDatabase
let env: Env

beforeEach(async () => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = {
    DB: database,
    APP_PASSWORD: 'correct-horse-battery',
    TOKEN_ENC_KEY: Buffer.alloc(32, 9).toString('base64'),
  } as unknown as Env
  const now = new Date().toISOString()
  const secret = await encryptString(env, 'password')
  database
    .prepare(
      `INSERT INTO accounts
        (id, email, display_name, kind, imap_host, imap_port, imap_security, username, auth_type, secret_enc, auto_sync, sync_interval_minutes, created_at)
       VALUES ('acc', 'me@example.com', 'Me', 'imap', '127.0.0.1', 1, 'tls', 'me', 'password', ?, 1, 15, ?)`,
    )
    .bind(secret, now)
    .executeSync()
  const insertSync = database.prepare(
    `INSERT INTO imap_sync (account_id, folder, uid_validity, max_uid, min_uid, backfill_done, status, total, synced, last_synced_at, updated_at)
     VALUES ('acc', ?, 1, 0, 0, 1, 'done', 0, 0, ?, ?)`,
  )
  // Inbox synced just now; Sent an hour ago. With the old account-wide
  // MAX(last_synced_at) check, Sent would look fresh too and never come due.
  insertSync.bind('inbox', now, now).executeSync()
  insertSync
    .bind('sent', new Date(Date.now() - 60 * 60 * 1000).toISOString(), now)
    .executeSync()
})

afterEach(() => {
  database.close()
})

function statusOf(folder: string): { status: string; error: string | null } {
  return database
    .prepare('SELECT status, error FROM imap_sync WHERE account_id = ? AND folder = ?')
    .bind('acc', folder)
    .executeSync<{ status: string; error: string | null }>().results[0]
}

describe('cron per-folder sync interval', () => {
  it('skips a recently synced folder and attempts the one whose interval elapsed', async () => {
    await runScheduledTasks(env)

    const inbox = statusOf('inbox')
    const sent = statusOf('sent')
    expect(inbox.status).toBe('done')
    expect(sent.status).toBe('error')
  })
})
