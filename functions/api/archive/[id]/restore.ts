import type { Folder } from '../../../../shared/types'
import { isFolderKey } from '../../../../shared/folders'
import { getAccountRow } from '../../../_lib/db'
import type { Env } from '../../../_lib/env'
import { fail, json } from '../../../_lib/http'
import { appendMessageToFolder, ensureMessageId } from '../../../_lib/mail/imap'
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
}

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
  const id = context.params.id as string
  const destination = await parseDestination(context.request)
  if (destination instanceof Response) {
    return destination
  }
  const folder: Folder = destination
  let row: ArchivedRow | null = null
  try {
    row = await context.env.DB.prepare(
      'SELECT id, account_id, storage_driver, storage_key, status FROM archived_messages WHERE id = ?',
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
  if (row.status === 'restoring') {
    return fail('A restore of this message is already in progress', 409, undefined, 'archive_restore_in_progress')
  }
  const account = await getAccountRow(context.env, row.account_id)
  if (!account || account.kind !== 'imap' || !account.secret_enc) {
    return fail('The source account is not an IMAP account', 400, undefined, 'archive_restore_unsupported')
  }

  // Claim the entry atomically so two concurrent requests cannot append twice.
  const claimed = await context.env.DB.prepare(
    "UPDATE archived_messages SET status = 'restoring' WHERE id = ? AND status NOT IN ('restored', 'restoring')",
  )
    .bind(id)
    .run()
  if ((claimed.meta?.changes ?? 0) === 0) {
    const current = await context.env.DB.prepare(
      'SELECT status FROM archived_messages WHERE id = ?',
    )
      .bind(id)
      .first<{ status: string }>()
    if (current?.status === 'restored') {
      return json({ ok: true, alreadyRestored: true, folder })
    }
    return fail(
      'A restore of this message is already in progress',
      409,
      undefined,
      'archive_restore_in_progress',
    )
  }
  const releaseClaim = async (): Promise<void> => {
    await context.env.DB.prepare(
      "UPDATE archived_messages SET status = ? WHERE id = ? AND status = 'restoring'",
    )
      .bind(row?.status ?? 'stored', id)
      .run()
      .catch(() => undefined)
  }

  let bytes: Uint8Array | null = null
  for (const storage of archiveStorageCandidates(context.env, account, row.storage_driver)) {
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
    await releaseClaim()
    return fail('The archived file is no longer available', 404, undefined, 'archive_object_missing')
  }
  const prepared = ensureMessageId(bytes)
  const restoredRfcMessageId = normalizeMessageId(prepared.messageId)
  try {
    await appendMessageToFolder(context.env, account, folder, prepared.bytes)
  } catch (error) {
    await releaseClaim()
    return fail(
      'Restoring the message to the mailbox failed',
      502,
      error instanceof Error ? error.message : 'IMAP error',
      'archive_restore_failed',
    )
  }
  await context.env.DB.prepare(
    "UPDATE archived_messages SET status = 'restored', restored_at = ?, restored_rfc_message_id = ? WHERE id = ?",
  )
    .bind(
      new Date().toISOString(),
      restoredRfcMessageId || null,
      id,
    )
    .run()
  await queueSync(context.env, account, folder, (promise) => context.waitUntil(promise)).catch(
    () => undefined,
  )
  return json({ ok: true, folder })
}
