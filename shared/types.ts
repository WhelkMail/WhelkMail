import type { ForwarderVerdict } from './forwarding'
import type { SpecialFolder } from './folders'

export type AccountKind = 'imap' | 'relay'
/**
 * `provider` keeps mail on the mail server. Relay accounts choose `drive` or
 * `r2` for their sent copies/drafts, or `imap` to append them to the mailbox of
 * another (IMAP) account instead of an object archive.
 */
export type StorageDriver = 'provider' | 'drive' | 'r2' | 'imap'
export type AuthType = 'password' | 'oauth2'
export type MailSecurity = 'tls' | 'starttls'
export type ImapArchiveDriver = 'r2' | 'drive'
/**
 * A standard alias (`inbox`, `sent`, `draft`, `spam`) or a custom folder key
 * (`c:` + encoded IMAP name). See `shared/folders.ts`.
 */
export type Folder = string
export type MessageStatus = 'sent' | 'failed' | 'unknown' | 'draft'
export type LabelColor = 'blue' | 'emerald' | 'amber' | 'violet' | 'rose' | 'cyan' | 'lime'

export interface Label {
  id: string
  name: string
  color: LabelColor
  createdAt: string
}

export type ContactSource = 'manual' | 'auto'

export interface Contact {
  id: string
  name: string
  email: string
  note: string
  /** `auto` entries are the Gmail-style "Other contacts" created when sending. */
  source: ContactSource
  firstName: string
  lastName: string
  company: string
  jobTitle: string
  phone: string
  address: string
  website: string
  birthday: string
  additionalEmails: string[]
  additionalPhones: string[]
  createdAt: string
}

export interface ContactInput {
  name: string
  email: string
  note?: string
  firstName?: string
  lastName?: string
  company?: string
  jobTitle?: string
  phone?: string
  address?: string
  website?: string
  birthday?: string
  additionalEmails?: string[]
  additionalPhones?: string[]
}

export type SyncStatus = 'idle' | 'partial' | 'done' | 'error'

export interface MailboxSyncState {
  folder: Folder
  uidValidity: number | null
  maxUid: number
  minUid: number
  backfillDone: boolean
  status: SyncStatus
  error: string | null
  total: number
  synced: number
  lastSyncedAt: string | null
}

/** One mailbox on the provider, as returned by `GET /api/folders`. */
export interface FolderInfo {
  key: Folder
  /** The provider's mailbox name, shown to the user for custom folders. */
  name: string
  flags: string[]
  special: SpecialFolder | null
  selectable: boolean
}

export interface SyncResult {
  folders: MailboxSyncState[]
  hasMore: boolean
}

export interface AccountSyncOverview {
  accountId: string
  email: string
  syncing: boolean
  folders: MailboxSyncState[]
}

export interface SyncOverview {
  accounts: AccountSyncOverview[]
  syncing: boolean
}

export interface PushSubscriptionInput {
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
  userAgent?: string
}

export interface PushPrefs {
  accountId: string
  email: string
  enabled: boolean
  folders: Folder[]
}

export interface DeletionLog {
  id: string
  accountId: string
  messageId: string
  status: string
  error: string | null
  createdAt: string
}

export interface MailFilter {
  id: string
  /** Empty string: the filter applies to every account. */
  accountId: string
  /** Created by the account's automatic label: match-all and scoped to accountId. */
  autoLabel: boolean
  name: string
  from: string | null
  to: string | null
  subject: string | null
  hasWords: string | null
  doesntHave: string | null
  hasAttachment: boolean
  labelIds: string[]
  forwardTo: string[]
  enabled: boolean
  createdAt: string
  lastForwardStatus: string | null
  lastForwardError: string | null
  lastForwardAt: string | null
}

export interface FilterInput {
  accountId?: string | null
  name?: string
  from?: string | null
  to?: string | null
  subject?: string | null
  hasWords?: string | null
  doesntHave?: string | null
  hasAttachment?: boolean
  labelIds?: string[]
  forwardTo?: string[]
  enabled?: boolean
}

export type SignatureMode = 'shared' | 'per_account'
export type AutoReplyMode = 'shared' | 'per_account'

