import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { imapMessageId, parseImapMessageId } from '../functions/_lib/mail/ids'
import { migrateLegacyMessageIds, migrateLegacyUids } from '../functions/_lib/sync-migrate'
import { repairLegacyRelayPointers } from '../functions/_lib/mail/relay-target'
import { parseImapPointer } from '../shared/relay-copy'
import { findRestoredMessageIds } from '../functions/_lib/sync-restored'
import { reconciledRetentionPruned } from '../functions/_lib/sync-plan'

const root = process.cwd()
const now = '2026-01-01T00:00:00.000Z'

/** Build a database with the 1.8.0 schema (migrations 001-039 recorded). */
function openV180Database(): SqliteDatabase {
  const db = openSqlite(':memory:')
  db.exec(readFileSync(join(root, 'db', 'schema.sql'), 'utf8'))
  // Remove the columns introduced by 1.9.1 migrations 040/041.
  for (const [table, column] of [
    ['sessions', 'password_fingerprint'],
    ['imap_sync', 'retention_pruned'],
    ['imap_sync', 'retention_cutoff'],
    ['imap_messages', 'filter_pending'],
    ['imap_messages', 'restored_from_archive'],
    ['archived_messages', 'restored_rfc_message_id'],
    ['archived_messages', 'restored_at'],
    ['archived_messages', 'restore_started_at'],
    ['archived_messages', 'restore_token'],
    ['archived_messages', 'restore_folder'],
    ['imap_sync', 'relay_pointers_repaired'],
  ]) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
  }
  const files = readdirSync(join(root, 'db', 'migrations'))
    .filter((file) => file.endsWith('.sql') && file < '040')
    .sort()
  for (const file of files) {
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)')
      .bind(file, now)
      .executeSync()
  }
  return db
}

function seedLegacyMessage(db: SqliteDatabase, uid: number): { legacyId: string; newId: string } {
  const legacyId = imapMessageId('acc', 'inbox', uid)
  const newId = imapMessageId('acc', 'inbox', uid, 55)
  db.prepare(
    `INSERT INTO imap_messages
      (id, account_id, folder, uid, uid_validity, stable_key, message_id, from_email, to_json, subject, sent_at, created_at, updated_at)
     VALUES (?, 'acc', 'inbox', ?, 55, ?, ?, 'sender@example.com', '[]', 'Old mail', ?, ?, ?)`,
  )
    .bind(legacyId, uid, `key-${uid}`, `<old-${uid}@example.com>`, now, now, now)
    .executeSync()
  return { legacyId, newId }
}

function references(db: SqliteDatabase, messageId: string): string[] {
  const found: string[] = []
  const queries: [string, string][] = [
    ['message_labels', 'SELECT message_id AS ref FROM message_labels WHERE message_id = ?'],
    ['archived_messages', 'SELECT original_message_id AS ref FROM archived_messages WHERE original_message_id = ?'],
    ['imap_body_cache', 'SELECT message_id AS ref FROM imap_body_cache WHERE message_id = ?'],
    ['forward_log', 'SELECT message_id AS ref FROM forward_log WHERE message_id = ?'],
    ['deletion_log', 'SELECT message_id AS ref FROM deletion_log WHERE message_id = ?'],
    ['auto_reply_log', 'SELECT message_id AS ref FROM auto_reply_log WHERE message_id = ?'],
    ['automation_tasks', 'SELECT message_id AS ref FROM automation_tasks WHERE message_id = ?'],
  ]
  for (const [name, sql] of queries) {
    const rows = db.prepare(sql).bind(messageId).executeSync().results
    if (rows.length > 0) {
      found.push(name)
    }
  }
  return found
}

