import { z } from 'zod'
import type { Folder } from '../../../shared/types'
import { isFolderKey } from '../../../shared/folders'
import { getAccountRow, type AccountRow } from '../../_lib/db'
import type { Env } from '../../_lib/env'
import { fail, json, readJson } from '../../_lib/http'
import { moveMessages } from '../../_lib/mail/imap'
import { parseImapMessageId, parseRelayMessageId } from '../../_lib/mail/ids'
import { parseImapPointer, pointerMirrorId, removeStoredCopy, resolvePointerValidity } from '../../_lib/mail/relay-target'
import { resolveMirrorUidValidities, validityKey } from '../../_lib/mail/validity'
import { isSchemaError, schemaOutdated } from '../../_lib/schema'
import { queueSync } from '../../_lib/sync'

const actionSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
  action: z.enum(['delete', 'spam', 'move']),
  target: z.string().refine(isFolderKey, 'Invalid target folder').optional(),
})

interface ImapGroup {
  accountId: string
  folder: Folder
  uidValidity: number | null
  ids: string[]
  uids: number[]
}

interface ActionError {
  ids: string[]
  message: string
}

async function removeMirrorRows(env: Env, ids: string[]): Promise<void> {
  for (let index = 0; index < ids.length; index += 50) {
    const chunk = ids.slice(index, index + 50)
    const placeholders = chunk.map(() => '?').join(', ')
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM message_labels WHERE message_id IN (${placeholders})`).bind(
        ...chunk,
      ),
      env.DB.prepare(`DELETE FROM imap_messages WHERE id IN (${placeholders})`).bind(...chunk),
    ])
  }
}

async function deleteRelayMessages(
  env: Env,
  ids: string[],
  errors: ActionError[],
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<number> {
  let deleted = 0
  for (const id of ids) {
    const rawId = parseRelayMessageId(id)
    if (!rawId) {
      continue
    }
    const row = await env.DB.prepare(
      'SELECT account_id, folder, storage_driver, storage_key FROM messages WHERE id = ?',
    )
      .bind(rawId)
      .first<{ account_id: string; folder: Folder; storage_driver: string; storage_key: string }>()
    if (!row) {
      errors.push({ ids: [id], message: 'Message not found' })
      continue
    }
    const account = await getAccountRow(env, row.account_id)
    let copyCleared = !row.storage_key
    if (account && row.storage_key) {
      try {
        await removeStoredCopy(env, account, row.storage_driver, row.storage_key, row.folder)
        copyCleared = true
      } catch (error) {
        const code =
          error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
        if (code === 'uidvalidity_unverified' || code === 'uidvalidity_changed') {
          // Refuse the deletion instead of leaving an unverified copy behind or
          // touching a message from another folder generation.
          errors.push({
            ids: [id],
            message: error instanceof Error ? error.message : 'Message identity cannot be verified',
          })
          continue
        }
        // The D1 row is still removed if the copy cleanup fails.
      }
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM message_labels WHERE message_id = ?').bind(id),
      env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(rawId),
    ])
    // The same physical message is also a mirror of the target account. Remove
    // that row too, or it would reappear as a ghost once the relay row is gone.
    const pointer = parseImapPointer(row.storage_key)
    if (pointer && copyCleared && (row.folder === 'sent' || row.folder === 'draft')) {
      const mirrorId = await pointerMirrorId(env, pointer, row.folder)
      if (mirrorId) {
        await removeMirrorRows(env, [mirrorId])
      }
      const target = await getAccountRow(env, pointer.accountId)
      if (target) {
        await queueSync(env, target, row.folder, waitUntil).catch(() => undefined)
      }
    }
    deleted += 1
  }
  return deleted
}

/**
 * Move a relay copy that lives in an IMAP mailbox.
 *
 * There is no folder of its own on the relay account: the message is moved in
 * the target mailbox and the relay row is dropped, so the mirror of the target
 * account owns the message from its new folder. Without the mailbox pointer the
 * operation is not possible and the caller reports it as before.
 */
async function moveRelayMessages(
  env: Env,
  ids: string[],
  target: 'inbox' | 'spam' | 'trash',
  errors: ActionError[],
  queue: (account: AccountRow, folder: Folder) => Promise<void>,
): Promise<number> {
  let moved = 0
  for (const id of ids) {
    const rawId = parseRelayMessageId(id)
    if (!rawId) {
      continue
    }
    const row = await env.DB.prepare(
      'SELECT account_id, folder, storage_driver, storage_key FROM messages WHERE id = ?',
    )
      .bind(rawId)
      .first<{ account_id: string; folder: Folder; storage_driver: string; storage_key: string }>()
    if (!row) {
      errors.push({ ids: [id], message: 'Message not found' })
      continue
    }
    const pointer = parseImapPointer(row.storage_key)
    if (row.folder !== 'sent' || row.storage_driver !== 'imap' || !pointer) {
      errors.push({ ids: [id], message: 'Moving messages is not supported for send-only accounts' })
      continue
    }
    const account = await getAccountRow(env, pointer.accountId)
    if (!account || account.kind !== 'imap' || !account.secret_enc) {
      errors.push({ ids: [id], message: 'Account not available' })
      continue
    }
    try {
      const uidValidity = await resolvePointerValidity(env, pointer, 'sent')
      const mirrorId = await pointerMirrorId(env, pointer, 'sent')
      await moveMessages(env, account, 'sent', [pointer.uid], target, uidValidity)
      if (mirrorId) {
        await removeMirrorRows(env, [mirrorId])
      }
      await env.DB.batch([
        env.DB.prepare('DELETE FROM message_labels WHERE message_id = ?').bind(id),
        env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(rawId),
      ])
      await queue(account, 'sent')
      if (target !== 'trash') {
        await queue(account, target)
      }
      moved += 1
    } catch (error) {
      errors.push({
        ids: [id],
        message: error instanceof Error ? error.message : 'IMAP error',
      })
    }
  }
  return moved
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  try {
    return await runActions(context)
  } catch (error) {
    if (isSchemaError(error)) {
      return schemaOutdated(error)
    }
    throw error
  }
}

async function runActions(context: Parameters<PagesFunction<Env>>[0]): Promise<Response> {
  const body = await readJson<unknown>(context.request)
  const parsed = actionSchema.safeParse(body)
  if (!parsed.success) {
    return fail(
      'Invalid action',
      400,
      parsed.error.issues.map((issue) => issue.message).join('; '),
      'action_invalid',
    )
  }
  const { ids, action } = parsed.data
  const target: string =
    action === 'delete' ? 'trash' : action === 'spam' ? 'spam' : (parsed.data.target ?? 'inbox')

  const groups = new Map<string, ImapGroup>()
  const relayIds: string[] = []
  const errors: ActionError[] = []
  const parsedImap: Array<{
    id: string
    accountId: string
    folder: Folder
    uid: number
    uidValidity: number | undefined
  }> = []
  for (const id of [...new Set(ids)]) {
    const imap = parseImapMessageId(id)
    if (imap) {
      parsedImap.push({
        id,
        accountId: imap.accountId,
        folder: imap.folder,
        uid: imap.uid,
        uidValidity: imap.uidValidity,
      })
      continue
    }
    if (parseRelayMessageId(id)) {
      relayIds.push(id)
      continue
    }
    errors.push({ ids: [id], message: 'Invalid message ID' })
  }
  // Legacy ids without UIDVALIDITY are resolved from the mirror row; when no
  // row can prove which generation the UID belongs to, the action is refused
  // instead of touching whichever message now owns that UID.
  const legacyRequests = parsedImap
    .filter((entry) => entry.uidValidity === undefined)
    .map((entry) => ({ accountId: entry.accountId, folder: entry.folder, uid: entry.uid }))
  const resolvedValidity = await resolveMirrorUidValidities(context.env, legacyRequests)
  for (const entry of parsedImap) {
    const uidValidity =
      entry.uidValidity ??
      resolvedValidity.get(validityKey(entry.accountId, entry.folder, entry.uid)) ??
      null
    if (uidValidity === null) {
      errors.push({
        ids: [entry.id],
        message:
          'Message identity cannot be verified (UIDVALIDITY missing); run a new sync before retrying',
      })
      continue
    }
    const key = `${entry.accountId}|${entry.folder}|${uidValidity}`
    const group = groups.get(key) ?? {
      accountId: entry.accountId,
      folder: entry.folder,
      uidValidity,
      ids: [],
      uids: [],
    }
    group.ids.push(entry.id)
    group.uids.push(entry.uid)
    groups.set(key, group)
  }

  const queued = new Set<string>()
  async function queue(account: AccountRow, folder: Folder): Promise<void> {
    const key = `${account.id}:${folder}`
    if (queued.has(key)) {
      return
    }
    queued.add(key)
    await queueSync(context.env, account, folder, (promise) => context.waitUntil(promise)).catch(
      () => undefined,
    )
  }

  let moved = 0
  const skipped: string[] = []
  for (const group of groups.values()) {
    if (target === group.folder) {
      skipped.push(...group.ids)
      continue
    }
    const account = await getAccountRow(context.env, group.accountId)
    if (!account || account.kind !== 'imap' || !account.secret_enc) {
      errors.push({ ids: group.ids, message: 'Account not available' })
      continue
    }
    try {
      await moveMessages(
        context.env,
        account,
        group.folder,
        group.uids,
        target,
        group.uidValidity,
      )
      if (target === 'trash') {
        await removeMirrorRows(context.env, group.ids)
      }
      if (target === 'inbox' && group.folder !== 'inbox') {
        await queue(account, 'inbox')
      } else if (target === 'spam' && group.folder !== 'spam') {
        await queue(account, 'spam')
      } else if (target !== 'trash' && target !== group.folder) {
        // A custom destination keeps its own mirror: fetch the moved mail now
        // instead of waiting for the folder's next list load.
        await queue(account, target)
      }
      await queue(account, group.folder)
      moved += group.ids.length
    } catch (error) {
      errors.push({
        ids: group.ids,
        message: error instanceof Error ? error.message : 'IMAP error',
      })
    }
  }

  if (relayIds.length > 0) {
    if (action === 'delete') {
      moved += await deleteRelayMessages(context.env, relayIds, errors, (promise) =>
        context.waitUntil(promise),
      )
    } else if (target === 'inbox' || target === 'spam' || target === 'trash') {
      moved += await moveRelayMessages(context.env, relayIds, target, errors, queue)
    } else {
      errors.push({
        ids: relayIds,
        message: 'Moving to a custom folder is not supported for send-only accounts',
      })
    }
  }

  return json({ ok: true, moved, skipped, errors })
}
