import { findRelayProvider } from '../../../shared/presets'
import { accountUpdateSchema } from '../../../shared/schemas'
import { decryptString, encryptString } from '../../_lib/crypto'
import { getAccountRow, publicAccount } from '../../_lib/db'
import { purgeAccountStorage } from '../../_lib/deletion'
import { recordCleanupFailures } from '../../_lib/storage/cleanup-log'
import { backfillAccountLabel, syncAccountLabelFilter } from '../../_lib/filters'
import type { Env } from '../../_lib/env'
import { fail, json, readJson } from '../../_lib/http'
import { relayDomainMissing, resolveRelayDomain } from '../../_lib/relay/validation'

export const onRequestPatch: PagesFunction<Env> = async (context) => {
  const id = context.params.id as string
  const row = await getAccountRow(context.env, id)
  if (!row) {
    return fail('Account not found', 404, undefined, 'account_not_found')
  }
  const body = await readJson<unknown>(context.request)
  const parsed = accountUpdateSchema.safeParse(body)
  if (!parsed.success) {
    return fail(
      'Invalid account data',
      400,
      parsed.error.issues.map((issue) => issue.message).join('; '),
      'invalid_account',
    )
  }
  const input = parsed.data
  if (row.kind === 'imap' && input.storageDriver && input.storageDriver !== 'provider') {
    return fail(
      'Attachments for IMAP accounts stay on the provider',
      400,
      undefined,
      'invalid_account',
    )
  }
  if (input.storageDriver === 'r2' && !context.env.BUCKET) {
    return fail('R2 is not configured on this deployment', 400, undefined, 'r2_not_configured')
  }
  const displayName = input.displayName ?? row.display_name
  const signature = input.signature === undefined ? row.signature : input.signature
  const signatureHtml =
    input.signatureHtml === undefined ? (row.signature_html ?? '') : input.signatureHtml
  const incomingLabelId =
    input.incomingLabelId === undefined ? row.incoming_label_id : input.incomingLabelId
  const archiveImapBodies =
    input.archiveImapBodies === undefined ? row.archive_imap_bodies : input.archiveImapBodies ? 1 : 0
  const imapArchiveDriver =
    input.imapArchiveDriver ?? (row.imap_archive_driver === 'drive' ? 'drive' : 'r2')
  if (archiveImapBodies && imapArchiveDriver === 'r2' && !context.env.BUCKET) {
    return fail('R2 is not configured on this deployment', 400, undefined, 'r2_not_configured')
  }
  if (archiveImapBodies && imapArchiveDriver === 'drive' && !row.drive_refresh_token_enc) {
    return fail('Google Drive is not connected for this account', 400, undefined, 'drive_not_connected')
  }
  const requestedDelete =
    input.deleteAfterArchive === undefined ? Boolean(row.delete_after_archive) : input.deleteAfterArchive
  if (requestedDelete && !archiveImapBodies) {
    return fail(
      'Enable body archiving before deleting messages from the provider',
      400,
      undefined,
      'delete_requires_archive',
    )
  }
  const deleteAfterArchive = requestedDelete && archiveImapBodies ? 1 : 0
  const autoSync = input.autoSync === undefined ? Boolean(row.auto_sync) : input.autoSync
  const syncIntervalMinutes =
    input.syncIntervalMinutes === undefined
      ? row.sync_interval_minutes
      : input.syncIntervalMinutes
  const autoReplyEnabled =
    input.autoReplyEnabled === undefined ? Boolean(row.auto_reply_enabled) : input.autoReplyEnabled
  const autoReplySubject =
    input.autoReplySubject === undefined ? (row.auto_reply_subject ?? '') : input.autoReplySubject
  const autoReplyBody =
    input.autoReplyBody === undefined ? (row.auto_reply_body ?? '') : input.autoReplyBody
  const autoReplyBodyHtml =
    input.autoReplyBodyHtml === undefined ? (row.auto_reply_body_html ?? '') : input.autoReplyBodyHtml
  if (incomingLabelId) {
    const label = await context.env.DB.prepare('SELECT id FROM labels WHERE id = ?')
      .bind(incomingLabelId)
      .first<{ id: string }>()
    if (!label) {
      return fail('Label not found', 404, undefined, 'label_not_found')
    }
  }
  const sentFolder = input.sentFolder ?? row.sent_folder
  const autoSavesSent = input.autoSavesSent === undefined ? row.auto_saves_sent : input.autoSavesSent ? 1 : 0
  const storageDriver = input.storageDriver ?? row.storage_driver
  // The IMAP mailbox is an alternative to Drive/R2, not an addition: the target
  // is only kept while the account stores sent copies in a mailbox.
  const sentCopyAccountId =
    storageDriver === 'imap'
      ? input.sentCopyAccountId === undefined
        ? row.sent_copy_account_id
        : input.sentCopyAccountId
      : null
  if (storageDriver === 'imap') {
    if (row.kind !== 'relay') {
      return fail(
        'Only send-only accounts can keep sent copies in another account',
        400,
        undefined,
        'sent_copy_not_supported',
      )
    }
    if (!sentCopyAccountId) {
      return fail(
        'Choose the IMAP account that stores the sent copy',
        400,
        undefined,
        'sent_copy_target_required',
      )
    }
    if (sentCopyAccountId === row.id) {
      return fail(
        'Choose a different account for the sent copy',
        400,
        undefined,
        'sent_copy_invalid_target',
      )
    }
    const sentCopyTarget = await getAccountRow(context.env, sentCopyAccountId)
    if (!sentCopyTarget || sentCopyTarget.kind !== 'imap') {
      return fail(
        'The sent copy target must be an IMAP account',
        400,
        undefined,
        'sent_copy_invalid_target',
      )
    }
    if (!sentCopyTarget.secret_enc) {
      return fail(
        'Connect the target account before copying sent mail into it',
        400,
        undefined,
        'sent_copy_target_not_connected',
      )
    }
  }
  // Sending as other addresses on the domain is a relay feature: an IMAP
  // account's SMTP server decides which From addresses it accepts.
  if (input.relayAnyAddress && row.kind !== 'relay') {
    return fail(
      'Only relay accounts can send from any address on their domain',
      400,
      undefined,
      'relay_any_address_relay_only',
    )
  }
  const relayAnyAddress =
    row.kind !== 'relay'
      ? 0
      : input.relayAnyAddress === undefined
        ? row.relay_any_address
        : input.relayAnyAddress
          ? 1
          : 0
  const replyAccountId =
    input.replyAccountId === undefined ? row.reply_account_id : input.replyAccountId
  if (replyAccountId) {
    if (replyAccountId === row.id) {
      return fail(
        'An account cannot reply as itself through another account',
        400,
        undefined,
        'reply_account_invalid',
      )
    }
    const replyAccount = await getAccountRow(context.env, replyAccountId)
    if (!replyAccount) {
      return fail('Reply account not found', 404, undefined, 'reply_account_not_found')
    }
    // The reply leaves through that account's own sender, so it has to be able
    // to send: a relay with credentials or a connected IMAP mailbox.
    const canSend =
      replyAccount.kind === 'relay'
        ? Boolean(replyAccount.relay_api_key_enc || replyAccount.smtp_host || context.env.RELAY_API_KEY)
        : Boolean(replyAccount.secret_enc)
    if (!canSend) {
      return fail(
        'The reply account is not configured to send',
        400,
        undefined,
        'reply_account_not_ready',
      )
    }
  }
  const username = input.username ?? row.username
  const imapHost = input.imapHost ?? row.imap_host
  const imapPort = input.imapPort ?? row.imap_port
  const imapSecurity = input.imapSecurity ?? row.imap_security
  const smtpHost = input.smtpHost ?? row.smtp_host
  const smtpPort = input.smtpPort ?? row.smtp_port
  const smtpSecurity = input.smtpSecurity ?? row.smtp_security
  if (row.kind === 'imap' && (!imapHost || !imapPort || !imapSecurity || !smtpHost || !smtpPort || !smtpSecurity)) {
    return fail('IMAP/SMTP configuration is incomplete', 400, undefined, 'imap_config_incomplete')
  }
  const secretEncrypted = input.password
    ? await encryptString(context.env, input.password)
    : row.secret_enc
  const isRelay = row.kind === 'relay'
  const relayProvider = isRelay
    ? (input.relayProvider ?? row.relay_provider ?? 'smtp2go').toLowerCase()
    : row.relay_provider
  const relayApiKeyEnc = isRelay && input.relayApiKey
    ? await encryptString(context.env, input.relayApiKey)
    : row.relay_api_key_enc
  const relayApiSecretEnc = isRelay && input.relayApiSecret
    ? await encryptString(context.env, input.relayApiSecret)
    : row.relay_api_secret_enc
  let relayDomain = isRelay ? (input.relayDomain ?? row.relay_domain) : row.relay_domain
  const relayRegion = isRelay ? (input.relayRegion ?? row.relay_region) : row.relay_region

  if (row.kind === 'relay') {
    const providerMeta = findRelayProvider(relayProvider ?? undefined)
    if (!providerMeta) {
      return fail('Unsupported relay provider', 400, undefined, 'relay_provider_unsupported')
    }
    if (providerMeta.manual && (!smtpHost || !smtpPort || !smtpSecurity)) {
      return fail('SMTP configuration is incomplete', 400, undefined, 'hosts_required')
    }
    if (providerMeta.needsSecret && !relayApiSecretEnc) {
      return fail('Relay API secret is required', 400, undefined, 'relay_secret_required')
    }
    const providerChanged = relayProvider !== row.relay_provider
    // A domain or account ID saved for the previous provider means nothing to
    // the new one (a Cloudflare account ID isn't a Mailgun domain): only keep
    // what was entered with the switch.
    if (providerChanged) {
      relayDomain = input.relayDomain ?? null
    }
    if (providerMeta.domainDetectable) {
      // Only when the key, account ID or provider changes, so other saves
      // don't wait on Cloudflare. A domain saved for the previous provider
      // isn't an account ID, so it's looked up again instead.
      if (input.relayApiKey || input.relayDomain || providerChanged || !relayDomain) {
        const apiKey =
          input.relayApiKey ??
          (row.relay_api_key_enc ? await decryptString(context.env, row.relay_api_key_enc) : context.env.RELAY_API_KEY)
        const resolved = await resolveRelayDomain(providerMeta, apiKey, relayDomain ?? undefined)
        if (resolved instanceof Response) {
          return resolved
        }
        relayDomain = resolved
      }
    } else if (providerMeta.needsDomain && !relayDomain) {
      return relayDomainMissing(providerMeta)
    }
  }

  await context.env.DB.prepare(
    'UPDATE accounts SET display_name = ?, signature = ?, signature_html = ?, incoming_label_id = ?, archive_imap_bodies = ?, imap_archive_driver = ?, delete_after_archive = ?, auto_sync = ?, sync_interval_minutes = ?, auto_reply_enabled = ?, auto_reply_subject = ?, auto_reply_body = ?, auto_reply_body_html = ?, sent_folder = ?, auto_saves_sent = ?, sent_copy_account_id = ?, reply_account_id = ?, relay_any_address = ?, storage_driver = ?, username = ?, secret_enc = ?, relay_provider = ?, relay_api_key_enc = ?, relay_api_secret_enc = ?, relay_domain = ?, relay_region = ?, imap_host = ?, imap_port = ?, imap_security = ?, smtp_host = ?, smtp_port = ?, smtp_security = ? WHERE id = ?',
  )
    .bind(
      displayName,
      signature,
      signatureHtml,
      incomingLabelId,
      archiveImapBodies,
      imapArchiveDriver,
      deleteAfterArchive,
      autoSync,
      syncIntervalMinutes,
      autoReplyEnabled ? 1 : 0,
      autoReplySubject,
      autoReplyBody,
      autoReplyBodyHtml,
      sentFolder,
      autoSavesSent,
      sentCopyAccountId,
      replyAccountId,
      relayAnyAddress,
      storageDriver,
      username,
      secretEncrypted,
      relayProvider,
      relayApiKeyEnc,
      relayApiSecretEnc,
      relayDomain,
      relayRegion,
      imapHost,
      imapPort,
      imapSecurity,
      smtpHost,
      smtpPort,
      smtpSecurity,
      id,
    )
    .run()

  if (incomingLabelId !== row.incoming_label_id) {
    if (incomingLabelId) {
      const label = await context.env.DB.prepare('SELECT name FROM labels WHERE id = ?')
        .bind(incomingLabelId)
        .first<{ name: string }>()
      await syncAccountLabelFilter(
        context.env,
        id,
        incomingLabelId,
        label?.name ?? 'Automatic label',
      )
      await backfillAccountLabel(context.env, id, incomingLabelId)
    } else {
      await syncAccountLabelFilter(context.env, id, null, '')
    }
  }

  const updated = await getAccountRow(context.env, id)
  if (!updated) {
    return fail('Account not found', 404, undefined, 'account_not_found')
  }
  return json({ account: publicAccount(updated, Boolean(context.env.BUCKET)) })
}

