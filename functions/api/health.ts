import { APP_VERSION } from '../../shared/version'
import { tokenKeyProblem } from '../../shared/token-key'
import { readCookie, verifySession } from '../_lib/crypto'
import type { Env } from '../_lib/env'
import { googleMailConfigured } from '../_lib/google/oauth'
import { json } from '../_lib/http'
import { microsoftConfigured } from '../_lib/microsoft/oauth'
import { relayInfo } from '../_lib/relay'

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const env = context.env
  // The endpoint stays reachable without a session so monitoring keeps working
  // (and `passwordGuard` lets it through while the app is misconfigured), but the
  // integration fingerprint is only shown to an authenticated caller.
  let authenticated = false
  try {
    authenticated = await verifySession(env, readCookie(context.request, 'mc_session'))
  } catch {
    authenticated = false
  }
  if (!authenticated) {
    return json({ ok: true, version: APP_VERSION })
  }

  const relay = relayInfo(env)
  return json({
    ok: true,
    version: APP_VERSION,
    driveConfigured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    r2Configured: Boolean(env.BUCKET),
    relayConfigured: relay.configured,
    relayProvider: relay.provider,
    relayLabel: relay.label,
    maxAttachmentBytes: relay.maxAttachmentBytes,
    microsoftConfigured: microsoftConfigured(env),
    googleMailConfigured: googleMailConfigured(env),
    pushConfigured: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
    cronConfigured: Boolean(env.CRON_SECRET),
    tokenKeyValid: tokenKeyProblem(env.TOKEN_ENC_KEY) === null,
  })
}
