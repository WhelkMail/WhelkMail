import { changesOf, decryptString, encryptString } from './crypto'
import type { Env } from './env'
import { hashRecoveryCode, matchRecoveryCode, matchTotpCounter } from './totp'

const KEY_ENABLED = 'totp_enabled'
const KEY_SECRET = 'totp_secret_enc'
const KEY_RECOVERY = 'totp_recovery_json'
const KEY_LAST_COUNTER = 'totp_last_counter'

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>()
  return row?.value ?? null
}

function settingStatement(env: Env, key: string, value: string): D1PreparedStatement {
  return env.DB.prepare(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).bind(key, value)
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await settingStatement(env, key, value).run()
}

export async function deleteSettings(env: Env, keys: string[]): Promise<void> {
  if (keys.length === 0) {
    return
  }
  const placeholders = keys.map(() => '?').join(', ')
  await env.DB.prepare(`DELETE FROM app_settings WHERE key IN (${placeholders})`)
    .bind(...keys)
    .run()
}

export async function isTwoFactorEnabled(env: Env): Promise<boolean> {
  return (await getSetting(env, KEY_ENABLED)) === '1'
}

export async function getPendingSecret(env: Env): Promise<string | null> {
  const encrypted = await getSetting(env, KEY_SECRET)
  return encrypted ? decryptString(env, encrypted) : null
}

export async function storePendingSecret(env: Env, secret: string): Promise<void> {
  const encrypted = await encryptString(env, secret)
  await env.DB.batch([
    settingStatement(env, KEY_SECRET, encrypted),
    settingStatement(env, KEY_ENABLED, '0'),
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(KEY_RECOVERY),
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(KEY_LAST_COUNTER),
  ])
}

export async function loadRecoveryHashes(env: Env): Promise<string[]> {
  const value = await getSetting(env, KEY_RECOVERY)
  if (!value) {
    return []
  }
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export async function enableTwoFactor(
  env: Env,
  secret: string,
  recoveryCodes: string[],
): Promise<void> {
  const hashes = await Promise.all(recoveryCodes.map(hashRecoveryCode))
  const encrypted = await encryptString(env, secret)
  await env.DB.batch([
    settingStatement(env, KEY_SECRET, encrypted),
    settingStatement(env, KEY_RECOVERY, JSON.stringify(hashes)),
    settingStatement(env, KEY_ENABLED, '1'),
  ])
}

export async function disableTwoFactor(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(KEY_ENABLED),
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(KEY_SECRET),
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(KEY_RECOVERY),
    env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(KEY_LAST_COUNTER),
  ])
}

/**
 * Verify a TOTP code once. The last accepted time-step is stored, so the same
 * six digits cannot be replayed during their validity window.
 */
export type SecondFactorProof =
  | { kind: 'totp'; counter: number }
  | { kind: 'recovery'; raw: string; nextRaw: string }

export type SecondFactorCheck =
  | { ok: true; proof: SecondFactorProof }
  | { ok: false; reason: 'invalid' | 'replayed' }

async function checkTotp(
  env: Env,
  secret: string,
  code: string,
): Promise<{ status: 'ok'; counter: number } | { status: 'replayed' | 'invalid' }> {
  const counter = await matchTotpCounter(secret, code)
  if (counter === null) {
    return { status: 'invalid' }
  }
  const stored = await getSetting(env, KEY_LAST_COUNTER)
  const last = stored === null ? null : Number(stored)
  if (last !== null && Number.isFinite(last) && counter <= last) {
    return { status: 'replayed' }
  }
  return { status: 'ok', counter }
}

async function checkRecovery(
  env: Env,
  code: string,
): Promise<{ raw: string; nextRaw: string } | null> {
  const raw = await getSetting(env, KEY_RECOVERY)
  if (!raw) {
    return null
  }
  let hashes: string[]
  try {
    const parsed = JSON.parse(raw) as unknown
    hashes = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return null
  }
  const index = await matchRecoveryCode(code, hashes)
  if (index < 0) {
    return null
  }
  hashes.splice(index, 1)
  return { raw, nextRaw: JSON.stringify(hashes) }
}

/**
 * Validate a second factor without consuming it.
 *
 * The counter / recovery code is only committed once the challenge and session
 * have been created, so a failure in a later step does not burn a valid code
 * and leave the user stuck on "invalid code" for the rest of its window.
 */
export async function checkSecondFactor(env: Env, code: string): Promise<SecondFactorCheck> {
  if (!(await isTwoFactorEnabled(env)) || typeof code !== 'string') {
    return { ok: false, reason: 'invalid' }
  }
  let secret: string | null = null
  try {
    secret = await getPendingSecret(env)
  } catch {
    // A changed or lost TOKEN_ENC_KEY leaves the TOTP secret undecryptable; the
    // recovery codes must still work, so fall through instead of throwing.
    secret = null
  }
  if (secret) {
    const result = await checkTotp(env, secret, code)
    if (result.status === 'ok') {
      return { ok: true, proof: { kind: 'totp', counter: result.counter } }
    }
    if (result.status === 'replayed') {
      // A six-digit code that matches the secret but was already accepted is a
      // replay, not a typo: tell the user to wait for the next code.
      return { ok: false, reason: 'replayed' }
    }
  }
  const recovery = await checkRecovery(env, code)
  if (recovery) {
    return { ok: true, proof: { kind: 'recovery', ...recovery } }
  }
  return { ok: false, reason: 'invalid' }
}

/**
 * Atomically consume a previously checked second factor. Returns false when a
 * concurrent request consumed the same time-step or recovery code first.
 */
export async function commitSecondFactor(env: Env, proof: SecondFactorProof): Promise<boolean> {
  if (proof.kind === 'totp') {
    const result = await env.DB.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE CAST(app_settings.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
    )
      .bind(KEY_LAST_COUNTER, String(proof.counter))
      .run()
    return changesOf(result) === 1
  }
  const result = await env.DB.prepare(
    'UPDATE app_settings SET value = ? WHERE key = ? AND value = ?',
  )
    .bind(proof.nextRaw, KEY_RECOVERY, proof.raw)
    .run()
  return changesOf(result) === 1
}

export async function verifySecondFactor(env: Env, code: string): Promise<boolean> {
  const check = await checkSecondFactor(env, code)
  if (!check.ok) {
    return false
  }
  return commitSecondFactor(env, check.proof)
}
