import { describe, expect, it } from 'vitest'
import { encodeImapPointer, parseImapPointer } from '../shared/relay-copy'
import { imapMessageId, imapMessageIdPrefix, parseImapMessageId } from '../functions/_lib/mail/ids'
import {
  UidValidityChangedError,
  resolveAppendedUid,
  selectVerified,
} from '../functions/_lib/mail/imap'
import type { ImapConnection } from '../functions/_lib/imap/client'

describe('UIDVALIDITY in message identity', () => {
  it('round-trips a four-part id and keeps legacy ids readable', () => {
    const id = imapMessageId('acc', 'inbox', 42, 1700)
    expect(id.endsWith('.42.1700')).toBe(true)
    expect(parseImapMessageId(id)).toEqual({
      accountId: 'acc',
      folder: 'inbox',
      uid: 42,
      uidValidity: 1700,
    })
    const legacy = parseImapMessageId('i_acc.YzphcmNoaXZl.7')
    expect(legacy).toEqual({ accountId: 'acc', folder: 'c:archive', uid: 7 })
    expect(parseImapMessageId(imapMessageIdPrefix('acc', 'inbox') + '42.bad')).toBeNull()
  })

  it('round-trips UIDVALIDITY in relay copy pointers', () => {
    const pointer = { accountId: 'acc', folder: 'Sent Mail', uid: 9, uidValidity: 77 }
    const encoded = encodeImapPointer(pointer)
    expect(encoded).toBe('imap:acc:Sent%20Mail:9:77')
    expect(parseImapPointer(encoded)).toEqual(pointer)
    expect(parseImapPointer('imap:acc:Sent%20Mail:9')).toEqual({
      accountId: 'acc',
      folder: 'Sent Mail',
      uid: 9,
    })
    expect(parseImapPointer('imap:acc:Sent:9:0')).toBeNull()
  })
})

function fakeConnection(details: { uidValidity: number | null; uidNext: number | null; exists: number | null }, extra: Partial<Record<'searchHeader' | 'searchUids', (value: string) => number[]>> = {}) {
  return {
    selectWithDetails: async () => details,
    searchHeader: async (_field: string, value: string) => extra.searchHeader?.(value) ?? [],
    searchUids: async (range: string) => extra.searchUids?.(range) ?? [],
  } as unknown as ImapConnection
}

describe('UIDVALIDITY verification', () => {
  it('accepts a matching UIDVALIDITY and rejects a changed one', async () => {
    await expect(
      selectVerified(fakeConnection({ uidValidity: 42, uidNext: 10, exists: 3 }), 'INBOX', 42),
    ).resolves.toMatchObject({ uidValidity: 42 })
    await expect(
      selectVerified(fakeConnection({ uidValidity: 43, uidNext: 10, exists: 3 }), 'INBOX', 42),
    ).rejects.toBeInstanceOf(UidValidityChangedError)
  })
})

describe('safe APPENDUID fallback', () => {
  const message = new TextEncoder().encode(
    'Message-ID: <unique-1@example.com>\r\nSubject: Hi\r\n\r\nbody',
  )

  it('uses the Message-ID search when the server has no APPENDUID', async () => {
    const connection = fakeConnection(
      { uidValidity: 9, uidNext: 22, exists: 10 },
      { searchHeader: (value) => (value === 'unique-1@example.com' ? [21] : []) },
    )
    await expect(
      resolveAppendedUid(connection, 'Drafts', message, { uidValidity: 9, uidNext: 21 }),
    ).resolves.toEqual({ uid: 21, uidValidity: 9 })
  })

  it('refuses an ambiguous Message-ID search instead of guessing', async () => {
    const connection = fakeConnection(
      { uidValidity: 9, uidNext: 22, exists: 10 },
      { searchHeader: () => [21, 22] },
    )
    await expect(
      resolveAppendedUid(connection, 'Drafts', message, { uidValidity: 9, uidNext: 21 }),
    ).rejects.toThrow(/identified safely/)
  })

  it('accepts a single new UID above the pre-append UIDNEXT and refuses many or none', async () => {
    const withoutMessageId = new TextEncoder().encode('Subject: No id\r\n\r\nbody')
    const single = fakeConnection(
      { uidValidity: 9, uidNext: 22, exists: 10 },
      { searchUids: () => [21] },
    )
    await expect(
      resolveAppendedUid(single, 'Drafts', withoutMessageId, { uidValidity: 9, uidNext: 21 }),
    ).resolves.toEqual({ uid: 21, uidValidity: 9 })

    const many = fakeConnection(
      { uidValidity: 9, uidNext: 23, exists: 10 },
      { searchUids: () => [21, 22] },
    )
    await expect(
      resolveAppendedUid(many, 'Drafts', withoutMessageId, { uidValidity: 9, uidNext: 21 }),
    ).rejects.toThrow(/identified safely/)

    // Never falls back to uidNext - 1 when nothing can be identified.
    const none = fakeConnection({ uidValidity: 9, uidNext: 22, exists: 10 })
    await expect(
      resolveAppendedUid(none, 'Drafts', withoutMessageId, { uidValidity: 9, uidNext: 21 }),
    ).rejects.toThrow(/identified safely/)
  })
})
