import type { ChangeEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Baseline,
  Cloud,
  FileText,
  HardDrive,
  Loader2,
  Paperclip,
  Save,
  Send,
  Server,
  Trash2,
  TriangleAlert,
  Type,
  X,
} from 'lucide-react'
import type {
  Account,
  ComposeSeed,
  Contact,
  DraftPayload,
  DraftSavePayload,
  SignatureMode,
} from '../../shared/types'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { errorText } from '../lib/errors'
import { cn, fileToBase64, formatBytes, isValidEmail, parseAddresses } from '../lib/utils'
import { htmlToPlainText, plainTextToHtml, sanitizeComposeHtml, signatureBlockHtml } from '../lib/rich-text'
import {
  RichTextEditor,
  RichTextToolbar,
  type RichTextEditorHandle,
} from './RichTextEditor'
import { RecipientField } from './RecipientField'

interface PendingAttachment {
  filename: string
  contentType: string
  size: number
  base64: string
}

interface ComposeProps {
  accounts: Account[]
  contacts: Contact[]
  onAddContact: (email: string) => Promise<Contact | null>
  defaultAccountId: string | null
  maxAttachmentBytes: number
  defaultSignature: string
  defaultSignatureHtml: string
  signatureMode: SignatureMode
  composeRichDefault: boolean
  initialDraft: DraftPayload | null
  seed: ComposeSeed | null
  onClose: () => void
  onSent: (warning?: string, sentFolder?: string, undelivered?: string[]) => void
  onSaved: () => void
  onDeleted: () => void
}

/** Value of the From entry for the alias; account IDs are UUIDs, so it can't clash. */
const ALIAS_OPTION = 'alias'

/** An empty paragraph that always leaves room to write above the signature. */
const EMPTY_BODY_HTML = '<div><br></div>'

function emptyBodyWithSignature(signatureHtml: string): string {
  const block = signatureBlockHtml(signatureHtml)
  return block ? `${EMPTY_BODY_HTML}${block}` : ''
}

function base64Size(value: string): number {
  return Math.floor((value.length * 3) / 4)
}

interface ComposeSignature {
  text: string
  html: string
}

function signatureOf(
  account: Account | undefined,
  fallbackText: string,
  fallbackHtml: string,
  mode: SignatureMode,
): ComposeSignature {
  if (mode === 'shared') {
    const text = fallbackText.trim()
    return { text, html: fallbackHtml.trim() || plainTextToHtml(text) }
  }
  const text = account?.signature?.trim() ?? ''
  return { text, html: (account?.signatureHtml ?? '').trim() || plainTextToHtml(text) }
}

/**
 * Tracks the visual viewport so the full-screen mobile composer sits exactly
 * above the on-screen keyboard. `position: fixed` and `100%` height follow the
 * layout viewport, not the visual one, which is what made the body editor slide
 * behind the keyboard on mobile.
 */
function useVisualViewport() {
  const [box, setBox] = useState<{ height: number; offsetTop: number } | null>(null)
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) {
      return
    }
    const update = () => {
      setBox({ height: viewport.height, offsetTop: viewport.offsetTop })
    }
    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)
    return () => {
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
    }
  }, [])
  return box
}