/** One conversation row in the message list (threads are per account). */
export interface MailThread {
  threadKey: string
  accountId: string
  accountEmail: string
  accountName: string
  folder: Folder
  /** Newest message of the conversation in this folder. */
  latest: MessageSummary
  /** Date used for ordering and for the cursor (same value as the SQL MAX). */
  lastAt: string
  total: number
  unread: number
  /** Distinct senders, oldest first: the list shows them Gmail-style. */
  participants: Mailbox[]
}

export interface ThreadListResult {
  threads: MailThread[]
  errors: { accountId: string; email: string; message: string }[]
  /** A background sync is running (state reported by the sync lock). */
  syncing?: boolean
  /** Accounts whose mirror is stale: the client asks for a sync after painting. */
  staleAccounts?: string[]
  /** Stale accounts that already hold a sync lock: nothing to ask for. */
  activeAccounts?: string[]
  nextCursor: string | null
}

export interface StorageCleanupEntry {
  id: string
  accountEmail: string
  driver: string
  key: string
  error: string
  createdAt: string
}

export interface RetentionSummary {
  days: number
  lastRunAt: string | null
  lastDeleted: number
  deletedTotal: number
  cutoff: string | null
}

export type SettingsTab =
  | 'accounts'
  | 'general'
  | 'signatures'
  | 'autoreply'
  | 'filters'
  | 'notifications'
  | 'security'
  | 'system'

export interface AppSettings {
  defaultSignature: string
  defaultSignatureHtml: string
  signatureMode: SignatureMode
  allowRemoteImages: boolean
  /** Delete mirrored IMAP metadata older than this many days. 0 keeps everything. */
  metadataRetentionDays: number
  /** Add recipients of a sent message to Other contacts for autocomplete. */
  contactAutoAdd: boolean
  /** List provider IMAP folders in the sidebar and offer them as move targets. */
  showImapFolders: boolean
  autoReplyMode: AutoReplyMode
  autoReplyEnabled: boolean
  autoReplySubject: string
  autoReplyBody: string
  autoReplyBodyHtml: string
}

export interface Mailbox {
  name: string | null
  email: string
}

export interface AttachmentMeta {
  index: number
  filename: string
  contentType: string
  size: number
  contentId?: string | null
}

export interface Account {
  id: string
  email: string
  displayName: string
  kind: AccountKind
  imapHost: string | null
  imapPort: number | null
  imapSecurity: MailSecurity | null
  smtpHost: string | null
  smtpPort: number | null
  smtpSecurity: MailSecurity | null
  username: string
  authType: AuthType
  oauthProvider: 'google' | 'microsoft' | null
  connected: boolean
  signature: string
  signatureHtml: string
  incomingLabelId: string | null
  archiveImapBodies: boolean
  imapArchiveDriver: ImapArchiveDriver
  deleteAfterArchive: boolean
  autoSync: boolean
  /** Minutes between automatic checks for this account (1, 2, 5, 10, 15 or 30). */
  syncIntervalMinutes: number
  /** Per-account auto-responder, used when autoReplyMode is per_account. */
  autoReplyEnabled: boolean
  autoReplySubject: string
  autoReplyBody: string
  autoReplyBodyHtml: string
  sentFolder: string
  autoSavesSent: boolean
  /** IMAP account that receives a copy of the sent mail (relay accounts only). */
  sentCopyAccountId: string | null
  /** Account used as the sender when replying to messages received here. */
  replyAccountId: string | null
  /** Relay accounts only: may send from any address on the account's domain. */
  relayAnyAddress: boolean
  maxAttachmentBytes: number
  storageDriver: StorageDriver
  relayProvider: string | null
  relayConfigured: boolean
  driveConnected: boolean
  r2Available: boolean
  createdAt: string
}

