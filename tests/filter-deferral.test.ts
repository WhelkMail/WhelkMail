import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { getAccountRow, type AccountRow } from '../functions/_lib/db'
import { applyFilters, evaluateFilter, toFilter, type FilterRow } from '../functions/_lib/filters'
import { imapMessageSummary, reapplyFilters, type ImapMessageRow } from '../functions/_lib/sync'
import { imapMessageId } from '../functions/_lib/mail/ids'

let database: SqliteDatabase
let env: Env
let account: AccountRow
const now = new Date().toISOString()

beforeEach(async () => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
  database
    .prepare(
      "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES ('acc', 'me@example.com', 'Me', 'imap', ?)",
    )
    .bind(now)
    .executeSync()
  account = (await getAccountRow(env, 'acc'))!
  database
    .prepare(
      `INSERT INTO filters (id, account_id, name, has_words, forward_to_json, enabled, created_at)
       VALUES ('f1', '', 'Urgent', 'urgente', '["dest@example.com"]', 1, ?)`,
    )
    .bind(now)
    .executeSync()
})

afterEach(() => {
  database.close()
})

function seedMessage(uid: number, snippet: string, filterPending: number): ImapMessageRow {
  const id = imapMessageId('acc', 'inbox', uid, 5)
  database
    .prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, thread_key, from_email, to_json, subject, snippet, search_text, sent_at, unread, filter_pending, created_at, updated_at)
       VALUES (?, 'acc', 'inbox', ?, 5, ?, ?, 'sender@example.com', '[]', 'Hello', ?, ?, ?, 1, ?, ?, ?)`,
    )
    .bind(id, uid, `key-${uid}`, id, snippet, snippet, now, filterPending, now, now)
    .executeSync()
  return database
    .prepare('SELECT * FROM imap_messages WHERE id = ?')
    .bind(id)
    .executeSync<ImapMessageRow>().results[0]
}

describe('deferred filter evaluation', () => {
  it('defers body-dependent filters while the body is unknown', () => {
    const filter = toFilter(
      database.prepare("SELECT * FROM filters WHERE id = 'f1'").executeSync<FilterRow>().results[0],
    )
    const summary = {
      id: 'i_x',
      accountId: 'acc',
      folder: 'inbox' as const,
      subject: 'Hello',
      snippet: '',
      from: { name: null, email: 'sender@example.com' },
      to: [],
      cc: [],
      bcc: [],
      date: now,
      unread: true,
      hasAttachments: false,
      size: 0,
      labelIds: [],
    }
    expect(evaluateFilter(filter, summary)).toBe('defer')
    expect(evaluateFilter(filter, { ...summary, snippet: 'contenuto urgente' })).toBe('match')
  })

  it('marks a new message pending and queues the forward once the body is indexed', async () => {
    const row = seedMessage(1, '', 0)
    const summary = imapMessageSummary(row, account)
    const first = await applyFilters(env, 'acc', [summary], { markDeferred: true })
    expect(first).toEqual([])
    const pending = database
      .prepare('SELECT filter_pending FROM imap_messages WHERE id = ?')
      .bind(row.id)
      .executeSync<{ filter_pending: number }>().results[0]
    expect(pending.filter_pending).toBe(1)

    database
      .prepare("UPDATE imap_messages SET snippet = 'contenuto urgente', search_text = 'contenuto urgente' WHERE id = ?")
      .bind(row.id)
      .executeSync()
    await reapplyFilters(env, account, [row.id])

    const tasks = database
      .prepare('SELECT kind, target FROM automation_tasks WHERE message_id = ?')
      .bind(row.id)
      .executeSync<{ kind: string; target: string }>().results
    expect(tasks).toEqual([{ kind: 'forward', target: 'f1' }])
    const cleared = database
      .prepare('SELECT filter_pending FROM imap_messages WHERE id = ?')
      .bind(row.id)
      .executeSync<{ filter_pending: number }>().results[0]
    expect(cleared.filter_pending).toBe(0)
  })

  it('does not forward historical mail that was never marked pending', async () => {
    const row = seedMessage(2, 'contenuto urgente', 0)
    await reapplyFilters(env, account, [row.id])
    const count =
      database
        .prepare('SELECT COUNT(*) AS count FROM automation_tasks WHERE message_id = ?')
        .bind(row.id)
        .executeSync<{ count: number }>().results[0]?.count ?? 0
    expect(count).toBe(0)
  })
})
