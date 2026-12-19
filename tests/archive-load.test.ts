import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { imapMessageId } from '../functions/_lib/mail/ids'
import { loadRaw } from '../functions/_lib/mail/load'

let database: SqliteDatabase
let env: Env
const objects = new Map<string, Uint8Array>()

function makeEnv(): Env {
  const bucket = {
    async get(key: string) {
      const bytes = objects.get(key)
      if (!bytes) {
        return null
      }
      return {
        body: new Blob([bytes]).stream(),
        httpMetadata: { contentType: 'message/rfc822' },
      }
    },
    async put(key: string, value: Uint8Array) {
      objects.set(key, value)
    },
    async delete(key: string) {
      objects.delete(key)
    },
  }
  return { DB: database, BUCKET: bucket } as unknown as Env
}

beforeEach(() => {
  objects.clear()
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = makeEnv()
  database
    .prepare(
      "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES ('acc', 'me@example.com', 'Me', 'imap', ?)",
    )
    .bind(new Date().toISOString())
    .executeSync()
})

afterEach(() => {
  database.close()
})

describe('archive fallback in loadRaw', () => {
  it('loads an archived body from archived_messages when the mirror row is gone', async () => {
    const id = imapMessageId('acc', 'inbox', 42, 7)
    const bytes = new TextEncoder().encode('Subject: Archived\r\n\r\nstill here')
    objects.set('archive/key.eml', bytes)
    database
      .prepare(
        `INSERT INTO archived_messages
          (id, account_id, original_message_id, subject, from_email, sent_at, storage_driver, storage_key, archived_at)
         VALUES ('arch1', 'acc', ?, 'Archived', 'sender@example.com', ?, 'r2', 'archive/key.eml', ?)`,
      )
      .bind(id, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')
      .executeSync()

    const loaded = await loadRaw(env, id, false)

    expect(loaded?.source).toBe('archive')
    expect(loaded?.bytes).toEqual(bytes)
    expect(loaded?.folder).toBe('inbox')
  })

  it('does not mark a message read on GET and marks it only when asked', async () => {
    const id = imapMessageId('acc', 'inbox', 43, 7)
    const bytes = new TextEncoder().encode('Subject: Unread\r\n\r\nbody')
    objects.set('archive/unread.eml', bytes)
    database
      .prepare(
        `INSERT INTO imap_messages
          (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, unread, archive_key, archive_driver, created_at, updated_at)
         VALUES (?, 'acc', 'inbox', 43, 7, 'k', 'sender@example.com', '[]', 'Unread', ?, 1, 'archive/unread.eml', 'r2', ?, ?)`,
      )
      .bind(id, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      .executeSync()

    await loadRaw(env, id, false)
    const afterRead = database
      .prepare('SELECT unread FROM imap_messages WHERE id = ?')
      .bind(id)
      .executeSync<{ unread: number }>().results[0]
    expect(afterRead.unread).toBe(1)

    await loadRaw(env, id, true)
    const afterMark = database
      .prepare('SELECT unread FROM imap_messages WHERE id = ?')
      .bind(id)
      .executeSync<{ unread: number }>().results[0]
    expect(afterMark.unread).toBe(0)
  })

  it('refuses a stale legacy id without a mirror row or archive', async () => {
    const legacy = 'i_acc.' + Buffer.from('inbox').toString('base64url') + '.42'
    expect(await loadRaw(env, legacy, false)).toBeNull()
  })
})
