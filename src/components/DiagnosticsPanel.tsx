import { useEffect, useState } from 'react'
import { Activity, RefreshCw } from 'lucide-react'
import type { Diagnostics } from '../../shared/types'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { errorText } from '../lib/errors'
import { formatDate } from '../lib/utils'

export function DiagnosticsPanel() {
  const { t, locale } = useI18n()
  const [data, setData] = useState<Diagnostics | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const response = await api.diagnostics()
      setData(response.diagnostics)
    } catch (reason) {
      setError(errorText(reason, t))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    api
      .diagnostics()
      .then((response) => {
        if (!cancelled) {
          setData(response.diagnostics)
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

  return (
    <div className="rounded-2xl border border-line bg-white p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <Activity size={15} className="text-muted" />
            {t('diagnostics.title')}
          </p>
          <p className="mt-1 max-w-lg text-[11px] text-muted">{t('diagnostics.hint')}</p>
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={() => void load()}
          className="flex items-center gap-1.5 rounded-lg border border-line bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-40"
        >
          <RefreshCw size={13} />
          {t('diagnostics.refresh')}
        </button>
      </div>

      {error ? <p className="mt-3 text-xs text-rose-700">{error}</p> : null}
      {loading && !data ? (
        <p className="mt-3 text-xs text-muted">{t('common.loading')}</p>
      ) : null}

      {data ? (
        <div className="mt-4 space-y-4 text-xs">
          <div>
            <p className="mb-1.5 font-medium text-slate-700">{t('diagnostics.syncErrors')}</p>
            {data.syncErrors.length === 0 ? (
              <p className="text-muted">{t('diagnostics.noSyncErrors')}</p>
            ) : (
              <div className="space-y-1">
                {data.syncErrors.map((item) => (
                  <p key={`${item.accountId}:${item.folder}`} className="text-rose-700">
                    {item.accountEmail || item.accountId} / {item.folder}: {item.error}
                  </p>
                ))}
              </div>
            )}
          </div>

          <div>
            <p className="mb-1.5 font-medium text-slate-700">{t('diagnostics.accounts')}</p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-muted">
                  <tr>
                    <th className="py-1 pr-3 font-medium">{t('diagnostics.account')}</th>
                    <th className="py-1 pr-3 font-medium">{t('diagnostics.status')}</th>
                    <th className="py-1 pr-3 font-medium">{t('diagnostics.lastSync')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.accounts.map((account) => (
                    <tr key={account.id} className="border-t border-line/70">
                      <td className="py-1 pr-3">
                        {account.email}{' '}
                        <span className="text-muted">({account.kind})</span>
                      </td>
                      <td className="py-1 pr-3">
                        {account.connected
                          ? t('diagnostics.connected')
                          : t('diagnostics.disconnected')}
                      </td>
                      <td className="py-1 pr-3">
                        {account.lastSyncedAt ? formatDate(account.lastSyncedAt, locale) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <p className="mb-1.5 font-medium text-slate-700">{t('diagnostics.counts')}</p>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] sm:grid-cols-3">
              <span>{t('diagnostics.imapMessages')}: {data.counts.imapMessages}</span>
              <span>{t('diagnostics.relayMessages')}: {data.counts.relayMessages}</span>
              <span>{t('diagnostics.archivedMessages')}: {data.counts.archivedMessages}</span>
              <span>{t('diagnostics.labels')}: {data.counts.labels}</span>
              <span>{t('diagnostics.filters')}: {data.counts.filters}</span>
              <span>{t('diagnostics.messageLabels')}: {data.counts.messageLabels}</span>
              <span>{t('diagnostics.cleanupFailures')}: {data.counts.cleanupFailures}</span>
              <span>{t('diagnostics.pendingTasks')}: {data.counts.pendingAutomationTasks}</span>
            </div>
          </div>

          <div>
            <p className="mb-1.5 font-medium text-slate-700">{t('diagnostics.automation')}</p>
            {data.automationTasks.length === 0 ? (
              <p className="text-muted">{t('diagnostics.none')}</p>
            ) : (
              <div className="flex flex-wrap gap-2 text-[11px]">
                {data.automationTasks.map((item) => (
                  <span key={item.status} className="rounded-full bg-slate-100 px-2 py-0.5">
                    {item.status}: {item.count}
                  </span>
                ))}
              </div>
            )}
          </div>

          {data.automationErrors.length > 0 ? (
            <div>
              <p className="mb-1.5 font-medium text-slate-700">
                {t('diagnostics.automationErrors')}
              </p>
              <div className="space-y-1 text-[11px] text-rose-700">
                {data.automationErrors.map((item) => (
                  <p key={item.id}>
                    {item.kind} ({item.status}, {item.attempts}): {item.lastError || '—'}
                  </p>
                ))}
              </div>
            </div>
          ) : null}

          <div>
            <p className="mb-1.5 font-medium text-slate-700">{t('diagnostics.retention')}</p>
            <p className="text-[11px] text-muted">
              {data.retention.days > 0 ? `${data.retention.days} d` : '—'} ·{' '}
              {t('diagnostics.lastRun')}:{' '}
              {data.retention.lastRunAt
                ? formatDate(data.retention.lastRunAt, locale)
                : '—'}{' '}
              · {t('diagnostics.deletedTotal')}: {data.retention.deletedTotal}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  )
}
