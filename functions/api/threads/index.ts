import type { Folder, MailThread, MessageSummary } from '../../../shared/types'
import { isFolderKey } from '../../../shared/folders'
import {
  getAccountRow,
  idExclusion,
  listAccountRows,
  relayMessageSummary,
  type AccountRow,
  type MessageRow,
} from '../../_lib/db'
import type { Env } from '../../_lib/env'
import { applyFilters } from '../../_lib/filters'
import { fail, json } from '../../_lib/http'
import { relayDraftMirrorIds, relaySentMirrorIds } from '../../_lib/mail/relay-target'
import { isSchemaError } from '../../_lib/schema'
import { getSyncState, imapMessageSummary, type ImapMessageRow } from '../../_lib/sync'
import { listActiveSyncLocks, needsBackgroundSync } from '../../_lib/sync-trigger'
import {
  clampPageSize,
  compareByDateDesc,
  decodePageCursor,
  encodePageCursor,
} from '../../../shared/paging'

interface GroupRow {
  key: string
  last_at: string
  total: number
  unread: number
}

function parseFolder(value: string | null): Folder {
  return isFolderKey(value) ? value : 'inbox'
}

/**
 * Page of conversations for one account and folder.
 *
 * Threads are per account and the cursor is `(last message date, thread key)`,
 * mirroring the keyset used by the flat list. Messages mirrored before threading
 * existed have no key yet and use their `stable_key`, so nothing disappears while
 * the backfill catches up.
 */
interface ThreadRows {
  latest: MessageRow | ImapMessageRow
  /** Distinct senders in order of appearance (oldest first, like Gmail). */
  participants: { name: string | null; email: string }[]
  participantCount: number
  messages: number
  unread: number
}

/** What the page is scoped to: one folder, or the messages carrying a label. */
type ThreadScope =
  | { kind: 'folder'; folder: Folder }
  | { kind: 'label'; labelId: string }

/**
 * Drafts are work in progress, not conversation history: the Drafts folder lists
 * each draft on its own, even when it carries the thread key of an existing
 * conversation. Loading them through the conversation queries below dropped them
 * (those deliberately exclude `folder = 'draft'`), so the folder always looked
 * empty.
 */
