import { listAccountRows } from '../_lib/db'
import type { Env } from '../_lib/env'
import { json } from '../_lib/http'
import { getRetentionStats, getMetadataRetentionDays } from '../_lib/retention'
import { isSchemaError } from '../_lib/schema'
import { APP_VERSION } from '../../shared/version'

interface CountRow {
  count: number
}

async function countOf(env: Env, sql: string): Promise<number> {
  try {
    const row = await env.DB.prepare(sql).first<CountRow>()
    return Number(row?.count ?? 0)
  } catch (error) {
    if (isSchemaError(error)) {
      return 0
    }
    throw error
  }
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const env = context.env
  const accounts = await listAccountRows(env)
  const emailById = new Map(accounts.map((account) => [account.id, account.email]))
  const syncRows = await env.DB.prepare(
    `SELECT account_id, folder, status, error, total, synced, last_synced_at, retention_pruned, retention_cutoff
       FROM imap_sync
      WHERE account_id IN (SELECT id FROM accounts WHERE kind = 'imap')
      ORDER BY account_id, folder`,
  )
    .all<{
      account_id: string
      folder: string
      status: string
      error: string | null
      total: number
      synced: number
      last_synced_at: string | null
      retention_pruned: number
      retention_cutoff: string | null
    }>()
    .catch(() => ({ results: [] as never[] }))

  const sync = syncRows.results.map((row) => ({
    accountId: row.account_id,
    folder: row.folder,
    status: row.status,
    total: row.total,
    synced: row.synced,
    retentionPruned: row.retention_pruned ?? 0,
    lastSyncedAt: row.last_synced_at,
  }))
  const syncErrors = syncRows.results
    .filter((row) => row.status === 'error' && row.error)
    .map((row) => ({
      accountId: row.account_id,
      accountEmail: emailById.get(row.account_id) ?? '',
      folder: row.folder,
      error: row.error ?? '',
      lastSyncedAt: row.last_synced_at,
    }))

  const taskRows = await env.DB.prepare(
    'SELECT status, COUNT(*) AS count FROM automation_tasks GROUP BY status',
  )
    .all<{ status: string; count: number }>()
    .catch(() => ({ results: [] as { status: string; count: number }[] }))
  const taskErrors = await env.DB.prepare(
    `SELECT id, account_id, message_id, kind, status, attempts, last_error, updated_at
       FROM automation_tasks
      WHERE status IN ('failed', 'unknown')
      ORDER BY updated_at DESC LIMIT 15`,
  )
    .all<{
      id: string
      account_id: string
      message_id: string
      kind: string
      status: string
      attempts: number
      last_error: string | null
      updated_at: string
    }>()
    .catch(() => ({ results: [] as never[] }))

  const [imapMessages, relayMessages, archivedMessages, labels, filters, messageLabels, cleanupFailures, pendingTasks] =
    await Promise.all([
      countOf(env, 'SELECT COUNT(*) AS count FROM imap_messages'),
      countOf(env, 'SELECT COUNT(*) AS count FROM messages'),
      countOf(env, 'SELECT COUNT(*) AS count FROM archived_messages'),
      countOf(env, 'SELECT COUNT(*) AS count FROM labels'),
      countOf(env, 'SELECT COUNT(*) AS count FROM filters'),
      countOf(env, 'SELECT COUNT(*) AS count FROM message_labels'),
      countOf(env, 'SELECT COUNT(*) AS count FROM storage_cleanup_log'),
      countOf(
        env,
        "SELECT COUNT(*) AS count FROM automation_tasks WHERE status IN ('pending', 'failed', 'running')",
      ),
    ])
  const retentionStats = await getRetentionStats(env).catch(() => null)
  const retentionDays = await getMetadataRetentionDays(env).catch(() => 0)
  const lastSyncedByAccount = new Map<string, string | null>()
  for (const row of syncRows.results) {
    const current = lastSyncedByAccount.get(row.account_id)
    if (!current || (row.last_synced_at && row.last_synced_at > current)) {
      lastSyncedByAccount.set(row.account_id, row.last_synced_at)
    }
  }

  return json({
    diagnostics: {
      version: APP_VERSION,
      accounts: accounts.map((account) => ({
        id: account.id,
        email: account.email,
        kind: account.kind,
        connected: account.kind === 'imap' ? Boolean(account.secret_enc) : true,
        lastSyncedAt: lastSyncedByAccount.get(account.id) ?? null,
      })),
      syncErrors,
      sync,
      counts: {
        imapMessages,
        relayMessages,
        archivedMessages,
        labels,
        filters,
        messageLabels,
        cleanupFailures,
        pendingAutomationTasks: pendingTasks,
      },
      automationTasks: taskRows.results.map((row) => ({
        status: row.status,
        count: row.count,
      })),
      automationErrors: taskErrors.results.map((row) => ({
        id: row.id,
        accountId: row.account_id,
        messageId: row.message_id,
        kind: row.kind,
        status: row.status,
        attempts: row.attempts,
        lastError: row.last_error,
        updatedAt: row.updated_at,
      })),
      retention: {
        days: retentionDays,
        lastRunAt: retentionStats?.lastRunAt ?? null,
        lastDeleted: retentionStats?.lastDeleted ?? 0,
        deletedTotal: retentionStats?.deletedTotal ?? 0,
      },
    },
  })
}
