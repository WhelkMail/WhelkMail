import type { Env } from './env'

const WINDOW_SECONDS = 15 * 60
const MAX_ATTEMPTS = 10
const BLOCK_SECONDS = 15 * 60

interface AttemptRow {
  count: number
  window_start: number
  blocked_until: number | null
}

function truncate(value: string): string {
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 64) : 'unknown'
}

function trustedHops(env: Pick<Env, 'TRUSTED_PROXY_HOPS'> | undefined): number {
  const raw = env?.TRUSTED_PROXY_HOPS
  if (raw === undefined || raw === '') {
    return 1
  }
  const hops = Number(raw)
  return Number.isInteger(hops) && hops >= 0 && hops <= 10 ? hops : 1
}

/**
 * The client address used for rate limiting.
 *
 * Cloudflare and Docker need different trust models:
 * - Cloudflare sets `CF-Connecting-IP` at the edge and cannot be forged by the
 *   client; the platform runtime is assumed unless the Node entry set
 *   `RUNTIME=node`.
 * - Behind a self-hosted reverse proxy, `CF-Connecting-IP` is just a header a
 *   client can send if the proxy does not strip it, so it is ignored. The
 *   address is taken from `X-Forwarded-For` at the position written by the
 *   configured number of trusted proxy hops (`TRUSTED_PROXY_HOPS`, default 1),
 *   or from the TCP peer recorded by the Node entry when no proxy is trusted.
 */
export function clientIp(
  request: Request,
  env?: Pick<Env, 'RUNTIME' | 'TRUSTED_PROXY_HOPS'>,
): string {
  const runtime = env?.RUNTIME ?? 'cloudflare'
  if (runtime !== 'node') {
    const direct = request.headers.get('CF-Connecting-IP')
    if (direct) {
      return truncate(direct)
    }
    const chain = request.headers.get('X-Forwarded-For')
    if (!chain) {
      return 'unknown'
    }
    const entries = chain
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    return entries.length > 0 ? truncate(entries[entries.length - 1]) : 'unknown'
  }

  const hops = trustedHops(env)
  if (hops === 0) {
    const peer = request.headers.get('x-whelkmail-peer')
    return peer ? truncate(peer) : 'unknown'
  }
  const chain = request.headers.get('X-Forwarded-For')
  if (!chain) {
    return 'unknown'
  }
  const entries = chain
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const index = entries.length - hops
  if (index < 0 || index >= entries.length) {
    return 'unknown'
  }
  return truncate(entries[index])
}

export async function checkLoginRate(
  env: Env,
  ip: string,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const now = Math.floor(Date.now() / 1000)
  const row = await env.DB.prepare(
    'SELECT count, window_start, blocked_until FROM login_attempts WHERE ip = ?',
  )
    .bind(ip)
    .first<AttemptRow>()
  if (!row) {
    return { allowed: true, retryAfter: 0 }
  }
  if (row.blocked_until && row.blocked_until > now) {
    return { allowed: false, retryAfter: row.blocked_until - now }
  }
  if (row.window_start + WINDOW_SECONDS <= now) {
    return { allowed: true, retryAfter: 0 }
  }
  // Defense in depth: block on the count itself even if blocked_until was not
  // set (for example by a concurrent write that lost an increment).
  if (row.count >= MAX_ATTEMPTS) {
    return { allowed: false, retryAfter: Math.max(1, row.window_start + WINDOW_SECONDS - now) }
  }
  return { allowed: true, retryAfter: 0 }
}

export async function recordLoginFailure(env: Env, ip: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  // Reset an expired window in its own statement, so the increment below always
  // works on a current row.
  await env.DB.prepare(
    'UPDATE login_attempts SET count = 0, window_start = ?, blocked_until = NULL WHERE ip = ? AND window_start + ? <= ?',
  )
    .bind(now, ip, WINDOW_SECONDS, now)
    .run()
  // Increment in SQL (`count = count + 1`) instead of read-modify-write: two
  // concurrent failures can no longer lose each other's increment.
  await env.DB.prepare(
    `INSERT INTO login_attempts (ip, count, window_start, blocked_until) VALUES (?, 1, ?, NULL)
     ON CONFLICT(ip) DO UPDATE SET
       count = login_attempts.count + 1,
       blocked_until = CASE
         WHEN login_attempts.count + 1 >= ? THEN ? + ?
         ELSE login_attempts.blocked_until END`,
  )
    .bind(ip, now, MAX_ATTEMPTS, now, BLOCK_SECONDS)
    .run()
}

export async function clearLoginFailures(env: Env, ip: string): Promise<void> {
  await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run()
}
