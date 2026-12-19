import type { Folder } from '../../shared/types'
import type { Env } from './env'
import type { AccountRow } from './db'
import type { ImapConnection } from './imap/client'
import { parseHeaders } from './mail/parse'
import {
  isReplySubject,
  normalizeMessageId,
  normalizeSubject,
  referenceIds,
  threadKeyFor,
} from './mail/thread-key'

export async function transferLabels(
  env: Env,
  accountId: string,
  headers: { id: string; stableKey: string; folder: Folder }[],
): Promise<void> {
  if (headers.length === 0) {
    return
  }
  const keys = [...new Set(headers.map((header) => header.stableKey))]
  if (keys.length === 0) {
    return
  }
  const ids = headers.map((header) => header.id)
  const keysJson = JSON.stringify(keys)
  const idsJson = JSON.stringify(ids)
  const stale = await env.DB.prepare(
    `SELECT id, stable_key FROM imap_messages
      WHERE account_id = ?
        AND stable_key IN (SELECT value FROM json_each(?))
        AND id NOT IN (SELECT value FROM json_each(?))`,
  )
    .bind(accountId, keysJson, idsJson)
    .all<{ id: string; stable_key: string }>()
  if (stale.results.length === 0) {
    return
  }
  const byKey = new Map(headers.map((header) => [header.stableKey, header]))
  // `stable_key` is not guaranteed unique (a deterministic fallback when the
  // message has no Message-ID). Only transfer labels when exactly one old and
  // one new message share the key, so labels never land on the wrong message.
  const newKeyCount = new Map<string, number>()
  for (const header of headers) {
    newKeyCount.set(header.stableKey, (newKeyCount.get(header.stableKey) ?? 0) + 1)
  }
  const oldKeyCount = new Map<string, number>()
  for (const row of stale.results) {
    oldKeyCount.set(row.stable_key, (oldKeyCount.get(row.stable_key) ?? 0) + 1)
  }
  const oldIds = stale.results.map((row) => row.id)
  let labels: { results: { message_id: string; label_id: string }[] } = { results: [] }
  if (oldIds.length > 0) {
    labels = await env.DB.prepare(
      'SELECT message_id, label_id FROM message_labels WHERE message_id IN (SELECT value FROM json_each(?))',
    )
      .bind(JSON.stringify(oldIds))
      .all<{ message_id: string; label_id: string }>()
  }
  const createdAt = new Date().toISOString()
  const statements: D1PreparedStatement[] = []
  const transferredOldIds = new Set<string>()
  for (const row of stale.results) {
    const target = byKey.get(row.stable_key)
    if (!target) {
      continue
    }
    if ((newKeyCount.get(row.stable_key) ?? 0) !== 1 || (oldKeyCount.get(row.stable_key) ?? 0) !== 1) {
      // Ambiguous key: leave the labels on the old row instead of guessing.
      continue
    }
    for (const label of labels.results.filter((item) => item.message_id === row.id)) {
      statements.push(
        env.DB.prepare(
          'INSERT OR IGNORE INTO message_labels (message_id, account_id, folder, label_id, created_at) VALUES (?, ?, ?, ?, ?)',
        ).bind(target.id, accountId, target.folder, label.label_id, createdAt),
      )
    }
    transferredOldIds.add(row.id)
  }
  for (const oldId of oldIds) {
    if (!transferredOldIds.has(oldId)) {
      continue
    }
    statements.push(
      env.DB.prepare('DELETE FROM message_labels WHERE message_id = ?').bind(oldId),
    )
  }
  if (statements.length > 0) {
    await env.DB.batch(statements)
  }
}

interface ThreadCandidate {
  id: string
  stableKey: string
  messageId: string | null
  inReplyTo: string | null
  references: string | null
  subject: string | null
}

/**
 * Conversation keys for a batch of messages.
 *
 * The parent row is looked up by `stable_key` (`mid:<message-id>`, indexed) in
 * both the raw and the bracket-less form, because providers disagree on how they
 * keep the header. A parent that has no key yet is a legacy row: its own
 * Message-ID becomes the root and it is repaired in the same batch, so old mail
 * joins the conversation without a rescan.
 */
