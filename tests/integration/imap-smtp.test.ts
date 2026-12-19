import { describe, expect, it } from 'vitest'
import { ImapConnection, type ImapSecurity } from '../../functions/_lib/imap/client'
import { createSocket } from '../../server/adapters/sockets/node'

/**
 * Optional integration test against a real IMAP server (Dovecot, GreenMail or
 * any provider sandbox). It is skipped unless the IMAP_TEST_* variables are
 * set, so the normal `npm test` stays hermetic.
 *
 *   IMAP_TEST_HOST=127.0.0.1 IMAP_TEST_PORT=993 IMAP_TEST_TLS=tls \
 *   IMAP_TEST_USER=test@example.com IMAP_TEST_PASSWORD=test npm run test:integration
 *
 * Start a local server with `docker compose -f deploy/test/compose.yml up -d`.
 */
const host = process.env.IMAP_TEST_HOST
const security = (process.env.IMAP_TEST_TLS ?? 'tls') as ImapSecurity

describe.skipIf(!host)('IMAP integration', () => {
  it('connects, logs in, lists folders and selects INBOX', async () => {
    const connection = await ImapConnection.open(
      {
        host: host as string,
        port: Number(process.env.IMAP_TEST_PORT ?? 993),
        security,
      },
      10_000,
      createSocket,
    )
    try {
      await connection.login(
        process.env.IMAP_TEST_USER ?? 'test@example.com',
        process.env.IMAP_TEST_PASSWORD ?? 'test',
      )
      const folders = await connection.listFolders()
      expect(folders.some((folder) => folder.name.toUpperCase() === 'INBOX')).toBe(true)
      const details = await connection.selectWithDetails('INBOX')
      expect(details.uidValidity).not.toBeNull()
    } finally {
      await connection.logout()
    }
  })
})
