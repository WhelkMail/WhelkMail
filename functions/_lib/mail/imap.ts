import type { Folder, FolderInfo } from '../../../shared/types'
import { customFolderKey, customFolderName, SPECIAL_FOLDERS, type SpecialFolder } from '../../../shared/folders'
import type { AccountRow } from '../db'
import type { Env } from '../env'
import {
  ImapConnection,
  ImapError,
  type ImapConfig,
  type ImapHeader,
  type ImapSecurity,
} from '../imap/client'
import { getMailCredentials } from './credentials'
import { RESTORE_HEADER, restoreTokenFromHeader } from './restore-token'
import {
  AppendIdentificationError,
  UidValidityChangedError,
  UidValidityUnverifiedError,
} from './errors'

function configOf(account: AccountRow): ImapConfig {
  if (!account.imap_host || !account.imap_port || !account.imap_security) {
    throw new Error('IMAP configuration is missing')
  }
  return {
    host: account.imap_host,
    port: account.imap_port,
    security: account.imap_security as ImapSecurity,
  }
}

export async function withImap<T>(
  env: Env,
  account: AccountRow,
  handler: (connection: ImapConnection) => Promise<T>,
): Promise<T> {
  const credentials = await getMailCredentials(env, account)
  const connection = await ImapConnection.open(configOf(account))
  try {
    if (credentials.mode === 'oauth2') {
      await connection.authenticateXoauth2(credentials.username, credentials.accessToken ?? '')
    } else {
      await connection.login(credentials.username, credentials.password ?? '')
    }
    return await handler(connection)
  } finally {
    await connection.logout()
  }
}

async function resolveSpecialFolder(
  connection: ImapConnection,
  flag: string,
  fallback: string,
  namePattern?: RegExp,
): Promise<string> {
  try {
    const folders = await connection.listFolders()
    const special = folders.find((folder) =>
      folder.flags.some((item) => item.toLowerCase() === flag.toLowerCase()),
    )
    if (special) {
      return special.name
    }
    if (namePattern) {
      const named = folders.find((folder) => namePattern.test(folder.name))
      if (named) {
        return named.name
      }
    }
  } catch {
    // fall back
  }
  return fallback
}

async function persistFolder(
  env: Env,
  account: AccountRow,
  field: 'sent_folder' | 'drafts_folder' | 'spam_folder',
  value: string,
): Promise<void> {
  const current =
    field === 'sent_folder'
      ? account.sent_folder
      : field === 'drafts_folder'
        ? account.drafts_folder
        : account.spam_folder
  if (current === value) {
    return
  }
  try {
    await env.DB.prepare(`UPDATE accounts SET ${field} = ? WHERE id = ?`)
      .bind(value, account.id)
      .run()
    if (field === 'sent_folder') {
      account.sent_folder = value
    } else if (field === 'drafts_folder') {
      account.drafts_folder = value
    } else {
      account.spam_folder = value
    }
  } catch {
    // Folder resolution must keep working even if the schema is outdated.
  }
}

export async function resolveSentFolder(
  connection: ImapConnection,
  account: AccountRow,
  env?: Env,
): Promise<string> {
  if (account.sent_folder && account.sent_folder !== 'Sent') {
    return account.sent_folder
  }
  const resolved = await resolveSpecialFolder(
    connection,
    '\\Sent',
    account.sent_folder || 'Sent',
    /(^|[./])(sent|sent items|sent mail|sent messages|inviati|inviate|invio|posta inviata|inviata)$/i,
  )
  if (env) {
    await persistFolder(env, account, 'sent_folder', resolved)
  }
  return resolved
}

export async function resolveDraftsFolder(
  connection: ImapConnection,
  account?: AccountRow,
  env?: Env,
): Promise<string> {
  if (account?.drafts_folder) {
    return account.drafts_folder
  }
  const resolved = await resolveSpecialFolder(
    connection,
    '\\Drafts',
    account?.drafts_folder || 'Drafts',
    /(^|[./])(draft|drafts|draft messages|bozza|bozze)$/i,
  )
  if (env && account) {
    await persistFolder(env, account, 'drafts_folder', resolved)
  }
  return resolved
}

export async function resolveSpamFolder(
  connection: ImapConnection,
  account?: AccountRow,
  env?: Env,
): Promise<string> {
  if (account?.spam_folder) {
    return account.spam_folder
  }
  const resolved = await resolveSpecialFolder(
    connection,
    '\\Junk',
    account?.spam_folder || 'Spam',
    /(^|[./])(spam|junk|junk e-?mail|bulk mail|posta indesiderata|indesiderata|spazzatura)$/i,
  )
  if (env && account) {
    await persistFolder(env, account, 'spam_folder', resolved)
  }
  return resolved
}

