import type { Env } from './env'
import { clientIp } from './rate-limit'
import type { SessionInfo } from '../../shared/types'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7
/** Session expiry after a period without any request, shorter than the absolute TTL. */
const SESSION_IDLE_SECONDS = 60 * 60 * 24 * 3
/** `last_seen_at` is written at most this often, so reads do not become writes. */
const SESSION_TOUCH_SECONDS = 300
const TWO_FACTOR_CHALLENGE_TTL_SECONDS = 300
const OAUTH_STATE_TTL_SECONDS = 600

/** Changes count of a D1 run, which is what makes conditional updates safe. */
export function changesOf(result: unknown): number {
  const meta = (result as { meta?: { changes?: number } } | null)?.meta
  return Number(meta?.changes ?? 0)
}

export type OAuthKind = 'google' | 'microsoft' | 'drive'

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  return fromBase64(normalized + padding)
}

export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

export async function sha256Hex(value: string): Promise<string> {
  return [...(await sha256Bytes(value))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return toBase64Url(await sha256Bytes(verifier))
}

function rawKey(env: Env): Uint8Array<ArrayBuffer> {
  const key = fromBase64(env.TOKEN_ENC_KEY)
  if (key.length !== 32) {
    throw new Error('TOKEN_ENC_KEY must be a base64-encoded 32-byte key')
  }
  return key
}

async function aesKey(env: Env): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', rawKey(env), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

async function hmacKey(env: Env): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', rawKey(env), 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: encoder.encode('whelkmail/hmac-v1'),
    },
    base,
    256,
  )
  return crypto.subtle.importKey(
    'raw',
    new Uint8Array(bits),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

/**
 * Encrypted values carry a format version so the cipher, IV size or KDF can be
 * changed later while old values stay readable.
 */
const ENCRYPTED_FORMAT = 'v1'

export async function encryptString(env: Env, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await aesKey(env),
    encoder.encode(value),
  )
  return `${ENCRYPTED_FORMAT}.${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`
}

export async function decryptString(env: Env, value: string): Promise<string> {
  const parts = value.split('.')
  // Versioned `v1.iv.data`, plus the legacy `iv.data` written before versioning.
  const [ivPart, dataPart] =
    parts.length === 3 && parts[0] === ENCRYPTED_FORMAT
      ? [parts[1], parts[2]]
      : [parts[0], parts[1]]
  if (!ivPart || !dataPart) {
    throw new Error('Invalid encrypted token')
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(ivPart) },
    await aesKey(env),
    fromBase64(dataPart),
  )
  return decoder.decode(plaintext)
}

export async function sign(env: Env, payload: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(env), encoder.encode(payload))
  return toBase64Url(new Uint8Array(signature))
}

export function safeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false
  }
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  if (left.length !== right.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i] ^ right[i]
  }
  return diff === 0
}

export async function cleanupExpiredAuth(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
      env.DB.prepare('DELETE FROM oauth_states WHERE expires_at <= ? OR used = 1').bind(now),
      env.DB.prepare('DELETE FROM login_attempts WHERE window_start < ? AND (blocked_until IS NULL OR blocked_until <= ?)').bind(
        now - 60 * 60 * 24,
        now,
      ),
    ])
  } catch {
    // Best effort: cleanup must never block authentication.
  }
}

async function passwordFingerprint(env: Env): Promise<string> {
  return sign(env, `session-password:${env.APP_PASSWORD}`)
}

function isMissingFingerprintColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /no such column:.*password_fingerprint|has no column named password_fingerprint/i.test(
    message,
  )
}

