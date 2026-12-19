import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { parseImapPointer } from '../shared/relay-copy'

const mocks = vi.hoisted(() => ({
  saveDraft: vi.fn(),
  deleteMessageAt: vi.fn(),
}))

vi.mock('../functions/_lib/mail/imap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../functions/_lib/mail/imap')>()
  return {
    ...actual,
    saveDraft: mocks.saveDraft,
    deleteMessageAt: mocks.deleteMessageAt,
  }
})

import { onRequestPost as saveDraftEndpoint } from '../functions/api/drafts/index'

let database: SqliteDatabase
let env: Env
const now = new Date().toISOString()

beforeEach(() => {
  mocks.saveDraft.mockReset()
  mocks.deleteMessageAt.mockReset()
  mocks.deleteMessageAt.mockResolvedValue(undefined)
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
  const insert = database.prepare(
    'INSERT INTO accounts (id, email, display_name, kind, secret_enc, storage_driver, sent_copy_account_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  insert
    .bind('imap1', 'copy@example.com', 'Copy', 'imap', 'x', 'provider', null, now)
    .executeSync()
  insert
    .bind('relay', 'alias@example.com', 'Alias', 'relay', null, 'imap', 'imap1', now)
    .executeSync()
})

afterEach(() => {
  database.close()
})

function callSave(body: unknown): Promise<Response> {
  const context = {
    request: new Request('https://mail.example/api/drafts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
    params: {},
    waitUntil: () => undefined,
    next: async () => new Response(null),
  }
  return (saveDraftEndpoint as unknown as (ctx: typeof context) => Promise<Response>)(context)
}

describe('relay draft updates', () => {
  it('updates message_id together with the new IMAP copy', async () => {
    mocks.saveDraft
      .mockResolvedValueOnce({ folder: 'Drafts', uid: 1, uidValidity: 77 })
      .mockResolvedValueOnce({ folder: 'Drafts', uid: 2, uidValidity: 77 })

    const created = await callSave({ accountId: 'relay', subject: 'first', text: 'one' })
    expect(created.status).toBe(200)
    const createdBody = (await created.json()) as { draftId: string }
    const rowBefore = database
      .prepare('SELECT id, message_id, storage_key FROM messages WHERE id = ?')
      .bind(createdBody.draftId.replace(/^r_/, ''))
      .executeSync<{ id: string; message_id: string; storage_key: string }>().results[0]
    expect(rowBefore.message_id).toMatch(/^<draft-/)

    const updated = await callSave({
      accountId: 'relay',
      draftId: createdBody.draftId,
      subject: 'second',
      text: 'two',
    })
    expect(updated.status).toBe(200)
    const rowAfter = database
      .prepare('SELECT id, message_id, storage_key FROM messages WHERE id = ?')
      .bind(rowBefore.id)
      .executeSync<{ id: string; message_id: string; storage_key: string }>().results[0]

    expect(rowAfter.message_id).not.toBe(rowBefore.message_id)
    expect(rowAfter.message_id).toMatch(/^<draft-/)
    const pointer = parseImapPointer(rowAfter.storage_key)
    expect(pointer).toMatchObject({ accountId: 'imap1', folder: 'Drafts', uid: 2, uidValidity: 77 })
    expect(mocks.deleteMessageAt).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ id: 'imap1' }),
      'Drafts',
      1,
      77,
    )
  })
})