export async function resolveTrashFolder(connection: ImapConnection): Promise<string> {
  return resolveSpecialFolder(
    connection,
    '\\Trash',
    'Trash',
    /(^|[./])(trash|deleted items|deleted messages|bin|cestino|posta eliminata|eliminati)$/i,
  )
}

export const MISSING_FOLDER = /TRYCREATE|NONEXISTENT|doesn't exist|does not exist|Mailbox doesn't exist/i

function uniqueFolders(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

function folderCandidates(preferred: string, kind: 'sent' | 'draft'): string[] {
  const names =
    kind === 'sent'
      ? [
          preferred,
          `INBOX.${preferred}`,
          `INBOX/${preferred}`,
          'Sent',
          'INBOX.Sent',
          'INBOX/Sent',
          'Sent Items',
          'INBOX.Sent Items',
          'Sent Mail',
          'INBOX.Sent Mail',
          'Sent Messages',
          'INBOX.Sent Messages',
          'Posta inviata',
          'INBOX.Posta inviata',
          'Inviati',
          'INBOX.Inviati',
          'Inviate',
          'INBOX.Inviate',
        ]
      : [
          preferred,
          `INBOX.${preferred}`,
          `INBOX/${preferred}`,
          'Drafts',
          'INBOX.Drafts',
          'INBOX/Drafts',
          'Bozze',
          'INBOX.Bozze',
          'Bozza',
          'INBOX.Bozza',
          'Draft',
          'INBOX.Draft',
        ]
  return uniqueFolders(names)
}

interface AppendTarget {
  folder: string
  uid: number
  uidValidity: number
  messageId: string
}

interface AppendBaseline {
  uidValidity: number
  uidNext: number
}

function messageIdFromHeaders(headers: string): string | null {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, ' ')
  const match = unfolded.match(/^message-id:\s*(.+)$/im)
  const value = match?.[1]?.trim()
  if (!value) {
    return null
  }
  return value.replace(/^<|>$/g, '').trim()
}

function headerMessageId(message: Uint8Array): string | null {
  const head = new TextDecoder().decode(
    message.subarray(0, Math.min(message.byteLength, 64 * 1024)),
  )
  const separator = head.search(/\r?\n\r?\n/)
  const headers = separator >= 0 ? head.slice(0, separator) : head
  return messageIdFromHeaders(headers)
}

/**
 * Return MIME bytes carrying a Message-ID and its value.
 *
 * A unique Message-ID is the identifier used to find the appended copy when
 * the server has no UIDPLUS; generating one when a raw payload lacks it makes
 * every append identifiable without ever guessing a UID. The header is added
 * to the bytes actually appended, so the mailbox copy carries it too.
 */
export function ensureMessageId(message: Uint8Array): { bytes: Uint8Array; messageId: string } {
  const existing = headerMessageId(message)
  if (existing) {
    return { bytes: message, messageId: existing }
  }
  const messageId = `whelkmail-${crypto.randomUUID()}@whelkmail.local`
  const header = new TextEncoder().encode(`Message-ID: <${messageId}>\r\n`)
  const bytes = new Uint8Array(header.byteLength + message.byteLength)
  bytes.set(header, 0)
  bytes.set(message, header.byteLength)
  return { bytes, messageId }
}

async function readAppendBaseline(
  connection: ImapConnection,
  folder: string,
): Promise<AppendBaseline | null> {
  try {
    const details = await connection.selectWithDetails(folder)
    if (
      typeof details.uidValidity !== 'number' ||
      !Number.isInteger(details.uidValidity) ||
      details.uidValidity <= 0 ||
      typeof details.uidNext !== 'number' ||
      !Number.isInteger(details.uidNext) ||
      details.uidNext <= 0
    ) {
      return null
    }
    return { uidValidity: details.uidValidity, uidNext: details.uidNext }
  } catch {
    return null
  }
}

/**
 * Identify an appended message without APPENDUID.
 *
 * The Message-ID must match exactly one message in the new UID range (UIDs at
 * or above the pre-append UIDNEXT). If the server cannot show a unique match,
 * throw AppendIdentificationError: the APPEND did succeed, but the copy's UID
 * is unknown and must never be guessed for a later edit or delete. UIDVALIDITY
 * is also re-checked against the pre-append baseline.
 */
