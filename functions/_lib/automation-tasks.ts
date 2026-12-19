import { changesOf } from './crypto'
import { getAccountRow, type AccountRow } from './db'
import type { Env } from './env'
import { processAutoReply } from './auto-reply'
import { forwardFilteredMessage } from './forward'
import type { ImapMessageRow } from './sync'

/**
 * Durable queue for the side effects that follow a new message.
 *
 * The `notified_uid` cursor decides *which* messages are new; this queue decides
 * whether the work for each of them actually finished. A task is claimed
 * atomically before it runs, retried with backoff on a definite failure, and
 * recorded as `unknown` (never retried) when the send may have happened, so an
 * automatable message can neither be lost silently nor sent twice.
 */

const MAX_ATTEMPTS = 5
const BATCH = 25
/** A `running` task older than this is assumed to belong to a dead worker. */
const STALE_RUNNING_MS = 10 * 60 * 1000
const BACKOFF_SECONDS = 5 * 60

export type AutomationKind = 'forward' | 'auto_reply'

export interface AutomationTaskInput {
  accountId: string
  messageId: string
  kind: AutomationKind
  /** The filter id for a forward, empty for the others. */
  target?: string
}

interface TaskRow {
  id: string
  account_id: string
  message_id: string
  kind: string
  target: string
  attempts: number
}

export interface AutomationDrainResult {
  processed: number
  forwarded: number
  replied: number
  retried: number
}

