#!/usr/bin/env node
/**
 * Full installation backup, distinct from the configuration export.
 *
 *   node scripts/backup.mjs                      # Docker/Node: VACUUM INTO data/backups
 *   node scripts/backup.mjs /path/to/backup.sqlite
 *
 * On Cloudflare, D1 is exported with wrangler:
 *   npx wrangler d1 export mail-client --remote --output=./backup.sql
 *
 * The backup contains account credentials encrypted with TOKEN_ENC_KEY and the
 * full message mirror: keep it private. Objects archived on R2/Drive/S3 are not
 * included in the SQLite file and must be copied separately (rclone/wrangler).
 */
import { mkdirSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2)
const target = args.find((arg) => !arg.startsWith('--'))
const root = process.cwd()
const databasePath = process.env.DB_PATH ?? join(root, 'data', 'whelkmail.sqlite')

if (!existsSync(databasePath)) {
  console.error(`[backup] database not found: ${databasePath}`)
  process.exit(1)
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const output = resolve(target ?? join(root, 'data', 'backups', `whelkmail-${stamp}.sqlite`))
mkdirSync(dirname(output), { recursive: true })

if (process.argv.includes('--cloudflare')) {
  const name = process.env.WHELKMAIL_D1_NAME ?? 'mail-client'
  const result = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['wrangler', 'd1', 'export', name, '--remote', `--output=${output.replace(/\.sqlite$/, '.sql')}`],
    { stdio: 'inherit', cwd: root },
  )
  process.exit(result.status ?? 1)
}

const db = new DatabaseSync(databasePath)
try {
  // VACUUM INTO produces a consistent snapshot even while the app is running
  // in WAL mode, with no external sqlite3 binary required.
  db.exec(`VACUUM INTO '${output.replace(/'/g, "''")}'`)
  console.log(`[backup] wrote ${output} (${statSync(output).size} bytes)`)
  console.log('[backup] archived objects (R2/Drive/S3) are not included; copy them separately.')
} finally {
  db.close()
}
