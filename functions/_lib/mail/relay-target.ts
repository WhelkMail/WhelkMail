import type { AccountRow } from '../db'
import { getAccountRow } from '../db'
import type { Env } from '../env'
import {
  encodeImapPointer,
  parseImapPointer,
  type ImapCopyPointer,
} from '../../../shared/relay-copy'
import { deleteMessageAt, fetchMessageAt, saveDraft, appendToSent } from './imap'
import { imapMessageId } from './ids'
import { isSchemaError } from '../schema'
import { storageForDriver } from '../storage'

/**
 * Some deployments prefer a real mailbox over Drive/R2 for send-only accounts.
 * In that mode the sent copy (and the drafts) are appended to an IMAP account
 * and `messages.storage_key` holds a pointer (see `shared/relay-copy.ts`)
 * instead of an object-storage key.
 */
export { encodeImapPointer, parseImapPointer, type ImapCopyPointer }

/** The IMAP account that stores sent copies for a send-only account. */
export async function resolveCopyTarget(
  env: Env,
  account: AccountRow,
): Promise<AccountRow | null> {
  const id = account.sent_copy_account_id
  if (!id) {
    return null
  }
  const target = await getAccountRow(env, id)
  if (!target || target.kind !== 'imap' || !target.secret_enc) {
    return null
  }
  return target
}

/**
 * Append a copy to the target mailbox (`sent` or `draft`) and return the
 * storage key that points at it.
 */
export async function storeCopyInMailbox(
  env: Env,
  target: AccountRow,
  mime: Uint8Array,
  kind: 'sent' | 'draft',
): Promise<string> {
  const appended = kind === 'sent' ? await appendToSent(env, target, mime) : await saveDraft(env, target, mime)
  return encodeImapPointer({
    accountId: target.id,
    folder: appended.folder,
    uid: appended.uid,
    uidValidity: appended.uidValidity,
  })
}

/**
 * Mirror ids of the copies that a relay account keeps in another mailbox.
 *
 * The appended copy is mirrored as a normal message of the target account
 * (`i_<account>.<folder>.<uid>`), while the app lists the relay row. Passing
 * these ids to the folder query keeps the same message from appearing twice.
 */
async function relayMirrorIds(
  env: Env,
  folder: 'sent' | 'draft',
  limit = 500,
): Promise<string[]> {
  let rows: { storage_key: string }[]
  try {
    const result = await env.DB.prepare(
      "SELECT storage_key FROM messages WHERE folder = ? AND storage_driver = 'imap' AND storage_key LIKE 'imap:%' ORDER BY sent_at DESC LIMIT ?",
    )
      .bind(folder, limit)
      .all<{ storage_key: string }>()
    rows = result.results
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
    return []
  }
  const ids: string[] = []
  for (const row of rows) {
    const pointer = parseImapPointer(row.storage_key)
    if (!pointer) {
      continue
    }
    if (pointer.uidValidity) {
      ids.push(imapMessageId(pointer.accountId, folder, pointer.uid, pointer.uidValidity))
      continue
    }
    // Legacy pointer without UIDVALIDITY: resolve the id of the mirrored row,
    // which may already carry the four-part identity after the upgrade.
    let mirrorId: string | null = null
    try {
      const mirror = await env.DB.prepare(
        'SELECT id FROM imap_messages WHERE account_id = ? AND folder = ? AND uid = ?',
      )
        .bind(pointer.accountId, folder, pointer.uid)
        .first<{ id: string }>()
      mirrorId = mirror?.id ?? null
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
    }
    ids.push(mirrorId ?? imapMessageId(pointer.accountId, folder, pointer.uid))
  }
  return ids
}

export async function relayDraftMirrorIds(env: Env, limit = 500): Promise<string[]> {
  return relayMirrorIds(env, 'draft', limit)
}

export async function relaySentMirrorIds(env: Env, limit = 500): Promise<string[]> {
  return relayMirrorIds(env, 'sent', limit)
}

export async function loadCopyBytes(env: Env, pointer: ImapCopyPointer): Promise<Uint8Array | null> {
  const account = await getAccountRow(env, pointer.accountId)
  if (!account || account.kind !== 'imap') {
    return null
  }
  return fetchMessageAt(env, account, pointer.folder, pointer.uid, pointer.uidValidity ?? null)
}

/**
 * Remove a copy from the mailbox that holds it. Used when a draft is replaced
 * or deleted and when a sent message is deleted from the app.
 */
export async function deleteCopy(env: Env, pointer: ImapCopyPointer): Promise<void> {
  const account = await getAccountRow(env, pointer.accountId)
  if (!account || account.kind !== 'imap') {
    return
  }
  await deleteMessageAt(env, account, pointer.folder, pointer.uid, pointer.uidValidity ?? null)
}

/**
 * Remove whatever backs a relay message or draft: an IMAP copy, an R2 object or
 * a Drive file. Pointers are deleted from their mailbox, object keys from the
 * configured archive.
 */
export async function removeStoredCopy(
  env: Env,
  account: AccountRow,
  storageDriver: string,
  storageKey: string,
): Promise<void> {
  if (!storageKey) {
    return
  }
  const pointer = parseImapPointer(storageKey)
  if (pointer) {
    await deleteCopy(env, pointer)
    return
  }
  const storage = storageForDriver(env, account, storageDriver)
  if (!storage) {
    return
  }
  await storage.remove(storageKey)
}
