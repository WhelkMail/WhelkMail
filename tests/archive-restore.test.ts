import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { getAccountRow } from '../functions/_lib/db'
import { archiveMessageId } from '../shared/archive-id'
import { loadRaw } from '../functions/_lib/mail/load'
import { deleteArchivedMessage } from '../functions/_lib/deletion'
import { findRestoredMessageIds } from '../functions/_lib/sync-restored'
import { imapMessageId } from '../functions/_lib/mail/ids'

const mocks = vi.hoisted(() => ({
  appendMessageToFolder: vi.fn(),
  findRestoredCopyInFolder: vi.fn(),
}))

vi.mock('../functions/_lib/mail/imap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../functions/_lib/mail/imap')>()
  return {
    ...actual,
    appendMessageToFolder: mocks.appendMessageToFolder,
    findRestoredCopyInFolder: mocks.findRestoredCopyInFolder,
  }
})

import { onRequestPost as restoreArchive } from '../functions/api/archive/[id]/restore'
import { onRequestGet as listArchive } from '../functions/api/archive/index'

let database: SqliteDatabase
let env: Env
const objects = new Map<string, Uint8Array>()
const originalMime = new TextEncoder().encode(
  'Message-ID: <original@example.com>\r\nSubject: Archived\r\n\r\nbody',
)

function makeEnv(): Env {
  const bucket = {
    async get(key: string) {
      const bytes = objects.get(key)
      if (!bytes) return null
      return { body: new Blob([bytes]).stream(), httpMetadata: { contentType: 'message/rfc822' } }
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
  mocks.appendMessageToFolder.mockReset()
  mocks.appendMessageToFolder.mockResolvedValue(undefined)
  mocks.findRestoredCopyInFolder.mockReset()
  mocks.findRestoredCopyInFolder.mockResolvedValue(false)
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = makeEnv()
  database
    .prepare(
      "INSERT INTO accounts (id, email, display_name, kind, secret_enc, created_at) VALUES ('acc', 'me@example.com', 'Me', 'imap', 'x', ?)",
    )
    .bind(new Date().toISOString())
    .executeSync()
})

afterEach(() => {
  database.close()
})

function seedArchive(id: string, key = `archive/${id}.eml`): void {
  objects.set(key, originalMime)
  database
    .prepare(
      `INSERT INTO archived_messages
        (id, account_id, original_message_id, subject, from_email, sent_at, storage_driver, storage_key, archived_at, status)
       VALUES (?, 'acc', ?, 'Archived', 'sender@example.com', ?, 'r2', ?, ?, 'stored')`,
    )
    .bind(
      id,
      imapMessageId('acc', 'inbox', 42, 7),
      '2026-01-01T00:00:00.000Z',
      key,
      '2026-01-02T00:00:00.000Z',
    )
    .executeSync()
}

function callRestore(id: string, body?: string): Promise<Response> {
  const context = {
    request: new Request(`https://mail.example/api/archive/${id}/restore`, {
      method: 'POST',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body } : {}),
    }),
    env,
    params: { id },
    waitUntil: () => undefined,
    next: async () => new Response(null),
  }
  return (restoreArchive as unknown as (ctx: typeof context) => Promise<Response>)(context)
}

function archiveRow(id: string): {
  status: string
  restored_at: string | null
  restored_rfc_message_id: string | null
  restore_started_at: string | null
  restore_token: string | null
  restore_folder: string | null
} {
  return database
    .prepare(
      `SELECT status, restored_at, restored_rfc_message_id, restore_started_at,
              restore_token, restore_folder
         FROM archived_messages WHERE id = ?`,
    )
    .bind(id)
    .executeSync<{
      status: string
      restored_at: string | null
      restored_rfc_message_id: string | null
      restore_started_at: string | null
      restore_token: string | null
      restore_folder: string | null
    }>().results[0]
}

