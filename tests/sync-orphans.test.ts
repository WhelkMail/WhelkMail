import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { getAccountRow } from '../functions/_lib/db'
import { cleanupOrphanSyncRows, queueSync } from '../functions/_lib/sync'
import { onRequestGet as diagnosticsEndpoint } from '../functions/api/diagnostics'

let database: SqliteDatabase
let env: Env
const now = new Date().toISOString()

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
  const insert = database.prepare(
    'INSERT INTO accounts (id, email, display_name, kind, secret_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  insert.bind('imap1', 'imap@example.com', 'IMAP', 'imap', 'secret', now).executeSync()
  insert.bind('relay1', 'relay@example.com', 'Relay', 'relay', null, now).executeSync()
  const sync = database.prepare(
    `INSERT INTO imap_sync
      (account_id, folder, uid_validity, max_uid, min_uid, backfill_done, status, error, total, synced, updated_at)
     VALUES (?, ?, 1, 0, 0, 1, 'error', ?, 0, 0, ?)`,
  )
  sync.bind('imap1', 'inbox', 'IMAP offline', now).executeSync()
  sync.bind('relay1', 'sent', 'Password is not configured', now).executeSync()
  sync.bind('missing-account-uuid', 'inbox', 'IMAP connection closed', now).executeSync()
})

afterEach(() => {
  database.close()
})

function syncRows(): { account_id: string; folder: string }[] {
  return database
    .prepare('SELECT account_id, folder FROM imap_sync ORDER BY account_id, folder')
    .executeSync<{ account_id: string; folder: string }>().results
}

describe('orphan sync cleanup', () => {
  it('removes deleted-account and relay sync rows, keeping live IMAP rows', async () => {
    await cleanupOrphanSyncRows(env)
    expect(syncRows()).toEqual([{ account_id: 'imap1', folder: 'inbox' }])
  })

  it('does not queue sync for a relay account', async () => {
    await cleanupOrphanSyncRows(env)
    const relay = (await getAccountRow(env, 'relay1'))!
    const waitUntil = vi.fn()
    await queueSync(env, relay, 'sent', waitUntil)
    expect(waitUntil).not.toHaveBeenCalled()
    expect(syncRows()).toEqual([{ account_id: 'imap1', folder: 'inbox' }])
  })

  it('shows only errors of live IMAP accounts in diagnostics', async () => {
    const context = {
      request: new Request('https://mail.example/api/diagnostics'),
      env,
      params: {},
      waitUntil: () => undefined,
      next: async () => new Response(null),
    }
    const response = await (
      diagnosticsEndpoint as unknown as (ctx: typeof context) => Promise<Response>
    )(context)
    const body = (await response.json()) as {
      diagnostics: {
        syncErrors: { accountId: string; accountEmail: string; error: string }[]
        accounts: unknown[]
      }
    }
    expect(body.diagnostics.syncErrors).toEqual([
      {
        accountId: 'imap1',
        accountEmail: 'imap@example.com',
        folder: 'inbox',
        error: 'IMAP offline',
        lastSyncedAt: null,
      },
    ])
  })
})
