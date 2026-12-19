import { useEffect, useState } from 'react'
import { Laptop, LogOut, RefreshCw } from 'lucide-react'
import type { SessionInfo } from '../../shared/types'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { errorText } from '../lib/errors'
import { formatDate } from '../lib/utils'

export function SessionsSettings() {
  const { t, locale } = useI18n()
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  async function load() {
    setLoading(true)
    try {
      const response = await api.sessions()
      setSessions(response.sessions)
    } catch (reason) {
      setError(errorText(reason, t))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    api
      .sessions()
      .then((response) => {
        if (!cancelled) {
          setSessions(response.sessions)
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(errorText(reason, t))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [t])

  async function revoke(id: string) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await api.revokeSession(id)
      setNotice(t('security.sessionRevoked'))
      await load()
    } catch (reason) {
      setError(errorText(reason, t))
    } finally {
      setBusy(false)
    }
  }

  async function revokeOthers() {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await api.revokeOtherSessions()
      await load()
    } catch (reason) {
      setError(errorText(reason, t))
    } finally {
      setBusy(false)
    }
  }

  async function revokeAll() {
    setBusy(true)
    setError(null)
    try {
      await api.revokeAllSessions()
      window.location.reload()
    } catch (reason) {
      setError(errorText(reason, t))
      setBusy(false)
    }
  }

  if (loading) {
    return <p className="text-xs text-muted">{t('common.loading')}</p>
  }

  return (
    <div className="rounded-2xl border border-line bg-white p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <Laptop size={15} className="text-muted" />
            {t('security.sessionsTitle')}
          </p>
          <p className="mt-1 max-w-lg text-[11px] text-muted">{t('security.sessionsHint')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void revokeOthers()}
            className="flex items-center gap-1.5 rounded-lg border border-line bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            <RefreshCw size={13} />
            {t('security.sessionsRevokeOthers')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void revokeAll()}
            className="flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs text-rose-700 hover:bg-rose-50 disabled:opacity-40"
          >
            <LogOut size={13} />
            {t('security.sessionsRevokeAll')}
          </button>
        </div>
      </div>

      {notice ? <p className="mt-2 text-xs text-emerald-700">{notice}</p> : null}
      {error ? <p className="mt-2 text-xs text-rose-700">{error}</p> : null}

      <div className="mt-4 space-y-2">
        {sessions.length === 0 ? (
          <p className="text-xs text-muted">{t('security.sessionsEmpty')}</p>
        ) : (
          sessions.map((session) => (
            <div
              key={session.id}
              className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-line px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 text-xs font-medium text-slate-800">
                  <span className="truncate">
                    {session.userAgent || t('security.sessionUnknownDevice')}
                  </span>
                  {session.current ? (
                    <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] text-emerald-700">
                      {t('security.sessionCurrent')}
                    </span>
                  ) : null}
                </p>
                <p className="mt-1 text-[11px] text-muted">
                  {t('security.sessionLastSeen', {
                    date: formatDate(session.lastSeenAt, locale),
                  })}
                  {session.ip ? ` · ${t('security.sessionIp', { ip: session.ip })}` : ''}
                </p>
              </div>
              {!session.current ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void revoke(session.id)}
                  className="rounded-lg border border-line bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                >
                  {t('security.sessionRevoke')}
                </button>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
