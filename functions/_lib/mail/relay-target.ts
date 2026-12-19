import type { Folder } from '../../../shared/types'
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
import { UidValidityUnverifiedError } from './errors'
import { isSchemaError } from '../schema'
import { storageForDriver } from '../storage'
import { resolveMirrorUidValidities, validityKey } from './validity'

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
 * Resolve the UIDVALIDITY of a legacy pointer (written before it became part
 * of the pointer) from its mirror row. Fails closed when no row can prove which
 * folder generation the UID belonged to.
 */
export async function resolvePointerValidity(
  env: Env,
  pointer: ImapCopyPointer,
  folderHint?: Folder,
): Promise<number> {
  if (
    typeof pointer.uidValidity === 'number' &&
    Number.isInteger(pointer.uidValidity) &&
    pointer.uidValidity > 0
  ) {
    return pointer.uidValidity
  }
  const folders: Folder[] = folderHint ? [folderHint] : ['sent', 'draft']
  const requests = folders.map((folder) => ({
    accountId: pointer.accountId,
    folder,
    uid: pointer.uid,
  }))
  const resolved = await resolveMirrorUidValidities(env, requests)
  for (const request of requests) {
    const validity = resolved.get(validityKey(request.accountId, request.folder, request.uid))
    if (validity) {
      return validity
    }
  }
  throw new UidValidityUnverifiedError(pointer.folder)
}

/** Mirror row id for a pointer, or null when no mirror row matches. */
export async function pointerMirrorId(
  env: Env,
  pointer: ImapCopyPointer,
  folder: Folder,
): Promise<string | null> {
  if (
    typeof pointer.uidValidity === 'number' &&
    Number.isInteger(pointer.uidValidity) &&
    pointer.uidValidity > 0
  ) {
    return imapMessageId(pointer.accountId, folder, pointer.uid, pointer.uidValidity)
  }
  try {
    const row = await env.DB.prepare(
      'SELECT id FROM imap_messages WHERE account_id = ? AND folder = ? AND uid = ?',
    )
      .bind(pointer.accountId, folder, pointer.uid)
      .first<{ id: string }>()
    return row?.id ?? null
  } catch (error) {
    if (isSchemaError(error)) {
      return null
    }
    throw error
  }
}

/**
 * Mirror ids of the copies that a relay account keeps in another mailbox.
 *
 * The appended copy is also mirrored as a normal message of the target account,
 * while the app lists the relay row. Passing these ids to the folder query
 * keeps the same message from appearing twice. All relay pointers are read in
 * pages and legacy pointers (without UIDVALIDITY) are resolved with one
 * grouped mirror query per page instead of one query per message.
 */
async function relayMirrorIds(env: Env, folder: 'sent' | 'draft'): Promise<string[]> {
  const pointers: ImapCopyPointer[] = []
  let afterId = ''
  for (;;) {
    let rows: { id: string; storage_key: string }[]
    try {
      const result = await env.DB.prepare(
        `SELECT id, storage_key FROM messages
          WHERE folder = ? AND storage_driver = 'imap' AND storage_key LIKE 'imap:%' AND id > ?
          ORDER BY id ASC LIMIT 500`,
      )
        .bind(folder, afterId)
        .all<{ id: string; storage_key: string }>()
      rows = result.results
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
      return []
    }
    for (const row of rows) {
      const pointer = parseImapPointer(row.storage_key)
      if (pointer) {
        pointers.push(pointer)
      }
    }
    if (rows.length < 500) {
      break
    }
    afterId = rows[rows.length - 1].id
  }
  if (pointers.length === 0) {
    return []
  }

  const ids: string[] = []
  for (let index = 0; index < pointers.length; index += 500) {
    const chunk = pointers.slice(index, index + 500)
    const legacy = chunk.filter(
      (pointer) =>
        !(
          typeof pointer.uidValidity === 'number' &&
          Number.isInteger(pointer.uidValidity) &&
          pointer.uidValidity > 0
        ),
    )
    const mirrorByKey = new Map<string, string>()
    if (legacy.length > 0) {
      const accountIds = [...new Set(legacy.map((pointer) => pointer.accountId))]
      const uids = [...new Set(legacy.map((pointer) => pointer.uid))]
      try {
        const rows = await env.DB.prepare(
          `SELECT id, account_id, uid FROM imap_messages
            WHERE folder = ?
              AND account_id IN (SELECT value FROM json_each(?))
              AND uid IN (SELECT value FROM json_each(?))`,
        )
          .bind(folder, JSON.stringify(accountIds), JSON.stringify(uids))
          .all<{ id: string; account_id: string; uid: number }>()
        for (const row of rows.results) {
          mirrorByKey.set(`${row.account_id}|${row.uid}`, row.id)
        }
      } catch (error) {
        if (!isSchemaError(error)) {
          throw error
        }
      }
    }
    for (const pointer of chunk) {
      if (
        typeof pointer.uidValidity === 'number' &&
        Number.isInteger(pointer.uidValidity) &&
        pointer.uidValidity > 0
      ) {
        ids.push(imapMessageId(pointer.accountId, folder, pointer.uid, pointer.uidValidity))
      } else {
        ids.push(
          mirrorByKey.get(`${pointer.accountId}|${pointer.uid}`) ??
            imapMessageId(pointer.accountId, folder, pointer.uid),
        )
      }
    }
  }
  return ids
}

export async function relayDraftMirrorIds(env: Env): Promise<string[]> {
  return relayMirrorIds(env, 'draft')
}

export async function relaySentMirrorIds(env: Env): Promise<string[]> {
  return relayMirrorIds(env, 'sent')
}

export async function loadCopyBytes(
  env: Env,
  pointer: ImapCopyPointer,
  folderHint?: Folder,
): Promise<Uint8Array | null> {
  const account = await getAccountRow(env, pointer.accountId)
  if (!account || account.kind !== 'imap') {
    return null
  }
  const uidValidity = await resolvePointerValidity(env, pointer, folderHint)
  return fetchMessageAt(env, account, pointer.folder, pointer.uid, uidValidity)
}

/**
 * Remove a copy from the mailbox that holds it. Used when a draft is replaced
 * or deleted and when a sent message is deleted from the app.
 */
export async function deleteCopy(
  env: Env,
  pointer: ImapCopyPointer,
  folderHint?: Folder,
): Promise<void> {
  const account = await getAccountRow(env, pointer.accountId)
  if (!account || account.kind !== 'imap') {
    return
  }
  const uidValidity = await resolvePointerValidity(env, pointer, folderHint)
  await deleteMessageAt(env, account, pointer.folder, pointer.uid, uidValidity)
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
  folderHint?: Folder,
): Promise<void> {
  if (!storageKey) {
    return
  }
  const pointer = parseImapPointer(storageKey)
  if (pointer) {
    await deleteCopy(env, pointer, folderHint)
    return
  }
  const storage = storageForDriver(env, account, storageDriver)
  if (!storage) {
    return
  }
  await storage.remove(storageKey)
}
