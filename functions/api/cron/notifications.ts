import type { Folder } from '../../../shared/types'
import { messageLink } from '../../../shared/message-link'
import { syncIntervalDue } from '../../../shared/sync-interval'
import { listAccountRows } from '../../_lib/db'
import { deleteArchivedMessage } from '../../_lib/deletion'
import type { Env } from '../../_lib/env'
import { cleanupBodyCache } from '../../_lib/body-cache'
import { pruneMirroredMetadata } from '../../_lib/retention'
import { runFolderAutomation } from '../../_lib/automation'
import { autoReplyConfig } from '../../_lib/auto-reply'
import { drainAutomationTasks, enqueueAutomationTask } from '../../_lib/automation-tasks'
import { cleanupExpiredAuth } from '../../_lib/crypto'
import { applyFilters } from '../../_lib/filters'
import { fail, json } from '../../_lib/http'
import { pushConfigured, sendWebPush, type PushSubscriptionRecord } from '../../_lib/push'
import { cleanupExpiredSyncLocks } from '../../_lib/sync-locks'
import {
  cleanupOrphanSyncRows,
  imapMessageSummary,
  markSyncError,
  runSyncChunk,
  type ImapMessageRow,
} from '../../_lib/sync'

interface PushPrefsRow {
  account_id: string
  enabled: number
  folders_json: string
}

function parseFolders(value: string): Folder[] {
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) {
      return ['inbox']
    }
    return parsed.filter(
      (item): item is Folder => item === 'inbox' || item === 'sent' || item === 'draft',
    )
  } catch {
    return ['inbox']
  }
}

/**
 * The scheduled work itself, callable without an HTTP round trip.
 *
 * The Workers entry runs it directly from `scheduled()`, so a deployment that
 * never configured CRON_SECRET still gets sync, notifications, filters,
 * forwarding and cleanup. The HTTP endpoint below keeps the secret check for
 * external triggers (the separate `worker/` cron used by Pages deployments).
 */