describe('archive restore', () => {
  it('restores once, records the RFC Message-ID and is idempotent', async () => {
    seedArchive('arch1')

    const first = await callRestore('arch1')
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ ok: true, folder: 'inbox' })
    expect(mocks.appendMessageToFolder).toHaveBeenCalledTimes(1)
    const [, , folder, bytes] = mocks.appendMessageToFolder.mock.calls[0] as [
      unknown,
      unknown,
      string,
      Uint8Array,
    ]
    expect(folder).toBe('inbox')
    const decoded = new TextDecoder().decode(bytes)
    expect(decoded).toContain('Message-ID: <original@example.com>')
    const row = archiveRow('arch1')
    expect(row.status).toBe('restored')
    expect(row.restored_rfc_message_id).toBe('original@example.com')
    expect(row.restored_at).not.toBeNull()
    expect(row.restore_token).toBeTruthy()
    expect(row.restore_folder).toBe('inbox')
    expect(decoded).toContain(`X-WhelkMail-Restore: ${row.restore_token}`)

    const second = await callRestore('arch1')
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({ ok: true, alreadyRestored: true })
    expect(mocks.appendMessageToFolder).toHaveBeenCalledTimes(1)
  })

  it('rejects a concurrent restore while the first is still running', async () => {
    seedArchive('arch2')
    let release: () => void = () => undefined
    mocks.appendMessageToFolder.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )

    const first = callRestore('arch2')
    await vi.waitFor(() => expect(mocks.appendMessageToFolder).toHaveBeenCalledTimes(1))
    // The Message-ID and restoring status are registered before APPEND, so a
    // concurrent sync can already recognise the new copy.
    const pendingRow = archiveRow('arch2')
    expect(pendingRow.status).toBe('restoring')
    expect(pendingRow.restored_rfc_message_id).toBe('original@example.com')
    expect(pendingRow.restore_token).toBeTruthy()
    expect(pendingRow.restore_folder).toBe('inbox')
    const second = await callRestore('arch2')
    expect(second.status).toBe(409)
    expect(await second.json()).toMatchObject({ code: 'archive_restore_in_progress' })

    release()
    expect((await first).status).toBe(200)
    expect(mocks.appendMessageToFolder).toHaveBeenCalledTimes(1)
  })

  it('releases the claim on failure and honours the destination folder', async () => {
    seedArchive('arch3')
    mocks.appendMessageToFolder.mockRejectedValueOnce(new Error('IMAP unavailable'))

    const failed = await callRestore('arch3', JSON.stringify({ folder: 'c:Archive' }))
    expect(failed.status).toBe(502)
    expect(await failed.json()).toMatchObject({ code: 'archive_restore_failed' })
    expect(archiveRow('arch3').status).toBe('stored')

    const retried = await callRestore('arch3', JSON.stringify({ folder: 'c:Archive' }))
    expect(retried.status).toBe(200)
    expect(mocks.appendMessageToFolder).toHaveBeenLastCalledWith(
      env,
      expect.objectContaining({ id: 'acc' }),
      'c:Archive',
      expect.any(Uint8Array),
    )
    expect(archiveRow('arch3').status).toBe('restored')
  })

  it('rejects an invalid destination folder', async () => {
    seedArchive('arch4')
    const response = await callRestore('arch4', JSON.stringify({ folder: '../trash' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'archive_restore_invalid_folder' })
    expect(mocks.appendMessageToFolder).not.toHaveBeenCalled()
  })
})

describe('restored copies are protected from automatic cleanup', () => {
  it('deleteArchivedMessage skips rows restored from the archive', async () => {
    database
      .prepare(
        `INSERT INTO imap_messages
          (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, archived, archive_key, archive_driver, restored_from_archive, created_at, updated_at)
         VALUES (?, 'acc', 'inbox', 42, 7, 'k', 'sender@example.com', '[]', 'Restored', ?, 1, 'archive/k.eml', 'r2', 1, ?, ?)`,
      )
      .bind(
        imapMessageId('acc', 'inbox', 42, 7),
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      )
      .executeSync()
    database
      .prepare("UPDATE accounts SET delete_after_archive = 1, archive_imap_bodies = 1 WHERE id = 'acc'")
      .executeSync()
    const account = (await getAccountRow(env, 'acc'))!
    const row = database
      .prepare("SELECT * FROM imap_messages WHERE account_id = 'acc'")
      .executeSync<Parameters<typeof deleteArchivedMessage>[2]>().results[0]
    expect(await deleteArchivedMessage(env, account, row)).toBe('skipped')
  })
})