export async function resolveAppendedUid(
  connection: ImapConnection,
  folder: string,
  messageId: string,
  baseline: AppendBaseline | null,
  after?: { uidValidity: number | null },
): Promise<{ uid: number; uidValidity: number }> {
  if (!baseline) {
    throw new AppendIdentificationError(
      'APPEND succeeded, but the folder state was not read before appending; refusing to guess the new UID',
    )
  }
  const details = after ?? (await connection.selectWithDetails(folder))
  if (details.uidValidity !== baseline.uidValidity) {
    throw new UidValidityChangedError(folder, baseline.uidValidity, details.uidValidity)
  }
  if (!messageId) {
    throw new AppendIdentificationError(
      'APPEND succeeded, but the appended message has no Message-ID to identify it',
    )
  }
  const candidates = (await connection.searchHeader('Message-ID', messageId)).filter(
    (uid) => uid >= baseline.uidNext,
  )
  if (candidates.length === 0) {
    throw new AppendIdentificationError(
      'APPEND succeeded, but the server did not return APPENDUID and the appended message could not be found by Message-ID',
    )
  }
  // IMAP SEARCH HEADER is a substring match: fetch the candidates' headers and
  // require the exact Message-ID value, not just one that contains it.
  let headers: ImapHeader[]
  try {
    headers = await connection.fetchHeaders(candidates)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new AppendIdentificationError(
      `APPEND succeeded, but the headers of the Message-ID candidates could not be read (${detail})`,
    )
  }
  const exact = headers.filter(
    (header) => messageIdFromHeaders(header.header) === messageId,
  )
  if (exact.length === 0) {
    throw new AppendIdentificationError(
      'APPEND succeeded, but no candidate message has the exact Message-ID that was appended',
    )
  }
  if (exact.length > 1) {
    throw new AppendIdentificationError(
      'APPEND succeeded, but multiple messages have the exact appended Message-ID',
    )
  }
  return { uid: exact[0].uid, uidValidity: baseline.uidValidity }
}

async function finalizeAppend(
  connection: ImapConnection,
  folder: string,
  prepared: { bytes: Uint8Array; messageId: string },
  baseline: AppendBaseline,
  result: { uid: number | null; uidValidity: number | null },
): Promise<AppendTarget> {
  let details: { uidValidity: number | null }
  try {
    details = await connection.selectWithDetails(folder)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new AppendIdentificationError(
      `APPEND succeeded in "${folder}", but its UIDVALIDITY could not be checked after the append (${detail}); refusing to use a guessed UID`,
    )
  }
  if (details.uidValidity !== baseline.uidValidity) {
    throw new UidValidityChangedError(folder, baseline.uidValidity, details.uidValidity)
  }
  if (result.uid !== null) {
    if (result.uidValidity !== null && result.uidValidity !== baseline.uidValidity) {
      throw new UidValidityChangedError(folder, baseline.uidValidity, result.uidValidity)
    }
    if (result.uid < baseline.uidNext) {
      throw new AppendIdentificationError(
        `APPEND succeeded in "${folder}", but the server returned UID ${result.uid} below the pre-append UIDNEXT ${baseline.uidNext}`,
      )
    }
    return {
      folder,
      uid: result.uid,
      uidValidity: baseline.uidValidity,
      messageId: prepared.messageId,
    }
  }
  const resolved = await resolveAppendedUid(
    connection,
    folder,
    prepared.messageId,
    baseline,
    details,
  )
  return {
    folder,
    uid: resolved.uid,
    uidValidity: resolved.uidValidity,
    messageId: prepared.messageId,
  }
}

