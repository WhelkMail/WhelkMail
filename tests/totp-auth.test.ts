import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateSqlite } from '../server/adapters/db/migrate'
import { openSqlite, type SqliteDatabase } from '../server/adapters/db/sqlite'
import type { Env } from '../functions/_lib/env'
import { responseForError } from '../functions/_lib/http'
import {
  createSession,
  createTwoFactorChallenge,
  verifySession,
} from '../functions/_lib/crypto'
import {
  checkSecondFactor,
  commitSecondFactor,
  enableTwoFactor,
  storePendingSecret,
  verifySecondFactor,
} from '../functions/_lib/two-factor'
import { matchTotpCounter, otpauthUri } from '../functions/_lib/totp'
import { onRequestPost as twoFactorLogin } from '../functions/api/auth/2fa'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

function base32Decode(secret: string): Uint8Array {
  let bits = 0
  let value = 0
  const output: number[] = []
  for (const char of secret.replace(/[\s-]/g, '').toUpperCase()) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) continue
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return new Uint8Array(output)
}

async function totpForCounter(secret: string, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    base32Decode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  )
  const buffer = new ArrayBuffer(8)
  new DataView(buffer).setBigUint64(0, BigInt(counter))
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, buffer))
  const offset = hmac[hmac.length - 1] & 0x0f
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff)
  return String(binary % 1_000_000).padStart(6, '0')
}

function currentCounter(): number {
  return Math.floor(Date.now() / 1000 / 30)
}

let database: SqliteDatabase
let env: Env

beforeEach(() => {
  database = openSqlite(':memory:')
  migrateSqlite(database, process.cwd())
  env = {
    DB: database,
    APP_PASSWORD: 'correct-horse-battery',
    TOKEN_ENC_KEY: Buffer.alloc(32, 11).toString('base64'),
  } as unknown as Env
})

afterEach(() => {
  vi.restoreAllMocks()
  database.close()
})

