import { expect, test, type Page } from '@playwright/test'

const settings = {
  defaultSignature: '',
  defaultSignatureHtml: '',
  signatureMode: 'shared',
  allowRemoteImages: false,
  metadataRetentionDays: 0,
  contactAutoAdd: true,
  showImapFolders: false,
  autoReplyMode: 'shared',
  autoReplyEnabled: false,
  autoReplySubject: '',
  autoReplyBody: '',
  autoReplyBodyHtml: '',
}

const emptyArchive = { entries: [], nextCursor: null }

const account = {
  id: 'acc',
  email: 'me@example.com',
  displayName: 'Me',
  kind: 'imap',
  imapHost: 'imap.example.com',
  imapPort: 993,
  imapSecurity: 'tls',
  smtpHost: 'smtp.example.com',
  smtpPort: 465,
  smtpSecurity: 'tls',
  username: 'me@example.com',
  authType: 'password',
  oauthProvider: null,
  connected: true,
  signature: '',
  signatureHtml: '',
  incomingLabelId: null,
  archiveImapBodies: false,
  imapArchiveDriver: 'r2',
  deleteAfterArchive: false,
  autoSync: true,
  syncIntervalMinutes: 5,
  autoReplyEnabled: false,
  autoReplySubject: '',
  autoReplyBody: '',
  autoReplyBodyHtml: '',
  sentFolder: 'Sent',
  autoSavesSent: false,
  sentCopyAccountId: null,
  replyAccountId: null,
  relayAnyAddress: false,
  maxAttachmentBytes: 15728640,
  storageDriver: 'provider',
  relayProvider: null,
  relayConfigured: false,
  driveConnected: false,
  r2Available: false,
  createdAt: '2026-01-01T00:00:00.000Z',
}

async function mockApi(page: Page, authenticated: boolean): Promise<void> {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    if (!authenticated) {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unauthorized', code: 'unauthorized' }),
      })
      return
    }
    let body: unknown = {}
    if (url.pathname === '/api/accounts') body = { accounts: [account] }
    else if (url.pathname === '/api/storage/options') body = { drive: false, r2: false }
    else if (url.pathname === '/api/health') {
      body = {
        ok: true,
        version: '1.9.0',
        driveConfigured: false,
        r2Configured: false,
        relayConfigured: false,
        relayProvider: '',
        relayLabel: '',
        maxAttachmentBytes: 0,
        microsoftConfigured: false,
        googleMailConfigured: false,
        pushConfigured: false,
        cronConfigured: false,
      }
    } else if (url.pathname === '/api/labels') body = { labels: [] }
    else if (url.pathname === '/api/settings') body = settings
    else if (url.pathname === '/api/filters') body = { filters: [] }
    else if (url.pathname === '/api/contacts') body = { contacts: [] }
    else if (url.pathname === '/api/update') {
      body = {
        installed: '1.9.0',
        latest: null,
        releaseName: null,
        releaseUrl: null,
        publishedAt: null,
        updateAvailable: false,
        dismissed: false,
        checkEnabled: false,
        error: null,
      }
    } else if (url.pathname === '/api/archive') body = emptyArchive
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    })
  })
}

test('shows the login form when the session is missing', async ({ page }) => {
  await mockApi(page, false)
  await page.goto('/')
  await expect(page.locator('input[type="password"]')).toBeVisible()
})

test('opens the archive section with mocked data', async ({ page }) => {
  await mockApi(page, true)
  await page.goto('/archive')
  await expect(page.getByRole('heading', { name: 'Archived messages' })).toBeVisible()
})
