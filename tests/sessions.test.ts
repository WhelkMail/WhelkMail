import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import {
  createSession,
  listSessions,
  revokeOtherSessions,
  revokeSessionById,
  verifySession,
} from '../functions/_lib/crypto'

let database: SqliteDatabase
let env: Env

function makeEnv(password: string): Env {
  return {
    DB: database,
    APP_PASSWORD: password,
    TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
  } as unknown as Env
}

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = makeEnv('correct-horse-battery')
})

afterEach(() => {
  database.close()
})

describe('session management', () => {
  it('lists sessions and marks the current one', async () => {
    const first = await createSession(
      env,
      new Request('https://mail.example/', {
        headers: { 'User-Agent': 'Browser A', 'CF-Connecting-IP': '203.0.113.7' },
      }),
    )
    const second = await createSession(
      env,
      new Request('https://mail.example/', { headers: { 'User-Agent': 'Browser B' } }),
    )
    const sessions = await listSessions(env, second)
    expect(sessions).toHaveLength(2)
    expect(sessions.find((item) => item.current)?.userAgent).toBe('Browser B')
    expect(await verifySession(env, first)).toBe(true)
    await expect(revokeSessionById(env, sessions.find((item) => !item.current)!.id)).resolves.toBe(
      true,
    )
    expect(await verifySession(env, first)).toBe(false)
  })

  it('invalidates old sessions when APP_PASSWORD rotates', async () => {
    const token = await createSession(env, new Request('https://mail.example/'))
    expect(await verifySession(env, token)).toBe(true)
    env = makeEnv('a-brand-new-password')
    expect(await verifySession(env, token)).toBe(false)
  })

  it('keeps only the current session when others are revoked', async () => {
    const current = await createSession(env, new Request('https://mail.example/'))
    const other = await createSession(env, new Request('https://mail.example/'))
    await revokeOtherSessions(env, current)
    expect(await verifySession(env, current)).toBe(true)
    expect(await verifySession(env, other)).toBe(false)
  })
})
