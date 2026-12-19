import type { Folder } from '../../../shared/types'
import { getCachedBody, putCachedBody } from '../body-cache'
import { getAccountRow, type AccountRow, type MessageRow } from '../db'
import type { Env } from '../env'
import { isSchemaError } from '../schema'
import { archiveStorageCandidates, storageForDriver } from '../storage'
import { loadCopyBytes, parseImapPointer } from './relay-target'
import { fetchMessage } from './imap'
import { parseImapMessageId, parseRelayMessageId } from './ids'
import { parseArchiveMessageId } from '../../../shared/archive-id'

async function markMirrorRead(env: Env, id: string): Promise<boolean> {
  try {
    const row = await env.DB.prepare('SELECT unread FROM imap_messages WHERE id = ?')
      .bind(id)
      .first<{ unread: number }>()
    await env.DB.prepare(
      'UPDATE imap_messages SET unread = 0, updated_at = ? WHERE id = ?',
    )
      .bind(new Date().toISOString(), id)
      .run()
    return row ? row.unread === 1 : true
  } catch {
    // The mirror may not exist yet; the next sync will reconcile it.
    return true
  }
}

export interface LoadedRaw {
  bytes: Uint8Array
  account: AccountRow
  folder: Folder
  source: 'imap' | 'archive' | 'cache' | 'storage'
  needsSeen: boolean
  uidValidity: number | null
}

/**
 * Read the raw EML of a message from the cheapest and most durable source.
 *
 * An archived copy is looked up both from the mirror row (`archive_key`) and
 * from the independent `archived_messages` index. The index is what makes the
 * archive readable after the mirror row disappeared (retention, prune, folder
 * move) or after the message was removed from the provider: keeping the EML in
 * R2/Drive is useless if the only route to it lived on a row that is gone.
 */
