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
import { normalizeMessageId } from './thread-key'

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
    // Only the exact legacy row proves the pointer's generation. A 4-part row
    // with the same UID may belong to a new folder generation and must not be
    // bound to a pointer that has no UIDVALIDITY.
    const legacyId = imapMessageId(pointer.accountId, folder, pointer.uid)
    const row = await env.DB.prepare('SELECT id FROM imap_messages WHERE id = ?')
      .bind(legacyId)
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
  for (const pointer of pointers) {
    if (
      typeof pointer.uidValidity === 'number' &&
      Number.isInteger(pointer.uidValidity) &&
      pointer.uidValidity > 0
    ) {
      ids.push(imapMessageId(pointer.accountId, folder, pointer.uid, pointer.uidValidity))
    } else {
      // A legacy pointer can only be matched by its exact legacy mirror id; if
      // the mirror row was migrated to a four-part id, the reference cannot be
      // proven to belong to that generation and is not used to hide anything.
      ids.push(imapMessageId(pointer.accountId, folder, pointer.uid))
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


/**
 * Rewrite legacy relay copy pointers (`imap:<acc>:<providerFolder>:<uid>`) to
 * the current pointer format carrying UIDVALIDITY.
 *
 * A legacy pointer is only updated when its mirror row still belongs to the
 * same copy, proven by matching the stored Message-ID of the relay message
 * (`messages.message_id`) with the mirror row's Message-ID. Pointers without a
 * verifiable Message-ID are left untouched (and stay fail-closed). The function
 * is called once per folder after migration and also repairs databases that
 * were already migrated without updating the pointers.
 */
export async function repairLegacyRelayPointers(
  env: Env,
  accountId: string,
  folder: 'sent' | 'draft',
): Promise<{ repaired: number; skipped: number }> {
  let repaired = 0
  let skipped = 0
  let afterId = ''
  for (;;) {
    let rows: { id: string; storage_key: string; message_id: string | null }[]
    try {
      const result = await env.DB.prepare(
        `SELECT id, storage_key, message_id FROM messages
          WHERE folder = ?
            AND storage_driver = 'imap'
            AND storage_key LIKE ?
            AND (length(storage_key) - length(replace(storage_key, ':', ''))) = 3
            AND id > ?
          ORDER BY id ASC LIMIT 500`,
      )
        .bind(folder, `imap:${accountId}:%`, afterId)
        .all<{ id: string; storage_key: string; message_id: string | null }>()
      rows = result.results
    } catch (error) {
      if (isSchemaError(error)) {
        return { repaired, skipped }
      }
      throw error
    }
    if (rows.length === 0) {
      break
    }
    const parsed = rows.map((row) => ({
      row,
      pointer: parseImapPointer(row.storage_key),
    }))
    const uids = [
      ...new Set(
        parsed
          .map((item) => item.pointer?.uid)
          .filter((uid): uid is number => typeof uid === 'number' && Number.isInteger(uid) && uid > 0),
      ),
    ]
    const mirrorRows = new Map<
      number,
      { uid_validity: number | null; message_id: string | null }
    >()
    if (uids.length > 0) {
      try {
        const mirrors = await env.DB.prepare(
          `SELECT uid, uid_validity, message_id FROM imap_messages
            WHERE account_id = ? AND folder = ?
              AND uid IN (SELECT value FROM json_each(?))
              AND uid_validity IS NOT NULL`,
        )
          .bind(accountId, folder, JSON.stringify(uids))
          .all<{ uid: number; uid_validity: number | null; message_id: string | null }>()
        for (const mirror of mirrors.results) {
          mirrorRows.set(mirror.uid, mirror)
        }
      } catch (error) {
        if (!isSchemaError(error)) {
          throw error
        }
      }
    }
    const updates: D1PreparedStatement[] = []
    const updateTargets: { id: string; oldKey: string }[] = []
    for (const item of parsed) {
      const pointer = item.pointer
      if (!pointer || pointer.accountId !== accountId || !pointer.uidValidity) {
        if (pointer && pointer.accountId === accountId && !pointer.uidValidity) {
          const mirror = mirrorRows.get(pointer.uid)
          const relayMessageId = normalizeMessageId(item.row.message_id)
          const mirrorMessageId = normalizeMessageId(mirror?.message_id)
          if (
            mirror &&
            mirror.uid_validity &&
            mirror.uid_validity > 0 &&
            relayMessageId &&
            relayMessageId === mirrorMessageId
          ) {
            updates.push(
              env.DB.prepare(
                'UPDATE messages SET storage_key = ? WHERE id = ? AND storage_key = ?',
              ).bind(
                encodeImapPointer({
                  accountId: pointer.accountId,
                  folder: pointer.folder,
                  uid: pointer.uid,
                  uidValidity: mirror.uid_validity,
                }),
                item.row.id,
                item.row.storage_key,
              ),
            )
            updateTargets.push({ id: item.row.id, oldKey: item.row.storage_key })
            continue
          }
          skipped += 1
        }
        continue
      }
    }
    if (updates.length > 0) {
      const results = await env.DB.batch(updates)
      for (const result of results) {
        if ((result.meta?.changes ?? 0) > 0) {
          repaired += 1
        } else {
          // The row changed concurrently (e.g. the draft was saved again with a
          // new pointer): leave that newer value untouched.
          skipped += 1
        }
      }
    }
    if (rows.length < 500) {
      break
    }
    afterId = rows[rows.length - 1].id
  }
  return { repaired, skipped }
}
