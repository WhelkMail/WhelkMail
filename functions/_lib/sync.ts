import type {
  Folder,
  MailboxSyncState,
  MessageSummary,
  SyncStatus,
} from '../../shared/types'
import { idExclusion, type AccountRow } from './db'
import { imapMessageSummary, type ImapMessageRow } from './sync-records'
import {
  backfillThreadKeys,
  resolveThreadKeys,
  transferLabels,
} from './sync-threads'
import { backfillSnippets, reapplyFilters } from './sync-content'
import { countArchived, removeArchiveObjects, type ArchiveRow } from './sync-archive'
import type { Env } from './env'
import { isSchemaError } from './schema'
import type { PageCursor } from '../../shared/paging'
import type { ImapConnection, ImapHeader } from './imap/client'
import { MISSING_FOLDER, withImap, resolveFolderName } from './mail/imap'
import { findRestoredMessageIds } from './sync-restored'
import { repairLegacyRelayPointers } from './mail/relay-target'
import { restoreTokenFromHeader } from './mail/restore-token'
import { applyFilters } from './filters'
import { indexMessageText } from './mail/search-text'
import { autoReplyConfig } from './auto-reply'
import { enqueueAutomationTask } from './automation-tasks'
import { archiveIndexStatement, archiveUpdateStatement } from './mail/archive-update'
import { getImapArchiveStorage } from './storage'
import { imapMessageId, imapMessageIdPrefix } from './mail/ids'
import { migrateLegacyMessageIds, migrateLegacyUids } from './sync-migrate'
import {
  acquireSyncLock,
  releaseSyncLock,
  renewSyncLock,
  type SyncLock,
} from './sync-locks'
import {
  aliasAddresses,
  bodyText,
  dateOf,
  parseFull,
  parseHeaders,
  toMailbox,
  toMailboxes,
} from './mail/parse'
import {
  advanceSyncWindow,
  backfillRanges,
  hasUidsAbove,
  isBackfillComplete,
  rewindBackfillWindow,
  selectOlderUids,
  shouldResetOnUidValidity,
  shouldResumeBackfill,
  reconciledRetentionPruned,
} from './sync-plan'

export const SYNC_FOLDERS: Folder[] = ['inbox', 'sent', 'draft', 'spam']
export { imapMessageSummary, type ImapMessageRow } from './sync-records'
export { backfillThreadKeys } from './sync-threads'
export { reapplyFilters } from './sync-content'
const CHUNK_SIZE = 40
const BACKFILL_WINDOW = 400
const FLAG_WINDOW = 120

export interface SyncRow {
  account_id: string
  folder: string
  uid_validity: number | null
  max_uid: number
  min_uid: number
  backfill_done: number
  status: string
  error: string | null
  total: number
  synced: number
  last_synced_at: string | null
  retention_pruned: number
  retention_cutoff: string | null
  relay_pointers_repaired?: number
  updated_at: string
}

function syncStatus(value: string): SyncStatus {
  return value === 'partial' || value === 'done' || value === 'error' ? value : 'idle'
}

export function toSyncState(row: SyncRow): MailboxSyncState {
  return {
    folder: row.folder as Folder,
    uidValidity: row.uid_validity,
    maxUid: row.max_uid,
    minUid: row.min_uid,
    backfillDone: Boolean(row.backfill_done),
    status: syncStatus(row.status),
    error: row.error,
    total: row.total,
    synced: row.synced,
    lastSyncedAt: row.last_synced_at,
  }
}

function emptyState(folder: Folder): MailboxSyncState {
  return {
    folder,
    uidValidity: null,
    maxUid: 0,
    minUid: 0,
    backfillDone: false,
    status: 'idle',
    error: null,
    total: 0,
    synced: 0,
    lastSyncedAt: null,
  }
}

export async function getSyncState(
  env: Env,
  accountId: string,
  folder: Folder,
): Promise<MailboxSyncState | null> {
  const row = await env.DB.prepare(
    'SELECT * FROM imap_sync WHERE account_id = ? AND folder = ?',
  )
    .bind(accountId, folder)
    .first<SyncRow>()
  return row ? toSyncState(row) : null
}

export async function getSyncStates(env: Env, accountId: string): Promise<MailboxSyncState[]> {
  const rows = await env.DB.prepare('SELECT * FROM imap_sync WHERE account_id = ?')
    .bind(accountId)
    .all<SyncRow>()
  const byFolder = new Map(rows.results.map((row) => [row.folder, toSyncState(row)]))
  const standard = SYNC_FOLDERS.map((folder) => byFolder.get(folder) ?? emptyState(folder))
  const custom = rows.results
    .filter((row) => !SYNC_FOLDERS.includes(row.folder))
    .map((row) => toSyncState(row))
    .sort((left, right) => left.folder.localeCompare(right.folder))
  return [...standard, ...custom]
}