describe('archive access and errors', () => {
  it('opens and downloads by archive entry id even without a mirror row', async () => {
    seedArchive('arch5')
    const loaded = await loadRaw(env, archiveMessageId('arch5'), false)
    expect(loaded?.source).toBe('archive')
    expect(loaded?.bytes).toEqual(originalMime)
    expect(loaded?.folder).toBe('inbox')
  })

  it('reports a missing archive schema instead of returning an empty archive', async () => {
    database.exec('DROP TABLE archived_messages')
    const context = {
      request: new Request('https://mail.example/api/archive?accountId=all'),
      env,
      params: {},
      waitUntil: () => undefined,
      next: async () => new Response(null),
    }
    const response = await (listArchive as unknown as (ctx: typeof context) => Promise<Response>)(
      context,
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'schema_outdated' })
  })
})


describe('archive restore recovery', () => {
  it('records an unknown APPEND outcome and retries only after the stale timeout', async () => {
    seedArchive('arch-unknown')
    mocks.appendMessageToFolder.mockRejectedValueOnce(
      Object.assign(new Error('connection lost'), { appendOutcomeUnknown: true }),
    )

    const first = await callRestore('arch-unknown')
    expect(first.status).toBe(502)
    expect(await first.json()).toMatchObject({ code: 'archive_restore_unknown' })
    expect(archiveRow('arch-unknown').status).toBe('restore_unknown')

    const immediate = await callRestore('arch-unknown')
    expect(immediate.status).toBe(409)
    expect(await immediate.json()).toMatchObject({ code: 'archive_restore_unknown' })

    database
      .prepare(
        "UPDATE archived_messages SET restore_started_at = '2020-01-01T00:00:00.000Z' WHERE id = 'arch-unknown'",
      )
      .executeSync()
    const retried = await callRestore('arch-unknown')
    expect(retried.status).toBe(200)
    expect(archiveRow('arch-unknown').status).toBe('restored')
  })

  it('promotes an in-flight or unknown restore when a sync finds the copy', async () => {
    seedArchive('arch-sync')
    mocks.appendMessageToFolder.mockRejectedValueOnce(
      Object.assign(new Error('timeout'), { appendOutcomeUnknown: true }),
    )
    await callRestore('arch-sync')
    expect(archiveRow('arch-sync').status).toBe('restore_unknown')

    const token = archiveRow('arch-sync').restore_token!
    // A copy in another folder (or without this token) must not confirm it.
    expect(await findRestoredMessageIds(env, 'acc', 'trash', [token])).toEqual(new Set())
    expect(archiveRow('arch-sync').status).toBe('restore_unknown')

    const restored = await findRestoredMessageIds(env, 'acc', 'inbox', [token])

    expect(restored).toEqual(new Set([token]))
    expect(archiveRow('arch-sync').status).toBe('restored')
    expect(archiveRow('arch-sync').restored_at).not.toBeNull()
    // Once confirmed, the token is recognised even after the user moves the
    // restored copy to another folder of the same account.
    expect(await findRestoredMessageIds(env, 'acc', 'c:Archive', [token])).toEqual(new Set([token]))
  })

  it('verifies the provider before repeating an expired unknown APPEND', async () => {
    seedArchive('arch-found')
    database
      .prepare(
        `UPDATE archived_messages
            SET status = 'restore_unknown',
                restore_started_at = '2020-01-01T00:00:00.000Z',
                restored_rfc_message_id = 'original@example.com',
                restore_token = 'attempt-token',
                restore_folder = 'inbox'
          WHERE id = 'arch-found'`,
      )
      .executeSync()
    mocks.findRestoredCopyInFolder.mockResolvedValueOnce(true)

    const response = await callRestore('arch-found')

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, alreadyRestored: true, recovered: true })
    expect(mocks.findRestoredCopyInFolder).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ id: 'acc' }),
      'inbox',
      { token: 'attempt-token', messageId: 'original@example.com' },
    )
    expect(mocks.appendMessageToFolder).not.toHaveBeenCalled()
    expect(archiveRow('arch-found').status).toBe('restored')
  })

  it('refuses to touch IMAP when migration 041 is not applied', async () => {
    seedArchive('arch-schema')
    database.prepare('ALTER TABLE imap_messages DROP COLUMN restored_from_archive').executeSync()

    const response = await callRestore('arch-schema')
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'schema_outdated' })
    expect(mocks.appendMessageToFolder).not.toHaveBeenCalled()
  })
})
