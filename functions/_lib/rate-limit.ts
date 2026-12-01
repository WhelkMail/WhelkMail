import type { Env } from './env'

const WINDOW_SECONDS = 15 * 60
const MAX_ATTEMPTS = 10
const BLOCK_SECONDS = 15 * 60

interface AttemptRow {
  count: number
  window_start: number
  blocked_until: number | null
}

/**
 * The client address used for rate limiting.
 *
 * On Cloudflare `CF-Connecting-IP` is set by the platform and cannot be forged.
 * Behind a self-hosted proxy (the Node/Docker entry) `X-Forwarded-For` is built
 * by the client and by each proxy in turn, so the **last** entry is the address
 * the closest proxy saw. Taking the first one, as this used to, let anyone bypass
 * the login rate limit by sending their own header.
 */
export function clientIp(request: Request): string {
  const direct = request.headers.get('CF-Connecting-IP')
  if (direct) {
    return direct.slice(0, 64)
  }
  const chain = request.headers.get('X-Forwarded-For')
  if (!chain) {
    return 'unknown'
  }
  const entries = chain
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const closest = entries[entries.length - 1]
  return closest ? closest.slice(0, 64) : 'unknown'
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