export interface MessageSummary {
  id: string
  accountId: string
  accountEmail: string
  accountName: string
  folder: Folder
  from: Mailbox
  to: Mailbox[]
  cc: Mailbox[]
  bcc: Mailbox[]
  subject: string
  snippet: string
  date: string
  unread: boolean
  hasAttachments: boolean
  status: MessageStatus
  labelIds: string[]
  /**
   * Addresses the message was originally sent to, read from forwarding headers
   * (`Delivered-To`, `X-Original-To`, `Received … for`). Filters match their
   * "to" against these as well, so a domain that only forwards still matches.
   */
  aliases?: string[]
  /** Conversation this message belongs to (per account). */
  threadKey?: string | null
  /** Messages in the conversation, filled by the grouped list. */
  threadCount?: number
  /** Unread messages in the conversation, filled by the grouped list. */
  threadUnread?: number
  /** Senders of the conversation, oldest first. */
  threadParticipants?: Mailbox[]
}

export interface MessageDetail extends MessageSummary {
  /** Addresses from Delivered-To/X-Original-To/Received that reveal a forwarding alias. */
  aliasAddresses: string[]
  /**
   * Domains with a passing DKIM signature according to the receiving server's
   * Authentication-Results. Forwarding headers only count for these domains.
   */
  verifiedDomains: string[]
  /**
   * Verdicts of forwarders with provider-specific checks that identify the
   * message (`forwardingVerdicts()`). Empty when none applies.
   */
  forwarding: ForwarderVerdict[]
  /** RFC 5322 Message-ID, used as In-Reply-To when answering. */
  messageId: string | null
  /** Reference chain of this message, extended when answering. */
  references: string | null
  text: string
  html: string | null
  attachments: AttachmentMeta[]
  size: number
}

export interface StorageOptions {
  drive: boolean
  r2: boolean
}

export type SearchScope = 'all' | Folder

export interface MessageSearchResult {
  messages: MessageSummary[]
  contacts: Contact[]
  errors: { accountId: string; email: string; message: string }[]
  nextCursor: string | null
}

export interface MessageListResult {
  messages: MessageSummary[]
  errors: { accountId: string; email: string; message: string }[]
  syncing?: boolean
  nextCursor: string | null
}

export interface AttachmentInput {
  filename: string
  contentType: string
  dataBase64: string
}

export interface SendPayload {
  accountId: string
  /** Address on the account's domain to send from instead of its own (`relayAnyAddress`). */
  fromEmail?: string
  /** Message-ID answered by this compose, so the copy threads too. */
  inReplyTo?: string | null
  references?: string | null

  draftId?: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  text: string
  html?: string
  attachments: AttachmentInput[]
}

export interface ComposeSeed {
  accountId: string
  /** Address on the account's domain to send from instead of its own (`relayAnyAddress`). */
  fromEmail?: string | null
  /** Message-ID answered by this compose, so the copy threads too. */
  inReplyTo?: string | null
  /**
   * The answered message's forwarding couldn't be verified, so its forwarding
   * headers weren't used to choose From (see the notice on the message).
   */
  forwardingUnverified?: boolean
  references?: string | null

  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
}

export interface DraftPayload {
  id: string
  accountId: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  html: string | null
  attachments: AttachmentInput[]
}

export interface DraftSavePayload {
  accountId: string
  /** Message-ID answered by this compose, so the copy threads too. */
  inReplyTo?: string | null
  references?: string | null

  draftId?: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  html?: string
  attachments: AttachmentInput[]
}

export interface HealthStatus {
  ok: boolean
  version: string
  driveConfigured: boolean
  r2Configured: boolean
  relayConfigured: boolean
  relayProvider: string
  relayLabel: string
  maxAttachmentBytes: number
  microsoftConfigured: boolean
  googleMailConfigured: boolean
  pushConfigured: boolean
  cronConfigured: boolean
}

/** Result of comparing this deployment with the latest upstream release. */
export interface UpdateStatus {
  installed: string
  latest: string | null
  releaseName: string | null
  releaseUrl: string | null
  publishedAt: string | null
  updateAvailable: boolean
  /** The user hid the notice for this exact version. */
  dismissed: boolean
  /** False when the deployment sets UPDATE_CHECK=off. */
  checkEnabled: boolean
  /** GitHub could not be reached and no cached answer exists. */
  error: 'unreachable' | null
}