export async function enqueueAutomationTask(
  env: Env,
  input: AutomationTaskInput,
): Promise<void> {
  const now = new Date().toISOString()
  await env.DB.prepare(
    `INSERT OR IGNORE INTO automation_tasks
       (id, account_id, message_id, kind, target, status, attempts, next_attempt_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, NULL, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      input.accountId,
      input.messageId,
      input.kind,
      input.target ?? '',
      now,
      now,
    )
    .run()
}

async function loadAccount(env: Env, accountId: string): Promise<AccountRow | null> {
  return getAccountRow(env, accountId)
}

async function finish(
  env: Env,
  id: string,
  status: 'done' | 'unknown' | 'failed',
  lastError: string | null,
  nextAttemptAt = 0,
  attempts?: number,
): Promise<void> {
  const now = new Date().toISOString()
  const statement =
    attempts === undefined
      ? env.DB.prepare(
          'UPDATE automation_tasks SET status = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?',
        ).bind(status, lastError, nextAttemptAt, now, id)
      : env.DB.prepare(
          'UPDATE automation_tasks SET status = ?, last_error = ?, next_attempt_at = ?, attempts = ?, updated_at = ? WHERE id = ?',
        ).bind(status, lastError, nextAttemptAt, attempts, now, id)
  await statement.run()
}

function rowRecipientText(row: ImapMessageRow): string {
  const parse = (value: string | null): { name?: string | null; email?: string }[] => {
    try {
      const parsed = JSON.parse(value ?? '[]') as unknown
      return Array.isArray(parsed) ? (parsed as { name?: string | null; email?: string }[]) : []
    } catch {
      return []
    }
  }
  const people = [
    ...parse(row.to_json),
    ...parse(row.cc_json),
    ...parse(row.bcc_json),
  ].map((item) => `${item.name ?? ''} ${item.email ?? ''}`)
  let aliases: string[] = []
  try {
    const parsed = JSON.parse(row.aliases_json ?? '[]') as unknown
    aliases = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    aliases = []
  }
  return [...people, ...aliases].join(' ')
}

async function runForward(env: Env, account: AccountRow, task: TaskRow): Promise<string> {
  // Re-read the filter: it may have been disabled or re-scoped after the task
  // was enqueued, and the send must reflect the current configuration.
  const filter = await env.DB.prepare(
    'SELECT forward_to_json, enabled, account_id FROM filters WHERE id = ?',
  )
    .bind(task.target)
    .first<{ forward_to_json: string; enabled: number; account_id: string }>()
  if (!filter || !filter.enabled) {
    return 'skipped'
  }
  let ownerEmail: string | null = null
  if (filter.account_id && filter.account_id !== account.id) {
    // A relay account owns no mailbox: its filters match the mail addressed to
    // its alias inside the IMAP mailbox. Do not discard them here, or a filter
    // scoped to a forwarding address can never forward anything.
    const owner = await env.DB.prepare('SELECT email, kind FROM accounts WHERE id = ?')
      .bind(filter.account_id)
      .first<{ email: string; kind: string }>()
    if (!owner || owner.kind !== 'relay') {
      return 'skipped'
    }
    ownerEmail = owner.email
  }
  let recipients: string[] = []
  try {
    const parsed = JSON.parse(filter.forward_to_json) as unknown
    recipients = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return 'failed'
  }
  if (recipients.length === 0) {
    return 'skipped'
  }
  const message = await env.DB.prepare('SELECT * FROM imap_messages WHERE id = ?')
    .bind(task.message_id)
    .first<ImapMessageRow>()
  if (!message) {
    return 'missing'
  }
  if (ownerEmail) {
    const recipientsText = rowRecipientText(message).toLowerCase()
    if (!recipientsText.includes(ownerEmail.toLowerCase())) {
      return 'skipped'
    }
  }
  return forwardFilteredMessage(env, account, task.target, recipients, message)
}

async function runAutoReply(env: Env, account: AccountRow, task: TaskRow): Promise<string> {
  const message = await env.DB.prepare('SELECT * FROM imap_messages WHERE id = ?')
    .bind(task.message_id)
    .first<ImapMessageRow>()
  if (!message) {
    return 'missing'
  }
  return processAutoReply(env, account, message)
}

async function runTask(env: Env, task: TaskRow, nowSeconds: number): Promise<'done' | 'retry' | 'forwarded' | 'replied'> {
  const account = await loadAccount(env, task.account_id)
  if (!account) {
    await finish(env, task.id, 'failed', 'Account no longer exists', Number.MAX_SAFE_INTEGER)
    return 'done'
  }
  let outcome: string
  let failure: string | null = null
  try {
    outcome =
      task.kind === 'forward'
        ? await runForward(env, account, task)
        : await runAutoReply(env, account, task)
  } catch (error) {
    outcome = 'failed'
    failure = error instanceof Error ? error.message : String(error)
  }

  switch (outcome) {
    case 'sent':
      await finish(env, task.id, 'done', null)
      return task.kind === 'forward' ? 'forwarded' : 'replied'
    case 'skipped':
      // Nothing to do (filter disabled, already forwarded, auto-reply not
      // applicable): completed, but not counted as a send.
      await finish(env, task.id, 'done', null)
      return 'done'
    case 'done':
      await finish(env, task.id, 'done', null)
      return 'done'
    case 'missing':
      // The mirror row is gone: there is nothing left to send from.
      await finish(env, task.id, 'failed', 'Message is no longer mirrored', Number.MAX_SAFE_INTEGER)
      return 'done'
    case 'unknown':
      // Possibly delivered: retrying could send it twice.
      await finish(env, task.id, 'unknown', 'The send may have completed', 0)
      return 'done'
    default: {
      // Definite failure: retry with backoff while attempts remain.
      const attempts = task.attempts + 1
      if (attempts >= MAX_ATTEMPTS) {
        await finish(
          env,
          task.id,
          'failed',
          failure ?? 'Gave up after repeated failures',
          Number.MAX_SAFE_INTEGER,
          attempts,
        )
        return 'done'
      }
      const delay = Math.min(attempts, 6) * BACKOFF_SECONDS
      await finish(env, task.id, 'failed', failure ?? 'Retrying', nowSeconds + delay, attempts)
      return 'retry'
    }
  }
}

export async function drainAutomationTasks(
  env: Env,
  options: { limit?: number; now?: number } = {},
): Promise<AutomationDrainResult> {
  const nowSeconds = options.now ?? Math.floor(Date.now() / 1000)
  const limit = options.limit ?? BATCH
  const staleBefore = new Date(Date.now() - STALE_RUNNING_MS).toISOString()
  const result: AutomationDrainResult = { processed: 0, forwarded: 0, replied: 0, retried: 0 }

  // A task left `running` by a dead worker may already have sent its message.
  // Re-running it could send a second copy, so it is closed as `unknown`
  // (possibly delivered) and never retried automatically.
  await env.DB.prepare(
    `UPDATE automation_tasks
        SET status = 'unknown',
            last_error = 'Interrupted while running; the send may have completed',
            next_attempt_at = 0,
            updated_at = ?
      WHERE status = 'running' AND updated_at < ?`,
  )
    .bind(new Date().toISOString(), staleBefore)
    .run()

  const due = await env.DB.prepare(
    `SELECT id, account_id, message_id, kind, target, attempts FROM automation_tasks
      WHERE status IN ('pending', 'failed') AND next_attempt_at <= ?
      ORDER BY next_attempt_at ASC LIMIT ?`,
  )
    .bind(nowSeconds, limit)
    .all<TaskRow>()

  for (const task of due.results) {
    // Claim atomically so two cron runs cannot process the same task.
    const claim = await env.DB.prepare(
      `UPDATE automation_tasks SET status = 'running', updated_at = ?
        WHERE id = ? AND status IN ('pending', 'failed')`,
    )
      .bind(new Date().toISOString(), task.id)
      .run()
    if (changesOf(claim) !== 1) {
      continue
    }
    result.processed += 1
    const outcome = await runTask(env, task, nowSeconds)
    if (outcome === 'forwarded') {
      result.forwarded += 1
    } else if (outcome === 'replied') {
      result.replied += 1
    } else if (outcome === 'retry') {
      result.retried += 1
    }
  }

  return result
}
