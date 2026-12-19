import { getAccountRow } from '../../../_lib/db'
import type { Env } from '../../../_lib/env'
import { fail, json } from '../../../_lib/http'
import { appendMessageToFolder } from '../../../_lib/mail/imap'
import { archiveStorageCandidates } from '../../../_lib/storage'
import { queueSync } from '../../../_lib/sync'

interface ArchivedRow {
  id: string
  account_id: string
  storage_driver: string
  storage_key: string
  status: string
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const id = context.params.id as string
  let row: ArchivedRow | null = null
  try {
    row = await context.env.DB.prepare(
      'SELECT id, account_id, storage_driver, storage_key, status FROM archived_messages WHERE id = ?',
    )
      .bind(id)
      .first<ArchivedRow>()
  } catch {
    return fail('Archive is not available on this database', 503, undefined, 'archive_unavailable')
  }
  if (!row) {
    return fail('Archived message not found', 404, undefined, 'archive_not_found')
  }
  const account = await getAccountRow(context.env, row.account_id)
  if (!account || account.kind !== 'imap' || !account.secret_enc) {
    return fail('The source account is not an IMAP account', 400, undefined, 'archive_restore_unsupported')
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
    return fail('The archived file is no longer available', 404, undefined, 'archive_object_missing')
  }
  try {
    await appendMessageToFolder(context.env, account, 'INBOX', bytes)
  } catch (error) {
    return fail(
      'Restoring the message to the mailbox failed',
      502,
      error instanceof Error ? error.message : 'IMAP error',
      'archive_restore_failed',
    )
  }
  await context.env.DB.prepare(
    "UPDATE archived_messages SET status = 'restored' WHERE id = ?",
  )
    .bind(id)
    .run()
    .catch(() => undefined)
  await queueSync(context.env, account, 'inbox', (promise) => context.waitUntil(promise)).catch(
    () => undefined,
  )
  return json({ ok: true })
}
