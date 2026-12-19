import type { Folder, MessageSummary } from '../../../shared/types'
import { isFolderKey } from '../../../shared/folders'
import { idExclusion } from '../../_lib/db'
import {
  getAccountRow,
  listAccountRows,
  relayMessageSummary,
  type AccountRow,
  type MessageRow,
} from '../../_lib/db'
import { toContact, type ContactRow } from '../../_lib/contacts'
import type { Env } from '../../_lib/env'
import { fail, json } from '../../_lib/http'
import { relayDraftMirrorIds, relaySentMirrorIds } from '../../_lib/mail/relay-target'
import { isSchemaError } from '../../_lib/schema'
import { imapMessageSummary, type ImapMessageRow } from '../../_lib/sync'
import {
  clampPageSize,
  decodePageCursor,
  encodePageCursor,
  type PageCursor,
} from '../../../shared/paging'

const MAX_CONTACTS = 20

function likeNeedle(query: string): string {
  return `%${query.toLowerCase().replace(/[%_]/g, ' ')}%`
}

function parseFolder(value: string | null): Folder | null {
  return isFolderKey(value) ? value : null
}

async function searchLabels(env: Env, messages: MessageSummary[]): Promise<void> {
  if (messages.length === 0) {
    return
  }
  try {
    const ids = [...new Set(messages.map((message) => message.id))]
    const assignments = new Map<string, string[]>()
    for (let index = 0; index < ids.length; index += 50) {
      const chunk = ids.slice(index, index + 50)
      const placeholders = chunk.map(() => '?').join(', ')
      const result = await env.DB.prepare(
        `SELECT message_id, label_id FROM message_labels WHERE message_id IN (${placeholders})`,
      )
        .bind(...chunk)
        .all<{ message_id: string; label_id: string }>()
      for (const row of result.results) {
        const current = assignments.get(row.message_id) ?? []
        current.push(row.label_id)
        assignments.set(row.message_id, current)
      }
    }
    for (const message of messages) {
      message.labelIds = assignments.get(message.id) ?? []
    }
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
}

interface GroupedHit {
  summary: MessageSummary
  date: string
  /** `${accountId}|${threadKey}`: the keyset used by the grouped queries. */
  key: string
  count: number
  unreadCount: number
}

interface GroupedRow {
  tkey: string
  thread_count: number
  thread_unread: number
  thread_last_at: string
}

/**
 * Matching messages collapse into conversations *inside SQL*, before LIMIT.
 *
 * Grouping the JS result of a `LIMIT` query dropped whole conversations when
 * one thread had more matching messages than the page size: three hits of the
 * same thread filled the page, the next thread fell off, and the cursor was
 * null. The window functions aggregate the whole match set, keep the newest
 * matching message of each conversation as its row, and paginate on the
 * conversation's last date plus an account-scoped key.
 */
function groupedImapSql(input: {
  withSearchText: boolean
  folder: Folder | null
  before: PageCursor | null
  exclusion: string
}): string {
  const matchFields = input.withSearchText
    ? "lower(m.subject) LIKE ? OR lower(m.snippet) LIKE ? OR lower(m.search_text) LIKE ? OR lower(m.from_email) LIKE ? OR lower(ifnull(m.from_name, '')) LIKE ? OR lower(m.to_json) LIKE ? OR lower(m.cc_json) LIKE ?"
    : "lower(m.subject) LIKE ? OR lower(m.snippet) LIKE ? OR lower(m.from_email) LIKE ? OR lower(ifnull(m.from_name, '')) LIKE ? OR lower(m.to_json) LIKE ? OR lower(m.cc_json) LIKE ?"
  const key = 'COALESCE(m.thread_key, m.id)'
  return `WITH matched AS (
    SELECT m.*,
      ${key} AS tkey,
      ROW_NUMBER() OVER (PARTITION BY m.account_id, ${key} ORDER BY m.sent_at DESC, m.id DESC) AS rn,
      COUNT(*) OVER (PARTITION BY m.account_id, ${key}) AS thread_count,
      COALESCE(SUM(CASE WHEN m.unread = 1 THEN 1 ELSE 0 END) OVER (PARTITION BY m.account_id, ${key}), 0) AS thread_unread,
      MAX(m.sent_at) OVER (PARTITION BY m.account_id, ${key}) AS thread_last_at
    FROM imap_messages m
    WHERE (${matchFields}) AND m.account_id IN (SELECT value FROM json_each(?))${
      input.folder ? ' AND m.folder = ?' : ''
    }${input.exclusion}
  )
  SELECT * FROM matched WHERE rn = 1${
    input.before
      ? " AND (thread_last_at < ? OR (thread_last_at = ? AND (account_id || '|' || tkey) < ?))"
      : ''
  }
  ORDER BY thread_last_at DESC, (account_id || '|' || tkey) DESC LIMIT ?`
}

function groupedRelaySql(input: {
  folder: Folder | null
  before: PageCursor | null
}): string {
  const key = "COALESCE(m.thread_key, 'r_' || m.id)"
  return `WITH matched AS (
    SELECT m.*,
      ${key} AS tkey,
      ROW_NUMBER() OVER (PARTITION BY m.account_id, ${key} ORDER BY m.sent_at DESC, m.id DESC) AS rn,
      COUNT(*) OVER (PARTITION BY m.account_id, ${key}) AS thread_count,
      0 AS thread_unread,
      MAX(m.sent_at) OVER (PARTITION BY m.account_id, ${key}) AS thread_last_at
    FROM messages m
    WHERE (lower(m.subject) LIKE ? OR lower(m.snippet) LIKE ? OR lower(m.body_text) LIKE ? OR lower(m.from_email) LIKE ? OR lower(ifnull(m.from_name, '')) LIKE ? OR lower(m.to_json) LIKE ? OR lower(m.cc_json) LIKE ?)
      AND m.account_id IN (SELECT value FROM json_each(?))${
        input.folder ? ' AND m.folder = ?' : ''
      }
  )
  SELECT * FROM matched WHERE rn = 1${
    input.before
      ? " AND (thread_last_at < ? OR (thread_last_at = ? AND (account_id || '|' || tkey) < ?))"
      : ''
  }
  ORDER BY thread_last_at DESC, (account_id || '|' || tkey) DESC LIMIT ?`
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url)
  const query = (url.searchParams.get('q') ?? '').trim()
  const before = decodePageCursor(url.searchParams.get('before'))
  const limit = clampPageSize(Number(url.searchParams.get('limit') ?? ''))
  if (!query) {
    return json({ messages: [], contacts: [], errors: [], nextCursor: null })
  }
  if (query.length > 200) {
    return fail('Search query is too long', 400, undefined, 'invalid_request')
  }

  const accountId = url.searchParams.get('accountId') ?? 'all'
  const folder = parseFolder(url.searchParams.get('folder'))
  const includeContacts = url.searchParams.get('contacts') !== '0' && !before

  let accounts: AccountRow[]
  if (accountId === 'all') {
    accounts = await listAccountRows(context.env)
  } else {
    const row = await getAccountRow(context.env, accountId)
    if (!row) {
      return fail('Account not found', 404, undefined, 'account_not_found')
    }
    accounts = [row]
  }
  const byId = new Map(accounts.map((account) => [account.id, account]))
  const accountIds = accounts.map((account) => account.id)
  const accountIdsJson = JSON.stringify(accountIds)
  const needle = likeNeedle(query)
  const hits = new Map<string, GroupedHit>()
  // A relay copy also exists as a mirrored message of the mailbox that stores it;
  // list it once, under the relay account that owns it.
  const includeDraftCopies = folder === null || folder === 'draft'
  const includeSentCopies = folder === null || folder === 'sent'
  const hiddenMirrorIds = [
    ...(includeSentCopies ? await relaySentMirrorIds(context.env) : []),
    ...(includeDraftCopies ? await relayDraftMirrorIds(context.env) : []),
  ]
  const exclusion = idExclusion('m.id', hiddenMirrorIds)
  const fetchLimit = limit + 1

  const addHit = (account: AccountRow, row: GroupedRow & { id?: string; thread_key?: string | null }, summary: MessageSummary): void => {
    const tkey = String(row.tkey ?? row.thread_key ?? summary.id)
    const key = `${account.id}|${tkey}`
    summary.threadKey = tkey
    const count = Number(row.thread_count ?? 1)
    const unreadCount = Number(row.thread_unread ?? 0)
    summary.threadCount = count
    summary.threadUnread = unreadCount
    const date = row.thread_last_at ?? summary.date
    const existing = hits.get(key)
    if (!existing) {
      hits.set(key, { summary, date, key, count, unreadCount })
      return
    }
    existing.count += count
    existing.unreadCount += unreadCount
    existing.summary.threadCount = existing.count
    existing.summary.threadUnread = existing.unreadCount
    if ((Date.parse(date) || 0) > (Date.parse(existing.date) || 0)) {
      existing.summary = summary
      existing.date = date
    }
  }

  if (accountIds.length > 0) {
    const imapCursorParams = before ? [before.date, before.date, before.id] : []
    const runImap = async (withSearchText: boolean): Promise<void> => {
      const fields = withSearchText ? 7 : 6
      const params: (string | number)[] = [
        ...Array<string>(fields).fill(needle),
        accountIdsJson,
        ...(folder ? [folder] : []),
        ...exclusion.params,
        ...imapCursorParams,
        fetchLimit,
      ]
      const rows = await context.env.DB.prepare(
        groupedImapSql({
          withSearchText,
          folder,
          before,
          exclusion: exclusion.clause,
        }),
      )
        .bind(...params)
        .all<ImapMessageRow & GroupedRow>()
      for (const row of rows.results) {
        const account = byId.get(row.account_id)
        if (account) {
          addHit(account, row, imapMessageSummary(row, account))
        }
      }
    }
    try {
      await runImap(true)
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
      // Databases created before migration 019 have no search_text column.
      await runImap(false)
    }

    const relayParams: (string | number)[] = [
      ...Array<string>(7).fill(needle),
      accountIdsJson,
      ...(folder ? [folder] : []),
      ...imapCursorParams,
      fetchLimit,
    ]
    try {
      const rows = await context.env.DB.prepare(
        groupedRelaySql({ folder, before }),
      )
        .bind(...relayParams)
        .all<MessageRow & GroupedRow>()
      for (const row of rows.results) {
        const account = byId.get(row.account_id)
        if (account) {
          addHit(account, row, relayMessageSummary(row, account))
        }
      }
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
    }
  }

  const ordered = [...hits.values()].sort((left, right) => {
    const delta = (Date.parse(right.date) || 0) - (Date.parse(left.date) || 0)
    if (delta !== 0) {
      return delta
    }
    return left.key === right.key ? 0 : left.key < right.key ? 1 : -1
  })
  const pageHits = ordered.slice(0, limit)
  const page = pageHits.map((hit) => hit.summary)
  const last = pageHits[pageHits.length - 1]
  const nextCursor =
    ordered.length > limit && last
      ? encodePageCursor({ date: last.date, id: last.key })
      : null
  await searchLabels(context.env, page)

  let contacts: ReturnType<typeof toContact>[] = []
  if (includeContacts) {
    try {
      const rows = await context.env.DB.prepare(
        'SELECT * FROM contacts WHERE lower(name) LIKE ? OR lower(email) LIKE ? ORDER BY name COLLATE NOCASE ASC LIMIT ?',
      )
        .bind(needle, needle, MAX_CONTACTS)
        .all<ContactRow>()
      contacts = rows.results.map(toContact)
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
    }
  }

  return json({ messages: page, contacts, errors: [], nextCursor })
}
