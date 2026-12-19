/**
 * Pointer to a copy of a relay message kept in an IMAP mailbox instead of an
 * object archive. Stored in `messages.storage_key`.
 *
 * Format: `imap:<accountId>:<encodedFolder>:<uid>` or, for copies written by
 * this version, `imap:<accountId>:<encodedFolder>:<uid>:<uidValidity>`.
 * `accountId` is a UUID (no colons) and the folder is percent-encoded, so the
 * parts can always be split on `:`.
 *
 * The UIDVALIDITY is part of the identity: when a provider recreates a folder
 * and renumbers its UIDs, a pointer of the previous generation must not resolve
 * to a completely different message. Pointers written before the field existed
 * stay readable; their validity is verified from the mirror row when possible.
 */
const POINTER_PREFIX = 'imap:'

export interface ImapCopyPointer {
  accountId: string
  folder: string
  uid: number
  uidValidity?: number | null
}

export function encodeImapPointer(pointer: ImapCopyPointer): string {
  const base = `${POINTER_PREFIX}${pointer.accountId}:${encodeURIComponent(pointer.folder)}:${pointer.uid}`
  if (pointer.uidValidity && Number.isInteger(pointer.uidValidity) && pointer.uidValidity > 0) {
    return `${base}:${pointer.uidValidity}`
  }
  return base
}

export function parseImapPointer(key: string | null | undefined): ImapCopyPointer | null {
  if (!key || !key.startsWith(POINTER_PREFIX)) {
    return null
  }
  const parts = key.slice(POINTER_PREFIX.length).split(':')
  if (parts.length !== 3 && parts.length !== 4) {
    return null
  }
  const [accountId, folder, uidRaw, validityRaw] = parts
  const uid = Number(uidRaw)
  if (!accountId || !folder || !Number.isInteger(uid) || uid <= 0) {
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
  try {
    const decodedFolder = decodeURIComponent(folder)
    return uidValidity === undefined
      ? { accountId, folder: decodedFolder, uid }
      : { accountId, folder: decodedFolder, uid, uidValidity }
  } catch {
    return null
  }
}
