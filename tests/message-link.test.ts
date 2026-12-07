import { describe, expect, it } from 'vitest'
import { folderPath, messageLink, messagePath } from '../shared/message-link'

describe('message links', () => {
  it('uses the readable path for standard folders', () => {
    expect(folderPath('inbox')).toBe('/inbox')
    expect(folderPath('sent')).toBe('/sent')
    expect(folderPath('draft')).toBe('/drafts')
    expect(folderPath('spam')).toBe('/spam')
  })

  it('encodes custom folder keys and message ids', () => {
    expect(folderPath('c:Work%2F2026')).toBe('/folder/c%3AWork%252F2026')
    expect(messagePath('inbox', 'i_acc.aW5ib3g.42')).toBe('/inbox/i_acc.aW5ib3g.42')
  })

  it('builds the route the client parses, not a query-only link', () => {
    expect(messageLink('inbox', 'i_acc.aW5ib3g.42', 'acc')).toBe(
      '/inbox/i_acc.aW5ib3g.42?account=acc',
    )
    expect(messageLink('draft', 'r_123')).toBe('/drafts/r_123')
  })
})