export async function resolveThreadKeys(
  env: Env,
  accountId: string,
  candidates: ThreadCandidate[],
): Promise<Map<string, string>> {
  const keys = new Map<string, string>()
  if (candidates.length === 0) {
    return keys
  }

  const variantsFor = (candidate: ThreadCandidate): string[] => {
    const raw = referenceIds(candidate.references)[0]
    const parent = candidate.inReplyTo?.trim()
    const values: string[] = []
    for (const value of [raw, parent]) {
      if (!value) {
        continue
      }
      const lower = value.toLowerCase()
      values.push(`mid:${lower}`, `mid:${normalizeMessageId(lower)}`)
    }
    return values
  }

  const wanted = new Set<string>()
  for (const candidate of candidates) {
    for (const variant of variantsFor(candidate)) {
      wanted.add(variant)
    }
  }

  const parents = new Map<
    string,
    { stableKey: string; threadKey: string | null; messageId: string | null }
  >()
  const list = [...wanted].slice(0, 100)
  if (list.length > 0) {
    const rows = await env.DB.prepare(
      `SELECT stable_key, thread_key, message_id FROM imap_messages
        WHERE account_id = ? AND stable_key IN (SELECT value FROM json_each(?))`,
    )
      .bind(accountId, JSON.stringify(list))
      .all<{ stable_key: string; thread_key: string | null; message_id: string | null }>()
    for (const row of rows.results) {
      parents.set(row.stable_key, {
        stableKey: row.stable_key,
        threadKey: row.thread_key ?? null,
        messageId: row.message_id,
      })
    }
  }

  // A reply that lost its References still shares the subject of its thread: use
  // the conversation already stored for that subject, the way Gmail does.
  const subjectKeys = new Map<string, string>()
  const subjects = new Set<string>()
  for (const candidate of candidates) {
    const normalized = normalizeSubject(candidate.subject)
    if (!normalized) {
      continue
    }
    subjects.add(normalized)
    subjects.add((candidate.subject ?? '').trim().toLowerCase())
  }
  const subjectList = [...subjects].slice(0, 100)
  if (subjectList.length > 0) {
    const rows = await env.DB.prepare(
      `SELECT subject, COALESCE(thread_key, stable_key) AS key FROM imap_messages
       WHERE account_id = ? AND lower(subject) IN (SELECT value FROM json_each(?))`,
    )
      .bind(accountId, JSON.stringify(subjectList))
      .all<{ subject: string; key: string }>()
    for (const row of rows.results) {
      const normalized = normalizeSubject(row.subject)
      if (normalized && !subjectKeys.has(normalized)) {
        subjectKeys.set(normalized, row.key)
      }
    }
  }

  // A reply can answer a message the app sent: that copy lives in `messages`,
  // not in the mirror, so the conversation of the original has to be found there.
  const relayParents = new Map<string, { id: string; threadKey: string | null; messageId: string | null }>()
  const wantedParents = [
    ...new Set(
      candidates
        .map(
          (candidate) =>
            normalizeMessageId(candidate.inReplyTo) ||
            normalizeMessageId(referenceIds(candidate.references)[0]),
        )
        .filter(Boolean),
    ),
  ].slice(0, 100)
  if (wantedParents.length > 0) {
    const rows = await env.DB.prepare(
      `SELECT id, message_id, thread_key FROM messages
       WHERE account_id = ?
         AND lower(replace(replace(message_id, '<', ''), '>', '')) IN (SELECT value FROM json_each(?))`,
    )
      .bind(accountId, JSON.stringify(wantedParents))
      .all<{ id: string; message_id: string | null; thread_key: string | null }>()
    for (const row of rows.results) {
      const normalized = normalizeMessageId(row.message_id)
      if (normalized) {
        relayParents.set(normalized, {
          id: row.id,
          threadKey: row.thread_key ?? null,
          messageId: row.message_id,
        })
      }
    }
  }

  const repairs = new Map<string, string>()
  const relayRepairs = new Map<string, string>()
  for (const candidate of candidates) {
    const variants = variantsFor(candidate)
    const parent = variants.map((variant) => parents.get(variant)).find(Boolean) ?? null
    const legacyRoot =
      parent && !parent.threadKey ? normalizeMessageId(parent.messageId) : null
    if (parent && !parent.threadKey && legacyRoot) {
      repairs.set(parent.stableKey, legacyRoot)
    }
    // Subject matching is the fallback for replies that lost their headers: it
    // must not merge an unrelated message that shares a generic subject.
    const subjectKey =
      parent || !isReplySubject(candidate.subject)
        ? null
        : subjectKeys.get(normalizeSubject(candidate.subject)) ?? null
    const relayParent = parent
      ? null
      : relayParents.get(
          normalizeMessageId(candidate.inReplyTo) ||
            normalizeMessageId(referenceIds(candidate.references)[0]),
        ) ?? null
    const relayRoot =
      relayParent && !relayParent.threadKey ? normalizeMessageId(relayParent.messageId) : null
    if (relayParent && !relayParent.threadKey && relayRoot) {
      relayRepairs.set(relayParent.id, relayRoot)
    }
    keys.set(
      candidate.id,
      threadKeyFor({
        messageId: candidate.messageId,
        inReplyTo: candidate.inReplyTo,
        references: candidate.references,
        parentKey: parent?.threadKey ?? legacyRoot ?? relayParent?.threadKey ?? relayRoot ?? subjectKey,
        fallback: candidate.stableKey,
      }),
    )
  }

  if (repairs.size > 0) {
    await env.DB.batch(
      [...repairs].map(([stableKey, key]) =>
        env.DB.prepare(
          'UPDATE imap_messages SET thread_key = ? WHERE account_id = ? AND stable_key = ? AND thread_key IS NULL',
        ).bind(key, accountId, stableKey),
      ),
    )
  }
  if (relayRepairs.size > 0) {
    await env.DB.batch(
      [...relayRepairs].map(([id, key]) =>
        env.DB.prepare('UPDATE messages SET thread_key = ? WHERE id = ? AND thread_key IS NULL').bind(
          key,
          id,
        ),
      ),
    )
  }
  return keys
}

