import { useEffect, useState } from 'react'
import { Archive, Download, ExternalLink, RotateCcw } from 'lucide-react'
import type { ArchiveEntry } from '../../shared/types'
import { archiveMessageId } from '../../shared/archive-id'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { errorText } from '../lib/errors'
import { formatDate } from '../lib/utils'

function ArchivePanel({ onOpen }: { onOpen: (id: string) => void }) {
  const { t, locale } = useI18n()
  const [entries, setEntries] = useState<ArchiveEntry[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    api
      .archive()
      .then((response) => {
        if (!cancelled) {
          setEntries(response.entries)
          setCursor(response.nextCursor)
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

  async function loadMore() {
    if (!cursor || loadingMore) {
      return
    }
    setLoadingMore(true)
    try {
      const response = await api.archive({ before: cursor })
      setEntries((current) => [...current, ...response.entries])
      setCursor(response.nextCursor)
    } catch (reason) {
      setError(errorText(reason, t))
    } finally {
      setLoadingMore(false)
    }
  }

  async function restore(id: string) {
    setBusyId(id)
    setError(null)
    setNotice(null)
    try {
      await api.restoreArchive(id)
      setEntries((current) =>
        current.map((entry) => (entry.id === id ? { ...entry, status: 'restored' } : entry)),
      )
      setNotice(t('archive.restored'))
    } catch (reason) {
      setError(errorText(reason, t))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col overflow-y-auto px-4 pb-6 sm:px-6">
      <div className="mb-4 flex items-start gap-3">
        <Archive size={22} className="mt-0.5 text-brand" />
        <div>
          <h1 className="text-lg font-medium text-slate-900">{t('archive.title')}</h1>
          <p className="mt-1 max-w-2xl text-xs text-muted">{t('archive.hint')}</p>
        </div>
      </div>

      {notice ? <p className="mb-3 text-xs text-emerald-700">{notice}</p> : null}
      {error ? <p className="mb-3 text-xs text-rose-700">{error}</p> : null}

      {loading ? (
        <p className="text-xs text-muted">{t('common.loading')}</p>
      ) : entries.length === 0 ? (
        <p className="text-xs text-muted">{t('archive.empty')}</p>
      ) : (
        <div className="space-y-2">
          {entries.map((entry) => (
            <div
              key={entry.id}
              className="rounded-xl border border-line bg-white px-4 py-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-slate-900">
                    {entry.subject || t('list.noSubject')}
                  </p>
                  <p className="mt-1 truncate text-xs text-muted">
                    {t('archive.from')}: {entry.fromEmail || '—'} · {t('archive.account')}:{' '}
                    {entry.accountEmail} · {t('archive.date')}:{' '}
                    {formatDate(entry.sentAt ?? entry.archivedAt, locale)}
                  </p>
                  <p className="mt-1 text-[10px] uppercase tracking-wide text-muted">
                    {entry.status === 'restored'
                      ? t('archive.statusRestored')
                      : t('archive.statusStored')}{' '}
                    · {entry.driver}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onOpen(archiveMessageId(entry.id))}
                    className="flex items-center gap-1 rounded-lg border border-line bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                  >
                    <ExternalLink size={12} /> {t('archive.open')}
                  </button>
                  <a
                    href={api.rawUrl(archiveMessageId(entry.id))}
                    className="flex items-center gap-1 rounded-lg border border-line bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                  >
                    <Download size={12} /> {t('archive.download')}
                  </a>
                  <button
                    type="button"
                    disabled={busyId === entry.id}
                    onClick={() => void restore(entry.id)}
                    className="flex items-center gap-1 rounded-lg border border-line bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                  >
                    <RotateCcw size={12} /> {t('archive.restore')}
                  </button>
                </div>
              </div>
            </div>
          ))}
          {cursor ? (
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadMore()}
              className="mt-2 rounded-lg border border-line bg-white px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-40"
            >
              {loadingMore ? t('common.loading') : t('archive.loadMore')}
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}

export { ArchivePanel }
