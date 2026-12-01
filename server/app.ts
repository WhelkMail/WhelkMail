import type { Env } from '../functions/_lib/env'
import { fail, HttpError } from '../functions/_lib/http'
import { passwordGuard } from '../functions/_lib/password-guard'
import {
  originGuard,
  sessionGuard,
  tokenKeyGuard,
  withSecurityHeaders,
} from '../functions/_lib/request-guard'
import { allowedMethods, handlerFor, matchRoute } from './router'
import type { ApiContext, AppRuntime, ApiHandler } from './types'

/**
 * Runtime-agnostic entrypoint for the API. Pages keeps using its own
 * `functions/api/_middleware.ts`; the Workers and Node entries call this. The
 * authentication, origin and header policy is shared with Pages through
 * `functions/_lib/request-guard`, so the two runtimes cannot drift.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  runtime: AppRuntime,
): Promise<Response> {
  try {
    const url = new URL(request.url)

    // An insecure APP_PASSWORD must not serve the application at all: the Node
    // entry refuses to start, this is the same policy for Workers.
    const blocked = passwordGuard(env, url.pathname)
    if (blocked) {
      return withSecurityHeaders(blocked)
    }

    const misconfiguredKey = tokenKeyGuard(env, url.pathname)
    if (misconfiguredKey) {
      return withSecurityHeaders(misconfiguredKey)
    }

    const unauthorized = await sessionGuard(request, env)
    if (unauthorized) {
      return withSecurityHeaders(unauthorized)
    }

    const forbidden = originGuard(request)
    if (forbidden) {
      return withSecurityHeaders(forbidden)
    }

    const matched = matchRoute(url.pathname)
    if (!matched) {
      return withSecurityHeaders(fail('Not found', 404, undefined, 'not_found'))
    }

    const method = request.method.toUpperCase()
    const handler = handlerFor(matched.route.module, method) as ApiHandler | undefined
    if (!handler) {
      return withSecurityHeaders(
        fail('Method not allowed', 405, undefined, 'method_not_allowed', {
          Allow: allowedMethods(matched.route.module).join(', '),
        }),
      )
    }

    const context: ApiContext = {
      request,
      env,
      params: matched.params,
      waitUntil: (promise) => runtime.waitUntil(promise),
      next: async () => fail('Not found', 404, undefined, 'not_found'),
    }

    const response = await handler(context)
    if (method === 'HEAD') {
      return withSecurityHeaders(
        new Response(null, { status: response.status, headers: response.headers }),
      )
    }
    return withSecurityHeaders(response)
  } catch (error) {
    if (error instanceof HttpError) {
      return withSecurityHeaders(fail(error.message, error.status))
    }
    return withSecurityHeaders(fail('Internal error', 500, undefined, 'internal'))
  }
}
