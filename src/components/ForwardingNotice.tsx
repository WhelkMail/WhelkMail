import { useState } from 'react'
import { ChevronDown, Copy, ExternalLink, ShieldAlert } from 'lucide-react'
import type { ForwarderFailure, ForwarderVerdict } from '../../shared/forwarding'
import { UPSTREAM_REPO } from '../../shared/update-links'
import { useI18n } from '../i18n'

/** Display names of the forwarders and receiving servers WhelkMail checks. */
const NAMES: Record<string, string> = {
  cloudflare: 'Cloudflare Email Routing',
  gmail: 'Gmail',
  yahoo: 'Yahoo Mail',
  infomaniak: 'Infomaniak',
}

// GitHub rejects longer new-issue links; the report is pasted by hand instead.
const MAX_ISSUE_URL = 8000

const nameOf = (id: string): string => NAMES[id] ?? id

/** The check that failed and what it found, as plain text. */
function checkText(failure: ForwarderFailure): string {
  return `${failure.check}${failure.detail ? ` (${failure.detail})` : ''}`
}

/** The report as copied: a summary, then the masked headers. */
function copiedReport(verdict: ForwarderVerdict): string {
  const failure = verdict.failure!
  return [
    `Forwarder: ${nameOf(verdict.forwarder)}`,
    `Receiving server: ${failure.receiver ? nameOf(failure.receiver) : 'not recognised'}`,
    `Failed check: ${checkText(failure)}`,
    '',
    failure.report,
  ].join('\n')
}

/** The prefilled new-issue link for a failed check. The issue is written in English for the maintainers. */
function issueUrl(verdict: ForwarderVerdict, version: string): string {
  const failure = verdict.failure!
  const name = nameOf(verdict.forwarder)
  const cell = (text: string) => text.replace(/\|/g, '\\|')
  const check = `\`${failure.check}\`${failure.detail ? ` (${cell(failure.detail)})` : ''}`
  const intro = [
    `WhelkMail couldn't verify a message forwarded by ${name}, so it ignored the message's forwarding headers when choosing the reply address.`,
    '',
    '| WhelkMail | Forwarder | Receiving server | Failed check |',
    '|---|---|---|---|',
    `| ${version} | ${name} | ${failure.receiver ? nameOf(failure.receiver) : 'not recognised'} | ${check} |`,
    '',
  ]
  const title = `Forwarding check failed: ${name} (${failure.check})`
  const url = (body: string) =>
    `https://github.com/${UPSTREAM_REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`
  const full = url(
    [...intro, 'Headers the checks read (addresses, domains and delivery ids masked):', '', '```text', failure.report, '```'].join('\n'),
  )
  return full.length <= MAX_ISSUE_URL
    ? full
    : url([...intro, 'Headers: copy them from WhelkMail (**Copy report**) and paste them here.'].join('\n'))
}

/**
 * Shown on a message whose forwarding headers a forwarder's checks rejected,
 * so they weren't used to choose the reply address (To/Cc still may be). It
 * explains why, and lets the user copy a masked report or open a prefilled
 * issue. There's no way to
 * trust the message anyway: a forged message fails the same checks.
 */
export function ForwardingNotice({ verdicts }: { verdicts: ForwarderVerdict[] }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState<string | null>(null)
  const failed = verdicts.filter((verdict) => verdict.failure)
  if (failed.length === 0) {
    return null
  }

  async function copy(verdict: ForwarderVerdict) {
    try {
      await navigator.clipboard.writeText(copiedReport(verdict))
      setCopied(verdict.forwarder)
    } catch {
      setCopied(null)
    }
  }

  return (
    <details className="group mb-3 rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-900">
      <summary className="flex cursor-pointer list-none items-start gap-2 px-3 py-2">
        <ShieldAlert size={14} className="mt-0.5 shrink-0" />
        <span className="min-w-0 flex-1">{t('forwarding.notice')}</span>
        <ChevronDown size={14} className="mt-0.5 shrink-0 transition-transform group-open:rotate-180" />
      </summary>
      <div className="space-y-3 border-t border-amber-200 px-3 py-2">
        <p>{t('forwarding.noticeHelp')}</p>
        {failed.map((verdict) => {
          const failure = verdict.failure!
          const key = `forwarding.check.${failure.check}`
          const explanation = t(key, { forwarder: nameOf(verdict.forwarder) })
          return (
            <div key={verdict.forwarder} className="space-y-2">
              <p>
                <span className="font-medium">{nameOf(verdict.forwarder)}:</span>{' '}
                {explanation === key ? t('forwarding.check.unknown') : explanation}
                {failure.detail ? (
                  <>
                    {' '}
                    <code className="break-all rounded bg-amber-100 px-1">{failure.detail}</code>
                  </>
                ) : null}
              </p>
              <details>
                <summary className="w-fit cursor-pointer font-medium underline">{t('forwarding.showReport')}</summary>
                <p className="mt-2">{t('forwarding.masked')}</p>
                <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-white/70 p-2 font-mono text-[11px] text-slate-800">
                  {failure.report}
                </pre>
              </details>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copy(verdict)}
                  className="flex items-center gap-1 rounded-lg px-2 py-1 font-medium underline hover:bg-amber-100"
                >
                  <Copy size={12} />
                  {copied === verdict.forwarder ? t('forwarding.copied') : t('forwarding.copy')}
                </button>
                <a
                  href={issueUrl(verdict, __APP_VERSION__)}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1 rounded-lg bg-amber-900 px-2.5 py-1 font-medium text-white hover:bg-amber-800"
                >
                  <ExternalLink size={12} />
                  {t('forwarding.reportIssue')}
                </a>
              </div>
            </div>
          )
        })}
      </div>
    </details>
  )
}