async function appendWithCreate(
  connection: ImapConnection,
  preferred: string,
  message: Uint8Array,
  flags: string,
  kind: 'sent' | 'draft',
): Promise<AppendTarget> {
  let lastError: unknown = null
  const prepared = ensureMessageId(message)
  for (const folder of folderCandidates(preferred, kind)) {
    let baseline = await readAppendBaseline(connection, folder)
    if (!baseline) {
      try {
        await connection.create(folder)
      } catch {
        // It may already exist or the server may not allow CREATE; retry anyway.
      }
      baseline = await readAppendBaseline(connection, folder)
    }
    if (!baseline) {
      lastError = new ImapError(`Cannot read UIDVALIDITY/UIDNEXT of "${folder}" before APPEND`)
      continue
    }
    let result: { uid: number | null; uidValidity: number | null }
    try {
      result = await connection.append(folder, prepared.bytes, flags)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (!MISSING_FOLDER.test(detail)) {
        throw error
      }
      lastError = error
      try {
        await connection.create(folder)
      } catch {
        // It may already exist or the server may not allow CREATE; retry anyway.
      }
      baseline = await readAppendBaseline(connection, folder)
      if (!baseline) {
        throw new ImapError(`Cannot read UIDVALIDITY/UIDNEXT of "${folder}" before APPEND`)
      }
      result = await connection.append(folder, prepared.bytes, flags)
    }
    // The APPEND succeeded: never retry another candidate folder (that would
    // create a duplicate). Fail with the precise error instead.
    return finalizeAppend(connection, folder, prepared, baseline, result)
  }
  let available = ''
  try {
    available = (await connection.listFolders())
      .slice(0, 30)
      .map((folder) => folder.name)
      .join(', ')
  } catch {
    // ignore
  }
  const detail = lastError instanceof Error ? lastError.message : 'Folder not available'
  throw new Error(
    available ? `${detail} | Available folders: ${available}` : detail,
  )
}

/**
 * UIDVALIDITY validation after SELECT.
 *
 * A message reference (and a relay copy pointer) carries the UIDVALIDITY it
 * was written under. When the provider recreated the folder and renumbered its
 * UIDs, the same UID belongs to another message: the operation must stop and
 * let the next sync rebuild the mirror instead of acting on the wrong mail.
 */
export { UidValidityChangedError } from './errors'

export async function selectVerified(
  connection: ImapConnection,
  folder: string,
  expectedUidValidity?: number | null,
): Promise<{ uidValidity: number | null; uidNext: number | null; exists: number | null }> {
  if (
    typeof expectedUidValidity !== 'number' ||
    !Number.isInteger(expectedUidValidity) ||
    expectedUidValidity <= 0
  ) {
    throw new UidValidityUnverifiedError(folder)
  }
  const details = await connection.selectWithDetails(folder)
  if (details.uidValidity !== expectedUidValidity) {
    throw new UidValidityChangedError(folder, expectedUidValidity, details.uidValidity)
  }
  return details
}

async function targetFolder(
  env: Env,
  connection: ImapConnection,
  account: AccountRow,
  folder: Folder,
): Promise<string> {
  if (folder === 'inbox') {
    return 'INBOX'
  }
  if (folder === 'sent') {
    return resolveSentFolder(connection, account, env)
  }
  if (folder === 'spam') {
    return resolveSpamFolder(connection, account, env)
  }
  if (folder === 'draft') {
    return resolveDraftsFolder(connection, account, env)
  }
  return customFolderName(folder) ?? folder
}

function specialAliasOf(
  name: string,
  flags: string[],
  account: AccountRow,
): SpecialFolder | null {
  const lowerFlags = flags.map((flag) => flag.toLowerCase())
  const has = (flag: string) => lowerFlags.includes(flag)
  if (has('\\inbox') || name.toUpperCase() === 'INBOX') {
    return 'inbox'
  }
  if (has('\\sent')) {
    return 'sent'
  }
  if (has('\\drafts')) {
    return 'draft'
  }
  if (has('\\junk') || has('\\spam')) {
    return 'spam'
  }
  if (account.sent_folder && name === account.sent_folder) {
    return 'sent'
  }
  if (account.drafts_folder && name === account.drafts_folder) {
    return 'draft'
  }
  if (account.spam_folder && name === account.spam_folder) {
    return 'spam'
  }
  // Providers without SPECIAL-USE still use these conventional names.
  const base = (name.split('/').pop() ?? name).trim().toLowerCase()
  if (base === 'sent' || base === 'sent items' || base === 'sent mail' || base === 'sent messages') {
    return 'sent'
  }
  if (base === 'draft' || base === 'drafts') {
    return 'draft'
  }
  if (base === 'spam' || base === 'junk' || base === 'junk email' || base === 'bulk mail') {
    return 'spam'
  }
  return null
}

const SPECIAL_ORDER = new Map(SPECIAL_FOLDERS.map((folder, index) => [folder, index]))

function folderSortKey(folder: FolderInfo): [number, string] {
  return [folder.special ? (SPECIAL_ORDER.get(folder.special) ?? 0) : SPECIAL_FOLDERS.length, folder.name.toLowerCase()]
}