export async function listMirrorMessages(
  env: Env,
  account: AccountRow,
  folder: Folder,
  limit = 100,
  before?: PageCursor | null,
  excludeIds: string[] = [],
): Promise<MessageSummary[]> {
  // Exclusions must run inside SQL: filtering after LIMIT would shrink the page
  // and, because the next cursor is only returned for a full page, hide older
  // messages. Drafts a relay account keeps in another mailbox are the use case.
  const exclusion = idExclusion('id', excludeIds)
  const rows = before
    ? await env.DB.prepare(
        `SELECT * FROM imap_messages
         WHERE account_id = ? AND folder = ?${exclusion.clause}
           AND (sent_at < ? OR (sent_at = ? AND id < ?))
         ORDER BY sent_at DESC, id DESC LIMIT ?`,
      )
        .bind(account.id, folder, ...exclusion.params, before.date, before.date, before.id, limit)
        .all<ImapMessageRow>()
    : await env.DB.prepare(
        `SELECT * FROM imap_messages WHERE account_id = ? AND folder = ?${exclusion.clause} ORDER BY sent_at DESC, id DESC LIMIT ?`,
      )
        .bind(account.id, folder, ...exclusion.params, limit)
        .all<ImapMessageRow>()
  return rows.results.map((row) => imapMessageSummary(row, account))
}

function stableKey(accountId: string, email: Awaited<ReturnType<typeof parseHeaders>>): string {
  const messageId = email.messageId?.trim()
  if (messageId) {
    return `mid:${messageId.toLowerCase()}`
  }
  const basis = [
    accountId,
    email.from?.address?.toLowerCase() ?? '',
    (email.to ?? []).map((item) => item.address?.toLowerCase() ?? '').join(','),
    email.subject ?? '',
    email.date ?? '',
  ].join('|')
  let hash = 2166136261
  for (let index = 0; index < basis.length; index += 1) {
    hash ^= basis.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `h:${(hash >>> 0).toString(36)}`
}

async function countMessages(env: Env, accountId: string, folder: Folder): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM imap_messages WHERE account_id = ? AND folder = ?',
  )
    .bind(accountId, folder)
    .first<{ count: number }>()
  return row?.count ?? 0
}

