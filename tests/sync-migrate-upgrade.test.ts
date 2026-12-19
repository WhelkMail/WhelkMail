import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { imapMessageId, parseImapMessageId } from '../functions/_lib/mail/ids'
import { migrateLegacyMessageIds } from '../functions/_lib/sync-migrate'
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

  it('reconciles restored archive ids and retention counters', async () => {
    const db = openV180Database()
    migrateSqlite(db, root)
    const env = { DB: db } as unknown as Env
    db.prepare(
      `INSERT INTO archived_messages
        (id, account_id, original_message_id, message_id, subject, from_email, sent_at, storage_driver, storage_key, archived_at, status, restored_rfc_message_id, restored_at)
       VALUES ('arch-r', 'acc', 'i_acc.a.1.1', '<Restored@Example.com>', 'Restored', 'a@example.com', ?, 'r2', 'k', ?, 'restored', 'restored@example.com', ?)`,
    )
      .bind(now, now, now)
      .executeSync()
    await expect(
      findRestoredMessageIds(env, 'acc', ['<RESTORED@example.com>', '<other@example.com>']),
    ).resolves.toEqual(new Set(['restored@example.com']))
    expect(reconciledRetentionPruned(1000, 600)).toBe(400)
    expect(reconciledRetentionPruned(800, 600)).toBe(200)
    expect(reconciledRetentionPruned(null, 600)).toBe(0)
    db.close()
  })
})