/** Every selectable mailbox on the provider, with its alias when it has one. */
export async function listMailFolders(env: Env, account: AccountRow): Promise<FolderInfo[]> {
  return withImap(env, account, async (connection) => {
    const folders = await connection.listFolders()
    const seen = new Set<string>()
    const result: FolderInfo[] = []
    for (const folder of folders) {
      const special = specialAliasOf(folder.name, folder.flags, account)
      const key = special ?? customFolderKey(folder.name)
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
      result.push({
        key,
        name: folder.name,
        flags: folder.flags,
        special,
        selectable: !folder.flags.some((flag) => flag.toLowerCase() === '\\noselect'),
      })
    }
    if (!seen.has('inbox')) {
      result.unshift({ key: 'inbox', name: 'INBOX', flags: [], special: 'inbox', selectable: true })
    }
    return result.sort((left, right) => {
      const [leftGroup, leftName] = folderSortKey(left)
      const [rightGroup, rightName] = folderSortKey(right)
      return leftGroup === rightGroup ? leftName.localeCompare(rightName) : leftGroup - rightGroup
    })
  })
}

export async function createMailFolder(
  env: Env,
  account: AccountRow,
  name: string,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    await connection.create(name)
  })
}

export async function resolveFolderName(
  env: Env,
  connection: ImapConnection,
  account: AccountRow,
  folder: Folder,
): Promise<string> {
  return targetFolder(env, connection, account, folder)
}

async function selectForRead(
  connection: ImapConnection,
  folder: string,
  allowCreate: boolean,
): Promise<{ uidValidity: number | null; uidNext: number | null; exists: number | null } | null> {
  try {
    return await connection.selectWithDetails(folder)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (!MISSING_FOLDER.test(detail)) {
      throw error
    }
    if (!allowCreate) {
      throw error
    }
    try {
      await connection.create(folder)
    } catch {
      // ignore; try selecting again in case it already exists
    }
    try {
      return await connection.selectWithDetails(folder)
    } catch {
      return null
    }
  }
}

export async function listFolder(
  env: Env,
  account: AccountRow,
  folder: Folder,
  limit = 30,
): Promise<ImapHeader[]> {
  return withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    const selected = await selectForRead(connection, target, folder !== 'inbox')
    if (!selected) {
      return []
    }
    let uids = await connection.searchRecentUids(limit, selected.uidNext)
    if (uids.length === 0 && (selected.exists ?? 1) > 0) {
      uids = (await connection.searchAll()).slice(-limit)
    }
    const headers = await connection.fetchHeaders(uids)
    return headers.map((header) => ({ ...header, uidValidity: selected.uidValidity }))
  })
}

export async function listFolderByUids(
  env: Env,
  account: AccountRow,
  folder: Folder,
  uids: number[],
): Promise<ImapHeader[]> {
  if (uids.length === 0) {
    return []
  }
  return withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    const selected = await selectForRead(connection, target, false)
    if (!selected) {
      return []
    }
    const headers = await connection.fetchHeaders(uids)
    return headers.map((header) => ({ ...header, uidValidity: selected.uidValidity }))
  })
}

export async function fetchMessage(
  env: Env,
  account: AccountRow,
  folder: Folder,
  uid: number,
  markRead = false,
  expectedUidValidity?: number | null,
): Promise<Uint8Array> {
  return withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    await selectVerified(connection, target, expectedUidValidity)
    return connection.fetchFull(uid, markRead && folder !== 'draft')
  })
}

export async function markMessageSeen(
  env: Env,
  account: AccountRow,
  folder: Folder,
  uid: number,
  expectedUidValidity?: number | null,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    await selectVerified(connection, target, expectedUidValidity)
    await connection.markSeen(uid)
  })
}

export async function markMessagesSeen(
  env: Env,
  account: AccountRow,
  folder: Folder,
  uids: number[],
  seen: boolean,
  expectedUidValidity?: number | null,
): Promise<void> {
  if (uids.length === 0) {
    return
  }
  await withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    await selectVerified(connection, target, expectedUidValidity)
    await connection.setSeen(uids, seen)
  })
}

export async function markFolderSeen(
  env: Env,
  account: AccountRow,
  folder: Folder,
  seen: boolean,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    await connection.select(target)
    await connection.setFolderSeen(seen)
  })
}

export async function appendToSent(
  env: Env,
  account: AccountRow,
  message: Uint8Array,
): Promise<{ folder: string; uid: number; uidValidity: number }> {
  return withImap(env, account, async (connection) => {
    const folder = await resolveSentFolder(connection, account, env)
    const result = await appendWithCreate(connection, folder, message, '(\\Seen)', 'sent')
    return { folder: result.folder, uid: result.uid, uidValidity: result.uidValidity }
  })
}

