import type { Folder, Mailbox, MessageSummary } from '../../shared/types'
import type { AccountRow } from './db'
import { cleanPreviewText } from './mail/parse'

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export interface ImapMessageRow {
  id: string
  account_id: string
  folder: string
  uid: number
  uid_validity: number | null
  stable_key: string
  message_id: string | null
  thread_key: string | null
  from_name: string | null
  from_email: string
  to_json: string
  cc_json: string
  bcc_json: string
  aliases_json: string
  aliases_checked: number
  subject: string
  snippet: string
  search_text: string
  sent_at: string
  size: number
  unread: number
  has_attachments: number
  archived: number
  archive_key: string | null
  filter_pending: number
  restored_from_archive?: number
  created_at: string
  updated_at: string
}

export function imapMessageSummary(row: ImapMessageRow, account: AccountRow): MessageSummary {
  return {
    id: row.id,
    accountId: row.account_id,
    accountEmail: account.email,
    accountName: account.display_name,
    folder: row.folder as Folder,
    from: { name: row.from_name, email: row.from_email },
    to: parseJson<Mailbox[]>(row.to_json, []),
    cc: parseJson<Mailbox[]>(row.cc_json, []),
    bcc: parseJson<Mailbox[]>(row.bcc_json, []),
    aliases: parseJson<string[]>(row.aliases_json ?? '[]', []),
    subject: row.subject,
    // Clean on read too, so snippets stored before the parser handled the
    // invisible layout entities (`&zwnj;`, `&#847;`, `&#8199;`, …) render clean.
    snippet: cleanPreviewText(row.snippet),
    date: row.sent_at,
    unread: Boolean(row.unread),
    hasAttachments: Boolean(row.has_attachments),
    status: row.folder === 'draft' ? 'draft' : 'sent',
    labelIds: [],
    threadKey: row.thread_key ?? null,
  }
}
