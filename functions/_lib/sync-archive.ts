import type { Folder } from '../../shared/types'
import type { Env } from './env'
import type { AccountRow } from './db'
import { archiveStorageForDriver } from './storage'
import { archiveRemovalOutcome, archiveRemovalPlan } from './storage/purge-plan'
import { recordCleanupFailures, type PurgeFailure } from './storage/cleanup-log'
import { isSchemaError } from './schema'

export interface ArchiveRow {
  id: string
  archive_key: string | null
  archive_driver: string | null
}

/**
 * Remove the archived objects of rows that are being dropped from the mirror.
 *
 * Failures are recorded in `storage_cleanup_log` so an object that could not be
 * deleted is at least traceable, exactly like an account purge.
 */
export async function removeArchiveObjects(
  env: Env,
  account: AccountRow,
  rows: ArchiveRow[],
): Promise<void> {
  const failures: PurgeFailure[] = []
  const removedKeys: string[] = []
  for (const row of rows) {
    if (!row.archive_key) {
      continue
    }
    const plan = archiveRemovalPlan(row.archive_driver)
    let error: unknown = null
    let attempted = false
    let unavailable = false
    // A recorded driver is authoritative: only that backend is touched, so a
    // delete that "succeeds" on the other backend (R2 is idempotent, Drive
    // treats 404 as success) cannot hide an object left on the real one. An
    // unknown/legacy driver is attempted on every backend, and the reference is
    // kept if any of them is unavailable.
    for (const driver of plan.drivers) {
      const storage = archiveStorageForDriver(env, account, driver)
      if (!storage) {
        unavailable = true
        continue
      }
      attempted = true
      try {
        await storage.remove(row.archive_key)
      } catch (removeError) {
        error = removeError
      }
    }
    const outcome = archiveRemovalOutcome({
      known: plan.known,
      attempted,
      unavailable,
      failed: error !== null,
    })
    if (outcome === 'removed') {
      removedKeys.push(row.archive_key)
    } else {
      failures.push({
        driver: row.archive_driver ?? 'archive',
        key: row.archive_key,
        error:
          error instanceof Error
            ? error.message
            : unavailable
              ? 'An archive backend is not available; keeping the reference'
              : 'No archive backend is configured for this object',
      })
    }
  }
  if (removedKeys.length > 0) {
    // Drop the index rows only for objects that are actually gone; a failed
    // removal stays in the index so an account purge can retry it.
    const statements: D1PreparedStatement[] = removedKeys.map((key) =>
      env.DB.prepare('DELETE FROM archived_messages WHERE account_id = ? AND storage_key = ?').bind(
        account.id,
        key,
      ),
    )
    await env.DB.batch(statements).catch(() => undefined)
  }
  if (failures.length > 0) {
    await recordCleanupFailures(env, account, failures).catch(() => undefined)
  }
}

/** Bodies already copied to R2/Drive for this folder. */
export async function countArchived(env: Env, accountId: string, folder: Folder): Promise<number> {
  try {
    const row = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM imap_messages WHERE account_id = ? AND folder = ? AND archived = 1',
    )
      .bind(accountId, folder)
      .first<{ count: number }>()
    return row?.count ?? 0
  } catch (error) {
    if (isSchemaError(error)) {
      return 0
    }
    throw error
  }
}
