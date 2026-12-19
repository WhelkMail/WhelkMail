import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { onRequestGet } from '../functions/api/threads/index'
import { imapMessageId } from '../functions/_lib/mail/ids'

let database: SqliteDatabase
let env: Env

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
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

function callThreads(query: string): Promise<Response> {
  const context = {
    request: new Request(`https://mail.example/api/threads?${query}`),
    env,
    params: {},
    waitUntil: () => undefined,
    next: async () => new Response(null),
  }
  return (onRequestGet as unknown as (ctx: typeof context) => Promise<Response>)(context)
}

describe('thread pagination', () => {
  it('returns a next cursor when a folder has exactly 51 conversations', async () => {
    const now = Date.now()
    const insert = database.prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, thread_key, from_email, to_json, subject, sent_at, created_at, updated_at)
       VALUES (?, 'acc', 'inbox', ?, 7, ?, ?, 'sender@example.com', '[]', ?, ?, ?, ?)`,
    )
    for (let index = 0; index < 51; index += 1) {
      const date = new Date(now - index * 60_000).toISOString()
      insert
        .bind(
          imapMessageId('acc', 'inbox', index + 1, 7),
          index + 1,
          `key-${index}`,
          `thread-${index}`,
          `Subject ${index}`,
          date,
          date,
          date,
        )
        .executeSync()
    }

    const first = await callThreads('accountId=acc&folder=inbox&limit=50')
    const firstBody = (await first.json()) as {
      threads: { threadKey: string }[]
      nextCursor: string | null
    }
    expect(firstBody.threads).toHaveLength(50)
    expect(firstBody.nextCursor).not.toBeNull()

    const second = await callThreads(
      `accountId=acc&folder=inbox&limit=50&before=${encodeURIComponent(firstBody.nextCursor!)}`,
    )
    const secondBody = (await second.json()) as {
      threads: { threadKey: string }[]
      nextCursor: string | null
    }
    expect(secondBody.threads).toHaveLength(1)
    expect(secondBody.nextCursor).toBeNull()
  })
})
