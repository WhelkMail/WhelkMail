import type { Env } from './env'
import { isSchemaError } from './schema'

export const SYNC_LOCK_TTL_MS = 5 * 60 * 1000

export interface SyncLock {
  expiresAt: number
  owner: string | null
}

export async function acquireSyncLock(
  env: Env,
  accountId: string,
  folder: string,
): Promise<SyncLock | null> {
  const key = `${accountId}:${folder}`
  const now = Date.now()
  const expiresAt = now + SYNC_LOCK_TTL_MS
  const owner = crypto.randomUUID()
  try {
    const result = await env.DB.prepare(
      `INSERT INTO imap_sync_locks (lock_key, expires_at, owner) VALUES (?, ?, ?)
       ON CONFLICT(lock_key) DO UPDATE SET expires_at = excluded.expires_at, owner = excluded.owner
       WHERE imap_sync_locks.expires_at < ?`,
    )
      .bind(key, expiresAt, owner, now)
      .run()
    return (result.meta.changes ?? 0) > 0 ? { expiresAt, owner } : null
  } catch (error) {
    if (isSchemaError(error)) {
      // Older databases may not have the lock table or owner column; run unlocked.
      return { expiresAt: 0, owner: null }
    }
    throw error
  }
}

export async function renewSyncLock(
  env: Env,
  accountId: string,
  folder: string,
  lock: SyncLock,
): Promise<void> {
  if (!lock.owner) {
    return
  }
  try {
    const result = await env.DB.prepare(
      'UPDATE imap_sync_locks SET expires_at = ? WHERE lock_key = ? AND owner = ?',
    )
      .bind(Date.now() + SYNC_LOCK_TTL_MS, `${accountId}:${folder}`, lock.owner)
      .run()
    if ((result.meta.changes ?? 0) === 0) {
      throw new Error('Sync lock lost to another worker')
    }
  } catch (error) {
    if (isSchemaError(error)) {
      return
    }
    throw error
  }
}

export async function releaseSyncLock(
  env: Env,
  accountId: string,
  folder: string,
  lock: SyncLock,
): Promise<void> {
  if (!lock.owner) {
    return
  }
  try {
    await env.DB.prepare(
      'DELETE FROM imap_sync_locks WHERE lock_key = ? AND owner = ?',
    )
      .bind(`${accountId}:${folder}`, lock.owner)
      .run()
  } catch {
    // The lock expires on its own; release is best effort.
  }
}

export async function cleanupExpiredSyncLocks(env: Env): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM imap_sync_locks WHERE expires_at < ?')
      .bind(Date.now())
      .run()
  } catch (error) {
    if (!isSchemaError(error)) {
      throw error
    }
  }
}