async function upsertSyncState(
  env: Env,
  accountId: string,
  folder: Folder,
  values: {
    uidValidity: number | null
    maxUid: number
    minUid: number
    backfillDone: boolean
    status: SyncStatus
    error: string | null
    total: number
    synced: number
    lastSyncedAt: string | null
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO imap_sync (account_id, folder, uid_validity, max_uid, min_uid, backfill_done, status, error, total, synced, last_synced_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, folder) DO UPDATE SET uid_validity = excluded.uid_validity, max_uid = excluded.max_uid, min_uid = excluded.min_uid, backfill_done = excluded.backfill_done, status = excluded.status, error = excluded.error, total = excluded.total, synced = excluded.synced, last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at`,
  )
    .bind(
      accountId,
      folder,
      values.uidValidity,
      values.maxUid,
      values.minUid,
      values.backfillDone ? 1 : 0,
      values.status,
      values.error,
      values.total,
      values.synced,
      values.lastSyncedAt,
      new Date().toISOString(),
    )
    .run()
}

/**
 * Remove sync state that cannot belong to a live IMAP mailbox: rows of deleted
 * accounts and rows of relay (send-only) accounts. Leftovers from older
 * versions otherwise appear as permanent sync errors in diagnostics.
 */
export async function cleanupOrphanSyncRows(env: Env): Promise<void> {
  try {
    await env.DB.batch([
      env.DB.prepare(
        'DELETE FROM imap_sync WHERE account_id NOT IN (SELECT id FROM accounts)',
      ),
      env.DB.prepare(
        "DELETE FROM imap_sync WHERE account_id IN (SELECT id FROM accounts WHERE kind <> 'imap')",
      ),
    ])
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
}

export async function invalidateSync(
  env: Env,
  accountId: string,
  folder: Folder,
): Promise<void> {
  await env.DB.prepare(
    'UPDATE imap_sync SET last_synced_at = NULL WHERE account_id = ? AND folder = ?',
  )
    .bind(accountId, folder)
    .run()
}

export async function queueSync(
  env: Env,
  account: AccountRow,
  folder: Folder,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<void> {
  // Relay accounts have no IMAP mailbox: queueing a sync for one used to create
  // a failed imap_sync row ("Password is not configured") and a bogus error in
  // diagnostics. Nothing to do for them.
  if (account.kind !== 'imap') {
    return
  }
  await invalidateSync(env, account.id, folder).catch(() => undefined)
  waitUntil(
    runSyncChunk(env, account, folder).catch(async (error) => {
      await markSyncError(
        env,
        account.id,
        folder,
        error instanceof Error ? error.message : String(error),
      ).catch(() => undefined)
    }),
  )
}

export async function markSyncError(
  env: Env,
  accountId: string,
  folder: Folder,
  error: string,
): Promise<void> {
  const row = await env.DB.prepare(
    'SELECT * FROM imap_sync WHERE account_id = ? AND folder = ?',
  )
    .bind(accountId, folder)
    .first<SyncRow>()
  await upsertSyncState(env, accountId, folder, {
    uidValidity: row?.uid_validity ?? null,
    maxUid: row?.max_uid ?? 0,
    minUid: row?.min_uid ?? 0,
    backfillDone: Boolean(row?.backfill_done),
    status: 'error',
    error,
    total: row?.total ?? 0,
    synced: await countMessages(env, accountId, folder),
    lastSyncedAt: row?.last_synced_at ?? null,
  })
}

async function pruneFolder(
  env: Env,
  accountId: string,
  folder: Folder,
  allUids: number[],
  account: AccountRow,
  keepArchive: boolean,
): Promise<void> {
  const rows = await env.DB.prepare(
    'SELECT id, uid, archive_key, archive_driver FROM imap_messages WHERE account_id = ? AND folder = ?',
  )
    .bind(accountId, folder)
    .all<{ id: string; uid: number; archive_key: string | null; archive_driver: string | null }>()
  const present = new Set(allUids)
  const stale = rows.results.filter((row) => !present.has(row.uid))
  if (stale.length === 0) {
    return
  }
  if (!keepArchive) {
    await removeArchiveObjects(env, account, stale)
  }
  const statements: D1PreparedStatement[] = []
  for (const row of stale) {
    statements.push(
      env.DB.prepare('DELETE FROM message_labels WHERE message_id = ?').bind(row.id),
      env.DB.prepare('DELETE FROM imap_messages WHERE id = ?').bind(row.id),
    )
  }
  await env.DB.batch(statements)
}

async function newUidsSince(
  connection: ImapConnection,
  startUid: number,
  uidNext: number | null,
): Promise<number[]> {
  if (uidNext !== null && uidNext <= startUid) {
    return []
  }
  const uids =
    uidNext === null
      ? await connection.searchAll()
      : await connection.searchUids(`${startUid}:*`)
  return uids.filter((uid) => uid >= startUid).sort((left, right) => left - right)
}

async function backfillUids(
  connection: ImapConnection,
  minUid: number,
  limit: number,
): Promise<number[]> {
  if (minUid <= 1) {
    return []
  }
  for (const range of backfillRanges(minUid, BACKFILL_WINDOW)) {
    const found = await connection.searchUids(range)
    const older = selectOlderUids(found, minUid, limit)
    if (older.length > 0) {
      return older
    }
  }
  return []
}

/** How many mirrored messages get their forwarding headers read per chunk. */
const ALIAS_BATCH = 40

/**
 * Fill `aliases_json` for messages mirrored before filters could match them.
 *
 * The forwarding headers are not stored, so they are read from the server again,
 * a chunk at a time and newest first. Labels are applied immediately; the
 * forward action is not, because re-forwarding old mail is not what a
 * retroactive label should do.
 */
async function backfillAliases(
  env: Env,
  connection: ImapConnection,
  account: AccountRow,
  folder: Folder,
  limit = ALIAS_BATCH,
): Promise<number> {
  const pending = await env.DB.prepare(
    `SELECT id, uid FROM imap_messages
     WHERE account_id = ? AND folder = ? AND aliases_checked = 0
     ORDER BY uid DESC LIMIT ?`,
  )
    .bind(account.id, folder, limit)
    .all<{ id: string; uid: number }>()
  if (pending.results.length === 0) {
    return 0
  }

  const headers = await connection.fetchHeaders(pending.results.map((row) => row.uid))
  const byUid = new Map(headers.map((header) => [header.uid, header.header]))
  const statements: D1PreparedStatement[] = []
  const updated: string[] = []
  for (const row of pending.results) {
    const raw = byUid.get(row.uid)
    if (!raw) {
      // The server did not return it: leave the row for a later pass.
      continue
    }
    const email = await parseHeaders(raw)
    statements.push(
      env.DB.prepare(
        'UPDATE imap_messages SET aliases_json = ?, aliases_checked = 1 WHERE id = ?',
      ).bind(JSON.stringify(aliasAddresses(email)), row.id),
    )
    updated.push(row.id)
  }
  if (statements.length === 0) {
    return 0
  }
  await env.DB.batch(statements)

  if (folder === 'inbox' && updated.length > 0) {
    const rows = await env.DB.prepare(
      'SELECT * FROM imap_messages WHERE id IN (SELECT value FROM json_each(?))',
    )
      .bind(JSON.stringify(updated))
      .all<ImapMessageRow>()
    // The return value carries the forwarding matches: ignoring it keeps old
    // mail from being forwarded again.
    await applyFilters(env, account.id, rows.results.map((row) => imapMessageSummary(row, account)))
  }
  return statements.length
}

/**
 * Fill `snippet` and `search_text` for messages that were mirrored from headers
 * only.
 *
 * IMAP search runs against the D1 mirror, and a header-only mirror can only
 * match sender, recipients and subject. A few bodies per chunk (newest first)
 * slowly turn the mirror into something worth searching without turning every
 * sync into a full download.
 */
export async function runSyncChunk(
  env: Env,
  account: AccountRow,
  folder: Folder,
): Promise<{ folders: MailboxSyncState[]; hasMore: boolean; locked?: boolean; progress?: number }> {
  const lock = await acquireSyncLock(env, account.id, folder)
  if (!lock) {
    console.log(`[sync] ${account.id}/${folder} skipped (lock held by another worker)`)
    const folders = await getSyncStates(env, account.id)
    const current = await getSyncState(env, account.id, folder)
    // `locked` tells the caller "not mine, do not keep asking": the owner will
    // finish the chunk and the next list load resumes the chain.
    return {
      folders,
      hasMore: current ? current.status === 'partial' : false,
      locked: true,
    }
  }
  try {
    return await runSyncChunkLocked(env, account, folder, lock)
  } finally {
    await releaseSyncLock(env, account.id, folder, lock)
  }
}

async function runSyncChunkLocked(
  env: Env,
  account: AccountRow,
  folder: Folder,
  lock: SyncLock,
): Promise<{ folders: MailboxSyncState[]; hasMore: boolean; progress?: number }> {
  const row = await env.DB.prepare(
    'SELECT * FROM imap_sync WHERE account_id = ? AND folder = ?',
  )
    .bind(account.id, folder)
    .first<SyncRow>()

  let uidValidity = row?.uid_validity ?? null
  let maxUid = row?.max_uid ?? 0
  let minUid = row?.min_uid ?? 0
  let backfillDone = Boolean(row?.backfill_done)
  const archiveStorage = getImapArchiveStorage(env, account)
  const archiveBodies = Boolean(archiveStorage)
  const chunkSize = archiveBodies ? 8 : CHUNK_SIZE
  let archiveMore = false
  let migrationPending = false
  let relayRepairRan = false
  let indexedSnippets = 0
  let aliased = 0

  const syncStartedAt = Date.now()

  await withImap(env, account, async (connection) => {
    await renewSyncLock(env, account.id, folder, lock)
    const target = await resolveFolderName(env, connection, account, folder)
    let details
    try {
      details = await connection.selectWithDetails(target)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (folder !== 'spam' || !MISSING_FOLDER.test(detail)) {
        throw error
      }
      try {
        await connection.create(target)
      } catch {
        // It may already exist.
      }
      details = await connection.selectWithDetails(target)
    }
    uidValidity = details.uidValidity
    const uidNext = details.uidNext

    let mustReset = shouldResetOnUidValidity(row?.uid_validity, details.uidValidity)
    if (!mustReset && !row && details.uidValidity !== null) {
      // imap_sync may have been lost by an older reset: detect stale mirror rows
      // from their stored uid_validity so new ids cannot collide on the unique
      // (account, folder, uid) index.
      const existing = await env.DB.prepare(
        `SELECT DISTINCT uid_validity FROM imap_messages
          WHERE account_id = ? AND folder = ? AND uid_validity IS NOT NULL`,
      )
        .bind(account.id, folder)
        .all<{ uid_validity: number }>()
      mustReset = existing.results.some((item) => item.uid_validity !== details.uidValidity)
    }
    if (mustReset) {
      // The mirror rows are dropped below, and their UIDs no longer identify the
      // provider messages. Archived copies are a backup of the provider mail
      // (pruneFolder removes them too) unless provider cleanup is enabled, in
      // which case the archive is the durable copy and must be kept. Either way,
      // removal failures are logged so orphaned objects stay traceable.
      if (!account.delete_after_archive) {
        const archived = await env.DB.prepare(
          "SELECT id, archive_key, archive_driver FROM imap_messages WHERE account_id = ? AND folder = ? AND archive_key IS NOT NULL",
        )
          .bind(account.id, folder)
          .all<ArchiveRow>()
        await removeArchiveObjects(env, account, archived.results)
      }
      const legacyPrefix = `${imapMessageIdPrefix(account.id, folder)}%`
      await env.DB.batch([
        env.DB.prepare('DELETE FROM message_labels WHERE account_id = ? AND folder = ?').bind(
          account.id,
          folder,
        ),
        env.DB.prepare('DELETE FROM imap_messages WHERE account_id = ? AND folder = ?').bind(
          account.id,
          folder,
        ),
        // The previous generation's automation references belong to UIDs that
        // no longer exist: keep them from matching a new message that reuses
        // the same UID.
        env.DB.prepare('DELETE FROM forward_log WHERE message_id LIKE ?').bind(legacyPrefix),
        env.DB.prepare('DELETE FROM auto_reply_log WHERE message_id LIKE ?').bind(legacyPrefix),
        env.DB.prepare('DELETE FROM deletion_log WHERE message_id LIKE ?').bind(legacyPrefix),
        env.DB.prepare('DELETE FROM automation_tasks WHERE message_id LIKE ?').bind(legacyPrefix),
        // UIDs restart at 1 under the new UIDVALIDITY: the automation cursor is
        // reset too, otherwise a high old value would hide every new message.
        env.DB.prepare(
          'UPDATE imap_sync SET notified_uid = 0, automation_ready = 0, retention_pruned = 0, retention_cutoff = NULL WHERE account_id = ? AND folder = ?',
        ).bind(account.id, folder),
      ])
      await env.DB.prepare(
        'DELETE FROM imap_body_cache WHERE account_id = ? AND folder = ?',
      )
        .bind(account.id, folder)
        .run()
        .catch(() => undefined)
      maxUid = 0
      minUid = 0
      backfillDone = false
    } else {
      const migration = await migrateLegacyMessageIds(env, account.id, folder, details.uidValidity)
      migrationPending = migration.remaining
    }

    if (backfillDone && shouldResumeBackfill(row, details.exists)) {
      const resumed = rewindBackfillWindow({ maxUid, minUid })
      console.log(
        `[sync] ${account.id}/${folder} resuming incomplete backfill mirror=${row?.synced ?? 0} total=${details.exists} minUid=${minUid}->${resumed.minUid}`,
      )
      minUid = resumed.minUid
      backfillDone = false
    }

    let uidsToFetch: number[] = []
    let phase: 'new' | 'backfill' | 'idle' = 'idle'

    if (maxUid === 0) {
      const recent = await connection.searchRecentUids(chunkSize, uidNext)
      if (recent.length > 0) {
        uidsToFetch = recent.slice(-chunkSize)
        phase = 'new'
      } else if ((details.exists ?? 0) > 0) {
        const allUids = (await connection.searchAll()).sort((left, right) => left - right)
        uidsToFetch = allUids.slice(-chunkSize)
        phase = 'new'
      }
    } else {
      const newUids = await newUidsSince(connection, maxUid + 1, uidNext)
      if (newUids.length > 0) {
        uidsToFetch = newUids.slice(0, chunkSize)
        phase = 'new'
      } else if (!backfillDone) {
        const older = await backfillUids(connection, minUid, chunkSize)
        if (older.length > 0) {
          uidsToFetch = older
          phase = 'backfill'
        }
      }
    }

    const now = new Date().toISOString()
    const isInitialSync = maxUid === 0

    if (uidsToFetch.length > 0) {
      const headers = await connection.fetchHeaders(uidsToFetch)
      const parsed: {
        header: ImapHeader
        row: ImapMessageRow
        id: string
        stableKey: string
        folder: Folder
        inReplyTo: string | null
        references: string | null
        restoreToken: string | null
      }[] = []
      for (const header of headers) {
        const email = await parseHeaders(header.header)
        const from = toMailbox(email.from)
        const id = imapMessageId(account.id, folder, header.uid, details.uidValidity)
        const key = stableKey(account.id, email)
        parsed.push({
          header,
          id,
          stableKey: key,
          folder,
          inReplyTo: email.inReplyTo ?? null,
          references: email.references ?? null,
          restoreToken: restoreTokenFromHeader(header.header),
          row: {
            id,
            account_id: account.id,
            folder,
            uid: header.uid,
            uid_validity: details.uidValidity,
            stable_key: key,
            message_id: email.messageId ?? null,
            thread_key: null,
            from_name: from.name,
            from_email: from.email,
            to_json: JSON.stringify(toMailboxes(email.to)),
            cc_json: JSON.stringify(toMailboxes(email.cc)),
            bcc_json: JSON.stringify(toMailboxes(email.bcc)),
            // Kept for filters: a forwarding domain appears in these headers,
            // not in To.
            aliases_json: JSON.stringify(aliasAddresses(email)),
            aliases_checked: 1,
            subject: email.subject ?? '',
            snippet: '',
            search_text: '',
            sent_at: dateOf(email),
            size: header.size,
            unread:
              folder === 'draft'
                ? 0
                : header.flags.some((flag) => flag.toLowerCase() === '\\seen')
                  ? 0
                  : 1,
            has_attachments: header.hasAttachments ? 1 : 0,
            archived: 0,
            archive_key: null,
            filter_pending: 0,
            created_at: now,
            updated_at: now,
          },
        })
      }

      // Copies restored from the archive carry the restore token in their
      // header; matching token + destination folder keeps another copy of the
      // same email (e.g. in Trash) from being mistaken for the restored one.
      const restoredTokens = await findRestoredMessageIds(
        env,
        account.id,
        folder,
        parsed.map((item) => item.restoreToken),
      )
      for (const item of parsed) {
        if (item.restoreToken && restoredTokens.has(item.restoreToken)) {
          item.row.restored_from_archive = 1
        }
      }

      let retentionSkipped = 0
      if (folder !== 'draft' && row?.retention_cutoff) {
        const cutoff = row.retention_cutoff
        const kept = parsed.filter(
          (item) => item.row.sent_at >= cutoff || Boolean(item.row.restored_from_archive),
        )
        retentionSkipped = parsed.length - kept.length
        parsed.length = 0
        parsed.push(...kept)
      }
      if (retentionSkipped > 0) {
        await env.DB.prepare(
          'UPDATE imap_sync SET retention_pruned = retention_pruned + ? WHERE account_id = ? AND folder = ?',
        )
          .bind(retentionSkipped, account.id, folder)
          .run()
      }

      if (parsed.length > 0) {
        const threadKeys = await resolveThreadKeys(
          env,
          account.id,
          parsed.map((item) => ({
            id: item.id,
            stableKey: item.stableKey,
            messageId: item.row.message_id,
            inReplyTo: item.inReplyTo,
            references: item.references,
            subject: item.row.subject,
          })),
        )
        for (const item of parsed) {
          item.row.thread_key = threadKeys.get(item.id) ?? item.stableKey
        }
        // If a legacy row for one of these UIDs is still waiting for the
        // background migration, rename it first so the upsert on the new id
        // cannot collide with it on the unique (account, folder, uid) index.
        await migrateLegacyUids(
          env,
          account.id,
          folder,
          details.uidValidity,
          parsed.map((item) => item.header.uid),
        )
        await env.DB.batch(
          parsed.map((item) =>
            env.DB.prepare(
              `INSERT INTO imap_messages (id, account_id, folder, uid, uid_validity, stable_key, message_id, thread_key, from_name, from_email, to_json, cc_json, bcc_json, aliases_json, aliases_checked, subject, snippet, sent_at, size, unread, has_attachments, restored_from_archive, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET uid_validity = excluded.uid_validity, stable_key = excluded.stable_key, message_id = excluded.message_id, thread_key = coalesce(excluded.thread_key, imap_messages.thread_key), from_name = excluded.from_name, from_email = excluded.from_email, to_json = excluded.to_json, cc_json = excluded.cc_json, bcc_json = excluded.bcc_json, aliases_json = excluded.aliases_json, aliases_checked = 1, subject = excluded.subject, snippet = excluded.snippet, sent_at = excluded.sent_at, size = excluded.size, unread = excluded.unread, has_attachments = excluded.has_attachments, restored_from_archive = CASE WHEN excluded.restored_from_archive = 1 THEN 1 ELSE imap_messages.restored_from_archive END, updated_at = excluded.updated_at`,
            ).bind(
              item.row.id,
              item.row.account_id,
              item.row.folder,
              item.row.uid,
              item.row.uid_validity,
              item.row.stable_key,
              item.row.message_id,
              item.row.thread_key,
              item.row.from_name,
              item.row.from_email,
              item.row.to_json,
              item.row.cc_json,
              item.row.bcc_json,
              item.row.aliases_json,
              item.row.aliases_checked,
              item.row.subject,
              item.row.snippet,
              item.row.sent_at,
              item.row.size,
              item.row.unread,
              item.row.has_attachments,
              item.row.restored_from_archive ?? 0,
              item.row.created_at,
              item.row.updated_at,
            ),
          ),
        )
        await transferLabels(
          env,
          account.id,
          parsed.map((item) => ({ id: item.id, stableKey: item.stableKey, folder })),
        )
        const summaries = parsed.map((item) => imapMessageSummary(item.row, account))
        // Filters cover every folder, not just the inbox: the automatic account
        // label (a match-all account filter) must reach sent, drafts and trash too.
        await applyFilters(env, account.id, summaries)
        // The cron only sees messages whose UID is still above the cursor: when a
        // client syncs first, the vacation responder would never run. Handle new
        // inbox mail here as well; the auto_reply_log unique key prevents doubles.
        if (folder === 'inbox' && phase === 'new' && !isInitialSync) {
          const autoReplyEnabled = Boolean(
            (await autoReplyConfig(env, account).catch(() => null))?.enabled,
          )
          if (autoReplyEnabled) {
            // Queued rather than sent here: the durable queue retries a failure
            // and never repeats a possibly-delivered reply.
            for (const item of parsed) {
              if (item.row.restored_from_archive) {
                continue
              }
              await enqueueAutomationTask(env, {
                accountId: account.id,
                messageId: item.id,
                kind: 'auto_reply',
              })
            }
          }
        }
      }

      if (archiveStorage && parsed.length > 0) {
        await renewSyncLock(env, account.id, folder, lock)
        const updates: D1PreparedStatement[] = []
        const indexedIds: string[] = []
        for (const [index, item] of parsed.entries()) {
          if (index > 0 && index % 4 === 0) {
            await renewSyncLock(env, account.id, folder, lock)
          }
          if (item.row.restored_from_archive) {
            continue
          }
          try {
            const bytes = await connection.fetchFull(item.header.uid)
            try {
              await indexMessageText(env, item.id, bodyText(await parseFull(bytes)))
              indexedIds.push(item.id)
            } catch {
              // Indexing is best effort; the snippet backfill retries later.
            }
            const key = `imap/${account.id}/${folder}/${details.uidValidity ?? 0}/${folder}-${item.header.uid}.eml`
            const stored = await archiveStorage.put(key, bytes, 'message/rfc822')
            updates.push(
              archiveUpdateStatement(env, {
                id: item.id,
                key: stored.key,
                driver: archiveStorage.driver,
              }),
              archiveIndexStatement(env, {
                accountId: account.id,
                id: item.id,
                key: stored.key,
                driver: archiveStorage.driver,
              }),
            )
          } catch {
            // Keep the message on the provider if the archive write fails.
          }
        }
        if (updates.length > 0) {
          await env.DB.batch(updates)
        }
        await reapplyFilters(env, account, indexedIds)
      }

      const nextWindow = advanceSyncWindow({ maxUid, minUid }, uidsToFetch, phase)
      maxUid = nextWindow.maxUid
      minUid = nextWindow.minUid
    }

    if (archiveStorage) {
      await renewSyncLock(env, account.id, folder, lock)
      const pending = await env.DB.prepare(
        'SELECT id, uid FROM imap_messages WHERE account_id = ? AND folder = ? AND archived = 0 AND restored_from_archive = 0 ORDER BY uid ASC LIMIT ?',
      )
        .bind(account.id, folder, chunkSize)
        .all<{ id: string; uid: number }>()
      const updates: D1PreparedStatement[] = []
      const indexedIds: string[] = []
      for (const [index, item] of pending.results.entries()) {
        if (index > 0 && index % 4 === 0) {
          await renewSyncLock(env, account.id, folder, lock)
        }
        try {
          const bytes = await connection.fetchFull(item.uid)
          try {
            await indexMessageText(env, item.id, bodyText(await parseFull(bytes)))
            indexedIds.push(item.id)
          } catch {
            // Indexing is best effort; the snippet backfill retries later.
          }
          const key = `imap/${account.id}/${folder}/${details.uidValidity ?? 0}/${folder}-${item.uid}.eml`
          const stored = await archiveStorage.put(key, bytes, 'message/rfc822')
          updates.push(
            archiveUpdateStatement(env, {
              id: item.id,
              key: stored.key,
              driver: archiveStorage.driver,
            }),
            archiveIndexStatement(env, {
              accountId: account.id,
              id: item.id,
              key: stored.key,
              driver: archiveStorage.driver,
            }),
          )
        } catch {
          // Retry on the next sync.
        }
      }
      if (updates.length > 0) {
        await env.DB.batch(updates)
      }
      await reapplyFilters(env, account, indexedIds)
      const remaining = await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM imap_messages WHERE account_id = ? AND folder = ? AND archived = 0 AND restored_from_archive = 0',
      )
        .bind(account.id, folder)
        .first<{ count: number }>()
      archiveMore = (remaining?.count ?? 0) > 0
    }

    if (maxUid > 0) {
      await renewSyncLock(env, account.id, folder, lock)
      const flagStart = Math.max(1, maxUid - FLAG_WINDOW)
      const flagUids = await connection.searchUids(`${flagStart}:${maxUid}`)
      const flags = await connection.fetchFlags(flagUids)
      const updates: D1PreparedStatement[] = []
      for (const item of flags) {
        const unread =
          folder === 'draft' || item.flags.some((flag) => flag.toLowerCase() === '\\seen') ? 0 : 1
        updates.push(
          env.DB.prepare(
            'UPDATE imap_messages SET unread = ?, updated_at = ? WHERE account_id = ? AND folder = ? AND uid = ? AND unread <> ?',
          ).bind(unread, now, account.id, folder, item.uid, unread),
        )
      }
      if (updates.length > 0) {
        await env.DB.batch(updates)
      }
    }

    await renewSyncLock(env, account.id, folder, lock)
    indexedSnippets = await backfillSnippets(env, connection, account, folder)
    await backfillThreadKeys(env, connection, account, folder).catch(() => 0)
    aliased = await backfillAliases(env, connection, account, folder).catch(() => 0)

    let hasOlder = false
    if (!backfillDone) {
      if (details.exists === 0 || minUid <= 1) {
        backfillDone = true
      } else {
        try {
          const lowest = await connection.firstUid()
          backfillDone = isBackfillComplete({
            exists: details.exists,
            minUid,
            lowestUid: lowest,
          })
          hasOlder = !backfillDone
        } catch {
          hasOlder = true
        }
      }
    }

    let hasNew: boolean
    if (uidNext !== null) {
      hasNew =
        uidNext > maxUid + 1
          ? hasUidsAbove(await connection.searchUids(`${maxUid + 1}:*`), maxUid)
          : false
    } else {
      hasNew = (await connection.searchAll()).some((uid) => uid > maxUid)
    }

    const hasMore = hasNew || hasOlder || archiveMore || migrationPending

    // Retry legacy relay pointer repair after the metadata pass, when newly
    // fetched messages are available to verify the pointer's Message-ID. Mark
    // the folder repaired only once the sync has no more metadata to fetch.
    if (!row?.relay_pointers_repaired && (folder === 'sent' || folder === 'draft')) {
      await renewSyncLock(env, account.id, folder, lock)
      await repairLegacyRelayPointers(env, account.id, folder)
      relayRepairRan = !hasMore
    }

    let synced = await countMessages(env, account.id, folder)
    if (!hasMore) {
      const needsPrune = details.exists === null || details.exists !== synced
      if (needsPrune) {
        await renewSyncLock(env, account.id, folder, lock)
        const currentUids = (await connection.searchAll()).sort((left, right) => left - right)
        if (currentUids.length > 0 || synced > 0) {
          await pruneFolder(
            env,
            account.id,
            folder,
            currentUids,
            account,
            Boolean(account.delete_after_archive),
          )
          synced = await countMessages(env, account.id, folder)
        }
      }
    }

    await upsertSyncState(env, account.id, folder, {
      uidValidity,
      maxUid,
      minUid,
      backfillDone,
      status: hasMore ? 'partial' : 'done',
      error: null,
      total: details.exists ?? synced,
      synced,
      lastSyncedAt: new Date().toISOString(),
    })
    // Reconciliation: once a backfill is complete, the current gap between the
    // provider count and the mirror is exactly the set of messages excluded by
    // retention (pruneFolder already removed rows deleted on the provider). A
    // cumulative counter drifts when previously excluded mail is deleted on
    // the provider, so refresh it from the reconciled gap.
    if (!hasMore && backfillDone && row?.retention_cutoff) {
      await env.DB.prepare(
        'UPDATE imap_sync SET retention_pruned = ? WHERE account_id = ? AND folder = ?',
      )
        .bind(reconciledRetentionPruned(details.exists, synced), account.id, folder)
        .run()
    }
    if (relayRepairRan) {
      await env.DB.prepare(
        'UPDATE imap_sync SET relay_pointers_repaired = 1 WHERE account_id = ? AND folder = ?',
      )
        .bind(account.id, folder)
        .run()
    }

    // Seed the automation cursor as soon as the folder is established, not on
    // the first cron run: otherwise a message that arrives between the initial
    // sync and the first cron is mistaken for history. `0` is a valid cursor
    // (empty mailbox), hence the separate `automation_ready` flag.
    await env.DB.prepare(
      'UPDATE imap_sync SET automation_ready = 1, notified_uid = max_uid WHERE account_id = ? AND folder = ? AND automation_ready = 0',
    )
      .bind(account.id, folder)
      .run()
  })

  console.log(
    `[sync] ${account.id}/${folder} ${Date.now() - syncStartedAt}ms maxUid=${maxUid} minUid=${minUid} backfillDone=${backfillDone} indexed=${indexedSnippets} aliases=${aliased}`,
  )

  const folders = await getSyncStates(env, account.id)
  const current = await getSyncState(env, account.id, folder)
  return {
    folders,
    hasMore: current ? current.status === 'partial' : false,
    // Work actually done: mirrored rows plus archived bodies. Archiving runs in
    // its own chunks and does not add rows to D1, so `synced` alone would look
    // frozen while the storage is working fine.
    progress: (current?.synced ?? 0) + (await countArchived(env, account.id, folder)),
  }
}

