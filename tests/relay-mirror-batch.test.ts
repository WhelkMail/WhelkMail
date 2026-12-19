import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { imapMessageId } from '../functions/_lib/mail/ids'
import { relaySentMirrorIds } from '../functions/_lib/mail/relay-target'

let database: SqliteDatabase
let env: Env
const now = '2026-01-01T00:00:00.000Z'

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
})

afterEach(() => {
  database.close()
})

function insertRelay(id: string, storageKey: string): void {
  database
    .prepare(
      `INSERT INTO messages
        (id, account_id, folder, from_email, to_json, cc_json, bcc_json, subject, snippet, body_text, sent_at, size, storage_driver, storage_key, status, created_at)
       VALUES (?, 'relay', 'sent', 'me@example.com', '[]', '[]', '[]', 'Hi', '', '', ?, 1, 'imap', ?, 'sent', ?)`,
    )
    .bind(id, now, storageKey, now)
    .executeSync()
}

describe('relay mirror ids', () => {
  it('resolves legacy pointers in batch and does not stop at 500 rows', async () => {
    database
      .prepare(
        `INSERT INTO imap_messages
          (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, created_at, updated_at)
         VALUES (?, 'acc', 'sent', 9, 44, 'k9', 'me@example.com', '[]', 'Hi', ?, ?, ?)`,
      )
      .bind(imapMessageId('acc', 'sent', 9, 44), now, now, now)
      .executeSync()

    insertRelay('m0', 'imap:acc:Sent%20Mail:9')
    insertRelay('m1', 'imap:acc:Sent%20Mail:10')
    insertRelay('m2', 'imap:acc:Sent%20Mail:11:55')
    for (let index = 0; index < 503; index += 1) {
      insertRelay(`m-extra-${index}`, `imap:acc:Sent%20Mail:${1000 + index}`)
    }

    const ids = await relaySentMirrorIds(env)

    expect(ids).toHaveLength(506)
    // The legacy pointer must not be attached to the new four-part row that now
    // owns the same UID after a folder generation change.
    expect(ids).toContain(imapMessageId('acc', 'sent', 9))
    expect(ids).not.toContain(imapMessageId('acc', 'sent', 9, 44))
    expect(ids).toContain(imapMessageId('acc', 'sent', 10))
    expect(ids).toContain(imapMessageId('acc', 'sent', 11, 55))
    expect(ids).toContain(imapMessageId('acc', 'sent', 1502))
  })
})
