import { toBase64 } from '../crypto'
import { errorDetail, readJson, relayHttpError } from './shared'
import type { RelayAdapter, RelayMessage, RelayResult, RelayVerification } from './types'

interface BrevoResponse {
  messageId?: string
}

interface BrevoAccountResponse {
  email?: string
  companyName?: string
}

function brevoHint(status: number, detail: string): string {
  const lower = detail.toLowerCase()
  if (
    status === 401 ||
    status === 403 ||
    lower.includes('key not found') ||
    lower.includes('unauthorized')
  ) {
    return `${detail}. Check that the key is a Brevo API key (xkeysib-...), not the SMTP key/password (xsmtpsib-...), and that IP restriction is disabled in Brevo: Cloudflare/Node egress IPs are not fixed.`
  }
  if (
    status === 400 &&
    /(sender|domain|from)/i.test(detail) &&
    /(valid|verif|authoriz|allow|sender)/i.test(detail)
  ) {
    return `${detail}. Verify the sender address or its domain in Brevo -> Senders, Domains & Dedicated IPs.`
  }
  if (status === 400 && /(attachment|too large|size|limit)/i.test(detail)) {
    return `${detail}. Brevo limits the total email size (base64-encoded attachments count); remove or shrink large attachments.`
  }
  return detail
}

export class BrevoRelay implements RelayAdapter {
  provider = 'brevo'
  label = 'Brevo'
  // Brevo limits a message to 10 MB including base64 overhead; 7 MiB of raw
  // attachments stays below that once encoded.
  maxAttachmentBytes = 7 * 1024 * 1024
  private apiKey: string

  constructor(apiKey: string) {
    this.apiKey = apiKey
  }

  async verify(): Promise<RelayVerification> {
    const response = await fetch('https://api.brevo.com/v3/account', {
      headers: {
        'api-key': this.apiKey,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    })
    const data = (await readJson(response)) as BrevoAccountResponse | null
    if (!response.ok) {
      const detail = errorDetail(data, `HTTP ${response.status}`)
      throw relayHttpError(`Brevo rejected the API key: ${brevoHint(response.status, detail)}`, response.status)
    }
    const account = data?.email ? ` (${data.email})` : ''
    return {
      detail: `API key accepted${account}. Sender addresses/domains still need to be verified in Brevo.`,
    }
  }

  async send(message: RelayMessage): Promise<RelayResult> {
    const payload = {
      sender: {
        name: message.fromName.trim() || message.fromEmail,
        email: message.fromEmail,
      },
      to: message.to.map((email) => ({ email })),
      // An empty array is not the same as "no carbon copy": Brevo rejects the
      // request with "cc is missing", so the keys only exist when used.
      ...(message.cc.length > 0 ? { cc: message.cc.map((email) => ({ email })) } : {}),
      ...(message.bcc.length > 0 ? { bcc: message.bcc.map((email) => ({ email })) } : {}),
      subject: message.subject,
      textContent: message.text,
      htmlContent: message.html,
      ...(message.attachments.length > 0
        ? {
            attachment: message.attachments.map((attachment) => ({
              name: attachment.filename,
              content: toBase64(attachment.content),
            })),
          }
        : {}),
    }
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': this.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45_000),
    })
    const data = (await readJson(response)) as BrevoResponse | null
    if (!response.ok) {
      const detail = errorDetail(data, `HTTP ${response.status}`)
      throw relayHttpError(`Brevo send failed: ${brevoHint(response.status, detail)}`, response.status)
    }
    return { providerMessageId: data?.messageId ?? null }
  }
}