async function draftThreads(
  env: Env,
  account: AccountRow,
  limit: number,
  before: { date: string; id: string } | null,
  hiddenMirrorIds: string[],
): Promise<{ groups: GroupRow[]; threads: Map<string, ThreadRows> }> {
  const groups: GroupRow[] = []
  const threads = new Map<string, ThreadRows>()
  const exclusion = idExclusion('id', hiddenMirrorIds)
  const cursor = before ? ' AND (sent_at < ? OR (sent_at = ? AND id < ?))' : ''
  const cursorParams = before ? [before.date, before.date, before.id] : []
  // One extra row per source: the caller only returns a next cursor when it can
  // tell there is something older than the page it is about to send.
  const fetchLimit = limit + 1
  const [imapRows, relayRows] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM imap_messages
       WHERE account_id = ? AND folder = 'draft'${exclusion.clause}${cursor}
       ORDER BY sent_at DESC, id DESC LIMIT ?`,
    )
      .bind(account.id, ...exclusion.params, ...cursorParams, fetchLimit)
      .all<ImapMessageRow>(),
    env.DB.prepare(
      `SELECT * FROM messages
       WHERE account_id = ? AND folder = 'draft'${cursor}
       ORDER BY sent_at DESC, id DESC LIMIT ?`,
    )
      .bind(account.id, ...cursorParams, fetchLimit)
      .all<MessageRow>(),
  ])
  const rows = [
    ...imapRows.results.map((row) => ({
      key: row.id,
      row,
      name: row.from_name,
      email: row.from_email,
      date: row.sent_at,
    })),
    ...relayRows.results.map((row) => ({
      key: row.id,
      row,
      name: row.from_name,
      email: row.from_email,
      date: row.sent_at,
    })),
  ]
  rows.sort((left, right) =>
    compareByDateDesc(
      { date: left.date, id: left.key },
      { date: right.date, id: right.key },
    ),
  )
  for (const item of rows.slice(0, fetchLimit)) {
    addThreadRow(threads, item.key, item.row, item.name, item.email, false)
    const entry = threads.get(item.key)
    if (!entry) {
      continue
    }
    entry.messages = 1
    entry.unread = 0
    groups.push({ key: item.key, last_at: item.date, total: 1, unread: 0 })
  }
  return { groups, threads }
}

async function accountThreads(
  env: Env,
  account: AccountRow,
  scope: ThreadScope,
  limit: number,
  before: { date: string; id: string } | null,
  hiddenMirrorIds: string[] = [],
): Promise<{ groups: GroupRow[]; threads: Map<string, ThreadRows> }> {
  if (scope.kind === 'folder' && scope.folder === 'draft') {
    return draftThreads(env, account, limit, before, hiddenMirrorIds)
  }
  const groups: GroupRow[] = []
  const threads = new Map<string, ThreadRows>()

  // The scoped query only decides *which* conversations are on the page and how
  // they are ordered; counts and participants come from the whole thread below.
  // A sent copy mirrored from a relay account is hidden here as well, so the
  // conversation does not count the same message twice.
  const imapExclusion = idExclusion('m.id', hiddenMirrorIds)
  const plainImapExclusion = idExclusion('id', hiddenMirrorIds)
  const imapWhere =
    (scope.kind === 'folder'
      ? 'm.account_id = ? AND m.folder = ?'
      : 'm.account_id = ? AND m.id IN (SELECT message_id FROM message_labels WHERE label_id = ?)') +
    imapExclusion.clause
  const imapParams: string[] = [
    account.id,
    scope.kind === 'folder' ? scope.folder : scope.labelId,
  ]
  const relayWhere =
    scope.kind === 'folder'
      ? 'm.account_id = ? AND m.folder = ?'
      : "m.account_id = ? AND ('r_' || m.id) IN (SELECT message_id FROM message_labels WHERE label_id = ?)"

  const imapSql = `SELECT COALESCE(m.thread_key, m.stable_key) AS key, MAX(m.sent_at) AS last_at, COUNT(*) AS total, COALESCE(SUM(m.unread), 0) AS unread
       FROM imap_messages m WHERE ${imapWhere}
       GROUP BY key${before ? ' HAVING last_at < ? OR (last_at = ? AND key < ?)' : ''}
       ORDER BY last_at DESC, key DESC LIMIT ?`
  const relaySql = `SELECT COALESCE(m.thread_key, 'r:' || m.id) AS key, MAX(m.sent_at) AS last_at, COUNT(*) AS total, 0 AS unread
       FROM messages m WHERE ${relayWhere}
       GROUP BY key${before ? ' HAVING last_at < ? OR (last_at = ? AND key < ?)' : ''}
       ORDER BY last_at DESC, key DESC LIMIT ?`
  // The two scopes (mirrored mail, relay rows) are independent: one round trip
  // instead of two, which matters on a cold Worker with a remote D1.
  // One extra conversation per source: the caller only returns a next cursor
  // when it can tell there is something older than the page it is about to send.
  // Fetching exactly `limit` made a mailbox of 50+ conversations end at 50 with
  // `nextCursor: null`.
  const fetchLimit = limit + 1
  const [imapRows, relayRows] = await Promise.all([
    env.DB.prepare(imapSql)
      .bind(
        ...imapParams,
        ...imapExclusion.params,
        ...(before ? [before.date, before.date, before.id] : []),
        fetchLimit,
      )
      .all<GroupRow>(),
    env.DB.prepare(relaySql)
      .bind(...imapParams, ...(before ? [before.date, before.date, before.id] : []), fetchLimit)
      .all<GroupRow>(),
  ])
  groups.push(...imapRows.results, ...relayRows.results)

  // Every conversation on the page is loaded: the cap is per thread (how much of
  // its history is used for participants), never global, so a busy conversation
  // cannot push another one out of the page.
  const keys = [...new Set(groups.map((group) => group.key))]
  if (keys.length === 0) {
    return { groups: [], threads }
  }
  // json_each keeps this to one bound parameter: two sources can contribute up
  // to 2 * (limit + 1) keys, which would blow D1's 100 parameter limit if bound
  // individually.
  const keysJson = JSON.stringify(keys)
  const PER_THREAD = 40
  const imapKey = 'COALESCE(thread_key, stable_key)'
  const relayKey = "COALESCE(thread_key, 'r:' || id)"

  const [imapMessages, relayMessages, imapCounts, relayCounts] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY ${imapKey} ORDER BY sent_at DESC) AS rn
         FROM imap_messages
         WHERE account_id = ? AND folder <> 'draft' AND ${imapKey} IN (SELECT value FROM json_each(?))${plainImapExclusion.clause}
       ) WHERE rn <= ? ORDER BY sent_at ASC`,
    )
      .bind(account.id, keysJson, ...plainImapExclusion.params, PER_THREAD)
      .all<ImapMessageRow & { rn: number }>(),
    env.DB.prepare(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY ${relayKey} ORDER BY sent_at DESC) AS rn
         FROM messages
         WHERE account_id = ? AND folder <> 'draft' AND ${relayKey} IN (SELECT value FROM json_each(?))
       ) WHERE rn <= ? ORDER BY sent_at ASC`,
    )
      .bind(account.id, keysJson, PER_THREAD)
      .all<MessageRow & { rn: number }>(),
    env.DB.prepare(
      `SELECT ${imapKey} AS key, COUNT(*) AS total, COALESCE(SUM(unread), 0) AS unread
       FROM imap_messages
       WHERE account_id = ? AND folder <> 'draft' AND ${imapKey} IN (SELECT value FROM json_each(?))${plainImapExclusion.clause}
       GROUP BY key`,
    )
      .bind(account.id, keysJson, ...plainImapExclusion.params)
      .all<{ key: string; total: number; unread: number }>(),
    env.DB.prepare(
      `SELECT ${relayKey} AS key, COUNT(*) AS total, 0 AS unread
       FROM messages
       WHERE account_id = ? AND folder <> 'draft' AND ${relayKey} IN (SELECT value FROM json_each(?))
       GROUP BY key`,
    )
      .bind(account.id, keysJson)
      .all<{ key: string; total: number; unread: number }>(),
  ])

  for (const row of imapMessages.results) {
    addThreadRow(threads, row.thread_key ?? row.stable_key, row, row.from_name, row.from_email, Boolean(row.unread))
  }
  for (const row of relayMessages.results) {
    addThreadRow(threads, row.thread_key ?? `r:${row.id}`, row, row.from_name, row.from_email, false)
  }
  // Totals come from the whole conversation, independently of how much of it was
  // loaded above.
  for (const row of [...imapCounts.results, ...relayCounts.results]) {
    const entry = threads.get(row.key)
    if (entry) {
      entry.messages = row.total
      entry.unread = row.unread
    }
  }

  return { groups, threads }
}

/**
 * Rows arrive oldest first: the last one seen is the newest message, while the
 * participant list keeps the order in which senders first appear in the thread.
 */
function addThreadRow(
  threads: Map<string, ThreadRows>,
  key: string,
  row: MessageRow | ImapMessageRow,
  name: string | null,
  email: string,
  unread: boolean,
): void {
  const entry =
    threads.get(key) ?? { latest: row, participants: [], participantCount: 0, messages: 0, unread: unread ? 1 : 0 }
  entry.latest = row
  const known = entry.participants.some(
    (item) => item.email.toLowerCase() === (email ?? '').toLowerCase(),
  )
  if (!known && email) {
    entry.participantCount += 1
    if (entry.participants.length < 6) {
      entry.participants.push({ name: name ?? null, email })
    }
  }
  threads.set(key, entry)
}

async function labelIdsFor(env: Env, ids: string[]): Promise<Map<string, string[]>> {
  const assignments = new Map<string, string[]>()
  if (ids.length === 0) {
    return assignments
  }
  try {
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
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
  return assignments
}

/**
 * Labels of the whole conversation, not only of its newest message.
 *
 * A label view selects a thread because *some* message carries the label; if the
 * row showed only `latest`'s assignments the label would vanish from the view as
 * soon as a newer, unlabelled reply arrived. It also lets the list render the
 * same chips on every client instead of depending on which message is newest.
 */
async function threadLabelIds(
  env: Env,
  threads: MailThread[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  const byAccount = new Map<string, Set<string>>()
  for (const thread of threads) {
    const keys = byAccount.get(thread.accountId) ?? new Set<string>()
    keys.add(thread.threadKey)
    byAccount.set(thread.accountId, keys)
  }
  const add = (accountId: string, key: string, labelId: string) => {
    const mapKey = `${accountId}|${key}`
    const current = result.get(mapKey) ?? []
    if (!current.includes(labelId)) {
      current.push(labelId)
      result.set(mapKey, current)
    }
  }
  try {
    for (const [accountId, keys] of byAccount) {
      const list = [...keys]
      for (let index = 0; index < list.length; index += 40) {
        const chunk = list.slice(index, index + 40)
        const placeholders = chunk.map(() => '?').join(', ')
        const [imapRows, relayRows] = await Promise.all([
          env.DB.prepare(
            `SELECT COALESCE(m.thread_key, m.stable_key) AS thread_key, ml.label_id AS label_id
             FROM imap_messages m
             JOIN message_labels ml ON ml.message_id = m.id
             WHERE m.account_id = ? AND COALESCE(m.thread_key, m.stable_key) IN (${placeholders})`,
          )
            .bind(accountId, ...chunk)
            .all<{ thread_key: string; label_id: string }>(),
          env.DB.prepare(
            `SELECT COALESCE(m.thread_key, 'r:' || m.id) AS thread_key, ml.label_id AS label_id
             FROM messages m
             JOIN message_labels ml ON ml.message_id = ('r_' || m.id)
             WHERE m.account_id = ? AND COALESCE(m.thread_key, 'r:' || m.id) IN (${placeholders})`,
          )
            .bind(accountId, ...chunk)
            .all<{ thread_key: string; label_id: string }>(),
        ])
        for (const row of [...imapRows.results, ...relayRows.results]) {
          add(accountId, row.thread_key, row.label_id)
        }
      }
    }
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
  return result
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const startedAt = Date.now()
  const url = new URL(context.request.url)
  const accountId = url.searchParams.get('accountId') ?? 'all'
  const labelId = url.searchParams.get('labelId')
  const folder = parseFolder(url.searchParams.get('folder'))
  // A label view is a first-class view: it is grouped by conversation too, and
  // the row shows the whole thread like Gmail does.
  const scope: ThreadScope = labelId ? { kind: 'label', labelId } : { kind: 'folder', folder }
  const limit = clampPageSize(Number(url.searchParams.get('limit') ?? ''))
  const before = decodePageCursor(url.searchParams.get('before'))
  // A relay copy stored in another mailbox is mirrored there as an ordinary
  // message: hide the mirror so it is listed once, under the account that owns it,
  // exactly like the flat list does.
  const hiddenMirrorIds =
    scope.kind === 'folder' && scope.folder === 'sent'
      ? await relaySentMirrorIds(context.env)
      : scope.kind === 'folder' && scope.folder === 'draft'
        ? await relayDraftMirrorIds(context.env)
        : []

  let accounts: AccountRow[]
  if (accountId === 'all') {
    accounts = (await listAccountRows(context.env)).filter(
      (row) => !(row.kind === 'relay' && !labelId && folder === 'inbox'),
    )
  } else {
    const row = await getAccountRow(context.env, accountId)
    if (!row) {
      return fail('Account not found', 404, undefined, 'account_not_found')
    }
    accounts = [row]
  }

  const errors: { accountId: string; email: string; message: string }[] = []
  const threads: MailThread[] = []
  let syncing = false

  // Accounts are independent: query them together instead of one after the other.
  const perAccount = await Promise.all(
    accounts.map(async (account) => {
      try {
        let accountSyncing = false
        let accountStale = false
        // Relay accounts have no IMAP mirror: asking them to sync was useless and
        // answered sync_unsupported.
        if (scope.kind === 'folder' && account.kind === 'imap') {
          const state = await getSyncState(context.env, account.id, scope.folder)
          accountSyncing = state?.status === 'partial'
          accountStale = needsBackgroundSync(state)
        }
        const loaded = await accountThreads(context.env, account, scope, limit, before, hiddenMirrorIds)
        return {
          account,
          loaded,
          syncing: accountSyncing,
          stale: accountStale,
          error: null as string | null,
        }
      } catch (error) {
        if (isSchemaError(error)) {
          throw error
        }
        return {
          account,
          loaded: null,
          syncing: false,
          stale: false,
          error: error instanceof Error ? error.message : 'Error',
        }
      }
    }),
  )

  // Each account reports its own state: a shared variable let the last account
  // overwrite the others, so a running sync could look finished.
  syncing = perAccount.some((result) => result.syncing)
  // Folders whose mirror is old. The browser asks for a sync *after* the list is
  // on screen: doing that here kept the response waiting behind IMAP work.
  const staleAccounts = scope.kind === 'folder'
    ? perAccount.filter((result) => result.stale).map((result) => result.account.id)
    : []
  const locks = staleAccounts.length > 0 ? await listActiveSyncLocks(context.env) : new Set<string>()
  const activeAccounts =
    scope.kind === 'folder'
      ? staleAccounts.filter((id) => locks.has(`${id}:${scope.folder}`))
      : []

  for (const result of perAccount) {
    const account = result.account
    if (result.error || !result.loaded) {
      errors.push({
        accountId: account.id,
        email: account.email,
        message: result.error ?? 'Error',
      })
      continue
    }
    try {
      const { groups, threads: rows } = result.loaded
      for (const group of groups) {
        const entry = rows.get(group.key)
        if (!entry) {
          continue
        }
        const row = entry.latest
        const summary =
          'stable_key' in row
            ? imapMessageSummary(row as ImapMessageRow, account)
            : relayMessageSummary(row as MessageRow, account)
        threads.push({
          threadKey: group.key,
          lastAt: group.last_at,
          accountId: account.id,
          accountEmail: account.email,
          accountName: account.display_name,
          folder,
          latest: summary,
          total: entry.messages,
          unread: entry.unread,
          participants: entry.participants,
        })
      }
    } catch (error) {
      if (isSchemaError(error)) {
        return fail(
          'Run the database migration for conversation grouping',
          503,
          undefined,
          'schema_outdated',
        )
      }
      errors.push({
        accountId: account.id,
        email: account.email,
        message: error instanceof Error ? error.message : 'Error',
      })
    }
  }

  const labels = await labelIdsFor(
    context.env,
    threads.map((thread) => thread.latest.id),
  )
  for (const thread of threads) {
    thread.latest.labelIds = labels.get(thread.latest.id) ?? []
  }

  // Filters also run when the list is loaded: mail labelled by the last sync may
  // have arrived without a body yet, and a failed sync chunk must not leave the
  // visible page unlabelled. Forwarding stays an action of the cron/sync paths.
  const byAccount = new Map<string, MessageSummary[]>()
  for (const thread of threads) {
    const current = byAccount.get(thread.accountId) ?? []
    current.push(thread.latest)
    byAccount.set(thread.accountId, current)
  }
  for (const [accountId, summaries] of byAccount) {
    await applyFilters(context.env, accountId, summaries)
  }

  // The row shows the labels of the whole conversation, like Gmail: a thread
  // selected by a label view keeps showing that label even when a newer reply is
  // not labelled yet. Drafts are their own row and are keyed by message id, so
  // their labels already come from `labelIdsFor` above.
  if (scope.kind === 'label' || scope.folder !== 'draft') {
    const threadLabels = await threadLabelIds(context.env, threads)
    for (const thread of threads) {
      const merged = threadLabels.get(`${thread.accountId}|${thread.threadKey}`) ?? []
      thread.latest.labelIds =
        scope.kind === 'label' && !merged.includes(scope.labelId)
          ? [...merged, scope.labelId]
          : merged
    }
  }

  // Same pair as the SQL ORDER BY (last_at DESC, key DESC) and as the cursor,
  // otherwise conversations sharing a timestamp could repeat or vanish between
  // pages.
  threads.sort((left, right) =>
    compareByDateDesc({ date: left.lastAt, id: left.threadKey }, { date: right.lastAt, id: right.threadKey }),
  )
  const page = threads.slice(0, limit)
  const last = page[page.length - 1]
  const nextCursor =
    threads.length > limit && last
      ? encodePageCursor({ date: last.lastAt, id: last.threadKey })
      : null

  console.log(
    `[threads] accounts=${accounts.length} folder=${labelId ? 'label' : folder} rows=${threads.length} page=${page.length} ms=${Date.now() - startedAt}`,
  )
  return json({ threads: page, errors, syncing, staleAccounts, activeAccounts, nextCursor })
}
