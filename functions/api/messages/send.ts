import { canSendFrom } from '../../../shared/from-address'
import { sendSchema } from '../../../shared/schemas'
import type { AttachmentMeta, Mailbox } from '../../../shared/types'
import { addAutoContacts } from '../../_lib/contacts'
import { fromBase64 } from '../../_lib/crypto'
import {
  getAccountRow,
  mailboxesFromAddresses,
  relayMessageSummary,
  type AccountRow,
  type MessageRow,
} from '../../_lib/db'
import type { Env } from '../../_lib/env'
import { fail, json, readJson } from '../../_lib/http'
import { deleteDraftById } from '../../_lib/mail/drafts'
import { appendToSent } from '../../_lib/mail/imap'
import { resolveCopyTarget, storeCopyInMailbox } from '../../_lib/mail/relay-target'
import { sendWithAccount } from '../../_lib/mail/smtp'
import { SmtpError } from '../../_lib/smtp/client'
import { queueSync } from '../../_lib/sync'
import { buildMime, snippetOf } from '../../_lib/mime'
import { normalizeMessageId, threadKeyFor } from '../../_lib/mail/thread-key'
import { getRelay, type RelayAdapter } from '../../_lib/relay'
import { recipientLimitExceeded } from '../../_lib/relay/validation'
import { isRelayRejection } from '../../_lib/relay/types'
import type { RelayResult } from '../../_lib/relay/types'
import { copyObjectKey, getStorage, rescueCandidates } from '../../_lib/storage'

interface PersistInput {
  env: Env
  account: AccountRow
  /** The From actually used: the account's own address or another on its domain. */
  fromEmail: string
  id: string
  messageId: string
  to: Mailbox[]
  cc: Mailbox[]
  bcc: Mailbox[]
  subject: string
  snippet: string
  bodyText: string
  bodyHtml: string | null
  sentAt: string
  size: number
  storageKey: string
  /** Driver that actually holds this copy (the rescue one after a failed APPEND). */
  storageDriver?: 'drive' | 'r2' | 'imap'
  attachments: AttachmentMeta[]
  threadKey: string
  status: 'sent' | 'failed' | 'unknown'
}

async function persistRelayMessage(input: PersistInput): Promise<MessageRow> {
  const createdAt = new Date().toISOString()
  await input.env.DB.prepare(
    'INSERT INTO messages (id, account_id, folder, message_id, thread_key, from_name, from_email, to_json, cc_json, bcc_json, subject, snippet, body_text, body_html, sent_at, size, storage_driver, storage_key, attachments_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.account.id,
      'sent',
      input.messageId,
      input.threadKey,
      input.account.display_name,
      input.fromEmail,
      JSON.stringify(input.to),
      JSON.stringify(input.cc),
      JSON.stringify(input.bcc),
      input.subject,
      input.snippet,
      input.bodyText,
      input.bodyHtml,
      input.sentAt,
      input.size,
      input.storageDriver ?? input.account.storage_driver,
      input.storageKey,
      JSON.stringify(input.attachments),
      input.status,
      createdAt,
    )
    .run()
  const row = await input.env.DB.prepare('SELECT * FROM messages WHERE id = ?')
    .bind(input.id)
    .first<MessageRow>()
  if (!row) {
    throw new Error('Saving the message failed')
  }
  return row
}

/**
 * Send-only accounts keep sent copies on Drive/R2 by default. When the account
 * is configured with `storage_driver = 'imap'` the same MIME is appended to the
 * Sent folder of another (IMAP) account instead, and the D1 row keeps a pointer
 * to that copy.
 */
