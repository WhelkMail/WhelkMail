/**
 * What the Workers deploy should do with the database.
 *
 * Pure on purpose: the decision is the part that can go wrong, and it is tested
 * without a Cloudflare account. `scripts/deploy.mjs` only gathers the facts and
 * executes the plan.
 */

/**
 * @typedef {'bootstrap' | 'upgrade' | 'manual' | 'unreachable'} DeployDatabasePlan
 *
 * @typedef {object} DeployDatabaseState
 * @property {boolean} initialized The database exists and has the `accounts` table.
 * @property {boolean} registry `schema_migrations` exists, so the state is known.
 * @property {boolean} unknown The state could not be read (missing database, credentials, network).
 * @property {boolean} initRequested `--init-db` was passed: treat an unreadable database as new.
 */
/**
 * - `bootstrap`: schema.sql plus the migration baseline, after deploying (the
 *   deploy may be what provisions D1 in the first place).
 * - `upgrade`: apply the pending migrations **before** deploying, because the
 *   code being published may depend on them.
 * - `manual`: a database without a registry; only an operator can decide what has
 *   already been applied, so nothing is guessed.
 * - `unreachable`: the state could not be read and `--init-db` was not passed.
 *
 * @param {DeployDatabaseState} state
 * @returns {DeployDatabasePlan}
 */
export function planDatabase(state) {
  if (state.unknown) {
    return state.initRequested ? 'bootstrap' : 'unreachable'
  }
  if (!state.initialized) {
    return 'bootstrap'
  }
  return state.registry ? 'upgrade' : 'manual'
}

/** @type {Record<'manual' | 'unreachable', string>} */
export const PLAN_MESSAGES = {
  manual: [
    'This database has a schema but no schema_migrations table.',
    'Nothing was deployed: only an operator can tell which migrations it contains.',
    '',
    '  1. Check the schema against db/migrations (columns, tables, indexes).',
    '  2. If it is already up to date, record the baseline once:',
    '       node scripts/migrate.mjs remote --mark-applied',
    '     It refuses to record a migration whose objects are missing.',
    '  3. Rerun npm run deploy.',
  ].join('\n'),
  unreachable: [
    'The D1 database could not be read, so the deploy stopped before publishing code',
    'that may need a schema change.',
    '',
    '  - First install (the database does not exist yet): rerun with',
    '      npm run deploy -- --init-db',
    '    It deploys, applies db/schema.sql and records the migration baseline.',
    '  - Existing installation: check the DB binding and the Wrangler credentials,',
    '    then rerun. Nothing has been deployed.',
  ].join('\n'),
}
