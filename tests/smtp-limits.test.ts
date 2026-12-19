import { describe, expect, it } from 'vitest'
import { MAX_REPLY_LINE_BYTES, SmtpConnection, SmtpError, type SmtpSocketLike } from '../functions/_lib/smtp/client'

describe('SMTP response limits', () => {
  it('rejects an unterminated reply line above the limit', async () => {
    const encoder = new TextEncoder()
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('220 ' + 'x'.repeat(MAX_REPLY_LINE_BYTES + 10)))
      },
    })
    const socket: SmtpSocketLike = {
      opened: Promise.resolve({}),
      readable,
      writable: new WritableStream<Uint8Array>(),
      startTls() {
        return socket
      },
      close() {},
    }

    let failure: unknown = null
    try {
      await SmtpConnection.open({ host: 'smtp.example', port: 465, security: 'tls' }, 500, () => socket)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(SmtpError)
    expect((failure as Error).message).toMatch(/reply line exceeds/)
  })
})
