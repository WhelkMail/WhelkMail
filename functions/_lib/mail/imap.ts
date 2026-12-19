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
  uid: number | null
  uidValidity: number | null
}

interface AppendBaseline {
  uidValidity: number | null
  uidNext: number | null
}

function headerMessageId(message: Uint8Array): string | null {
  const head = new TextDecoder().decode(
    message.subarray(0, Math.min(message.byteLength, 64 * 1024)),
  )
  const separator = head.search(/\r?\n\r?\n/)
  const headers = separator >= 0 ? head.slice(0, separator) : head
  const unfolded = headers.replace(/\r?\n[ \t]+/g, ' ')
  const match = unfolded.match(/^message-id:\s*(.+)$/im)
  const value = match?.[1]?.trim()
  if (!value) {
    return null
  }
  return value.replace(/^<|>$/g, '')
}

async function readAppendBaseline(
  connection: ImapConnection,
  folder: string,
): Promise<AppendBaseline | null> {
  try {
    const details = await connection.selectWithDetails(folder)
    return { uidValidity: details.uidValidity, uidNext: details.uidNext }
  } catch {
    return null
  }
}

/**
 * Servers without UIDPLUS do not return APPENDUID. Never guess the UID from
 * `uidNext - 1` or from the highest existing UID: another client appending to
 * the same folder at the same time would make WhelkMail edit or delete the
 * wrong message. Look instead for the unique identifier we just appended (its
 * Message-ID, or a single new UID above the pre-append UIDNEXT) and refuse the
 * operation when the answer is ambiguous.
 */
export async function resolveAppendedUid(
  connection: ImapConnection,
  folder: string,
  message: Uint8Array,
  baseline: AppendBaseline | null,
): Promise<{ uid: number; uidValidity: number | null }> {
  const details = await connection.selectWithDetails(folder)
  const uidValidity = details.uidValidity ?? baseline?.uidValidity ?? null
  const uidNext = baseline?.uidNext ?? null
  const after = (uids: number[]): number[] =>
    uidNext ? uids.filter((uid) => uid >= uidNext) : uids

  const messageId = headerMessageId(message)
  if (messageId) {
    const matches = after(await connection.searchHeader('Message-ID', messageId))
    if (matches.length === 1) {
      return { uid: matches[0], uidValidity }
    }
    if (matches.length > 1) {
      throw new ImapError(
        'APPEND succeeded, but its UID could not be identified safely: multiple messages share the same Message-ID',
      )
    }
  }
  if (uidNext) {
    const candidates = after(await connection.searchUids(`${uidNext}:*`))
    if (candidates.length === 1) {
      return { uid: candidates[0], uidValidity }
    }
  }
  throw new ImapError(
    'APPEND succeeded, but the server did not return APPENDUID and the new message could not be identified safely; refusing to use a guessed UID',
  )
}

async function appendWithCreate(
  connection: ImapConnection,
  preferred: string,
  message: Uint8Array,
  flags: string,
  kind: 'sent' | 'draft',
): Promise<AppendTarget> {
  let lastError: unknown = null
  for (const folder of folderCandidates(preferred, kind)) {
    try {
      const baseline = await readAppendBaseline(connection, folder)
      const result = await connection.append(folder, message, flags)
      if (result.uid) {
        const uidValidity =
          result.uidValidity ??
          baseline?.uidValidity ??
          (await connection.selectWithDetails(folder)).uidValidity
        return { folder, uid: result.uid, uidValidity }
      }
      const resolved = await resolveAppendedUid(connection, folder, message, baseline)
      return { folder, uid: resolved.uid, uidValidity: resolved.uidValidity }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (error instanceof ImapError && /could not be identified|APPEND succeeded/i.test(detail)) {
        throw error
      }
      if (!MISSING_FOLDER.test(detail)) {
        throw error
      }
      lastError = error
      try {
        await connection.create(folder)
      } catch {
        // It may already exist or the server may not allow CREATE; retry anyway.
      }
      try {
        const baseline = await readAppendBaseline(connection, folder)
        const result = await connection.append(folder, message, flags)
        if (result.uid) {
          const uidValidity =
            result.uidValidity ??
            baseline?.uidValidity ??
            (await connection.selectWithDetails(folder)).uidValidity
          return { folder, uid: result.uid, uidValidity }
        }
        const resolved = await resolveAppendedUid(connection, folder, message, baseline)
        return { folder, uid: resolved.uid, uidValidity: resolved.uidValidity }
      } catch (retryError) {
        const retryDetail = retryError instanceof Error ? retryError.message : String(retryError)
        if (retryError instanceof ImapError && /could not be identified|APPEND succeeded/i.test(retryDetail)) {
          throw retryError
        }
        if (!MISSING_FOLDER.test(retryDetail)) {
          throw retryError
        }
        lastError = retryError
      }
    }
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
export class UidValidityChangedError extends Error {
  readonly code = 'uidvalidity_changed'
  readonly expected: number | null
  readonly actual: number | null

  constructor(folder: string, expected: number | null, actual: number | null) {
    super(
      `UIDVALIDITY of folder "${folder}" changed (expected ${expected ?? 'unknown'}, server reported ${actual ?? 'none'}); run a new sync before retrying`,
    )
    this.expected = expected
    this.actual = actual
  }
}

export async function selectVerified(
  connection: ImapConnection,
  folder: string,
  expectedUidValidity?: number | null,
): Promise<{ uidValidity: number | null; uidNext: number | null; exists: number | null }> {
  const details = await connection.selectWithDetails(folder)
  if (
    expectedUidValidity !== null &&
    expectedUidValidity !== undefined &&
    details.uidValidity !== expectedUidValidity
  ) {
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
): Promise<{ folder: string; uid: number; uidValidity: number | null }> {
  return withImap(env, account, async (connection) => {
    const folder = await resolveSentFolder(connection, account, env)
    const result = await appendWithCreate(connection, folder, message, '(\\Seen)', 'sent')
    if (!result.uid) {
      throw new Error('Message not found after APPEND')
    }
    return { folder: result.folder, uid: result.uid, uidValidity: result.uidValidity }
  })
}

export async function saveDraft(
  env: Env,
  account: AccountRow,
  message: Uint8Array,
): Promise<{ folder: string; uid: number; uidValidity: number | null }> {
  return withImap(env, account, async (connection) => {
    const folder = await resolveDraftsFolder(connection, account, env)
    const result = await appendWithCreate(connection, folder, message, '(\\Draft \\Seen)', 'draft')
    if (!result.uid) {
      throw new Error('Message not found after APPEND')
    }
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
  folderName: string,
  message: Uint8Array,
): Promise<void> {
  await withImap(env, account, async (connection) => {
    await connection.append(folderName, message, '(\\Seen)')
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
