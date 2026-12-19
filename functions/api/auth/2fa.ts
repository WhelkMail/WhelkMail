import {
  checkTwoFactorChallenge,
  createSession,
  revokeSession,
  sessionCookie,
  verifyTwoFactorChallenge,
} from '../../_lib/crypto'
import type { Env } from '../../_lib/env'
import { fail, isSecure, json, readJson } from '../../_lib/http'
import {
  checkLoginRate,
  clearLoginFailures,
  clientIp,
  recordLoginFailure,
} from '../../_lib/rate-limit'
import {
  checkSecondFactor,
  commitSecondFactor,
  isTwoFactorEnabled,
} from '../../_lib/two-factor'

interface TwoFactorBody {
  challenge?: string
  code?: string
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const body = await readJson<TwoFactorBody>(context.request)
  const ip = clientIp(context.request, context.env)
  const rate = await checkLoginRate(context.env, ip)
  if (!rate.allowed) {
    return fail(
      'Too many attempts',
      429,
      undefined,
      'too_many_attempts',
      { 'Retry-After': String(rate.retryAfter) },
    )
  }
  if (!(await isTwoFactorEnabled(context.env))) {
    return fail('Two-factor authentication is not enabled', 400, undefined, 'totp_not_enabled')
  }
  // Validate the challenge without consuming it, so a mistyped code does not
  // force a new password login. It is consumed only once the code is correct.
  if (!body.challenge || !(await checkTwoFactorChallenge(context.env, body.challenge))) {
    return fail('Invalid or expired challenge', 401, undefined, 'totp_challenge_invalid')
  }
  if (typeof body.code !== 'string' || !body.code.trim()) {
    await recordLoginFailure(context.env, ip)
    return fail('Invalid authentication code', 401, undefined, 'totp_invalid')
  }
  // Check the code first, without consuming its time-step or recovery code:
  // if a later step fails the user can retry the same still-valid code.
  const checked = await checkSecondFactor(context.env, body.code)
  if (!checked.ok) {
    await recordLoginFailure(context.env, ip)
    if (checked.reason === 'replayed') {
      return fail(
        'This authentication code has already been used. Wait for the next code in your authenticator.',
        401,
        undefined,
        'totp_reused',
      )
    }
    return fail('Invalid authentication code', 401, undefined, 'totp_invalid')
  }
  // Create the session before consuming the challenge and the code. Every
  // failure below revokes the fresh session, so a mistyped/expired challenge
  // never burns a valid second factor.
  const token = await createSession(context.env, context.request)
  if (!(await verifyTwoFactorChallenge(context.env, body.challenge))) {
    await revokeSession(context.env, token)
    return fail('Invalid or expired challenge', 401, undefined, 'totp_challenge_invalid')
  }
  if (!(await commitSecondFactor(context.env, checked.proof))) {
    await revokeSession(context.env, token)
    await recordLoginFailure(context.env, ip)
    return fail(
      'This authentication code has already been used. Wait for the next code in your authenticator.',
      401,
      undefined,
      'totp_reused',
    )
  }
  await clearLoginFailures(context.env, ip)
  return json({ ok: true }, 200, {
    'Set-Cookie': sessionCookie(token, isSecure(context.request)),
  })
}
