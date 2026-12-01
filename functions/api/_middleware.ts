import type { Env } from '../_lib/env'
import { fail, HttpError } from '../_lib/http'
import { passwordGuard } from '../_lib/password-guard'
import {
  originGuard,
  sessionGuard,
  tokenKeyGuard,
  withSecurityHeaders,
} from '../_lib/request-guard'
import { registerWorkersSockets } from '../../server/adapters/sockets/workers'

// Pages keeps its native file routing, so this middleware is the place where
// the Cloudflare socket implementation is installed for the IMAP/SMTP clients.
registerWorkersSockets()

export const onRequest: PagesFunction<Env> = async (context) => {
  try {
    const request = context.request
    const url = new URL(request.url)

    // Pages has no startup hook either: the policy is applied per request, as on
    // Workers.
    const blocked = passwordGuard(context.env, url.pathname)
    if (blocked) {
      return withSecurityHeaders(blocked)
    }

    const misconfiguredKey = tokenKeyGuard(context.env, url.pathname)
    if (misconfiguredKey) {
      return withSecurityHeaders(misconfiguredKey)
    }

    const unauthorized = await sessionGuard(request, context.env)
    if (unauthorized) {
      return withSecurityHeaders(unauthorized)
    }

    const forbidden = originGuard(request)
    if (forbidden) {
      return withSecurityHeaders(forbidden)
    }

    return withSecurityHeaders(await context.next())
  } catch (error) {
    if (error instanceof HttpError) {
      return withSecurityHeaders(fail(error.message, error.status))
    }
    return withSecurityHeaders(fail('Internal error', 500, undefined, 'internal'))
  }
}
