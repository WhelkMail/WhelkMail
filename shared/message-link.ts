import type { Folder } from './types'

/** Standard folders have readable paths; custom keys use `/folder/<key>`. */
const FOLDER_PATHS: Record<string, string> = {
  inbox: 'inbox',
  sent: 'sent',
  draft: 'drafts',
  spam: 'spam',
}

export function folderPath(folder: Folder): string {
  const standard = FOLDER_PATHS[folder]
  return standard ? `/${standard}` : `/folder/${encodeURIComponent(folder)}`
}

export function messagePath(folder: Folder, id: string): string {
  return `${folderPath(folder)}/${encodeURIComponent(id)}`
}

/**
 * In-app URL of a message, the same shape the client router parses.
 *
 * Push notifications used to send `/?message=<id>`, which the router ignored and
 * opened the inbox instead. Keep links and routes in one place so they cannot
 * drift again.
 */
export function messageLink(folder: Folder, id: string, accountId?: string): string {
  const base = messagePath(folder, id)
  return accountId ? `${base}?account=${encodeURIComponent(accountId)}` : base
}