export async function createSession(env: Env, request?: Request): Promise<string> {
  const token = randomToken(32)
  const tokenHash = await sha256Hex(token)
  const now = Math.floor(Date.now() / 1000)
  const nowIso = new Date().toISOString()
  const detected = request ? clientIp(request, env) : 'unknown'
  const ip = detected === 'unknown' ? null : detected
  const userAgent = request?.headers.get('User-Agent')?.slice(0, 300) ?? null
  const fingerprint = await passwordFingerprint(env)
  const values = [
    crypto.randomUUID(),
    tokenHash,
    nowIso,
    now + SESSION_TTL_SECONDS,
    nowIso,
    ip,
    userAgent,
  ] as const
  try {
    await env.DB.prepare(
      'INSERT INTO sessions (id, token_hash, created_at, expires_at, last_seen_at, ip, user_agent, password_fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(...values, fingerprint)
      .run()
  } catch (error) {
    // Migration 040 adds password_fingerprint. A deployment whose database has
    // not run it yet must still be able to sign in (2FA would otherwise fail
    // with an internal error right after a valid code); password rotation
    // invalidation activates as soon as the migration is applied.
    if (!isMissingFingerprintColumn(error)) {
      throw error
    }
    await env.DB.prepare(
      'INSERT INTO sessions (id, token_hash, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(...values)
      .run()
  }
  await cleanupExpiredAuth(env)
  return token
}

export async function verifySession(env: Env, token: string | null): Promise<boolean> {
  if (!token) {
    return false
  }
  const tokenHash = await sha256Hex(token)
  let row: {
    id: string
    expires_at: number
    last_seen_at: string
    password_fingerprint?: string | null
  } | null = null
  try {
    row = await env.DB.prepare(
      'SELECT id, expires_at, last_seen_at, password_fingerprint FROM sessions WHERE token_hash = ?',
    )
      .bind(tokenHash)
      .first<{
        id: string
        expires_at: number
        last_seen_at: string
        password_fingerprint: string | null
      }>()
  } catch (error) {
    if (!isMissingFingerprintColumn(error)) {
      throw error
    }
    row = await env.DB.prepare(
      'SELECT id, expires_at, last_seen_at FROM sessions WHERE token_hash = ?',
    )
      .bind(tokenHash)
      .first<{ id: string; expires_at: number; last_seen_at: string }>()
  }
  if (!row) {
    return false
  }
  const now = Math.floor(Date.now() / 1000)
  if (row.expires_at <= now) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(row.id).run()
    return false
  }
  // APP_PASSWORD changed since this session was created: the old cookie must no
  // longer be accepted. Legacy rows without a fingerprint adopt the current one.
  // `undefined` means the column itself is missing (migration 040 pending).
  if (row.password_fingerprint !== undefined) {
    const fingerprint = await passwordFingerprint(env)
    if (row.password_fingerprint === null) {
      await env.DB.prepare('UPDATE sessions SET password_fingerprint = ? WHERE id = ?')
        .bind(fingerprint, row.id)
        .run()
    } else if (!safeEqual(row.password_fingerprint, fingerprint)) {
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(row.id).run()
      return false
    }
  }
  // Idle expiry: an unused session ends before its absolute TTL. `last_seen_at`
  // is an ISO timestamp from createSession.
  const lastSeenMs = Date.parse(row.last_seen_at)
  if (Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs > SESSION_IDLE_SECONDS * 1000) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(row.id).run()
    return false
  }
  // Slide the idle window, but only occasionally: this path runs on every call.
  if (Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs > SESSION_TOUCH_SECONDS * 1000) {
    await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), row.id)
      .run()
  }
  return true
}

export async function revokeSession(env: Env, token: string | null): Promise<void> {
  if (!token) {
    return
  }
  const tokenHash = await sha256Hex(token)
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run()
}

/** Sign out every session, for a security-sensitive change (e.g. disabling 2FA). */
export async function revokeAllSessions(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions').run()
}

/** Sign out every session except the one that owns `token`. */
export async function revokeOtherSessions(env: Env, token: string | null): Promise<number> {
  if (!token) {
    await revokeAllSessions(env)
    return 0
  }
  const tokenHash = await sha256Hex(token)
  const result = await env.DB.prepare('DELETE FROM sessions WHERE token_hash <> ?')
    .bind(tokenHash)
    .run()
  return changesOf(result)
}

/** Revoke one session by its id. Returns whether a row was removed. */
export async function revokeSessionById(env: Env, id: string): Promise<boolean> {
  const result = await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run()
  return changesOf(result) > 0
}

export async function sessionIdFromToken(env: Env, token: string | null): Promise<string | null> {
  if (!token) {
    return null
  }
  const row = await env.DB.prepare('SELECT id FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first<{ id: string }>()
  return row?.id ?? null
}

export async function listSessions(env: Env, currentToken: string | null): Promise<SessionInfo[]> {
  const currentId = await sessionIdFromToken(env, currentToken)
  const now = Math.floor(Date.now() / 1000)
  const rows = await env.DB.prepare(
    'SELECT id, created_at, expires_at, last_seen_at, ip, user_agent FROM sessions WHERE expires_at > ? ORDER BY last_seen_at DESC',
  )
    .bind(now)
    .all<{
    id: string
    created_at: string
    expires_at: number
    last_seen_at: string
    ip: string | null
    user_agent: string | null
  }>()
  return rows.results.map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastSeenAt: row.last_seen_at,
    ip: row.ip,
    userAgent: row.user_agent,
    current: row.id === currentId,
  }))
}