export async function runScheduledTasks(
  env: Env,
): Promise<{ sent: number; forwarded: number; deleted: number }> {
  const canNotify = pushConfigured(env)
  const subscriptions = canNotify
    ? await env.DB.prepare(
        'SELECT id, endpoint, p256dh, auth FROM push_subscriptions',
      ).all<PushSubscriptionRecord>()
    : { results: [] as PushSubscriptionRecord[] }
  const notify = canNotify && subscriptions.results.length > 0

  await cleanupOrphanSyncRows(env).catch((error) => {
    console.error(
      `[cron] could not clean orphan sync rows: ${error instanceof Error ? error.message : error}`,
    )
  })
  const prefRows = await env.DB.prepare('SELECT * FROM push_prefs').all<PushPrefsRow>()
  const prefs = new Map(prefRows.results.map((row) => [row.account_id, row]))
  const accounts = await listAccountRows(env)
  const gone = new Set<string>()
  let sent = 0
  let forwarded = 0
  let deleted = 0

  for (const account of accounts) {
    if (account.kind !== 'imap' || !account.secret_enc) {
      continue
    }
    const pref = prefs.get(account.id)
    const notifyEnabled = pref ? Boolean(pref.enabled) : true
    const pushFolders = new Set<Folder>(pref ? parseFolders(pref.folders_json) : ['inbox'])
    // Forwarding filters can be scoped to one account (or global); only an
    // applicable filter makes this account's inbox mandatory.
    const forwardingFilter = await env.DB.prepare(
      `SELECT f.id FROM filters f
       LEFT JOIN accounts a ON a.id = f.account_id
       WHERE f.enabled = 1 AND f.forward_to_json <> '[]'
         AND (f.account_id = ? OR f.account_id = '' OR a.kind = 'relay')
       LIMIT 1`,
    )
      .bind(account.id)
      .first<{ id: string }>()
    const hasForwarding = Boolean(forwardingFilter)
    const autoReplyEnabled = Boolean((await autoReplyConfig(env, account).catch(() => null))?.enabled)
    // Work that produces a notification, a forward or a provider cleanup must
    // run every minute; the plain automatic sync follows the account interval.
    const requiredFolders = new Set<Folder>()
    // Without an active push subscription there is nothing to notify: a default
    // `enabled` preference must not force the Inbox to sync every minute.
    if (notify && notifyEnabled) {
      for (const folder of pushFolders) {
        requiredFolders.add(folder)
      }
    }
    if (hasForwarding || account.delete_after_archive || autoReplyEnabled) {
      requiredFolders.add('inbox')
    }
    const autoFolders = new Set<Folder>()
    if (account.auto_sync) {
      autoFolders.add('inbox')
      autoFolders.add('sent')
      autoFolders.add('draft')
      autoFolders.add('spam')
    }
    const folders = new Set<Folder>([...requiredFolders, ...autoFolders])
    if (folders.size === 0) {
      continue
    }
    // The interval is per folder: MAX(last_synced_at) across the account let a
    // frequently synced Inbox keep Sent/Drafts/Spam permanently "fresh" so they
    // never came due. A folder that was never synced counts as due.
    const syncRows = await env.DB.prepare(
      'SELECT folder, last_synced_at FROM imap_sync WHERE account_id = ?',
    )
      .bind(account.id)
      .all<{ folder: string; last_synced_at: string | null }>()
    const lastSyncByFolder = new Map(
      syncRows.results.map((row) => [row.folder, row.last_synced_at]),
    )

    for (const folder of folders) {
      const due =
        requiredFolders.has(folder) ||
        syncIntervalDue(lastSyncByFolder.get(folder) ?? null, account.sync_interval_minutes)
      if (!due) {
        continue
      }
      const visit = async (row: ImapMessageRow): Promise<void> => {
        const restoredFromArchive = Boolean(row.restored_from_archive)
        const summary = imapMessageSummary(row, account)
        const existingLabels = await env.DB.prepare(
          'SELECT label_id FROM message_labels WHERE message_id = ?',
        )
          .bind(row.id)
          .all<{ label_id: string }>()
        summary.labelIds = existingLabels.results.map((item) => item.label_id)
        // Filters run on every folder: the automatic account label is a filter
        // too, so sent, drafts and trash are labelled like the inbox. A message
        // restored from the archive is not new mail: keep labels, skip every
        // outbound side effect (forward, auto-reply, delete, notification).
        const forwards = await applyFilters(
          env,
          account.id,
          [summary],
          restoredFromArchive ? {} : { markDeferred: true },
        )
        if (restoredFromArchive) {
          return
        }

        // Labelling runs everywhere; the side effects that send externally go
        // through the durable queue so a failure is retried with backoff and a
        // possibly-delivered send is not repeated.
        if (folder === 'inbox') {
          for (const match of forwards) {
            await enqueueAutomationTask(env, {
              accountId: account.id,
              messageId: row.id,
              kind: 'forward',
              target: match.filterId,
            })
          }
          if (autoReplyEnabled) {
            await enqueueAutomationTask(env, {
              accountId: account.id,
              messageId: row.id,
              kind: 'auto_reply',
            })
          }
        }

        if (folder === 'inbox' && account.delete_after_archive) {
          const result = await deleteArchivedMessage(env, account, row)
          if (result === 'done') {
            deleted += 1
          }
        }

        if (notify && notifyEnabled && pushFolders.has(folder)) {
          const title = row.from_name || row.from_email || account.display_name
          const payload = {
            title,
            body: row.subject || '(nessun oggetto)',
            url: messageLink(folder, row.id, account.id),
            tag: row.id,
          }
          for (const subscription of subscriptions.results) {
            if (gone.has(subscription.endpoint)) {
              continue
            }
            try {
              const result = await sendWebPush(env, subscription, payload, {
                urgency: 'high',
              })
              if (result.ok) {
                sent += 1
              }
              if (result.gone) {
                gone.add(subscription.endpoint)
              }
            } catch {
              // Keep processing the remaining subscriptions.
            }
          }
        }
      }

      try {
        await runFolderAutomation(env, account.id, folder, {
          sync: () => runSyncChunk(env, account, folder),
          visit,
        })
      } catch (error) {
        await markSyncError(
          env,
          account.id,
          folder,
          error instanceof Error ? error.message : String(error),
        )
      }
    }

    if (account.delete_after_archive) {
      const pending = await env.DB.prepare(
        `SELECT m.* FROM imap_messages m
         LEFT JOIN deletion_log d ON d.message_id = m.id AND d.status = 'done'
         WHERE m.account_id = ? AND m.folder = 'inbox' AND m.archived = 1 AND m.archive_key IS NOT NULL AND m.restored_from_archive = 0 AND d.id IS NULL
         ORDER BY m.uid ASC LIMIT 10`,
      )
        .bind(account.id)
        .all<ImapMessageRow>()
      for (const row of pending.results) {
        const result = await deleteArchivedMessage(env, account, row)
        if (result === 'done') {
          deleted += 1
        }
      }
    }
  }

  // Run the queued forwards and auto replies (this run and any retry that is
  // due), so a message whose send failed is not left behind.
  const drained = await drainAutomationTasks(env).catch((error) => {
    console.error(
      `[automation] queue drain failed: ${error instanceof Error ? error.message : error}`,
    )
    return null
  })
  if (drained) {
    forwarded += drained.forwarded
  }

  await cleanupBodyCache(env).catch(() => undefined)
  await cleanupExpiredSyncLocks(env).catch(() => undefined)
  await cleanupExpiredAuth(env).catch(() => undefined)
  await pruneMirroredMetadata(env).catch(() => undefined)

  if (gone.size > 0) {
    await env.DB.batch(
      [...gone].map((endpoint) =>
        env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint),
      ),
    )
  }

  return { sent, forwarded, deleted }
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const secret = context.env.CRON_SECRET
  const authorization = context.request.headers.get('Authorization') ?? ''
  if (!secret || authorization !== `Bearer ${secret}`) {
    return fail('Unauthorized', 401, undefined, 'unauthorized')
  }
  const result = await runScheduledTasks(context.env)
  return json({ ok: true, ...result })
}
