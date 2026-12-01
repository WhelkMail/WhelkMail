import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import {
  drainPendingAutomations,
  readAutomationCursor,
  runFolderAutomation,
  writeAutomationCursor,
} from '../functions/_lib/automation'

const accountId = 'acc'
const folder = 'inbox' as const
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

function seedSync(maxUid: number, notifiedUid: number, ready = 1): void {
  database
    .prepare(
      `INSERT INTO imap_sync (account_id, folder, uid_validity, max_uid, notified_uid, automation_ready, min_uid, backfill_done, status, total, synced, last_synced_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, 0, 1, 'done', 0, 0, NULL, ?)`,
    )
    .bind(accountId, folder, maxUid, notifiedUid, ready, now)
    .executeSync()
}

function setMaxUid(maxUid: number): void {
  database
    .prepare('UPDATE imap_sync SET max_uid = ? WHERE account_id = ? AND folder = ?')
    .bind(maxUid, accountId, folder)
    .executeSync()
}

/** What sync.ts does when it establishes a folder: seed the cursor at the top. */
function establish(maxUid: number): void {
  database
    .prepare(
      'UPDATE imap_sync SET max_uid = ?, notified_uid = ?, automation_ready = 1 WHERE account_id = ? AND folder = ?',
    )
    .bind(maxUid, maxUid, accountId, folder)
    .executeSync()
}

function seedMessage(uid: number): void {
  database
    .prepare(
      `INSERT INTO imap_messages (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, 'a@example.com', '[]', ?, ?, ?)`,
    )
    .bind(`m${uid}`, accountId, folder, uid, `k${uid}`, now, now, now)
    .executeSync()
}

function seedRange(from: number, to: number): void {
  for (let uid = from; uid <= to; uid += 1) {
    seedMessage(uid)
  }
}

describe('automation cursor', () => {
  it('processes messages a UI sync added before the cron ran', async () => {
    // The UI already advanced max_uid to 130; the cron's own sync is a no-op.
    // The old max_uid-before/after comparison saw nothing new here.
    seedSync(130, 100)
    seedRange(101, 130)
    const visited: number[] = []

    await runFolderAutomation(env, accountId, folder, {
      sync: async () => undefined,
      visit: async (row) => {
        visited.push(row.uid)
      },
    })

    expect(visited).toEqual(Array.from({ length: 30 }, (_, index) => 101 + index))
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(130)
  })

  it('drains bursts larger than one sync chunk', async () => {
    seedSync(160, 80)
    seedRange(81, 160)
    const visited: number[] = []

    await runFolderAutomation(env, accountId, folder, {
      sync: async () => undefined,
      visit: async (row) => {
        visited.push(row.uid)
      },
    })

    // 80 messages, twice the 40-message sync chunk and four times the old
    // LIMIT 20, all processed.
    expect(visited).toHaveLength(80)
    expect(visited[0]).toBe(81)
    expect(visited.at(-1)).toBe(160)
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(160)
  })

  it('seeds a new mailbox without forwarding its history', async () => {
    seedSync(0, 0, 0)
    seedRange(1, 5)
    const visited: number[] = []

    await runFolderAutomation(env, accountId, folder, {
      // sync.ts establishes the folder and seeds the cursor at its top.
      sync: async () => establish(5),
      visit: async (row) => {
        visited.push(row.uid)
      },
    })

    expect(visited).toEqual([])
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(5)
  })

  it('uses the seeded cursor as the lower bound when the sync establishes it', async () => {
    seedSync(0, 0, 0)
    seedRange(1, 300)
    const visited: number[] = []

    await runFolderAutomation(env, accountId, folder, {
      // UIDVALIDITY reset: sync re-mirrors history and re-seeds at 300.
      sync: async () => establish(300),
      visit: async (row) => {
        visited.push(row.uid)
      },
    })

    expect(visited).toEqual([])
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(300)
  })

  it('processes the first message into a mailbox that started empty', async () => {
    // Established while empty: ready = 1, cursor = 0. The first message is new,
    // not history, so it must be processed.
    seedSync(0, 0, 1)
    seedMessage(1)
    const visited: number[] = []

    await runFolderAutomation(env, accountId, folder, {
      sync: async () => setMaxUid(1),
      visit: async (row) => {
        visited.push(row.uid)
      },
    })

    expect(visited).toEqual([1])
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(1)
  })

  it('resumes from the last committed batch after a failure', async () => {
    seedSync(105, 100)
    seedRange(101, 105)

    await expect(
      runFolderAutomation(env, accountId, folder, {
        sync: async () => undefined,
        visit: async (row) => {
          if (row.uid === 103) {
            throw new Error('forward failed')
          }
        },
      }),
    ).rejects.toThrow('forward failed')

    // The failing batch was not committed, so the cursor did not move past it.
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(100)

    const retried: number[] = []
    await runFolderAutomation(env, accountId, folder, {
      sync: async () => undefined,
      visit: async (row) => {
        retried.push(row.uid)
      },
    })
    expect(retried).toEqual([101, 102, 103, 104, 105])
    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(105)
  })

  it('never moves the cursor backwards', async () => {
    seedSync(50, 40)

    await writeAutomationCursor(env, accountId, folder, 30)

    expect((await readAutomationCursor(env, accountId, folder)).notifiedUid).toBe(40)
  })

  it('advances past UID gaps without dropping later messages', async () => {
    seedSync(200, 100)
    seedMessage(150)
    seedMessage(199)
    const visited: number[] = []

    await drainPendingAutomations(env, accountId, folder, 100, 200, async (row) => {
      visited.push(row.uid)
    })

    expect(visited).toEqual([150, 199])
  })
})
