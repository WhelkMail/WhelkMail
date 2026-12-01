import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveWorkerName } from './worker-name.mjs'

let name
try {
  name = resolveWorkerName()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}

const wrangler = join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js')
if (!existsSync(wrangler)) {
  console.error('Wrangler is not installed. Run npm install first.')
  process.exit(1)
}

function run(argv) {
  const res = spawnSync(process.execPath, argv, { stdio: 'inherit' })
  if (res.error) {
    console.error(res.error.message)
    process.exit(1)
  }
  if ((res.status ?? 1) !== 0) {
    process.exit(res.status ?? 1)
  }
}

const extraArgs = process.argv.slice(2)
run([wrangler, 'deploy', ...(name ? ['--name', name] : []), ...extraArgs])

// Ensure D1 tables exist on fresh deployments and record applied migrations.
if (!extraArgs.includes('--dry-run') && existsSync(join(process.cwd(), 'db', 'schema.sql'))) {
  const database = process.env.WHELKMAIL_D1_NAME ?? 'mail-client'
  run([wrangler, 'd1', 'execute', database, '--remote', '--file=./db/schema.sql'])
  const migrate = join(dirname(fileURLToPath(import.meta.url)), 'migrate.mjs')
  run([migrate, 'remote', '--mark-applied'])
}
