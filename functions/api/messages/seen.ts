import { z } from 'zod'
import type { Folder } from '../../../shared/types'
import { isFolderKey } from '../../../shared/folders'
import { getAccountRow, type AccountRow } from '../../_lib/db'
import type { Env } from '../../_lib/env'
import { fail, json, readJson } from '../../_lib/http'
import { markFolderSeen, markMessagesSeen } from '../../_lib/mail/imap'
import { parseImapMessageId, parseRelayMessageId } from '../../_lib/mail/ids'
import { resolveMirrorUidValidities, validityKey } from '../../_lib/mail/validity'
import { isSchemaError, schemaOutdated } from '../../_lib/schema'
import { queueSync } from '../../_lib/sync'

const seenSchema = z.union([
  z.object({
    ids: z.array(z.string().min(1)).min(1).max(200),
    seen: z.boolean(),
  }),
  z.object({
    accountId: z.string().min(1),
    folder: z.string().refine(isFolderKey, 'Invalid folder'),
    seen: z.boolean(),
  }),
])

interface SeenGroup {
  accountId: string
  folder: Folder
  uidValidity: number | null
  ids: string[]
  uids: number[]
}

interface SeenError {
  ids: string[]
  message: string
}

function unreadValue(seen: boolean): number {
  return seen ? 0 : 1
}

async function updateMirrorSeen(
  env: Env,
  accountId: string,
  folder: Folder,
  uids: number[],
  seen: boolean,
): Promise<number> {
  let updated = 0
  const unread = unreadValue(seen)
  const now = new Date().toISOString()
  for (let index = 0; index < uids.length; index += 50) {
    const chunk = uids.slice(index, index + 50)
    const placeholders = chunk.map(() => '?').join(', ')
    const result = await env.DB.prepare(
      `UPDATE imap_messages SET unread = ?, updated_at = ?
       WHERE account_id = ? AND folder = ? AND uid IN (${placeholders}) AND unread <> ?`,
    )
      .bind(unread, now, accountId, folder, ...chunk, unread)
      .run()
    updated += result.meta?.changes ?? 0
  }
  return updated
}

async function updateFolderMirror(
  env: Env,
  accountId: string,
  folder: Folder,
  seen: boolean,
): Promise<number> {
  const unread = unreadValue(seen)
  const result = await env.DB.prepare(
    `UPDATE imap_messages SET unread = ?, updated_at = ?
     WHERE account_id = ? AND folder = ? AND unread <> ?`,
  )
    .bind(unread, new Date().toISOString(), accountId, folder, unread)
    .run()
  return result.meta?.changes ?? 0
}

async function queue(
  env: Env,
  account: AccountRow,
  folder: Folder,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<void> {
  await queueSync(env, account, folder, waitUntil).catch(() => undefined)
}

async function runSeen(context: Parameters<PagesFunction<Env>>[0]): Promise<Response> {
  const body = await readJson<unknown>(context.request)
  const parsed = seenSchema.safeParse(body)
  if (!parsed.success) {
    return fail(
      'Invalid request',
      400,
      parsed.error.issues.map((issue) => issue.message).join('; '),
      'seen_invalid',
    )
  }

  const { seen } = parsed.data
  const errors: SeenError[] = []
  let updated = 0

  if ('ids' in parsed.data) {
    const groups = new Map<string, SeenGroup>()
    const parsedImap: Array<{
      id: string
      accountId: string
      folder: Folder
      uid: number
      uidValidity: number | undefined
    }> = []
    for (const id of [...new Set(parsed.data.ids)]) {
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
        errors.push({
          ids: [id],
          message: 'Send-only accounts do not keep a read state',
        })
        continue
      }
      errors.push({ ids: [id], message: 'Invalid message ID' })
    }
    const legacyRequests = parsedImap
      .filter((entry) => entry.uidValidity === undefined)
      .map((entry) => ({ accountId: entry.accountId, folder: entry.folder, uid: entry.uid }))
    const resolvedValidity = await resolveMirrorUidValidities(
      context.env,
      legacyRequests,
    )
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

    for (const group of groups.values()) {
      if (group.folder === 'draft') {
        errors.push({
          ids: group.ids,
          message: 'Drafts have no read state',
        })
        continue
      }
      const account = await getAccountRow(context.env, group.accountId)
      if (!account || account.kind !== 'imap' || !account.secret_enc) {
        errors.push({ ids: group.ids, message: 'Account not available' })
        continue
      }
      try {
        await markMessagesSeen(
          context.env,
          account,
          group.folder,
          group.uids,
          seen,
          group.uidValidity,
        )
        updated += await updateMirrorSeen(
          context.env,
          account.id,
          group.folder,
          group.uids,
          seen,
        )
        await queue(context.env, account, group.folder, (promise) =>
          context.waitUntil(promise),
        )
      } catch (error) {
        errors.push({
          ids: group.ids,
          message: error instanceof Error ? error.message : 'IMAP error',
        })
      }
    }
    return json({ ok: true, updated, errors })
  }

  const { accountId, folder } = parsed.data
  if (folder === 'draft') {
    return fail('Drafts have no read state', 400, undefined, 'seen_unsupported')
  }
  const account = await getAccountRow(context.env, accountId)
  if (!account || account.kind !== 'imap' || !account.secret_enc) {
    return fail(
      'Send-only accounts do not keep a read state',
      400,
      undefined,
      'seen_unsupported',
    )
  }
  await markFolderSeen(context.env, account, folder, seen)
  updated = await updateFolderMirror(context.env, account.id, folder, seen)
  await queue(context.env, account, folder, (promise) => context.waitUntil(promise))
  return json({ ok: true, updated, errors })
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  try {
    return await runSeen(context)
  } catch (error) {
    if (isSchemaError(error)) {
      return schemaOutdated(error)
    }
    throw error
  }
}