export const onRequestPost: PagesFunction<Env> = async (context) => {
  const body = await readJson<unknown>(context.request)
  const parsed = sendSchema.safeParse(body)
  if (!parsed.success) {
    return fail(
      'Invalid message',
      400,
      parsed.error.issues.map((issue) => issue.message).join('; '),
      'message_invalid',
    )
  }
  const input = parsed.data
  const account = await getAccountRow(context.env, input.accountId)
  if (!account) {
    return fail('Account not found', 404, undefined, 'account_not_found')
  }
  // Checked here, not only in the composer: the client can't widen what an
  // account may send as.
  const fromEmail = input.fromEmail ?? account.email
  if (
    !canSendFrom(
      { kind: account.kind, email: account.email, relayAnyAddress: Boolean(account.relay_any_address) },
      fromEmail,
    )
  ) {
    return fail(
      'This account cannot send from that address',
      400,
      `${fromEmail} (account ${account.email})`,
      'from_address_not_allowed',
    )
  }

  const estimatedBytes = input.attachments.reduce(
    (total, attachment) => total + Math.ceil((attachment.dataBase64.length * 3) / 4),
    0,
  )
  if (estimatedBytes > account.max_attachment_bytes) {
    return fail(
      `Attachments too large: limit ${Math.floor(account.max_attachment_bytes / (1024 * 1024))} MB`,
      413,
      undefined,
      'attachment_too_large',
    )
  }
  let attachments: { filename: string; contentType: string; content: Uint8Array }[]
  try {
    attachments = input.attachments.map((attachment) => ({
      filename: attachment.filename,
      contentType: attachment.contentType,
      content: fromBase64(attachment.dataBase64),
    }))
  } catch {
    return fail('Invalid attachment data', 400, undefined, 'attachment_invalid')
  }
  const totalBytes = attachments.reduce((total, attachment) => total + attachment.content.byteLength, 0)
  if (totalBytes > account.max_attachment_bytes) {
    return fail(
      `Attachments too large: limit ${Math.floor(account.max_attachment_bytes / (1024 * 1024))} MB`,
      413,
      undefined,
      'attachment_too_large',
    )
  }
  const attachmentMeta: AttachmentMeta[] = attachments.map((attachment, index) => ({
    index,
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.content.byteLength,
  }))

  const id = crypto.randomUUID()
  const domain = account.email.split('@')[1] ?? 'localhost'
  const messageId = `<${id}@${domain}>`
  const now = new Date()
  const to = mailboxesFromAddresses(input.to)
  const cc = mailboxesFromAddresses(input.cc)
  const bcc = mailboxesFromAddresses(input.bcc)
  const subject = input.subject.trim()
  const snippet = snippetOf(input.text)

  if (account.kind === 'imap') {
    if (totalBytes > account.max_attachment_bytes) {
      return fail(
        `Attachments too large: limit ${Math.floor(account.max_attachment_bytes / (1024 * 1024))} MB`,
        413,
        undefined,
        'attachment_too_large',
      )
    }
    if (!account.secret_enc) {
      return fail('Account is not connected', 400, undefined, 'imap_not_connected')
    }
    const mimeBase = {
      from: { name: account.display_name, email: fromEmail },
      to,
      cc,
      bcc,
      subject,
      text: input.text,
      html: input.html,
      attachments,
      messageId,
      inReplyTo: input.inReplyTo ?? null,
      references: input.references ?? null,
      date: now,
    }
    const mime = buildMime(mimeBase)
    const transportMime = buildMime({ ...mimeBase, includeBcc: false })
    try {
      await sendWithAccount(context.env, account, transportMime, [
        ...input.to,
        ...input.cc,
        ...input.bcc,
      ])
    } catch (error) {
      if (error instanceof SmtpError && error.unknownOutcome) {
        // The message was transmitted but the server's final reply was lost:
        // the send may already have succeeded, so warn instead of inviting a
        // duplicate retry.
        return fail(
          'The message may have been sent',
          502,
          'The SMTP server closed the connection before confirming delivery. Check the Sent folder before sending again.',
          'smtp_unknown',
        )
      }
      return fail(
        'SMTP send failed',
        502,
        error instanceof Error ? error.message : 'SMTP error',
        'smtp_failed',
      )
    }
    await addAutoContacts(context.env, [...to, ...cc, ...bcc])
    let warning: string | undefined
    let sentFolder: string | undefined
    if (!account.auto_saves_sent) {
      try {
        const appended = await appendToSent(context.env, account, mime)
        sentFolder = appended.folder
        if (appended.folder !== account.sent_folder) {
          await context.env.DB.prepare('UPDATE accounts SET sent_folder = ? WHERE id = ?')
            .bind(appended.folder, account.id)
            .run()
          account.sent_folder = appended.folder
        }
      } catch (error) {
        warning = `Message sent, but the copy in ${account.sent_folder} wasn't saved: ${
          error instanceof Error ? error.message : 'IMAP error'
        }`
      }
    }
    if (input.draftId) {
      await deleteDraftById(context.env, input.draftId, (promise) => context.waitUntil(promise)).catch(
        () => undefined,
      )
    }
    await queueSync(context.env, account, 'sent', (promise) => context.waitUntil(promise)).catch(() => undefined)
    return json({ ok: true, warning, sentFolder })
  }

  if (account.storage_driver === 'r2' && !context.env.BUCKET) {
    return fail('R2 is not configured on this deployment', 400, undefined, 'r2_not_configured')
  }
  const copiesToMailbox = account.storage_driver === 'imap'
  const copyTarget = copiesToMailbox ? await resolveCopyTarget(context.env, account) : null
  if (copiesToMailbox && !copyTarget) {
    return fail(
      'Choose a connected IMAP account that stores the sent copy',
      400,
      undefined,
      'sent_copy_target_not_connected',
    )
  }
  let relay: RelayAdapter
  try {
    relay = await getRelay(context.env, account)
  } catch (error) {
    return fail(
      'Relay is not configured',
      503,
      error instanceof Error ? error.message : 'Missing configuration',
      'relay_not_configured',
    )
  }
  if (totalBytes > relay.maxAttachmentBytes) {
    return fail(
      `Attachments too large: limit ${Math.floor(relay.maxAttachmentBytes / (1024 * 1024))} MB for ${relay.label}`,
      413,
      undefined,
      'attachment_too_large',
    )
  }
  const tooManyRecipients = recipientLimitExceeded(
    relay,
    input.to.length + input.cc.length + input.bcc.length,
  )
  if (tooManyRecipients) {
    return tooManyRecipients
  }
  const mime = buildMime({
    from: { name: account.display_name, email: fromEmail },
    to,
    cc,
    bcc,
    subject,
    text: input.text,
    html: input.html,
    attachments,
    messageId,
    inReplyTo: input.inReplyTo ?? null,
    references: input.references ?? null,
    date: now,
  })
  const threadKey = threadKeyFor({
    messageId,
    inReplyTo: input.inReplyTo,
    references: input.references,
    fallback: normalizeMessageId(messageId) || id,
  })
  let storageKey = ''
  let storageDriver: 'drive' | 'r2' | 'imap' = account.storage_driver === 'r2' ? 'r2' : 'drive'
  if (copyTarget) {
    storageDriver = 'imap'
  } else {
    const objectKey = copyObjectKey(storageDriver, account.id, 'sent', id)
    try {
      const storage = await getStorage(context.env, account)
      const stored = await storage.put(objectKey, mime, 'message/rfc822')
      storageKey = stored.key
    } catch (error) {
      return fail(
        'Saving the sent copy failed',
        502,
        error instanceof Error ? error.message : 'Storage unavailable',
        'storage_failed',
      )
    }
  }

  let relayAccepted = false
  let relayResult: RelayResult | null = null
  try {
    relayResult = await relay.send({
      fromName: account.display_name,
      fromEmail,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject,
      text: input.text,
      html: input.html,
      attachments,
    })
    relayAccepted = true
    await addAutoContacts(context.env, [...to, ...cc, ...bcc])
    let warning: string | undefined
    if (copyTarget) {
      try {
        storageKey = await storeCopyInMailbox(context.env, copyTarget, mime, 'sent')
        await queueSync(context.env, copyTarget, 'sent', (promise) => context.waitUntil(promise)).catch(
          () => undefined,
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'IMAP error'
        const appendedUnidentified =
          error !== null &&
          typeof error === 'object' &&
          (error as { code?: unknown }).code === 'append_uid_unknown'
        // The message already left: keep the MIME somewhere instead of losing
        // attachments and the raw view.
        let rescuedWith: 'drive' | 'r2' | null = null
        for (const candidate of rescueCandidates(context.env, account)) {
          try {
            const key = copyObjectKey(candidate.driver, account.id, 'sent', id)
            const stored = await candidate.storage.put(key, mime, 'message/rfc822')
            storageKey = stored.key
            storageDriver = candidate.driver
            rescuedWith = candidate.driver
            break
          } catch {
            // Try the next backend: a revoked Drive token must not lose the copy.
          }
        }
        warning = rescuedWith
          ? appendedUnidentified
            ? `Message sent. The copy was appended to ${copyTarget.sent_folder || 'Sent'} of ${copyTarget.email}, but its UID could not be identified safely (${detail}). An accessible copy was saved to ${rescuedWith === 'r2' ? 'R2' : 'Google Drive'}; check the mailbox for a duplicate sent copy.`
            : `Message sent, but the copy in ${copyTarget.sent_folder || 'Sent'} of ${copyTarget.email} wasn't saved (${detail}). The message was archived to ${rescuedWith === 'r2' ? 'R2' : 'Google Drive'} instead.`
          : `Message sent, but the copy in ${copyTarget.sent_folder || 'Sent'} of ${copyTarget.email} wasn't saved: ${detail}`
      }
    }
    const row = await persistRelayMessage({
      env: context.env,
      account,
      fromEmail,
      id,
      messageId,
      to,
      cc,
      bcc,
      subject,
      snippet,
      bodyText: input.text,
      bodyHtml: input.html ?? null,
      sentAt: now.toISOString(),
      size: mime.byteLength,
      storageKey,
      storageDriver,
      attachments: attachmentMeta,
      threadKey,
      status: 'sent',
    })
    if (input.draftId) {
      await deleteDraftById(context.env, input.draftId, (promise) => context.waitUntil(promise)).catch(
        () => undefined,
      )
    }
    // Recipients the relay accepted but won't deliver to (e.g. Cloudflare's
    // permanent_bounces): still a success, but the client gets the list so it
    // can warn about them.
    const undelivered = relayResult?.undelivered ?? []
    return json(
      {
        ok: true,
        message: relayMessageSummary(row, account),
        warning,
        ...(undelivered.length > 0 ? { undelivered } : {}),
      },
      201,
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Send failed'
    if (relayAccepted) {
      // The provider already has the message: reporting a failure here would
      // make the client retry and deliver a duplicate.
      const undelivered = relayResult?.undelivered ?? []
      return json(
        {
          ok: true,
          warning: `Message accepted by ${relay.label}, but WhelkMail could not record it (${detail}). Check the provider's activity log before sending it again.`,
          messageId: id,
          ...(undelivered.length > 0 ? { undelivered } : {}),
        },
        201,
      )
    }
    await persistRelayMessage({
      env: context.env,
      account,
      fromEmail,
      id,
      messageId,
      to,
      cc,
      bcc,
      subject,
      snippet,
      bodyText: input.text,
      bodyHtml: input.html ?? null,
      sentAt: now.toISOString(),
      size: mime.byteLength,
      storageKey,
      storageDriver,
      attachments: attachmentMeta,
      threadKey,
      // A provider that answered with an error definitely refused the message.
      // A network failure, a timeout or a lost response leaves it unknown: the
      // message may already be on its way, so it is not marked as failed.
      status: isRelayRejection(error) ? 'failed' : 'unknown',
    })
    if (!isRelayRejection(error)) {
      return json(
        {
          error: 'Send outcome unknown',
          code: 'message_send_unknown',
          detail,
          messageId: id,
          warning: `${relay.label} did not answer. The message may have been sent: check the provider's activity log before trying again.`,
        },
        502,
      )
    }
    return json({ error: 'Send failed', code: 'message_send_failed', detail, messageId: id }, 502)
  }
}
