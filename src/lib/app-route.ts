import type { Folder, SettingsTab } from '../../shared/types'
import { folderPath } from '../../shared/message-link'

export type View = 'mail' | 'settings' | 'contacts' | 'archive'

export interface MailRoute {
  view: View
  folder: Folder
  labelId: string | null
  messageId: string | null
  accountId: string
  settingsTab: SettingsTab
}

const SETTINGS_TABS: SettingsTab[] = [
  'accounts',
  'general',
  'signatures',
  'autoreply',
  'filters',
  'notifications',
  'security',
  'system',
]

function parseSettingsTab(value: string | undefined): SettingsTab {
  return SETTINGS_TABS.find((tab) => tab === value) ?? 'accounts'
}

const PATH_FOLDERS: Record<string, Folder> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'draft',
  draft: 'draft',
  spam: 'spam',
}

/** Pure router used by the browser and by the unit tests. */
export function parseRouteLocation(pathname: string, search: string): MailRoute {
  const params = new URLSearchParams(search)
  const accountId = params.get('account') ?? 'all'
  // Older push notifications linked to `/?message=<id>`; keep them working.
  const legacyMessageId = params.get('message')
  const segments = pathname.split('/').filter(Boolean)
  const head = segments[0] ?? ''
  if (head === 'settings') {
    return {
      view: 'settings',
      folder: 'inbox',
      labelId: null,
      messageId: null,
      accountId,
      settingsTab: parseSettingsTab(segments[1]),
    }
  }
  if (head === 'archive') {
    return {
      view: 'archive',
      folder: 'inbox',
      labelId: null,
      messageId: null,
      accountId,
      settingsTab: 'accounts',
    }
  }
  if (head === 'contacts') {
    return {
      view: 'contacts',
      folder: 'inbox',
      labelId: null,
      messageId: null,
      accountId,
      settingsTab: 'accounts',
    }
  }
  if (head === 'label' && segments[1]) {
    return {
      view: 'mail',
      folder: 'inbox',
      labelId: decodeURIComponent(segments[1]),
      messageId: segments[2]
        ? decodeURIComponent(segments[2])
        : (legacyMessageId ?? null),
      accountId,
      settingsTab: 'accounts',
    }
  }
  if (head === 'folder' && segments[1]) {
    return {
      view: 'mail',
      folder: decodeURIComponent(segments[1]),
      labelId: null,
      messageId: segments[2]
        ? decodeURIComponent(segments[2])
        : (legacyMessageId ?? null),
      accountId,
      settingsTab: 'accounts',
    }
  }
  return {
    view: 'mail',
    folder: PATH_FOLDERS[head] ?? 'inbox',
    labelId: null,
    messageId: segments[1]
      ? decodeURIComponent(segments[1])
      : (legacyMessageId ?? null),
    accountId,
    settingsTab: 'accounts',
  }
}

export function parseRoute(): MailRoute {
  return parseRouteLocation(window.location.pathname, window.location.search)
}

export function routeUrl(route: MailRoute): string {
  const params = new URLSearchParams()
  if (route.accountId !== 'all') {
    params.set('account', route.accountId)
  }
  const suffix = params.toString() ? `?${params.toString()}` : ''
  if (route.view === 'settings') {
    return `/settings/${route.settingsTab}${suffix}`
  }
  if (route.view === 'contacts') {
    return `/contacts${suffix}`
  }
  if (route.view === 'archive') {
    return `/archive${suffix}`
  }
  if (route.labelId) {
    const base = `/label/${encodeURIComponent(route.labelId)}`
    return route.messageId
      ? `${base}/${encodeURIComponent(route.messageId)}${suffix}`
      : `${base}${suffix}`
  }
  const base = folderPath(route.folder)
  return route.messageId ? `${base}/${encodeURIComponent(route.messageId)}${suffix}` : `${base}${suffix}`
}