export async function loadRaw(
  env: Env,
  id: string,
  markRead = false,
): Promise<LoadedRaw | null> {
  const archiveId = parseArchiveMessageId(id)
  if (archiveId) {
    let row: {
      account_id: string
      original_message_id: string
      storage_driver: string
      storage_key: string
    } | null = null
    try {
      row = await env.DB.prepare(
        `SELECT account_id, original_message_id, storage_driver, storage_key
           FROM archived_messages WHERE id = ?`,
      )
        .bind(archiveId)
        .first<{
          account_id: string
          original_message_id: string
          storage_driver: string
          storage_key: string
        }>()
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
    }
    if (!row) {
      return null
    }
    const account = await getAccountRow(env, row.account_id)
    if (!account) {
      return null
    }
    for (const archiveStorage of archiveStorageCandidates(
      env,
      account,
      row.storage_driver,
    )) {
      const object = await archiveStorage.get(row.storage_key)
      if (!object) {
        continue
      }
      const bytes = new Uint8Array(await new Response(object.body).arrayBuffer())
      const folder = parseImapMessageId(row.original_message_id)?.folder ?? 'inbox'
      return {
        bytes,
        account,
        folder,
        source: 'archive',
        needsSeen: false,
        uidValidity: null,
      }
    }
    return null
  }
  const imapId = parseImapMessageId(id)
  if (imapId) {
    const account = await getAccountRow(env, imapId.accountId)
    if (!account || account.kind !== 'imap') {
      return null
    }
    let mirror: {
      archive_key: string | null
      archive_driver: string | null
      uid_validity: number | null
    } | null = null
    try {
      mirror = await env.DB.prepare(
        'SELECT archive_key, archive_driver, uid_validity FROM imap_messages WHERE id = ?',
      )
        .bind(id)
        .first<{ archive_key: string | null; archive_driver: string | null; uid_validity: number | null }>()
    } catch (error) {
      if (!isSchemaError(error)) {
        throw error
      }
    }
    const expectedValidity = imapId.uidValidity ?? mirror?.uid_validity ?? null

    const cached = await getCachedBody(env, id)
    if (cached) {
      const needsSeen =
        markRead &&
        imapId.folder !== 'draft' &&
        (await markMirrorRead(env, id))
      return {
        bytes: cached,
        account,
        folder: imapId.folder,
        source: 'cache',
        needsSeen,
        uidValidity: expectedValidity,
      }
    }

    const readArchived = async (
      key: string,
      driver: string | null | undefined,
    ): Promise<Uint8Array | null> => {
      for (const archiveStorage of archiveStorageCandidates(env, account, driver)) {
        const object = await archiveStorage.get(key)
        if (!object) {
          continue
        }
        return new Uint8Array(await new Response(object.body).arrayBuffer())
      }
      return null
    }

    let archived: Uint8Array | null = null
    if (mirror?.archive_key) {
      try {
        archived = await readArchived(mirror.archive_key, mirror.archive_driver)
      } catch (error) {
        if (!isSchemaError(error)) {
          throw error
        }
      }
    }
    if (!archived) {
      // The mirror row may be gone (retention, folder move, UIDVALIDITY reset)
      // while the archived object still exists: the index outlives the row.
      try {
        const indexed = await env.DB.prepare(
          `SELECT storage_driver, storage_key FROM archived_messages
           WHERE original_message_id = ? AND account_id = ?
           ORDER BY archived_at DESC LIMIT 1`,
        )
          .bind(id, account.id)
          .first<{ storage_driver: string; storage_key: string }>()
        if (indexed) {
          archived = await readArchived(indexed.storage_key, indexed.storage_driver)
        }
      } catch (error) {
        if (!isSchemaError(error)) {
          throw error
        }
      }
    }
    if (archived) {
      const needsSeen =
        markRead &&
        imapId.folder !== 'draft' &&
        (await markMirrorRead(env, id))
      await putCachedBody(
        env,
        { messageId: id, accountId: account.id, folder: imapId.folder, uid: imapId.uid },
        archived,
      )
      return {
        bytes: archived,
        account,
        folder: imapId.folder,
        source: 'archive',
        needsSeen,
        uidValidity: expectedValidity,
      }
    }

    // Without a UIDVALIDITY (a stale three-part id whose mirror row is gone)
    // fetching by UID alone cannot prove it is the same message: fail closed.
    if (expectedValidity === null) {
      return null
    }
    const bytes = await fetchMessage(
      env,
      account,
      imapId.folder,
      imapId.uid,
      markRead,
      expectedValidity,
    )
    if (markRead && imapId.folder !== 'draft') {
      await markMirrorRead(env, id)
    }
    await putCachedBody(
      env,
      { messageId: id, accountId: account.id, folder: imapId.folder, uid: imapId.uid },
      bytes,
    )
    return {
      bytes,
      account,
      folder: imapId.folder,
      source: 'imap',
      needsSeen: false,
      uidValidity: expectedValidity,
    }
  }

  const relayId = parseRelayMessageId(id)
  if (!relayId) {
    return null
  }
  const row = await env.DB.prepare('SELECT * FROM messages WHERE id = ?')
    .bind(relayId)
    .first<MessageRow>()
  if (!row) {
    return null
  }
  const account = await getAccountRow(env, row.account_id)
  if (!account) {
    return null
  }
  const pointer = parseImapPointer(row.storage_key)
  if (pointer) {
    const bytes = await loadCopyBytes(env, pointer, row.folder as Folder)
    if (!bytes) {
      return null
    }
    return {
      bytes,
      account,
      folder: row.folder as Folder,
      source: 'storage',
      needsSeen: false,
      uidValidity: pointer.uidValidity ?? null,
    }
  }
  // An account can switch destination; the object still lives wherever this
  // row was written, so read it with the driver stored next to the key.
  const storage = storageForDriver(env, account, row.storage_driver)
  if (!storage) {
    return null
  }
  const object = await storage.get(row.storage_key)
  if (!object) {
    return null
  }
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer())
  return {
    bytes,
    account,
    folder: row.folder as Folder,
    source: 'storage',
    needsSeen: false,
    uidValidity: null,
  }
}
