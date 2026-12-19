import {
  clearedSessionCookie,
  listSessions,
  readCookie,
  revokeAllSessions,
  revokeOtherSessions,
  revokeSessionById,
} from '../../_lib/crypto'
import type { Env } from '../../_lib/env'
import { fail, isSecure, json } from '../../_lib/http'

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const token = readCookie(context.request, 'mc_session')
  return json({ sessions: await listSessions(context.env, token) })
}

export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url)
  const token = readCookie(context.request, 'mc_session')
  const id = url.searchParams.get('id')
  if (url.searchParams.get('all') === '1') {
    await revokeAllSessions(context.env)
    return json({ ok: true, revoked: 'all' }, 200, {
      'Set-Cookie': clearedSessionCookie(isSecure(context.request)),
    })
  }
  if (url.searchParams.get('others') === '1') {
    const count = await revokeOtherSessions(context.env, token)
    return json({ ok: true, revoked: count })
  }
  if (!id) {
    return fail('Session id required', 400, undefined, 'session_invalid')
  }
  const revoked = await revokeSessionById(context.env, id)
  if (!revoked) {
    return fail('Session not found', 404, undefined, 'session_not_found')
  }
  return json({ ok: true, revoked: 1 })
}
