import type { Folder } from '../../shared/types'
import type { Env } from './env'
import type { ImapMessageRow } from './sync'

/** How many messages one automation batch reads before committing the cursor. */
const AUTOMATION_BATCH = 50

export interface AutomationCursor {
  /** Highest UID the sync has mirrored for the folder. */
  maxUid: number
  /** Highest UID whose automation (filters, forward, notify, cleanup) has run. */
  notifiedUid: number
}

export async function readAutomationCursor(
  env: Env,
  accountId: string,
  folder: Folder,
): Promise<AutomationCursor> {
  const row = await env.DB.prepare(
    'SELECT max_uid, notified_uid FROM imap_sync WHERE account_id = ? AND folder = ?',
  )
    .bind(accountId, folder)
    .first<{ max_uid: number; notified_uid: number }>()
  return { maxUid: row?.max_uid ?? 0, notifiedUid: row?.notified_uid ?? 0 }
}

export async function writeAutomationCursor(
  env: Env,
  accountId: string,
  folder: Folder,
  uid: number,
): Promise<void> {
  // Monotonic: a slower, concurrent run must never move the cursor backwards.
  await env.DB.prepare(
    'UPDATE imap_sync SET notified_uid = ? WHERE account_id = ? AND folder = ? AND notified_uid < ?',
  )
    .bind(uid, accountId, folder, uid)
    .run()
}

/**
 * Process every message that arrived between the automation cursor and the top
 * of the mailbox, one batch at a time, advancing the cursor after each batch.
 *
 * `visit` must be idempotent: an interrupted run resumes from the last
 * committed cursor and may visit the remaining messages of the failed batch
 * again.
 */
export async function drainPendingAutomations(
  env: Env,
  accountId: string,
  folder: Folder,
  startUid: number,
  ceilingUid: number,
  visit: (row: ImapMessageRow) => Promise<void>,
): Promise<void> {
  let cursor = startUid
  while (cursor < ceilingUid) {
    const batch = await env.DB.prepare(
      'SELECT * FROM imap_messages WHERE account_id = ? AND folder = ? AND uid > ? AND uid <= ? ORDER BY uid ASC LIMIT ?',
    )
      .bind(accountId, folder, cursor, ceilingUid, AUTOMATION_BATCH)
      .all<ImapMessageRow>()
    if (batch.results.length === 0) {
      break
    }
    for (const row of batch.results) {
      await visit(row)
    }
    cursor = batch.results[batch.results.length - 1].uid
    await writeAutomationCursor(env, accountId, folder, cursor)
  }
}

export interface FolderAutomationOptions {
  /** Mirror new mail. It may be a no-op when the UI already synced first. */
  sync: () => Promise<unknown>
  /** Runs once for every message added since the previous automation pass. */
  visit: (row: ImapMessageRow) => Promise<void>
}

/**
 * Run the automation for one folder: sync, then process everything the sync
 * added since the previous pass.
 *
 * The cursor is deliberately separate from `max_uid`. A sync started by the UI
 * advances `max_uid` before the cron runs, so comparing two reads of `max_uid`
 * around the cron's own sync used to hide those messages from forwarding,
 * auto-reply, cleanup and notifications. Draining in batches also means a burst
 * larger than a single sync chunk is not left behind.
 *
 * A `notified_uid` of 0 means the cursors were never initialised (a new mailbox
 * or one whose UIDVALIDITY was reset). In that case the cursor is seeded at the
 * current top so the first mirror — historical and backfilled mail — is not
 * forwarded or announced.
 */
export async function runFolderAutomation(
  env: Env,
  accountId: string,
  folder: Folder,
  options: FolderAutomationOptions,
): Promise<void> {
  const before = await readAutomationCursor(env, accountId, folder)
  await options.sync()
  const after = await readAutomationCursor(env, accountId, folder)

  if (before.notifiedUid === 0) {
    await writeAutomationCursor(env, accountId, folder, after.maxUid)
    return
  }
  if (after.maxUid <= before.notifiedUid) {
    return
  }
  await drainPendingAutomations(
    env,
    accountId,
    folder,
    before.notifiedUid,
    after.maxUid,
    options.visit,
  )
}