export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const id = context.params.id as string
  const row = await getAccountRow(context.env, id)
  if (!row) {
    return fail('Account not found', 404, undefined, 'account_not_found')
  }
  // Messages sent from a relay account may point at this mailbox: deleting it
  // would leave their attachments and .eml unreachable, so ask for confirmation.
  const force = new URL(context.request.url).searchParams.get('force') === '1'
  if (!force) {
    const dependents = await context.env.DB.prepare(
      'SELECT email FROM accounts WHERE sent_copy_account_id = ? AND id <> ?',
    )
      .bind(id, id)
      .all<{ email: string }>()
      .catch(() => null)
    const users = dependents?.results.map((item) => item.email) ?? []
    if (users.length > 0) {
      return fail(
        `This account stores the sent copies of ${users.join(', ')}`,
        409,
        users.join(', '),
        'account_used_as_copy_target',
      )
    }
  }
  let purgeFailures
  try {
    purgeFailures = await purgeAccountStorage(context.env, row)
  } catch (error) {
    // Nothing is deleted: the cleanup could not even read what it has to remove.
    return fail(
      'Could not clean up the stored copies, account not deleted',
      503,
      error instanceof Error ? error.message : 'storage cleanup failed',
      'purge_failed',
    )
  }
  if (purgeFailures.length > 0) {
    await recordCleanupFailures(context.env, { id: row.id, email: row.email }, purgeFailures).catch(
      (error) => {
        // The ledger itself failed: at least leave a trace in the Worker logs.
        console.error(
          `[cleanup] could not log ${purgeFailures.length} leftover objects for ${row.email}: ${error instanceof Error ? error.message : error}`,
        )
      },
    )
  }
  await context.env.DB.prepare('DELETE FROM imap_body_cache WHERE account_id = ?')
    .bind(id)
    .run()
    .catch(() => undefined)
  await context.env.DB.batch([
    context.env.DB.prepare('DELETE FROM message_labels WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM imap_messages WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM imap_sync WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM forward_log WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM filters WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM deletion_log WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM push_prefs WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM messages WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM archived_messages WHERE account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM automation_tasks WHERE account_id = ?').bind(id),
    context.env.DB.prepare('UPDATE accounts SET sent_copy_account_id = NULL WHERE sent_copy_account_id = ?').bind(id),
    context.env.DB.prepare('UPDATE accounts SET reply_account_id = NULL WHERE reply_account_id = ?').bind(id),
    context.env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(id),
  ])
  return json({ ok: true })
}