export async function saveDraft(
  env: Env,
  account: AccountRow,
  message: Uint8Array,
): Promise<{ folder: string; uid: number; uidValidity: number }> {
  return withImap(env, account, async (connection) => {
    const folder = await resolveDraftsFolder(connection, account, env)
    const result = await appendWithCreate(connection, folder, message, '(\\Draft \\Seen)', 'draft')
    return { folder: result.folder, uid: result.uid, uidValidity: result.uidValidity }
  })
}

/**
 * Append a raw message to a mailbox folder, used to restore an archived message.
 * No follow-up operation depends on the returned UID: if the server has no
 * UIDPLUS we simply let the next sync discover the copy.
 */
export async function appendMessageToFolder(
  env: Env,
  account: AccountRow,
  folder: Folder,
  message: Uint8Array,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    const target = await targetFolder(env, connection, account, folder)
    await connection.append(target, message, '(\\Seen)')
  })
}

/**
 * Check whether a restore copy already exists on the provider in `folder`,
 * using the dedicated restore token (preferred) or an exact Message-ID match
 * as fallback for stale rows written before tokens existed. Read-only.
 */
export async function findRestoredCopyInFolder(
  env: Env,
  account: AccountRow,
  folder: Folder,
  target: { token?: string | null; messageId?: string | null },
): Promise<boolean> {
  if (!target.token && !target.messageId) {
    return false
  }
  return withImap(env, account, async (connection) => {
    const name = await targetFolder(env, connection, account, folder)
    await connection.select(name)
    const field = target.token ? RESTORE_HEADER : 'Message-ID'
    const value = target.token ?? target.messageId ?? ''
    if (!value) {
      return false
    }
    const candidates = await connection.searchHeader(field, value)
    if (candidates.length === 0) {
      return false
    }
    const headers = await connection.fetchHeaders(candidates)
    return headers.some((header) =>
      target.token
        ? restoreTokenFromHeader(header.header) === target.token
        : (messageIdFromHeaders(header.header)?.toLowerCase() ?? '') === value.toLowerCase(),
    )
  })
}

export async function fetchMessageAt(
  env: Env,
  account: AccountRow,
  folder: string,
  uid: number,
  expectedUidValidity?: number | null,
): Promise<Uint8Array> {
  return withImap(env, account, async (connection) => {
    await selectVerified(connection, folder, expectedUidValidity)
    return connection.fetchFull(uid, false)
  })
}

export async function deleteMessageAt(
  env: Env,
  account: AccountRow,
  folder: string,
  uid: number,
  expectedUidValidity?: number | null,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    await selectVerified(connection, folder, expectedUidValidity)
    await connection.deleteMessage(uid)
  })
}

export async function deleteDraft(
  env: Env,
  account: AccountRow,
  uid: number,
  expectedUidValidity?: number | null,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    const folder = await resolveDraftsFolder(connection, account, env)
    await selectVerified(connection, folder, expectedUidValidity)
    await connection.deleteMessage(uid)
  })
}

/** `inbox`, `spam`, `trash`, or a custom folder key (`c:` + encoded name). */
export type MoveTarget = string

export async function moveMessages(
  env: Env,
  account: AccountRow,
  folder: Folder,
  uids: number[],
  target: MoveTarget,
  expectedUidValidity?: number | null,
): Promise<string> {
  if (uids.length === 0) {
    return ''
  }
  return withImap(env, account, async (connection) => {
    const source = await targetFolder(env, connection, account, folder)
    await selectVerified(connection, source, expectedUidValidity)
    const destination =
      target === 'inbox'
        ? 'INBOX'
        : target === 'spam'
          ? await resolveSpamFolder(connection, account, env)
          : target === 'trash'
            ? await resolveTrashFolder(connection)
            : (customFolderName(target) ?? target)
    if (destination === source) {
      throw new Error('The destination folder is the same as the source folder')
    }
    try {
      await connection.moveMany(uids, destination)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (!MISSING_FOLDER.test(detail)) {
        throw error
      }
      try {
        await connection.create(destination)
      } catch {
        // It may already exist.
      }
      await connection.moveMany(uids, destination)
    }
    return destination
  })
}

export async function moveToTrash(
  env: Env,
  account: AccountRow,
  folder: Folder,
  uid: number,
  expectedUidValidity?: number | null,
): Promise<string> {
  return moveMessages(env, account, folder, [uid], 'trash', expectedUidValidity)
}
