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
async function verifyTotpOnce(env: Env, secret: string, code: string): Promise<boolean> {
  const counter = await matchTotpCounter(secret, code)
  if (counter === null) {
    return false
  }
  const stored = await getSetting(env, KEY_LAST_COUNTER)
  const last = stored === null ? null : Number(stored)
  if (last !== null && Number.isFinite(last) && counter <= last) {
    return false
  }
  // Monotonic upsert: only advance, never move the counter backwards.
  const result = await env.DB.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE CAST(app_settings.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
  )
    .bind(KEY_LAST_COUNTER, String(counter))
    .run()
  if (changesOf(result) === 1) {
    return true
  }
  // Lost a race to another request; accept only if the stored step is still older.
  const fresh = await getSetting(env, KEY_LAST_COUNTER)
  const freshLast = fresh === null ? null : Number(fresh)
  return freshLast === null || !Number.isFinite(freshLast) || counter > freshLast
}

/**
 * Consume one recovery code atomically.
 *
 * The hashes live in a JSON value, so the update is conditional on the value
 * that was read: a concurrent request that consumed the same code first makes
 * the update affect zero rows, and the loop retries against the new list.
 */
async function consumeRecoveryCode(env: Env, code: string): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const raw = await getSetting(env, KEY_RECOVERY)
    if (!raw) {
      return false
    }
    let hashes: string[]
    try {
      const parsed = JSON.parse(raw) as unknown
      hashes = Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : []
    } catch {
      return false
    }
    const index = await matchRecoveryCode(code, hashes)
    if (index < 0) {
      return false
    }
    hashes.splice(index, 1)
    const result = await env.DB.prepare(
      'UPDATE app_settings SET value = ? WHERE key = ? AND value = ?',
    )
      .bind(JSON.stringify(hashes), KEY_RECOVERY, raw)
      .run()
    if (changesOf(result) === 1) {
      return true
    }
  }
  return false
}

export async function verifySecondFactor(env: Env, code: string): Promise<boolean> {
  if (!(await isTwoFactorEnabled(env))) {
    return false
  }
  let secret: string | null = null
  try {
    secret = await getPendingSecret(env)
  } catch {
    // A changed or lost TOKEN_ENC_KEY leaves the TOTP secret undecryptable; the
    // recovery codes must still work, so fall through instead of throwing.
    secret = null
  }
  if (secret && (await verifyTotpOnce(env, secret, code))) {
    return true
  }
  return consumeRecoveryCode(env, code)
}
