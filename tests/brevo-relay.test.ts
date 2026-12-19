import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrevoRelay } from '../functions/_lib/relay/brevo'
import { isRelayRejection, RelayError } from '../functions/_lib/relay/types'
import type { RelayMessage } from '../functions/_lib/relay/types'

afterEach(() => {
  vi.unstubAllGlobals()
})

const message: RelayMessage = {
  fromName: 'Mario Rossi',
  fromEmail: 'mario@example.com',
  to: ['dest@example.org'],
  cc: ['cc@example.org'],
  bcc: [],
  subject: 'Hello',
  text: 'Plain body',
  html: '<p>HTML body</p>',
  attachments: [
    {
      filename: 'note.txt',
      contentType: 'text/plain',
      content: new TextEncoder().encode('hello'),
    },
  ],
}

function stubFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(body), { status })
    }),
  )
  return calls
}

describe('Brevo relay', () => {
  it('sends the v3 payload with API key header and base64 attachment', async () => {
    const calls = stubFetch(201, { messageId: '<brevo-id@example.com>' })

    const result = await new BrevoRelay('xkeysib-test').send(message)

    expect(result.providerMessageId).toBe('<brevo-id@example.com>')
    expect(calls[0].url).toBe('https://api.brevo.com/v3/smtp/email')
    expect(calls[0].init.method).toBe('POST')
    expect((calls[0].init.headers as Record<string, string>)['api-key']).toBe('xkeysib-test')
    const payload = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>
    expect(payload).toMatchObject({
      sender: { name: 'Mario Rossi', email: 'mario@example.com' },
      to: [{ email: 'dest@example.org' }],
      cc: [{ email: 'cc@example.org' }],
      subject: 'Hello',
      textContent: 'Plain body',
      htmlContent: '<p>HTML body</p>',
      attachment: [{ name: 'note.txt', content: 'aGVsbG8=' }],
    })
    expect(payload.bcc).toBeUndefined()
  })

  it('falls back to the sender email when no display name is configured', async () => {
    const calls = stubFetch(201, { messageId: 'id' })
    await new BrevoRelay('key').send({ ...message, fromName: '', cc: [], attachments: [] })
    const payload = JSON.parse(String(calls[0].init.body)) as { sender: { name: string } }
    expect(payload.sender.name).toBe('mario@example.com')
  })

  it('explains a rejected API key and hints at IP restriction', async () => {
    stubFetch(401, { message: 'Key not found', code: 'unauthorized' })

    const error = await new BrevoRelay('xsmtpsib-wrong')
      .send({ ...message, cc: [], attachments: [] })
      .catch((reason) => reason)

    expect(error).toBeInstanceOf(RelayError)
    expect(isRelayRejection(error)).toBe(true)
    expect((error as Error).message).toContain('xkeysib-')
    expect((error as Error).message).toContain('IP restriction')
  })

  it('hints at sender/domain verification on a 400 sender error', async () => {
    stubFetch(400, { message: 'Sender is not valid', code: 'invalid_parameter' })
    const error = await new BrevoRelay('key')
      .send({ ...message, cc: [], attachments: [] })
      .catch((reason) => reason)
    expect((error as Error).message).toContain('Verify the sender address or its domain')
  })

  it('keeps a 5xx/network outcome unknown', async () => {
    stubFetch(503, { message: 'Service unavailable' })
    const error = await new BrevoRelay('key')
      .send({ ...message, cc: [], attachments: [] })
      .catch((reason) => reason)
    expect(isRelayRejection(error)).toBe(false)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down')
      }),
    )
    const network = await new BrevoRelay('key')
      .send({ ...message, cc: [], attachments: [] })
      .catch((reason) => reason)
    expect(isRelayRejection(network)).toBe(false)
  })

  it('verifies the key with GET /v3/account', async () => {
    const calls = stubFetch(200, { email: 'owner@example.com', companyName: 'Demo' })

    const result = await new BrevoRelay('xkeysib-valid').verify()

    expect(calls[0].url).toBe('https://api.brevo.com/v3/account')
    expect(calls[0].init.method).toBeUndefined()
    expect(result.detail).toContain('API key accepted (owner@example.com)')
  })

  it('reports an invalid key from verify as a definite rejection', async () => {
    stubFetch(401, { message: 'Key not found', code: 'unauthorized' })
    const error = await new BrevoRelay('bad')
      .verify()
      .catch((reason) => reason)
    expect(isRelayRejection(error)).toBe(true)
    expect((error as Error).message).toContain('Brevo rejected the API key: Key not found')
  })
})
