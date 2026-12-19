import type { Folder } from '../../../shared/types'
import { isFolderKey } from '../../../shared/folders'
import { parseImapPointer } from '../../../shared/relay-copy'
import { toBase64Url } from '../crypto'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * Identity of a mirrored IMAP message.
 *
 * New ids include the folder's UIDVALIDITY: RFC 3501 says a UID identifies a
 * message permanently only together with the UIDVALIDITY of the mailbox, so a
 * reference from before the provider recreated the folder must not resolve to
 * another message that happens to reuse the same UID. The three-part form
 * (`i_<account>.<folder>.<uid>`) is still parsed for rows written by older
 * versions and existing tests.
 */
export function imapMessageId(
  accountId: string,
  folder: Folder,
  uid: number,
  uidValidity?: number | null,
): string {
  const base = `i_${accountId}.${toBase64Url(encoder.encode(folder))}.${uid}`
  if (uidValidity && Number.isInteger(uidValidity) && uidValidity > 0) {
    return `${base}.${uidValidity}`
  }
  return base
}

/** Every mirrored message id of a folder, for deleting the old generation. */
export function imapMessageIdPrefix(accountId: string, folder: Folder): string {
  return `i_${accountId}.${toBase64Url(encoder.encode(folder))}.`
}

export interface ParsedImapMessageId {
  accountId: string
  folder: Folder
  uid: number
  /** Present on ids written by this version; absent on legacy three-part ids. */
  uidValidity?: number
}

export function parseImapMessageId(id: string): ParsedImapMessageId | null {
  if (!id.startsWith('i_')) {
    return null
  }
  const parts = id.slice(2).split('.')
  if (parts.length !== 3 && parts.length !== 4) {
    return null
  }
  const [accountId, folderEncoded, uidRaw, validityRaw] = parts
  const uid = Number(uidRaw)
  if (!accountId || !folderEncoded || !Number.isFinite(uid)) {
    return null
  }
  let uidValidity: number | undefined
  if (parts.length === 4) {
    const validity = Number(validityRaw)
    if (!Number.isInteger(validity) || validity <= 0) {
      return null
    }
    uidValidity = validity
  }
  let folder = ''
  try {
    const normalized = folderEncoded.replace(/-/g, '+').replace(/_/g, '/')
    const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
    folder = decoder.decode(Uint8Array.from(atob(normalized + padding), (char) => char.charCodeAt(0)))
  } catch {
    return null
  }
  if (!isFolderKey(folder)) {
    return null
  }
  return uidValidity === undefined
    ? { accountId, folder, uid }
    : { accountId, folder, uid, uidValidity }
}

export function relayMessageId(id: string): string {
  return `r_${id}`
}

export function parseRelayMessageId(id: string): string | null {
  return id.startsWith('r_') ? id.slice(2) : null
}

/**
 * Mirror ids of the copies that a relay account keeps in another mailbox.
 *
 * A relay copy is listed from its `messages` row; the mailbox copy is mirrored
 * as a normal message of the target account, so its id is filtered out of the
 * folder list and of searches. Non-pointer storage keys (Drive/R2 objects) are
 * ignored.
 */
export function mirrorIdsFromPointers(
  keys: Array<string | null | undefined>,
  folder: 'sent' | 'draft',
): string[] {
  const ids: string[] = []
  for (const key of keys) {
    const pointer = parseImapPointer(key)
    if (pointer) {
      ids.push(imapMessageId(pointer.accountId, folder, pointer.uid, pointer.uidValidity ?? null))
    }
  }
  return ids
}

export function draftMirrorIdsFromPointers(
  keys: Array<string | null | undefined>,
): string[] {
  return mirrorIdsFromPointers(keys, 'draft')
}

export function sentMirrorIdsFromPointers(
  keys: Array<string | null | undefined>,
): string[] {
  return mirrorIdsFromPointers(keys, 'sent')
}
