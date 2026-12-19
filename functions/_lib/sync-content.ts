import type { Folder } from '../../shared/types'
import type { Env } from './env'
import type { AccountRow } from './db'
import type { ImapConnection } from './imap/client'
import { enqueueAutomationTask } from './automation-tasks'
import { applyFilters } from './filters'
import { bodyText, parseFull } from './mail/parse'
import { indexMessageText } from './mail/search-text'
import { imapMessageSummary, type ImapMessageRow } from './sync-records'
import { MAX_INDEXED_BODY_BYTES, SNIPPET_BATCH } from './sync-plan'

export async function backfillSnippets(
  env: Env,
  connection: ImapConnection,
  account: AccountRow,
  folder: Folder,
  limit = SNIPPET_BATCH,
): Promise<number> {
  const pending = await env.DB.prepare(
    `SELECT id, uid FROM imap_messages
     WHERE account_id = ? AND folder = ? AND snippet = '' AND size <= ?
     ORDER BY uid DESC LIMIT ?`,
  )
    .bind(account.id, folder, MAX_INDEXED_BODY_BYTES, limit)
    .all<{ id: string; uid: number }>()
  let indexed = 0
  const indexedIds: string[] = []
  for (const row of pending.results) {
    try {
      const bytes = await connection.fetchFull(row.uid)
      const email = await parseFull(bytes)
      const text = bodyText(email)
      if (!text.trim()) {
        continue
      }
      await indexMessageText(env, row.id, text)
      indexed += 1
      indexedIds.push(row.id)
    } catch {
      // Transient fetch errors: the next chunk retries the same messages.
    }
  }
  // Filters that read the snippet could not run at ingest, when the body was not
  // downloaded yet. Re-evaluate them now that it is known; the labeling is
  // idempotent, so running them again costs a lookup, not a duplicate.
  await reapplyFilters(env, account, indexedIds)
  return indexed
}

/**
 * Run the enabled filters again on the rows identified by `ids`.
 *
 * Used after a body is indexed: a header-only ingest cannot evaluate the
 * `has_words`/`doesnt_have` criteria, and the first sync pass would otherwise
 * leave that mail unlabelled forever.
 */
export async function reapplyFilters(env: Env, account: AccountRow, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) {
    return
  }
  for (let index = 0; index < unique.length; index += 50) {
    const chunk = unique.slice(index, index + 50)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = await env.DB.prepare(
      `SELECT * FROM imap_messages WHERE id IN (${placeholders})`,
    )
      .bind(...chunk)
      .all<ImapMessageRow>()
    const pendingInbox = new Set(
      rows.results
        .filter((row) => row.folder === 'inbox' && Boolean(row.filter_pending))
        .map((row) => row.id),
    )
    // The return value is the forwarding matches. A message whose filters were
    // deferred until its body arrived (header-only ingest, cursor already past
    // it) must still get its forward queued now; historical mail that was never
    // marked pending is not forwarded retroactively.
    const forwards = await applyFilters(
      env,
      account.id,
      rows.results.map((row) => imapMessageSummary(row, account)),
    )
    if (pendingInbox.size > 0) {
      for (const match of forwards) {
        if (!match.messageId || !pendingInbox.has(match.messageId)) {
          continue
        }
        await enqueueAutomationTask(env, {
          accountId: account.id,
          messageId: match.messageId,
          kind: 'forward',
          target: match.filterId,
        })
      }
      const pendingIds = [...pendingInbox]
      for (let pendingIndex = 0; pendingIndex < pendingIds.length; pendingIndex += 90) {
        const pendingChunk = pendingIds.slice(pendingIndex, pendingIndex + 90)
        const pendingPlaceholders = pendingChunk.map(() => '?').join(', ')
        await env.DB.prepare(
          `UPDATE imap_messages SET filter_pending = 0 WHERE id IN (${pendingPlaceholders})`,
        )
          .bind(...pendingChunk)
          .run()
      }
    }
  }
}

