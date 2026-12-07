import type { Label, LabelColor } from '../../shared/types'
import type { Env } from './env'
import { parseImapMessageId, parseRelayMessageId } from './mail/ids'

export interface LabelTarget {
  id: string
  account_id: string
  folder: string
}

export interface LabelRow {
  id: string
  account_id: string | null
  name: string
  color: string
  created_at: string
}

export const LABEL_COLOR_IDS: LabelColor[] = [
  'blue',
  'emerald',
  'amber',
  'violet',
  'rose',
  'cyan',
  'lime',
]

export function toLabel(row: LabelRow): Label {
  return {
    id: row.id,
    name: row.name,
    color: row.color as LabelColor,
    createdAt: row.created_at,
  }
}

export async function ensureGlobalLabel(
  env: Env,
  name: string,
  color: LabelColor = 'blue',
): Promise<string> {
  const existing = await env.DB.prepare('SELECT id FROM labels WHERE lower(name) = lower(?)')
    .bind(name)
    .first<{ id: string }>()
  if (existing) {
    return existing.id
  }
  const id = crypto.randomUUID()
  await env.DB.prepare(
    'INSERT INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(id, name, color, new Date().toISOString())
    .run()
  return id
}

/**
 * Every message of the conversation that owns `id`.
 *
 * Labels are shown for the whole thread (the list already merges them), so
 * applying or removing one from the reading pane must touch every message of the
 * conversation too. Without this, the mobile reading pane and the list disagreed:
 * a label removed from the newest reply stayed on the older messages and came
 * back on the next load. The target message is returned as a fallback when it is
 * not mirrored or has no thread key yet.
 */
export async function labelTargetsForThread(env: Env, id: string): Promise<LabelTarget[]> {
  const imap = parseImapMessageId(id)
  if (imap) {
    const row = await env.DB.prepare(
      'SELECT COALESCE(thread_key, stable_key) AS thread_key FROM imap_messages WHERE id = ?',
    )
      .bind(id)
      .first<{ thread_key: string }>()
    if (row?.thread_key) {
      const result = await env.DB.prepare(
        `SELECT id, account_id, folder FROM imap_messages
         WHERE account_id = ? AND COALESCE(thread_key, stable_key) = ?`,
      )
        .bind(imap.accountId, row.thread_key)
        .all<LabelTarget>()
      if (result.results.length > 0) {
        return result.results
      }
    }
    return [{ id, account_id: imap.accountId, folder: imap.folder }]
  }
  const relayId = parseRelayMessageId(id)
  if (!relayId) {
    return []
  }
  const row = await env.DB.prepare(
    "SELECT account_id, folder, COALESCE(thread_key, 'r:' || id) AS thread_key FROM messages WHERE id = ?",
  )
    .bind(relayId)
    .first<{ account_id: string; folder: string; thread_key: string }>()
  if (!row) {
    return []
  }
  const result = await env.DB.prepare(
    `SELECT ('r_' || id) AS id, account_id, folder FROM messages
     WHERE account_id = ? AND COALESCE(thread_key, 'r:' || id) = ?`,
  )
    .bind(row.account_id, row.thread_key)
    .all<LabelTarget>()
  return result.results.length > 0
    ? result.results
    : [{ id, account_id: row.account_id, folder: row.folder }]
}

/** Labels shared by the whole conversation, including messages that carry none. */
export async function labelsForMessageThread(env: Env, id: string): Promise<string[]> {
  const targets = await labelTargetsForThread(env, id)
  const labelIds = new Set<string>()
  for (let index = 0; index < targets.length; index += 50) {
    const chunk = targets.slice(index, index + 50)
    const placeholders = chunk.map(() => '?').join(', ')
    const result = await env.DB.prepare(
      `SELECT DISTINCT label_id FROM message_labels WHERE message_id IN (${placeholders})`,
    )
      .bind(...chunk.map((target) => target.id))
      .all<{ label_id: string }>()
    for (const row of result.results) {
      labelIds.add(row.label_id)
    }
  }
  return [...labelIds]
}
