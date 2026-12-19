import { describe, expect, it } from 'vitest'
import { relayMessageSummary, type AccountRow, type MessageRow } from '../functions/_lib/db'

const account = {
  id: 'relay',
  email: 'alias@example.com',
  kind: 'relay',
  sent_folder: 'Sent',
} as AccountRow

function message(status: string): MessageRow {
  return {
    id: 'm1',
    account_id: 'relay',
    folder: 'sent',
    message_id: null,
    thread_key: null,
    from_name: null,
    from_email: 'alias@example.com',
    to_json: '[]',
    cc_json: '[]',
    bcc_json: '[]',
    subject: 'Hello',
    snippet: '',
    body_text: '',
    sent_at: '2026-01-01T00:00:00.000Z',
    size: 0,
    unread: 0,
    has_attachments: 0,
    storage_driver: 'r2',
    storage_key: 'k',
    status,
    error: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  } as MessageRow
}

describe('send status mapping', () => {
  it('keeps the unknown outcome instead of reporting it as sent', () => {
    expect(relayMessageSummary(message('unknown'), account).status).toBe('unknown')
    expect(relayMessageSummary(message('failed'), account).status).toBe('failed')
    expect(relayMessageSummary(message('draft'), account).status).toBe('draft')
    expect(relayMessageSummary(message('sent'), account).status).toBe('sent')
  })
})