/**
 * Rows mirrored before threading existed have no key. Reading their headers (not
 * the bodies) is enough to place them, a few per sync run.
 */
export async function backfillThreadKeys(
  env: Env,
  connection: ImapConnection,
  account: AccountRow,
  folder: Folder,
  limit = 10,
): Promise<number> {
  const pending = await env.DB.prepare(
    `SELECT id, uid, stable_key, message_id FROM imap_messages
     WHERE account_id = ? AND folder = ? AND thread_key IS NULL
     ORDER BY uid DESC LIMIT ?`,
  )
    .bind(account.id, folder, limit)
    .all<{ id: string; uid: number; stable_key: string; message_id: string | null }>()
  if (pending.results.length === 0) {
    return 0
  }
  const headers = await connection.fetchHeaders(pending.results.map((row) => row.uid))
  const byUid = new Map(headers.map((header) => [header.uid, header.header]))
  const candidates: ThreadCandidate[] = []
  for (const row of pending.results) {
    const raw = byUid.get(row.uid)
    if (!raw) {
      continue
    }
    const email = await parseHeaders(raw)
    candidates.push({
      id: row.id,
      stableKey: row.stable_key,
      messageId: email.messageId ?? row.message_id,
      inReplyTo: email.inReplyTo ?? null,
      references: email.references ?? null,
      subject: email.subject ?? null,
    })
  }
  const keys = await resolveThreadKeys(env, account.id, candidates)
  if (keys.size === 0) {
    return 0
  }
  await env.DB.batch(
    [...keys].map(([id, key]) =>
      env.DB.prepare('UPDATE imap_messages SET thread_key = ? WHERE id = ? AND thread_key IS NULL').bind(
        key,
        id,
      ),
    ),
  )
  return keys.size
}

