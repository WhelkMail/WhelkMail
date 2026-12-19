import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { onRequestGet } from '../functions/api/messages/search'
import { imapMessageId } from '../functions/_lib/mail/ids'

let database: SqliteDatabase
let env: Env

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
  const insertAccount = database.prepare(
    "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES (?, ?, ?, 'imap', ?)",
  )
  const now = new Date().toISOString()
  insertAccount.bind('acc', 'one@example.com', 'One', now).executeSync()
  insertAccount.bind('acc2', 'two@example.com', 'Two', now).executeSync()
})

afterEach(() => {
  database.close()
})

let nextUid = 1
function seed(accountId: string, threadKey: string, sentAt: string, subject = 'Fattura'): void {
  const uid = nextUid++
  database
    .prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, thread_key, from_email, to_json, subject, snippet, search_text, sent_at, created_at, updated_at)
       VALUES (?, ?, 'inbox', ?, 1, ?, ?, 'sender@example.com', '[]', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      `i_${accountId}.inbox.${uid}.1`,
      accountId,
      uid,
      `key-${uid}`,
      threadKey,
      subject,
      'fattura in allegato',
      'fattura in allegato',
      sentAt,
      sentAt,
      sentAt,
    )
    .executeSync()
}

function callSearch(query: string): Promise<Response> {
  const context = {
    request: new Request(`https://mail.example/api/messages/search?${query}`),
    env,
    params: {},
    waitUntil: () => undefined,
    next: async () => new Response(null),
  }
  return (onRequestGet as unknown as (ctx: typeof context) => Promise<Response>)(context)
}

describe('search pagination', () => {
  it('groups matching messages into conversations before paginating', async () => {
    seed('acc', 'thread-a', '2026-12-10T12:00:00.000Z')
    seed('acc', 'thread-a', '2026-12-10T11:00:00.000Z')
    seed('acc', 'thread-a', '2026-12-10T10:00:00.000Z')
    seed('acc', 'thread-b', '2026-12-09T10:00:00.000Z')

    const first = await callSearch('q=fattura&accountId=acc&limit=1')
    const firstBody = (await first.json()) as {
      messages: { threadKey: string; threadCount: number }[]
      nextCursor: string | null
    }
    expect(firstBody.messages).toHaveLength(1)
    expect(firstBody.messages[0].threadKey).toBe('thread-a')
    expect(firstBody.messages[0].threadCount).toBe(3)
    expect(firstBody.nextCursor).not.toBeNull()

    const second = await callSearch(
      `q=fattura&accountId=acc&limit=1&before=${encodeURIComponent(firstBody.nextCursor!)}`,
    )
    const secondBody = (await second.json()) as {
      messages: { threadKey: string }[]
      nextCursor: string | null
    }
    expect(secondBody.messages.map((message) => message.threadKey)).toEqual(['thread-b'])
    expect(secondBody.nextCursor).toBeNull()
  })

  it('excludes all hidden relay mirror copies using json_each', async () => {
    const now = new Date().toISOString()
    database
      .prepare(
        "INSERT INTO accounts (id, email, display_name, kind, created_at) VALUES ('relay', 'alias@example.com', 'Alias', 'relay', ?)",
      )
      .bind(now)
      .executeSync()
    const mirrorId = imapMessageId('acc', 'sent', 99, 1)
    database
      .prepare(
        `INSERT INTO imap_messages
          (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, created_at, updated_at)
         VALUES (?, 'acc', 'sent', 99, 1, 'key-99', 'me@example.com', '[]', 'Fattura copiata', ?, ?, ?)`,
      )
      .bind(mirrorId, now, now, now)
      .executeSync()
    database
      .prepare(
        `INSERT INTO messages
          (id, account_id, folder, from_email, to_json, subject, sent_at, storage_driver, storage_key, status, created_at)
         VALUES ('relay1', 'relay', 'sent', 'alias@example.com', '[]', 'Fattura copiata', ?, 'imap', 'imap:acc:Sent%20Mail:99:1', 'sent', ?)`,
      )
      .bind(now, now)
      .executeSync()

    const response = await callSearch('q=fattura&accountId=all&limit=10')
    const body = (await response.json()) as { messages: { id: string; accountId: string }[] }
    expect(body.messages.some((message) => message.id === mirrorId)).toBe(false)
    expect(body.messages.some((message) => message.id === 'r_relay1')).toBe(true)
  })

  it('keeps conversations of different accounts separate', async () => {
    seed('acc', 'thread-a', '2026-12-10T12:00:00.000Z')
    seed('acc2', 'thread-a', '2026-12-10T11:00:00.000Z')

    const response = await callSearch('q=fattura&accountId=all&limit=10')
    const body = (await response.json()) as { messages: { accountId: string; threadKey: string }[] }
    expect(body.messages).toHaveLength(2)
    expect(new Set(body.messages.map((message) => message.accountId))).toEqual(
      new Set(['acc', 'acc2']),
    )
  })
})
