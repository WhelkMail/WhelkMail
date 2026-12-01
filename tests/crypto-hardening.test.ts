import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import {
  createTwoFactorChallenge,
  decryptString,
  encryptString,
  verifyTwoFactorChallenge,
} from '../functions/_lib/crypto'
import { enableTwoFactor, verifySecondFactor } from '../functions/_lib/two-factor'

const keyA = Buffer.from('a'.repeat(32)).toString('base64')
const keyB = Buffer.from('b'.repeat(32)).toString('base64')

let database: SqliteDatabase

function envWith(key: string): Env {
  return { DB: database as unknown as Env['DB'], TOKEN_ENC_KEY: key } as unknown as Env
}

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
})

afterEach(() => {
  database.close()
})

describe('encrypted value format', () => {
  it('writes a versioned value and reads it back', async () => {
    const env = envWith(keyA)
    const encrypted = await encryptString(env, 'imap-password')

    expect(encrypted.startsWith('v1.')).toBe(true)
    expect(await decryptString(env, encrypted)).toBe('imap-password')
  })

  it('still decrypts values written before versioning', async () => {
    const env = envWith(keyA)
    const encrypted = await encryptString(env, 'legacy-password')
    const legacy = encrypted.slice('v1.'.length)

    expect(await decryptString(env, legacy)).toBe('legacy-password')
  })
})

describe('two-factor challenge', () => {
  it('can be redeemed only once', async () => {
    const env = envWith(keyA)
    const challenge = await createTwoFactorChallenge(env)

    expect(await verifyTwoFactorChallenge(env, challenge)).toBe(true)
    // A signed challenge alone would stay valid until it expired; the stored
    // nonce makes a replay fail.
    expect(await verifyTwoFactorChallenge(env, challenge)).toBe(false)
  })
})

describe('recovery codes', () => {
  it('consumes a recovery code once', async () => {
    const env = envWith(keyA)
    await enableTwoFactor(env, 'JBSWY3DPEHPK3PXP', ['ABCDE-12345', 'FGHIJ-67890'])

    expect(await verifySecondFactor(env, 'ABCDE-12345')).toBe(true)
    expect(await verifySecondFactor(env, 'ABCDE-12345')).toBe(false)
  })

  it('still accepts a recovery code when the encryption key changed', async () => {
    const env = envWith(keyA)
    await enableTwoFactor(env, 'JBSWY3DPEHPK3PXP', ['ABCDE-12345', 'FGHIJ-67890'])

    // Simulate a changed/lost TOKEN_ENC_KEY: the TOTP secret no longer decrypts,
    // but the recovery hashes (plain SHA-256) still do.
    const rotated = envWith(keyB)
    expect(await verifySecondFactor(rotated, 'FGHIJ-67890')).toBe(true)
  })
})