function seedReferences(db: SqliteDatabase, legacyId: string): void {
  db.prepare(
    'INSERT INTO message_labels (message_id, account_id, folder, label_id, created_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(legacyId, 'acc', 'inbox', 'label-1', now)
    .executeSync()
  db.prepare(
    `INSERT INTO archived_messages (id, account_id, original_message_id, subject, from_email, sent_at, storage_driver, storage_key, archived_at, status)
     VALUES ('arch-1', 'acc', ?, 'Old mail', 'sender@example.com', ?, 'r2', 'key-1', ?, 'stored')`,
  )
    .bind(legacyId, now, now)
    .executeSync()
  db.prepare(
    'INSERT INTO imap_body_cache (message_id, account_id, folder, uid, body, size, cached_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(legacyId, 'acc', 'inbox', 7, new Uint8Array([1]), 1, now)
    .executeSync()
  db.prepare(
    'INSERT INTO forward_log (id, filter_id, account_id, message_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind('fwd-1', 'filter-1', 'acc', legacyId, 'pending', now, now)
    .executeSync()
  db.prepare(
    'INSERT INTO deletion_log (id, account_id, message_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind('del-1', 'acc', legacyId, 'pending', now, now)
    .executeSync()
  db.prepare(
    'INSERT INTO auto_reply_log (id, account_id, message_id, sender_email, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind('reply-1', 'acc', legacyId, 'sender@example.com', 'pending', now)
    .executeSync()
  db.prepare(
    'INSERT INTO automation_tasks (id, account_id, message_id, kind, target, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind('task-1', 'acc', legacyId, 'forward', 'filter-1', 'pending', now, now)
    .executeSync()
}

describe('1.8.0 -> current schema upgrade', () => {
  it('applies migrations 040/041 and migrates every reference of a legacy id', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    const { legacyId, newId } = seedLegacyMessage(db, 7)
    seedReferences(db, legacyId)
    expect(references(db, legacyId)).toHaveLength(7)

    const result = await migrateLegacyMessageIds(env, 'acc', 'inbox', 55)

    expect(result).toEqual({ migrated: 1, remaining: false })
    expect(references(db, legacyId)).toEqual([])
    expect(references(db, newId).sort()).toEqual([
      'archived_messages',
      'auto_reply_log',
      'automation_tasks',
      'deletion_log',
      'forward_log',
      'imap_body_cache',
      'message_labels',
    ])
    const row = db
      .prepare('SELECT id, uid_validity FROM imap_messages WHERE account_id = ? AND folder = ?')
      .bind('acc', 'inbox')
      .executeSync<{ id: string; uid_validity: number }>().results[0]
    expect(row).toEqual({ id: newId, uid_validity: 55 })
    db.close()
  })

  it('processes legacy ids progressively and resumes until complete', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    for (let uid = 100; uid < 130; uid += 1) {
      seedLegacyMessage(db, uid)
    }

    const first = await migrateLegacyMessageIds(env, 'acc', 'inbox', 55, { maxRows: 5 })
    expect(first).toEqual({ migrated: 5, remaining: true })

    let total = first.migrated
    let remaining = first.remaining
    let guard = 0
    while (remaining && guard < 20) {
      const next = await migrateLegacyMessageIds(env, 'acc', 'inbox', 55, { maxRows: 5 })
      total += next.migrated
      remaining = next.remaining
      guard += 1
    }
    expect(total).toBe(30)
    expect(remaining).toBe(false)
    const rows = db
      .prepare("SELECT id FROM imap_messages WHERE account_id = 'acc' AND folder = 'inbox'")
      .executeSync<{ id: string }>().results
    expect(rows).toHaveLength(30)
    expect(rows.every((row) => parseImapMessageId(row.id)?.uidValidity === 55)).toBe(true)
    db.close()
  })

  it('reconciles restored tokens, destination folders and retention counters', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    db.prepare(
      `INSERT INTO archived_messages
        (id, account_id, original_message_id, message_id, subject, from_email, sent_at, storage_driver, storage_key, archived_at, status, restored_rfc_message_id, restored_at, restore_token, restore_folder)
       VALUES ('arch-r', 'acc', 'i_acc.a.1.1', '<Restored@Example.com>', 'Restored', 'a@example.com', ?, 'r2', 'k', ?, 'restoring', 'restored@example.com', ?, 'token-r', 'inbox')`,
    )
      .bind(now, now, now)
      .executeSync()
    await expect(findRestoredMessageIds(env, 'acc', 'inbox', ['token-r', 'other'])).resolves.toEqual(
      new Set(['token-r']),
    )
    const row = db
      .prepare("SELECT status, restored_at FROM archived_messages WHERE id = 'arch-r'")
      .executeSync<{ status: string; restored_at: string | null }>().results[0]
    expect(row.status).toBe('restored')
    expect(row.restored_at).not.toBeNull()
    expect(reconciledRetentionPruned(1000, 600)).toBe(400)
    expect(reconciledRetentionPruned(800, 600)).toBe(200)
    expect(reconciledRetentionPruned(null, 600)).toBe(0)
    db.close()
  })

  it('rewrites legacy relay pointers using the stored Message-ID, including already-migrated rows', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    const insertMessage = db.prepare(
      `INSERT INTO messages
        (id, account_id, folder, message_id, from_email, to_json, subject, sent_at, storage_driver, storage_key, status, created_at)
       VALUES (?, 'relay', 'sent', ?, 'me@example.com', '[]', 'Hi', ?, 'imap', ?, 'sent', ?)`,
    )
    // Legacy row migrated by this run.
    seedLegacyMessage(db, 5)
    db.prepare("UPDATE imap_messages SET folder = 'sent', uid = 5, message_id = '<same@example.com>', stable_key = 'k5' WHERE account_id = 'acc'")
      .executeSync()
    insertMessage
      .bind('m-legacy', '<same@example.com>', now, 'imap:acc:Sent%20Mail:5', now)
      .executeSync()
    // Already migrated row (4-part id) from a previous 1.9.0 migration.
    db.prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, message_id, from_email, to_json, subject, sent_at, created_at, updated_at)
       VALUES (?, 'acc', 'sent', 6, 88, 'k6', '<migrated@example.com>', 'me@example.com', '[]', 'Hi', ?, ?, ?)`,
    )
      .bind(imapMessageId('acc', 'sent', 6, 88), now, now, now)
      .executeSync()
    insertMessage
      .bind('m-migrated', '<migrated@example.com>', now, 'imap:acc:Sent%20Mail:6', now)
      .executeSync()
    // Mismatched Message-ID must not be rewritten.
    insertMessage
      .bind('m-wrong', '<other@example.com>', now, 'imap:acc:Sent%20Mail:6', now)
      .executeSync()

    await migrateLegacyMessageIds(env, 'acc', 'sent', 55)
    const result = await repairLegacyRelayPointers(env, 'acc', 'sent')

    expect(result.repaired).toBe(2)
    expect(result.skipped).toBe(1)
    const keys = db
      .prepare("SELECT id, storage_key FROM messages WHERE account_id = 'relay' ORDER BY id")
      .executeSync<{ id: string; storage_key: string }>().results
    expect(parseImapPointer(keys.find((row) => row.id === 'm-legacy')?.storage_key)?.uidValidity).toBe(55)
    expect(parseImapPointer(keys.find((row) => row.id === 'm-migrated')?.storage_key)?.uidValidity).toBe(88)
    expect(keys.find((row) => row.id === 'm-wrong')?.storage_key).toBe('imap:acc:Sent%20Mail:6')
    db.close()
  })

  it('retries relay pointer repair when the mirror row becomes available later', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    db.prepare(
      `INSERT INTO messages
        (id, account_id, folder, message_id, from_email, to_json, subject, sent_at, storage_driver, storage_key, status, created_at)
       VALUES ('m-retry', 'relay', 'sent', '<later@example.com>', 'me@example.com', '[]', 'Hi', ?, 'imap', 'imap:acc:Sent%20Mail:7', 'sent', ?)`,
    )
      .bind(now, now)
      .executeSync()

    // First pass: the mirror row does not exist yet, so the pointer is skipped.
    const before = await repairLegacyRelayPointers(env, 'acc', 'sent')
    expect(before).toEqual({ repaired: 0, skipped: 1 })

    db.prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, message_id, from_email, to_json, subject, sent_at, created_at, updated_at)
       VALUES (?, 'acc', 'sent', 7, 66, 'k7', '<later@example.com>', 'me@example.com', '[]', 'Hi', ?, ?, ?)`,
    )
      .bind(imapMessageId('acc', 'sent', 7, 66), now, now, now)
      .executeSync()

    const after = await repairLegacyRelayPointers(env, 'acc', 'sent')
    expect(after).toEqual({ repaired: 1, skipped: 0 })
    const key = db
      .prepare("SELECT storage_key FROM messages WHERE id = 'm-retry'")
      .executeSync<{ storage_key: string }>().results[0]?.storage_key
    expect(parseImapPointer(key)?.uidValidity).toBe(66)
    db.close()
  })

  it('handles more than 400 legacy rows and migrates remaining UIDs on demand', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    const insert = db.prepare(
      `INSERT INTO imap_messages
        (id, account_id, folder, uid, uid_validity, stable_key, from_email, to_json, subject, sent_at, created_at, updated_at)
       VALUES (?, 'acc', 'inbox', ?, 55, ?, 'sender@example.com', '[]', 'Old', ?, ?, ?)`,
    )
    for (let uid = 1; uid <= 410; uid += 1) {
      insert.bind(imapMessageId('acc', 'inbox', uid), uid, `key-${uid}`, now, now, now).executeSync()
    }

    const first = await migrateLegacyMessageIds(env, 'acc', 'inbox', 55)
    expect(first).toEqual({ migrated: 400, remaining: true })

    // A reset cursor + re-ingest migrates only the UIDs it is about to upsert;
    // this must rename the remaining legacy rows before inserting the new ids.
    const remaining = db
      .prepare("SELECT uid FROM imap_messages WHERE account_id = 'acc' AND folder = 'inbox' AND length(id) - length(replace(id, '.', '')) < 3")
      .executeSync<{ uid: number }>().results
    expect(remaining).toHaveLength(10)
    expect(await migrateLegacyUids(env, 'acc', 'inbox', 55, remaining.map((row) => row.uid))).toBe(10)
    const legacyLeft = db
      .prepare("SELECT COUNT(*) AS count FROM imap_messages WHERE account_id = 'acc' AND folder = 'inbox' AND length(id) - length(replace(id, '.', '')) < 3")
      .executeSync<{ count: number }>().results[0]?.count ?? 0
    expect(legacyLeft).toBe(0)
    db.close()
  })
})