export interface AccountCreateInput {
  kind: AccountKind
  email: string
  displayName: string
  preset?: string
  imapHost?: string
  imapPort?: number
  imapSecurity?: MailSecurity
  smtpHost?: string
  smtpPort?: number
  smtpSecurity?: MailSecurity
  username?: string
  authType?: AuthType
  oauthProvider?: 'google' | 'microsoft'
  password?: string
  autoSavesSent?: boolean
  storageDriver?: StorageDriver
  sentCopyAccountId?: string
  relayProvider?: string
  relayApiKey?: string
  relayApiSecret?: string
  relayDomain?: string
  relayRegion?: string
  incomingLabelName?: string
}

export interface LabelInput {
  name: string
  color?: LabelColor
}

export interface AccountPatch {
  displayName?: string
  signature?: string
  signatureHtml?: string
  incomingLabelId?: string | null
  archiveImapBodies?: boolean
  imapArchiveDriver?: ImapArchiveDriver
  deleteAfterArchive?: boolean
  autoSync?: boolean
  syncIntervalMinutes?: number
  autoReplyEnabled?: boolean
  autoReplySubject?: string
  autoReplyBody?: string
  autoReplyBodyHtml?: string
  sentFolder?: string
  autoSavesSent?: boolean
  sentCopyAccountId?: string | null
  replyAccountId?: string | null
  relayAnyAddress?: boolean
  storageDriver?: StorageDriver
  password?: string
  username?: string
  imapHost?: string
  imapPort?: number
  imapSecurity?: MailSecurity
  smtpHost?: string
  smtpPort?: number
  smtpSecurity?: MailSecurity
  relayProvider?: string
  relayApiKey?: string
  relayApiSecret?: string
  relayDomain?: string
  relayRegion?: string
}

export interface LoginResult {
  ok: boolean
  twoFactorRequired?: boolean
  challenge?: string
}

export interface ArchiveEntry {
  id: string
  accountId: string
  accountEmail: string
  originalMessageId: string
  subject: string
  fromEmail: string
  sentAt: string | null
  archivedAt: string
  status: string
  driver: string
}

export interface ArchiveListResult {
  entries: ArchiveEntry[]
  nextCursor: string | null
}

export interface SyncErrorEntry {
  accountId: string
  accountEmail: string
  folder: string
  error: string
  lastSyncedAt: string | null
}

export interface AutomationTaskSummary {
  status: string
  count: number
}

export interface AutomationTaskError {
  id: string
  accountId: string
  messageId: string
  kind: string
  status: string
  attempts: number
  lastError: string | null
  updatedAt: string
}

export interface Diagnostics {
  version: string
  accounts: {
    id: string
    email: string
    kind: string
    connected: boolean
    lastSyncedAt: string | null
  }[]
  syncErrors: SyncErrorEntry[]
  sync: {
    accountId: string
    folder: string
    status: string
    total: number
    synced: number
    retentionPruned: number
    lastSyncedAt: string | null
  }[]
  counts: {
    imapMessages: number
    relayMessages: number
    archivedMessages: number
    labels: number
    filters: number
    messageLabels: number
    cleanupFailures: number
    pendingAutomationTasks: number
  }
  automationTasks: AutomationTaskSummary[]
  automationErrors: AutomationTaskError[]
  retention: {
    days: number
    lastRunAt: string | null
    lastDeleted: number
    deletedTotal: number
  }
}

export interface DiagnosticsResult {
  diagnostics: Diagnostics
}

export interface SessionInfo {
  id: string
  createdAt: string
  expiresAt: number
  lastSeenAt: string
  ip: string | null
  userAgent: string | null
  current: boolean
}

export interface TwoFactorStatus {
  enabled: boolean
  recoveryRemaining: number
}

export interface TotpSetup {
  secret: string
  otpauth: string
}

export interface TotpEnableResult {
  recoveryCodes: string[]
}

/** Passphrase-encrypted configuration file downloaded from /api/config/export. */
export interface ConfigEnvelope {
  format: 'whelkmail-config'
  version: number
  createdAt: string
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string }
  iv: string
  ciphertext: string
}

export interface ConfigImportCounts {
  accounts: number
  labels: number
  filters: number
  contacts: number
  pushPrefs: number
  settings: number
}

export interface ConfigImportResult {
  ok: true
  counts: ConfigImportCounts
}