export function Compose({
  accounts,
  contacts,
  onAddContact,
  defaultAccountId,
  maxAttachmentBytes,
  defaultSignature,
  defaultSignatureHtml,
  signatureMode,
  composeRichDefault,
  initialDraft,
  seed,
  onClose,
  onSent,
  onSaved,
  onDeleted,
}: ComposeProps) {
  const { t } = useI18n()
  const visualViewport = useVisualViewport()
  const initialTo = initialDraft?.to ?? seed?.to ?? []
  const initialCc = initialDraft?.cc ?? seed?.cc ?? []
  const initialBcc = initialDraft?.bcc ?? seed?.bcc ?? []
  const initialAccountId =
    initialDraft?.accountId ?? seed?.accountId ?? defaultAccountId ?? accounts[0]?.id ?? ''
  const initialSignature = signatureOf(
    accounts.find((item) => item.id === initialAccountId),
    defaultSignature,
    defaultSignatureHtml,
    signatureMode,
  )
  const initialText = initialDraft
    ? initialDraft.text
    : seed
      ? initialSignature.text
        ? `${initialSignature.text}\n\n${seed.text.trimStart()}`
        : seed.text
      : initialSignature.text
  const seedHtml = seed ? plainTextToHtml(seed.text.trimStart()) : ''
  const initialHtml =
    initialDraft?.html ||
    (seed
      ? initialSignature.html
        ? `${emptyBodyWithSignature(initialSignature.html)}<br><br>${seedHtml}`
        : seedHtml
      : emptyBodyWithSignature(initialSignature.html))
  const [accountId, setAccountId] = useState(initialAccountId)
  // A reply from a relay allowed to send as any address on its domain starts
  // from the address the message was sent to. It's offered as its own entry in
  // the From list, and only applies while that account is selected.
  const aliasEmail = initialDraft ? null : (seed?.fromEmail ?? null)
  const aliasAccountId = aliasEmail ? (seed?.accountId ?? null) : null
  const [useAlias, setUseAlias] = useState(Boolean(aliasEmail))
  const fromEmail = useAlias && aliasEmail && accountId === aliasAccountId ? aliasEmail : null
  const [to, setTo] = useState(initialTo.join(', '))
  const [cc, setCc] = useState(initialCc.join(', '))
  const [bcc, setBcc] = useState(initialBcc.join(', '))
  const [showCc, setShowCc] = useState(Boolean(initialCc.length))
  const [showBcc, setShowBcc] = useState(Boolean(initialBcc.length))
  const [subject, setSubject] = useState(initialDraft?.subject ?? seed?.subject ?? '')
  const [text, setText] = useState(initialText)
  const [html, setHtml] = useState(initialHtml)
  const [rich, setRich] = useState(composeRichDefault)
  const [mobileFormatting, setMobileFormatting] = useState(false)
  const richEditorRef = useRef<RichTextEditorHandle | null>(null)
  const signatureRef = useRef({
    text: initialSignature.text,
    html: initialSignature.html,
  })
  const [draftId, setDraftId] = useState<string | null>(initialDraft?.id ?? null)
  const [attachments, setAttachments] = useState<PendingAttachment[]>(
    (initialDraft?.attachments ?? []).map((attachment) => ({
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: base64Size(attachment.dataBase64),
      base64: attachment.dataBase64,
    })),
  )
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [autoSaving, setAutoSaving] = useState(false)
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(initialDraft ? Date.now() : null)
  const [draftWarning, setDraftWarning] = useState<string | null>(null)
  const versionRef = useRef(0)
  const savingRef = useRef(false)
  const sendingRef = useRef(false)
  const mountedRef = useRef(false)
  const persistRef = useRef<(auto: boolean) => Promise<boolean>>(async () => false)
  const fileInput = useRef<HTMLInputElement>(null)

  const account = accounts.find((item) => item.id === accountId) ?? null
  const totalBytes = attachments.reduce((total, item) => total + item.size, 0)
  const limit = account?.maxAttachmentBytes ?? maxAttachmentBytes
  const limitMb = Math.max(1, Math.floor(limit / (1024 * 1024)))

  async function addFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) {
      return
    }
    const incoming = files.reduce((total, file) => total + file.size, 0)
    if (totalBytes + incoming > limit) {
      setError(t('compose.attachmentsTooLarge', { limit: limitMb }))
      return
    }
    setError(null)
    const loaded: PendingAttachment[] = []
    for (const file of files) {
      loaded.push({
        filename: file.name,
        contentType: file.type || 'application/octet-stream',
        size: file.size,
        base64: await fileToBase64(file),
      })
    }
    setAttachments((current) => [...current, ...loaded])
  }

  const inReplyTo = seed?.inReplyTo ?? null
  const references = seed?.references ?? null

  function buildBasePayload(reportError = true): DraftSavePayload | null {
    if (!accountId) {
      if (reportError) {
        setError(t('compose.accountRequired'))
      }
      return null
    }
    const toAddresses = parseAddresses(to)
    const ccAddresses = parseAddresses(cc)
    const bccAddresses = parseAddresses(bcc)
    const invalid = [...toAddresses, ...ccAddresses, ...bccAddresses].find((address) => !isValidEmail(address))
    if (invalid) {
      if (reportError) {
        setError(t('compose.invalidAddress', { address: invalid }))
      }
      return null
    }
    return {
      accountId,
      draftId: draftId ?? undefined,
      inReplyTo: inReplyTo ?? undefined,
      references: references ?? undefined,
      to: toAddresses,
      cc: ccAddresses,
      bcc: bccAddresses,
      subject,
      text,
      html: rich ? sanitizeComposeHtml(html) || undefined : undefined,
      attachments: attachments.map((item) => ({
        filename: item.filename,
        contentType: item.contentType,
        dataBase64: item.base64,
      })),
    }
  }

  function hasContent(): boolean {
    const body = text.trim()
    return Boolean(
      to.trim() ||
        cc.trim() ||
        bcc.trim() ||
        subject.trim() ||
        (body && body !== signatureRef.current.text.trim()) ||
        attachments.length > 0,
    )
  }

  async function persistDraft(auto: boolean): Promise<boolean> {
    if (savingRef.current || sendingRef.current || deleting) {
      return false
    }
    if (!hasContent()) {
      return false
    }
    const payload = buildBasePayload(!auto)
    if (!payload) {
      return false
    }
    const versionAtStart = versionRef.current
    savingRef.current = true
    if (auto) {
      setAutoSaving(true)
    } else {
      setSaving(true)
      setError(null)
    }
    try {
      const result = await api.saveDraft(payload)
      if (result.draftId) {
        setDraftId(result.draftId)
      }
      setDraftWarning(result.warning ?? null)
      if (versionRef.current === versionAtStart) {
        setDirty(false)
        setLastSavedAt(Date.now())
      }
      return true
    } catch (err) {
      setError(errorText(err, t))
      return false
    } finally {
      savingRef.current = false
      if (auto) {
        setAutoSaving(false)
      } else {
        setSaving(false)
      }
    }
  }

  useEffect(() => {
    persistRef.current = persistDraft
  })

  useEffect(() => {
    const next = signatureOf(
      accounts.find((item) => item.id === accountId),
      defaultSignature,
      defaultSignatureHtml,
      signatureMode,
    )
    if (next.text === signatureRef.current.text && next.html === signatureRef.current.html) {
      return
    }
    const previous = signatureRef.current
    signatureRef.current = next
    setText((current) => {
      const trimmed = current.trim()
      if (!trimmed || trimmed === previous.text.trim()) {
        return next.text
      }
      return current
    })
    setHtml((current) => {
      const currentText = htmlToPlainText(current).trim()
      if (!currentText || currentText === previous.text.trim()) {
        return emptyBodyWithSignature(next.html)
      }
      return current
    })
  }, [accountId, accounts, defaultSignature, defaultSignatureHtml, signatureMode])

  async function saveDraftManually() {
    const saved = await persistDraft(false)
    if (saved) {
      onSaved()
    }
  }

  async function handleClose() {
    if (busy || deleting || savingRef.current) {
      return
    }
    if (!dirty || !hasContent()) {
      onClose()
      return
    }
    if (await persistRef.current(false)) {
      onClose()
      return
    }
    // The draft could not be saved: an invalid recipient, a storage error or an
    // offline connection. Never trap the user in the composer — the error stays
    // visible and closing discards the draft only after an explicit confirmation.
    if (window.confirm(t('compose.closeWithoutSaving'))) {
      onClose()
    }
  }

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    versionRef.current += 1
    setDirty(true)
  }, [accountId, to, cc, bcc, subject, text, html, attachments])

  useEffect(() => {
    if (!dirty || busy || deleting) {
      return
    }
    const timer = window.setTimeout(() => {
      void persistRef.current(true)
    }, 5000)
    return () => window.clearTimeout(timer)
  }, [dirty, busy, deleting, accountId, to, cc, bcc, subject, text, html, attachments, draftId])

  useEffect(() => {
    if (!dirty || busy || deleting) {
      return
    }
    const interval = window.setInterval(() => {
      void persistRef.current(true)
    }, 30_000)
    return () => window.clearInterval(interval)
  }, [dirty, busy, deleting])

  async function removeDraft() {
    if (!draftId) {
      return
    }
    setDeleting(true)
    setError(null)
    try {
      await api.deleteDraft(draftId)
      onDeleted()
    } catch (err) {
      setError(errorText(err, t))
    } finally {
      setDeleting(false)
    }
  }

  function toggleRich() {
    if (rich) {
      setMobileFormatting(false)
      setRich(false)
      return
    }
    setHtml(plainTextToHtml(text))
    setRich(true)
  }

  function runEditorCommand(name: string, value?: string) {
    richEditorRef.current?.command(name, value)
  }

  async function sendMessage() {
    if (savingRef.current) {
      return
    }
    const payload = buildBasePayload()
    if (!payload) {
      return
    }
    if (payload.to.length === 0) {
      setError(t('compose.recipientRequired'))
      return
    }
    sendingRef.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await api.send(fromEmail ? { ...payload, fromEmail } : payload)
      onSent(result.warning, result.sentFolder, result.undelivered)
    } catch (err) {
      sendingRef.current = false
      setError(errorText(err, t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed z-50 flex items-stretch justify-center bg-white sm:items-center sm:bg-black/30 sm:p-6"
      style={{
        left: 0,
        right: 0,
        bottom: 'auto',
        top: visualViewport?.offsetTop ?? 0,
        height: visualViewport?.height ?? '100dvh',
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          void handleClose()
        }
      }}
    >
      <form
        // Sending only happens from the Send button. Enter in a field must never
        // submit the whole message.
        onSubmit={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
            event.preventDefault()
          }
        }}
        className="flex h-full w-full max-w-none flex-col rounded-none bg-white shadow-2xl sm:h-auto sm:max-h-[92vh] sm:max-w-2xl sm:rounded-2xl"
      >
        <div className="flex items-center justify-between border-b border-line px-3 py-2 sm:px-5 sm:py-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleClose()}
              className="rounded-full p-1.5 text-muted hover:bg-slate-100 sm:hidden"
              aria-label={t('reading.back')}
            >
              <ArrowLeft size={20} />
            </button>
            <h2 className="text-sm font-medium sm:text-base">{t('compose.title')}</h2>
          </div>
          <button
            type="button"
            onClick={() => void handleClose()}
            className="hidden rounded-full p-1.5 text-muted hover:bg-slate-100 sm:block"
            aria-label={t('common.close')}
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div className="flex items-center gap-3 border-b border-line px-5 py-2 text-sm">
            <span className="w-14 shrink-0 text-xs text-muted">{t('compose.from')}</span>
            {accounts.length > 1 || aliasEmail ? (
              <select
                value={fromEmail ? ALIAS_OPTION : accountId}
                onChange={(event) => {
                  const value = event.target.value
                  if (value === ALIAS_OPTION && aliasAccountId) {
                    setAccountId(aliasAccountId)
                    setUseAlias(true)
                  } else {
                    setAccountId(value)
                    setUseAlias(false)
                  }
                }}
                className="w-full bg-transparent text-sm outline-none"
              >
                {accounts.flatMap((item) => [
                  ...(aliasEmail && item.id === aliasAccountId
                    ? [
                        <option key={ALIAS_OPTION} value={ALIAS_OPTION}>
                          {item.displayName} &lt;{aliasEmail}&gt;
                        </option>,
                      ]
                    : []),
                  <option key={item.id} value={item.id}>
                    {item.displayName} &lt;{item.email}&gt;
                  </option>,
                ])}
              </select>
            ) : (
              <span className="truncate">
                {account ? `${account.displayName} <${account.email}>` : ''}
              </span>
            )}
            {!initialDraft && seed?.forwardingUnverified ? (
              <span aria-hidden="true" className="shrink-0 text-amber-600">
                <TriangleAlert size={14} />
              </span>
            ) : null}
            {account ? (
              <span className="ml-auto flex items-center gap-1 text-[10px] text-muted">
                {account.kind === 'imap' ? (
                  <Server size={12} />
                ) : account.storageDriver === 'drive' ? (
                  <Cloud size={12} />
                ) : (
                  <HardDrive size={12} />
                )}
                {account.kind === 'imap'
                  ? t('compose.provider')
                  : account.storageDriver === 'drive'
                    ? t('settings.drive')
                    : t('settings.r2')}
              </span>
            ) : null}
          </div>
          {!initialDraft && seed?.forwardingUnverified ? (
            <div className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-5 py-1.5 text-xs text-amber-900">
              <TriangleAlert size={12} className="mt-0.5 shrink-0" />
              <span>{t('compose.forwardingUnverifiedNotice')}</span>
            </div>
          ) : null}

          <div className="flex items-center gap-3 border-b border-line px-5 py-2 text-sm">
            <span className="w-14 shrink-0 text-xs text-muted">{t('compose.to')}</span>
            <RecipientField
              value={to}
              onChange={setTo}
              contacts={contacts}
              onAddContact={onAddContact}
              placeholder="recipient@example.com"
              inputClassName="w-full bg-transparent outline-none"
            />
            <div className="flex shrink-0 gap-2 text-xs text-muted">
              {!showCc ? (
                <button type="button" onClick={() => setShowCc(true)} className="hover:text-slate-700">
                  {t('compose.cc')}
                </button>
              ) : null}
              {!showBcc ? (
                <button type="button" onClick={() => setShowBcc(true)} className="hover:text-slate-700">
                  {t('compose.bcc')}
                </button>
              ) : null}
            </div>
          </div>

          {showCc ? (
            <div className="flex items-center gap-3 border-b border-line px-5 py-2 text-sm">
              <span className="w-14 shrink-0 text-xs text-muted">{t('compose.cc')}</span>
              <RecipientField
                value={cc}
                onChange={setCc}
                contacts={contacts}
                onAddContact={onAddContact}
                inputClassName="w-full bg-transparent outline-none"
              />
            </div>
          ) : null}

          {showBcc ? (
            <div className="flex items-center gap-3 border-b border-line px-5 py-2 text-sm">
              <span className="w-14 shrink-0 text-xs text-muted">{t('compose.bcc')}</span>
              <RecipientField
                value={bcc}
                onChange={setBcc}
                contacts={contacts}
                onAddContact={onAddContact}
                inputClassName="w-full bg-transparent outline-none"
              />
            </div>
          ) : null}

          <div className="border-b border-line px-5 py-2 text-sm">
            <input
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              placeholder={t('compose.subject')}
              maxLength={500}
              className="w-full bg-transparent outline-none"
            />
          </div>

          {rich ? (
            <RichTextEditor
              html={html}
              handleRef={richEditorRef}
              placeholder={t('compose.body')}
              autoFocus={!initialDraft && !seed}
              className="rich-editor min-h-24 flex-1 overflow-y-auto px-5 py-3 text-sm leading-6 outline-none sm:min-h-48 sm:py-4"
              onChange={(nextHtml, nextText) => {
                setHtml(nextHtml)
                setText(nextText)
              }}
            />
          ) : (
            <textarea
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('compose.body')}
              className="min-h-24 w-full flex-1 resize-none px-5 py-3 text-sm leading-6 outline-none sm:min-h-48 sm:resize-y sm:py-4"
            />
          )}

          {attachments.length > 0 ? (
            <div className="flex flex-wrap gap-2 px-5 pb-4">
              {attachments.map((item, index) => (
                <span
                  key={`${item.filename}-${index}`}
                  className="flex items-center gap-2 rounded-lg border border-line bg-slate-50 px-2.5 py-1.5 text-xs"
                >
                  <FileText size={14} className="text-slate-500" />
                  <span className="max-w-48 truncate">{item.filename}</span>
                  <span className="text-[10px] text-muted">{formatBytes(item.size)}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index))}
                    className="rounded-full p-0.5 text-muted hover:bg-slate-200"
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {account?.kind === 'relay' && account.storageDriver === 'drive' && !account.driveConnected ? (
            <p className="mx-5 mb-4 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {t('compose.driveNotConnected')}
            </p>
          ) : null}
          {account?.kind === 'imap' && !account.connected ? (
            <p className="mx-5 mb-4 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {t('compose.notAuthenticated')}
            </p>
          ) : null}
          {error ? (
            <p className="mx-5 mb-4 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-brand-strong">
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              {error}
            </p>
          ) : null}
        </div>

        {rich && mobileFormatting ? (
          <div className="flex items-center gap-1 border-t border-line bg-white px-2 py-1 sm:hidden">
            <RichTextToolbar
              className="min-w-0 flex-1 flex-nowrap overflow-x-auto"
              onCommand={runEditorCommand}
              onLink={() => richEditorRef.current?.createLink()}
              onTogglePlainText={toggleRich}
            />
            <button
              type="button"
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => setMobileFormatting(false)}
              className="shrink-0 rounded-full p-2 text-muted hover:bg-slate-100"
              aria-label={t('common.close')}
            >
              <X size={18} />
            </button>
          </div>
        ) : null}

        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3',
            rich && mobileFormatting && 'hidden sm:flex',
          )}
        >
          <div className="flex items-center gap-3">
            <input ref={fileInput} type="file" multiple onChange={addFiles} className="hidden" />
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              className="rounded-lg p-1.5 text-muted hover:bg-slate-100"
              aria-label={t('compose.attach')}
              title={t('compose.attach')}
            >
              <Paperclip size={16} />
            </button>
            {rich ? (
              <button
                type="button"
                // Keep the editor focused: taking focus here blurred the body
                // and closed the on-screen keyboard when opening formatting.
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => setMobileFormatting((value) => !value)}
                className="rounded-lg p-1.5 text-muted hover:bg-slate-100 sm:hidden"
                aria-label={t('compose.formatting')}
                aria-expanded={mobileFormatting}
                title={t('compose.formatting')}
              >
                <Baseline size={16} />
              </button>
            ) : null}
            {rich ? (
              <>
                <span className="hidden h-5 w-px bg-line sm:block" />
                <RichTextToolbar
                  className="hidden sm:flex sm:flex-nowrap"
                  onCommand={runEditorCommand}
                  onLink={() => richEditorRef.current?.createLink()}
                  onTogglePlainText={toggleRich}
                />
              </>
            ) : (
              <button
                type="button"
                onClick={toggleRich}
                className="rounded-lg px-2 py-1.5 text-muted hover:bg-slate-100"
                aria-label={t('compose.richTextMode')}
                title={t('compose.richTextMode')}
              >
                <Type size={16} />
              </button>
            )}
            {totalBytes > 0 ? (
              <span className="text-[10px] text-muted">
                {formatBytes(totalBytes)} / {limitMb} MB
              </span>
            ) : null}
            {dirty || autoSaving || saving ? (
              <span className="text-[10px] text-muted">
                {autoSaving || saving ? t('compose.savingDraft') : t('compose.unsaved')}
              </span>
            ) : lastSavedAt ? (
              <span className="text-[10px] text-emerald-600">{t('compose.saved')}</span>
            ) : null}
            {draftWarning ? (
              <span className="text-[10px] text-amber-700">{draftWarning}</span>
            ) : null}
            {draftId ? (
              <button
                type="button"
                disabled={deleting}
                onClick={() => void removeDraft()}
                className="rounded-lg p-1.5 text-muted hover:bg-red-50 hover:text-brand-strong disabled:opacity-50"
                aria-label={t('compose.deleteDraft')}
                title={t('compose.deleteDraft')}
              >
                <Trash2 size={14} />
              </button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving || autoSaving || busy || deleting || !account}
              onClick={() => void saveDraftManually()}
              className="flex items-center justify-center rounded-full border border-line p-2.5 text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              aria-label={saving ? t('compose.savingDraft') : t('compose.saveDraft')}
              title={saving ? t('compose.savingDraft') : t('compose.saveDraft')}
            >
              {saving || autoSaving ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Save size={16} />
              )}
            </button>
            <button
              type="button"
              disabled={busy || saving || autoSaving || !account}
              onClick={(event) => {
                // Keyboard activation (Enter/Space on the focused button) has
                // detail 0. Only a real pointer click sends the message.
                if (event.detail === 0) {
                  event.preventDefault()
                  return
                }
                void sendMessage()
              }}
              className={cn(
                'flex items-center justify-center rounded-full bg-brand p-2.5 text-white hover:bg-brand-strong',
                (busy || saving || autoSaving || !account) && 'opacity-60',
              )}
              aria-label={busy ? t('compose.sending') : t('compose.send')}
              title={busy ? t('compose.sending') : t('compose.send')}
            >
              {busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
