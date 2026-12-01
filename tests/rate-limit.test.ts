import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import {
  checkLoginRate,
  clearLoginFailures,
  recordLoginFailure,
} from '../functions/_lib/rate-limit'

let database: SqliteDatabase
let env: Env
const ip = '203.0.113.10'

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = { DB: database } as unknown as Env
})

afterEach(() => {
  database.close()
})

describe('login rate limit', () => {
  it('blocks after the maximum number of failures', async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await checkLoginRate(env, ip)).allowed).toBe(true)
      await recordLoginFailure(env, ip)
    }
    expect((await checkLoginRate(env, ip)).allowed).toBe(false)
  })

  it('does not lose increments under concurrent failures', async () => {
    // With a read-modify-write counter, concurrent requests can each read the
    // same count; the SQL increment must still reach the limit.
    await Promise.all(Array.from({ length: 12 }, () => recordLoginFailure(env, ip)))
    expect((await checkLoginRate(env, ip)).allowed).toBe(false)
  })

  it('clears the failures after a successful login', async () => {
    await recordLoginFailure(env, ip)
    await clearLoginFailures(env, ip)
    expect((await checkLoginRate(env, ip)).allowed).toBe(true)
  })

  it('ignores a counter whose window has expired', async () => {
    const now = Math.floor(Date.now() / 1000)
    database
      .prepare(
        'INSERT INTO login_attempts (ip, count, window_start, blocked_until) VALUES (?, 12, ?, NULL)',
      )
      .bind(ip, now - 60 * 60)
      .executeSync()

    expect((await checkLoginRate(env, ip)).allowed).toBe(true)
  })
})