export async function verifyPassword(env: Env, password: string): Promise<boolean> {
  if (typeof password !== 'string' || !env.APP_PASSWORD) {
    return false
  }
  return safeEqual(password, env.APP_PASSWORD)
}

export async function createTwoFactorChallenge(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const expires = now + TWO_FACTOR_CHALLENGE_TTL_SECONDS
  const nonce = randomToken(16)
  const payload = `2fa:${expires}:${nonce}`
  const signature = await sign(env, payload)
  // Store the nonce so the challenge can be redeemed exactly once: a signed
  // token alone stays valid until it expires, which allows replay.
  await env.DB.prepare(
    `INSERT INTO oauth_states (state_hash, kind, account_id, code_verifier, created_at, expires_at, used)
     VALUES (?, '2fa', '', NULL, ?, ?, 0)`,
  )
    .bind(await sha256Hex(nonce), now, expires)
    .run()
  return `${toBase64Url(encoder.encode(payload))}.${signature}`
}

async function readTwoFactorChallenge(
  env: Env,
  challenge: string,
): Promise<{ nonce: string; expires: number } | null> {
  const [encoded, signature] = challenge.split('.')
  if (!encoded || !signature) {
    return null
  }
  let payload = ''
  try {
    payload = decoder.decode(fromBase64Url(encoded))
  } catch {
    return null
  }
  const expected = await sign(env, payload)
  if (!safeEqual(signature, expected)) {
    return null
  }
  const [prefix, expiresPart, nonce] = payload.split(':')
  const expires = Number(expiresPart)
  if (prefix !== '2fa' || !nonce || !Number.isFinite(expires)) {
    return null
  }
  return { nonce, expires }
}

/** Validate the challenge signature and expiry without consuming it. */
export async function checkTwoFactorChallenge(env: Env, challenge: string): Promise<boolean> {
  const parsed = await readTwoFactorChallenge(env, challenge)
  return parsed !== null && parsed.expires >= Math.floor(Date.now() / 1000)
}

export async function verifyTwoFactorChallenge(env: Env, challenge: string): Promise<boolean> {
  const parsed = await readTwoFactorChallenge(env, challenge)
  if (!parsed) {
    return false
  }
  const now = Math.floor(Date.now() / 1000)
  if (parsed.expires < now) {
    return false
  }
  // Consume the stored nonce atomically: only one request can redeem it.
  const result = await env.DB.prepare(
    `UPDATE oauth_states SET used = 1
      WHERE state_hash = ? AND kind = '2fa' AND used = 0 AND expires_at > ?`,
  )
    .bind(await sha256Hex(parsed.nonce), now)
    .run()
  return changesOf(result) === 1
}

export async function createOAuthState(
  env: Env,
  accountId: string,
  kind: OAuthKind,
  codeVerifier: string,
): Promise<string> {
  const state = randomToken(32)
  const stateHash = await sha256Hex(state)
  const now = Math.floor(Date.now() / 1000)
  await env.DB.prepare(
    'INSERT INTO oauth_states (state_hash, kind, account_id, code_verifier, created_at, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, 0)',
  )
    .bind(stateHash, kind, accountId, codeVerifier, now, now + OAUTH_STATE_TTL_SECONDS)
    .run()
  return state
}

export async function consumeOAuthState(
  env: Env,
  state: string,
  kind: OAuthKind,
): Promise<{ accountId: string; codeVerifier: string | null } | null> {
  const stateHash = await sha256Hex(state)
  const now = Math.floor(Date.now() / 1000)
  const row = await env.DB.prepare(
    'SELECT account_id, code_verifier FROM oauth_states WHERE state_hash = ? AND kind = ? AND used = 0 AND expires_at > ?',
  )
    .bind(stateHash, kind, now)
    .first<{ account_id: string; code_verifier: string | null }>()
  if (!row) {
    return null
  }
  // Consume atomically and re-check the conditions the SELECT relied on, so a
  // state that expired (or changed kind) between the two queries is not used.
  const consumed = await env.DB.prepare(
    'UPDATE oauth_states SET used = 1 WHERE state_hash = ? AND kind = ? AND used = 0 AND expires_at > ?',
  )
    .bind(stateHash, kind, now)
    .run()
  if (changesOf(consumed) !== 1) {
    return null
  }
  return { accountId: row.account_id, codeVerifier: row.code_verifier }
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie')
  if (!header) {
    return null
  }
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) {
      return rest.join('=')
    }
  }
  return null
}

export function sessionCookie(token: string, secure: boolean): string {
  const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`
  return `mc_session=${token}; ${attributes}${secure ? '; Secure' : ''}`
}

export function clearedSessionCookie(secure: boolean): string {
  return `mc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
}