function callTwoFactor(body: unknown): Promise<Response> {
  const context = {
    request: new Request('https://mail.example/api/auth/2fa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
    params: {},
    waitUntil: () => undefined,
    next: async () => new Response(null),
  }
  return (twoFactorLogin as unknown as (ctx: typeof context) => Promise<Response>)(context)
}

function sessionTokenFrom(response: Response): string | null {
  const cookie = response.headers.get('Set-Cookie') ?? ''
  const match = cookie.match(/mc_session=([^;]+)/)
  return match?.[1] ?? null
}

describe('TOTP algorithm and URI', () => {
  it('matches the RFC 6238 SHA-1 test vectors', async () => {
    const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    const spy = vi.spyOn(Date, 'now')
    spy.mockReturnValue(59_000)
    expect(await matchTotpCounter(rfcSecret, '287082')).toBe(1)
    spy.mockReturnValue(1_111_111_109_000)
    expect(await matchTotpCounter(rfcSecret, '081804')).toBe(37_037_036)
  })

  it('builds a standard otpauth URI', () => {
    const uri = new URL(otpauthUri(SECRET, 'me@example.com'))
    expect(uri.protocol).toBe('otpauth:')
    expect(uri.hostname).toBe('totp')
    expect(uri.searchParams.get('secret')).toBe(SECRET)
    expect(uri.searchParams.get('algorithm')).toBe('SHA1')
    expect(uri.searchParams.get('digits')).toBe('6')
    expect(uri.searchParams.get('period')).toBe('30')
    expect(uri.searchParams.get('issuer')).toBe('WhelkMail')
  })

  it('ignores non-string codes instead of throwing an internal error', async () => {
    expect(await matchTotpCounter(SECRET, 123456 as unknown as string)).toBeNull()
  })
})

describe('second factor check and commit', () => {
  beforeEach(async () => {
    await storePendingSecret(env, SECRET)
    await enableTwoFactor(env, SECRET, ['abcde-12345'])
  })

  it('accepts a code once and reports a reused code as replayed', async () => {
    const code = await totpForCounter(SECRET, currentCounter())
    const check = await checkSecondFactor(env, code)
    expect(check.ok).toBe(true)
    if (!check.ok) return
    expect(await commitSecondFactor(env, check.proof)).toBe(true)

    const replay = await checkSecondFactor(env, code)
    expect(replay).toEqual({ ok: false, reason: 'replayed' })
    expect(await verifySecondFactor(env, code)).toBe(false)

    // A later time-step (still inside the ±1 window) is accepted.
    const nextCode = await totpForCounter(SECRET, currentCounter() + 1)
    expect(await verifySecondFactor(env, nextCode)).toBe(true)
  })

  it('consumes a recovery code exactly once', async () => {
    const check = await checkSecondFactor(env, 'ABCDE-12345')
    expect(check.ok).toBe(true)
    if (!check.ok) return
    expect(await commitSecondFactor(env, check.proof)).toBe(true)
    expect(await checkSecondFactor(env, 'ABCDE-12345')).toEqual({ ok: false, reason: 'invalid' })
  })

  it('rejects non-string input without throwing', async () => {
    expect(await checkSecondFactor(env, 123456 as unknown as string)).toEqual({
      ok: false,
      reason: 'invalid',
    })
  })
})

describe('two-factor login endpoint', () => {
  beforeEach(async () => {
    await storePendingSecret(env, SECRET)
    await enableTwoFactor(env, SECRET, ['abcde-12345'])
  })

  it('creates a session with a valid code and reports replay on reuse', async () => {
    const code = await totpForCounter(SECRET, currentCounter())
    const challenge = await createTwoFactorChallenge(env)
    const ok = await callTwoFactor({ challenge, code })
    expect(ok.status).toBe(200)
    const token = sessionTokenFrom(ok)
    expect(token).not.toBeNull()
    expect(await verifySession(env, token)).toBe(true)

    const secondChallenge = await createTwoFactorChallenge(env)
    const replay = await callTwoFactor({ challenge: secondChallenge, code })
    expect(replay.status).toBe(401)
    expect(await replay.json()).toMatchObject({ code: 'totp_reused' })

    const nextCode = await totpForCounter(SECRET, currentCounter() + 1)
    const later = await callTwoFactor({ challenge: secondChallenge, code: nextCode })
    expect(later.status).toBe(200)
  })

  it('does not burn the code when the challenge fails', async () => {
    const code = await totpForCounter(SECRET, currentCounter())
    const challenge = await createTwoFactorChallenge(env)
    const bad = await callTwoFactor({ challenge: `${challenge}x`, code })
    expect(bad.status).toBe(401)
    expect(await bad.json()).toMatchObject({ code: 'totp_challenge_invalid' })

    const good = await callTwoFactor({ challenge, code })
    expect(good.status).toBe(200)
  })

  it('returns 401 for malformed codes instead of an internal error', async () => {
    const challenge = await createTwoFactorChallenge(env)
    const numeric = await callTwoFactor({ challenge, code: 123456 })
    expect(numeric.status).toBe(401)
    expect(await numeric.json()).toMatchObject({ code: 'totp_invalid' })
    const missing = await callTwoFactor({ challenge })
    expect(missing.status).toBe(401)
  })

  it('still signs in when migration 040 (sessions.password_fingerprint) is pending', async () => {
    database.prepare('ALTER TABLE sessions DROP COLUMN password_fingerprint').executeSync()
    const code = await totpForCounter(SECRET, currentCounter())
    const challenge = await createTwoFactorChallenge(env)
    const response = await callTwoFactor({ challenge, code })
    expect(response.status).toBe(200)
    const token = sessionTokenFrom(response)
    expect(await verifySession(env, token)).toBe(true)
  })
})

describe('session schema compatibility and error mapping', () => {
  it('keeps sessions usable before migration 040 is applied', async () => {
    database.prepare('ALTER TABLE sessions DROP COLUMN password_fingerprint').executeSync()
    const token = await createSession(env, new Request('https://mail.example/'))
    expect(await verifySession(env, token)).toBe(true)
  })

  it('maps a missing column to a 503 schema_outdated response', async () => {
    const response = responseForError(new Error('D1_ERROR: no such column: foo'))
    expect(response?.status).toBe(503)
    expect(await response?.json()).toMatchObject({ code: 'schema_outdated' })
  })
})
