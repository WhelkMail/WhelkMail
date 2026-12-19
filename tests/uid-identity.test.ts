import { describe, expect, it } from 'vitest'
import { encodeImapPointer, parseImapPointer } from '../shared/relay-copy'
import { imapMessageId, imapMessageIdPrefix, parseImapMessageId } from '../functions/_lib/mail/ids'
import {
  UidValidityChangedError,
  ensureMessageId,
  resolveAppendedUid,
  selectVerified,
} from '../functions/_lib/mail/imap'
import { AppendIdentificationError, UidValidityUnverifiedError } from '../functions/_lib/mail/errors'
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

function fakeConnection(
  details: { uidValidity: number | null; uidNext: number | null; exists: number | null },
  extra: Partial<
    Record<'searchHeader' | 'searchUids', (value: string) => number[]>
  > & { headers?: Record<number, string> } = {},
) {
  return {
    selectWithDetails: async () => details,
    searchHeader: async (_field: string, value: string) => extra.searchHeader?.(value) ?? [],
    searchUids: async (range: string) => extra.searchUids?.(range) ?? [],
    fetchHeaders: async (uids: number[]) =>
      uids.map((uid) => ({
        uid,
        flags: [],
        size: 0,
        header: extra.headers?.[uid] ?? '',
        hasAttachments: false,
      })),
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

  it('refuses legacy references that have no UIDVALIDITY to verify against', async () => {
    await expect(
      selectVerified(fakeConnection({ uidValidity: 42, uidNext: 10, exists: 3 }), 'INBOX', null),
    ).rejects.toBeInstanceOf(UidValidityUnverifiedError)
    await expect(
      selectVerified(fakeConnection({ uidValidity: 42, uidNext: 10, exists: 3 }), 'INBOX'),
    ).rejects.toBeInstanceOf(UidValidityUnverifiedError)
  })
})

describe('safe APPENDUID fallback', () => {
  it('injects a unique Message-ID when the appended MIME has none', () => {
    const original = new TextEncoder().encode('Subject: No id\r\n\r\nbody')
    const prepared = ensureMessageId(original)
    expect(prepared.messageId).toContain('@whelkmail.local')
    const text = new TextDecoder().decode(prepared.bytes)
    expect(text.startsWith('Message-ID: <')).toBe(true)
    expect(text.endsWith('Subject: No id\r\n\r\nbody')).toBe(true)
    const withId = new TextEncoder().encode('Message-ID: <keep@example.com>\r\nSubject: x\r\n\r\ny')
    expect(ensureMessageId(withId).messageId).toBe('keep@example.com')
    expect(ensureMessageId(withId).bytes).toBe(withId)
  })

  it('requires a unique Message-ID match above UIDNEXT when the server has no APPENDUID', async () => {
    const connection = fakeConnection(
      { uidValidity: 9, uidNext: 22, exists: 10 },
      {
        searchHeader: (value) =>
          value === 'unique-1@example.com' ? [18, 21] : [],
        headers: {
          21: 'Message-ID: <unique-1@example.com>\r\nSubject: Test\r\n\r\n',
        },
      },
    )
    await expect(
      resolveAppendedUid(connection, 'Drafts', 'unique-1@example.com', {
        uidValidity: 9,
        uidNext: 21,
      }),
    ).resolves.toEqual({ uid: 21, uidValidity: 9 })
  })

  it('refuses multiple matches or no match and never falls back to a guessed new UID', async () => {
    const messageId = 'unique-1@example.com'
    const multiple = fakeConnection(
      { uidValidity: 9, uidNext: 23, exists: 10 },
      {
        searchHeader: () => [21, 22],
        searchUids: () => [21],
        headers: {
          21: `Message-ID: <${messageId}>\r\n\r\n`,
          22: `Message-ID: <${messageId}>\r\n\r\n`,
        },
      },
    )
    await expect(
      resolveAppendedUid(multiple, 'Drafts', messageId, { uidValidity: 9, uidNext: 21 }),
    ).rejects.toBeInstanceOf(AppendIdentificationError)

    // Even a single new UID in the UID range is not accepted when the
    // Message-ID search finds nothing.
    const none = fakeConnection(
      { uidValidity: 9, uidNext: 22, exists: 10 },
      { searchHeader: () => [], searchUids: () => [21] },
    )
    await expect(
      resolveAppendedUid(none, 'Drafts', messageId, { uidValidity: 9, uidNext: 21 }),
    ).rejects.toThrow(/Message-ID/)
  })

  it('requires the exact Message-ID and rejects a substring-only candidate', async () => {
    const connection = fakeConnection(
      { uidValidity: 9, uidNext: 22, exists: 10 },
      {
        searchHeader: () => [21],
        headers: {
          21: 'Message-ID: <prefix-unique-1@example.com>\r\n\r\n',
        },
      },
    )
    await expect(
      resolveAppendedUid(connection, 'Drafts', 'unique-1@example.com', {
        uidValidity: 9,
        uidNext: 21,
      }),
    ).rejects.toThrow(/exact Message-ID/)
  })

  it('rejects when UIDVALIDITY changed after the APPEND', async () => {
    const changed = fakeConnection(
      { uidValidity: 10, uidNext: 22, exists: 10 },
      { searchHeader: () => [21] },
    )
    await expect(
      resolveAppendedUid(changed, 'Drafts', 'unique-1@example.com', {
        uidValidity: 9,
        uidNext: 21,
      }),
    ).rejects.toBeInstanceOf(UidValidityChangedError)
  })
})
