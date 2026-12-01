import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLAN_MESSAGES, planDatabase } from './deploy-plan.mjs'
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
const initRequested = extraArgs.includes('--init-db')
const deployArgs = extraArgs.filter((arg) => arg !== '--init-db')
const dryRun = deployArgs.includes('--dry-run')

const database = process.env.WHELKMAIL_D1_NAME ?? 'mail-client'
const migrate = join(dirname(fileURLToPath(import.meta.url)), 'migrate.mjs')

/** Read one column from the remote D1; null means "could not tell". */
function query(sql) {
  const res = spawnSync(
    process.execPath,
    [wrangler, 'd1', 'execute', database, '--remote', '--json', `--command=${sql}`],
    { encoding: 'utf8' },
  )
  if (res.error || (res.status ?? 1) !== 0) {
    return null
  }
  const text = res.stdout ?? ''
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end < start) {
    return null
  }
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    const first = Array.isArray(parsed) ? parsed[0] : parsed
    return first?.results ?? []
  } catch {
    return null
  }
}

function tableExists(table) {
  const rows = query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${table}'`)
  return rows === null ? null : rows.length > 0
}

const deploy = () => run([wrangler, 'deploy', ...(name ? ['--name', name] : []), ...deployArgs])

if (dryRun) {
  deploy()
  process.exit(0)
}

const accounts = tableExists('accounts')
const registry = accounts === true ? tableExists('schema_migrations') : false
const plan = planDatabase({
  initialized: accounts === true,
  registry: registry === true,
  unknown: accounts === null,
  initRequested,
})

if (plan === 'manual' || plan === 'unreachable') {
  console.error(`\n[deploy] stopped: ${plan}\n\n${PLAN_MESSAGES[plan]}\n`)
  process.exit(1)
}

if (plan === 'upgrade') {
  // The code being published may depend on the pending migrations: apply them
  // first. --mark-applied is never used here, it would record what was not run.
  console.log('[deploy] existing database: applying pending migrations first')
  run([migrate, 'remote'])
}

deploy()

if (plan === 'bootstrap') {
  // A fresh database: schema.sql creates the current schema, then the baseline is
  // recorded. migrate.mjs checks every object before recording anything.
  if (existsSync(join(process.cwd(), 'db', 'schema.sql'))) {
    console.log('[deploy] new database: applying db/schema.sql and recording the baseline')
    run([wrangler, 'd1', 'execute', database, '--remote', '--file=./db/schema.sql'])
    run([migrate, 'remote', '--mark-applied'])
  }
}
