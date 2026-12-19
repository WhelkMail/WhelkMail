import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { imapMessageId } from '../functions/_lib/mail/ids'
import { resolveMirrorUidValidities, validityKey } from '../functions/_lib/mail/validity'
import { pointerMirrorId, resolvePointerValidity } from '../functions/_lib/mail/relay-target'
import { UidValidityUnverifiedError } from '../functions/_lib/mail/errors'
import { responseForError } from '../functions/_lib/http'
import { validPrefetchCandidates } from '../functions/_lib/mail/prefetch'

let database: SqliteDatabase
let env: Env
const now = new Date().toISOString()

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
})

afterEach(() => {
  database.close()
})

function insertMirror(folder: string, uid: number, validity: number | null, id?: string): string {
  const legacy = imapMessageId('acc', folder, uid)
  const rowId = id ?? (validity ? imapMessageId('acc', folder, uid, validity) : legacy)
  database
    .prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, created_at, updated_at)
       VALUES (?, 'acc', ?, ?, ?, ?, 'sender@example.com', '[]', 'Hi', ?, ?, ?)`,
    )
    .bind(rowId, folder, uid, validity, `key-${uid}`, now, now, now)
    .executeSync()
  return rowId
}

describe('legacy UIDVALIDITY resolution', () => {
  it('resolves a legacy id validity from its mirror row in grouped queries', async () => {
    insertMirror('inbox', 5, 77, imapMessageId('acc', 'inbox', 5))
    insertMirror('dst', 8, 88)

    const resolved = await resolveMirrorUidValidities(env, [
      { accountId: 'acc', folder: 'inbox', uid: 5 },
      { accountId: 'acc', folder: 'sent', uid: 8 },
      { accountId: 'acc', folder: 'draft', uid: 99 },
    ])

    expect(resolved.get(validityKey('acc', 'inbox', 5))).toBe(77)
    expect(resolved.has(validityKey('acc', 'sent', 8))).toBe(false)
    expect(resolved.has(validityKey('acc', 'draft', 99))).toBe(false)
  })

  it('does not attach a stale legacy reference to a new folder generation', async () => {
    // The old legacy row (validity 77) is gone after a folder reset; only the
    // new four-part row for the same UID and a new UIDVALIDITY remains.
    insertMirror('inbox', 5, 99)

    const resolved = await resolveMirrorUidValidities(env, [
      { accountId: 'acc', folder: 'inbox', uid: 5 },
    ])
    expect(resolved.has(validityKey('acc', 'inbox', 5))).toBe(false)
  })

  it('resolves a legacy pointer only while its exact legacy mirror row exists', async () => {
    const mirrorId = insertMirror('sent', 9, 44, imapMessageId('acc', 'sent', 9))
    const legacyPointer = { accountId: 'acc', folder: 'Sent Mail', uid: 9 }

    await expect(resolvePointerValidity(env, legacyPointer, 'sent')).resolves.toBe(44)
    expect(await pointerMirrorId(env, legacyPointer, 'sent')).toBe(mirrorId)

    const missing = { accountId: 'acc', folder: 'Sent Mail', uid: 10 }
    await expect(resolvePointerValidity(env, missing, 'sent')).rejects.toBeInstanceOf(
      UidValidityUnverifiedError,
    )
    expect(await pointerMirrorId(env, missing, 'sent')).toBeNull()

    // A migrated (four-part) row with the same UID must not satisfy a pointer
    // that has no UIDVALIDITY of its own.
    insertMirror('sent', 11, 88)
    const migrated = { accountId: 'acc', folder: 'Sent Mail', uid: 11 }
    await expect(resolvePointerValidity(env, migrated, 'sent')).rejects.toBeInstanceOf(
      UidValidityUnverifiedError,
    )
    expect(await pointerMirrorId(env, migrated, 'sent')).toBeNull()
  })

  it('filters prefetch candidates to the currently selected folder generation', () => {
    const candidates = [
      { id: 'a', uidValidity: 7 },
      { id: 'b', uidValidity: 9 },
      { id: 'c', uidValidity: 7 },
    ]
    expect(validPrefetchCandidates(candidates, 9)).toEqual([{ id: 'b', uidValidity: 9 }])
    expect(validPrefetchCandidates(candidates, null)).toEqual([])
  })

  it('maps unverified identity and unidentified append errors to clear responses', async () => {
    const unverified = responseForError(new UidValidityUnverifiedError('INBOX'))
    expect(unverified?.status).toBe(409)
    expect(await unverified?.json()).toMatchObject({ code: 'uidvalidity_unverified' })

    const append = responseForError(
      Object.assign(new Error('APPEND succeeded, but the UID could not be found'), {
        code: 'append_uid_unknown',
      }),
    )
    expect(append?.status).toBe(502)
    expect(await append?.json()).toMatchObject({ code: 'append_uid_unknown' })
  })
})
