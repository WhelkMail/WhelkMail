import type { Folder } from '../../../../shared/types'
import { isFolderKey } from '../../../../shared/folders'
import { getAccountRow } from '../../../_lib/db'
import type { Env } from '../../../_lib/env'
import { fail, json } from '../../../_lib/http'
import {
  appendMessageToFolder,
  ensureMessageId,
  findRestoredCopyInFolder,
} from '../../../_lib/mail/imap'
import { injectRestoreToken } from '../../../_lib/mail/restore-token'
import { normalizeMessageId } from '../../../_lib/mail/thread-key'
import { isSchemaError, schemaOutdated } from '../../../_lib/schema'
import { archiveStorageCandidates } from '../../../_lib/storage'
import { queueSync } from '../../../_lib/sync'

interface ArchivedRow {
  id: string
  account_id: string
  storage_driver: string
  storage_key: string
  status: string
  restore_started_at: string | null
  restored_rfc_message_id: string | null
  restore_token: string | null
  restore_folder: string | null
}

/** An in-flight restore older than this is considered interrupted and retryable. */
const RESTORE_STALE_MS = 10 * 60 * 1000

async function parseDestination(request: Request): Promise<Folder | Response> {
  let raw = ''
  try {
    raw = await request.text()
  } catch {
    return fail('Invalid request', 400, undefined, 'invalid_request')
  }
  if (!raw.trim()) {
    return 'inbox'
  }
  try {
    const body = JSON.parse(raw) as { folder?: unknown }
    if (body && typeof body === 'object' && body.folder !== undefined) {
      if (!isFolderKey(body.folder)) {
        return fail('Invalid destination folder', 400, undefined, 'archive_restore_invalid_folder')
      }
      return body.folder
    }
    return 'inbox'
  } catch {
    return fail('Invalid request', 400, undefined, 'invalid_request')
  }
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const env = context.env
  const id = context.params.id as string
  const destination = await parseDestination(context.request)
  if (destination instanceof Response) {
    return destination
  }
  const folder: Folder = destination

  // Verify migrations 041-043 before touching the IMAP server: acting on the
  // mailbox and only later failing on a missing column would leave a hidden
  // duplicate copy.
  let row: ArchivedRow | null = null
  try {
    await env.DB.prepare('SELECT restored_from_archive FROM imap_messages LIMIT 1').first()
    await env.DB.prepare(
      `SELECT restored_rfc_message_id, restore_started_at, restore_token, restore_folder
         FROM archived_messages LIMIT 1`,
    ).first()
    row = await env.DB.prepare(
      `SELECT id, account_id, storage_driver, storage_key, status, restore_started_at,
              restored_rfc_message_id, restore_token, restore_folder
         FROM archived_messages WHERE id = ?`,
    )
      .bind(id)
      .first<ArchivedRow>()
  } catch (error) {
    if (isSchemaError(error)) {
      return schemaOutdated(error)
    }
    throw error
  }
  if (!row) {
    return fail('Archived message not found', 404, undefined, 'archive_not_found')
  }
  if (row.status === 'restored') {
    return json({ ok: true, alreadyRestored: true, folder })
  }
  const startedAt = row.restore_started_at ? Date.parse(row.restore_started_at) : Number.NaN
  const staleBefore = Date.now() - RESTORE_STALE_MS
  const isStale = !Number.isFinite(startedAt) || startedAt < staleBefore
  const inFlight = row.status === 'restoring' || row.status === 'restore_unknown'
  if (inFlight && !isStale) {
    if (row.status === 'restore_unknown') {
      return fail(
        'The previous restore has an unknown outcome. Wait for the next sync or retry after a few minutes.',
        409,
        undefined,
        'archive_restore_unknown',
      )
    }
    return fail(
      'A restore of this message is already in progress',
      409,
      undefined,
      'archive_restore_in_progress',
    )
  }

  const account = await getAccountRow(env, row.account_id)
  if (!account || account.kind !== 'imap' || !account.secret_enc) {
    return fail('The source account is not an IMAP account', 400, undefined, 'archive_restore_unsupported')
  }
  const nowIso = new Date().toISOString()

  // Before repeating an APPEND whose outcome was unknown (or an interrupted
  // attempt), check the destination folder on the provider: if the previous
  // copy arrived, confirm it instead of creating a duplicate.
  const resumingStale = inFlight && isStale
  if (resumingStale) {
    const checkFolder = (
      row.restore_folder && isFolderKey(row.restore_folder) ? row.restore_folder : folder
    ) as Folder
    let found = false
    try {
      found = await findRestoredCopyInFolder(env, account, checkFolder, {
        token: row.restore_token,
        messageId: row.restored_rfc_message_id,
      })
    } catch (error) {
      return fail(
        'Could not verify whether the previous restore reached the mailbox; try again later',
        502,
        error instanceof Error ? error.message : 'IMAP error',
        'archive_restore_verify_failed',
      )
    }
    if (found) {
      await env.DB.prepare(
        "UPDATE archived_messages SET status = 'restored', restored_at = COALESCE(restored_at, ?) WHERE id = ?",
      )
        .bind(nowIso, id)
        .run()
      await queueSync(env, account, checkFolder, (promise) => context.waitUntil(promise)).catch(
        () => undefined,
      )
      return json({ ok: true, alreadyRestored: true, recovered: true, folder: checkFolder })
    }
  }

  const releaseStaleClaim = async (): Promise<void> => {
    // A stale in-progress marker left by an interrupted attempt can be dropped.
    await env.DB.prepare(
      `UPDATE archived_messages
          SET status = 'stored', restore_started_at = NULL, restored_rfc_message_id = NULL,
              restore_token = NULL, restore_folder = NULL
        WHERE id = ? AND status IN ('restoring', 'restore_unknown')`,
    )
      .bind(id)
      .run()
      .catch(() => undefined)
  }
  const resetAfterDefiniteFailure = async (): Promise<void> => {
    // The APPEND definitely did not happen. Reset unconditionally: a concurrent
    // sync may have promoted the row by matching an older copy while the append
    // was in flight.
    await env.DB.prepare(
      `UPDATE archived_messages
          SET status = 'stored', restore_started_at = NULL, restored_rfc_message_id = NULL,
              restore_token = NULL, restore_folder = NULL
        WHERE id = ?`,
    )
      .bind(id)
      .run()
      .catch(() => undefined)
  }

  let bytes: Uint8Array | null = null
  for (const storage of archiveStorageCandidates(env, account, row.storage_driver)) {
    try {
      const object = await storage.get(row.storage_key)
      if (object) {
        bytes = new Uint8Array(await new Response(object.body).arrayBuffer())
        break
      }
    } catch {
      // Try the other configured archive backend.
    }
  }
  if (!bytes) {
    if (inFlight) {
      await releaseStaleClaim()
    }
    return fail('The archived file is no longer available', 404, undefined, 'archive_object_missing')
  }

  // Register the dedicated restore token, the copy's Message-ID and the
  // destination folder in the claim, before APPEND: a sync running while the
  // append is in flight can already recognise the new copy and keep it out of
  // automations/delete_after_archive. Reuse the token of a stale retry so a
  // delayed earlier copy is still identified.
  const token = (resumingStale && row.restore_token) || crypto.randomUUID()
  const prepared = ensureMessageId(bytes)
  const payload = injectRestoreToken(prepared.bytes, token)
  const restoredRfcMessageId = normalizeMessageId(prepared.messageId) || null
  const staleCutoffIso = new Date(staleBefore).toISOString()
  const claimed = await env.DB.prepare(
    `UPDATE archived_messages
        SET status = 'restoring',
            restore_started_at = ?,
            restored_rfc_message_id = ?,
            restore_token = ?,
            restore_folder = ?
      WHERE id = ?
        AND (
          status NOT IN ('restored', 'restoring', 'restore_unknown')
          OR (
            status IN ('restoring', 'restore_unknown')
            AND (restore_started_at IS NULL OR restore_started_at < ?)
          )
        )`,
  )
    .bind(nowIso, restoredRfcMessageId, token, folder, id, staleCutoffIso)
    .run()
  if ((claimed.meta?.changes ?? 0) === 0) {
    const current = await env.DB.prepare('SELECT status FROM archived_messages WHERE id = ?')
      .bind(id)
      .first<{ status: string }>()
    if (current?.status === 'restored') {
      return json({ ok: true, alreadyRestored: true, folder })
    }
    if (current?.status === 'restore_unknown') {
      return fail(
        'The previous restore has an unknown outcome. Wait for the next sync or retry after a few minutes.',
        409,
        undefined,
        'archive_restore_unknown',
      )
    }
    return fail(
      'A restore of this message is already in progress',
      409,
      undefined,
      'archive_restore_in_progress',
    )
  }

  try {
    await appendMessageToFolder(env, account, folder, payload)
  } catch (error) {
    const outcomeUnknown = Boolean(
      error &&
        typeof error === 'object' &&
        (error as { appendOutcomeUnknown?: unknown }).appendOutcomeUnknown === true,
    )
    const detail = error instanceof Error ? error.message : 'IMAP error'
    if (outcomeUnknown) {
      // Keep token, folder and start time: the next sync can confirm the copy
      // if the server stored it, or the provider check on a stale retry can
      // verify it before repeating the APPEND.
      await env.DB.prepare(
        "UPDATE archived_messages SET status = 'restore_unknown' WHERE id = ? AND status = 'restoring'",
      )
        .bind(id)
        .run()
        .catch(() => undefined)
      return fail(
        'The restore was sent to the mailbox, but the server did not confirm it. Wait for the next sync before retrying.',
        502,
        detail,
        'archive_restore_unknown',
      )
    }
    await resetAfterDefiniteFailure()
    return fail(
      'Restoring the message to the mailbox failed',
      502,
      detail,
      'archive_restore_failed',
    )
  }

  await env.DB.prepare(
    `UPDATE archived_messages
        SET status = 'restored',
            restored_at = COALESCE(restored_at, ?),
            restored_rfc_message_id = ?,
            restore_token = ?,
            restore_folder = ?
      WHERE id = ?`,
  )
    .bind(new Date().toISOString(), restoredRfcMessageId, token, folder, id)
    .run()
  await queueSync(env, account, folder, (promise) => context.waitUntil(promise)).catch(
    () => undefined,
  )
  return json({ ok: true, folder })
}
