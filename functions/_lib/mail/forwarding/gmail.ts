import type { Header } from 'postal-mime'
import { isIpAddress, parseAuthResults, parseReceived, type ReceivedHeader, spfEnvelope } from './headers'
import type { Receiver, ReceivingHop } from './index'

/**
 * Gmail as the receiving provider. Checked against consumer Gmail only; Google
 * Workspace mailboxes are untested.
 *
 * Gmail adds its own headers at the top of the message, so everything above
 * the hop it accepted the message at was written by Gmail; a sender can only
 * add headers below it. Read from the top, a message delivered by Gmail looks
 * like this:
 *
 *   Delivered-To: …
 *   Received: by <IPv6> with SMTP id …;       Gmail's internal hops, no from clause
 *   X-Received: by <IPv6> …                   (and other X- and ARC headers, ignored)
 *   Return-Path: …
 *   Received: from <helo> (<rdns>. [<ip>]) by mx.google.com with … for <…>    the hop
 *   Received-SPF: …
 *   Authentication-Results: mx.google.com; …  Gmail's own verdict
 *   …                                         everything below came from the sender
 *
 * The protocol after `with` on the hop varies (ESMTPS, SMTPS, UTF8SMTPS), so
 * it isn't checked. The values below are what the checks depend on; update them here if
 * Gmail changes its headers.
 */

/** Name Gmail's inbound servers give themselves in the `by` clause. */
const GMAIL_MX = 'mx.google.com'

/** Authserv-id of Gmail's own `Authentication-Results`. */
const GMAIL_AUTHSERV_ID = 'mx.google.com'

/**
 * Gmail's internal hop: exactly `by <IPv6> with SMTP id <id>;` and a date, with
 * no from clause. Any other trace above the hop, such as an LMTP delivery by an
 * IPv4 server or a `from (local transport)` line, belongs to another server and
 * gives no hop.
 */
const GMAIL_INTERNAL_HOP = /^by ([0-9a-f:]+) with SMTP id [^\s;()]+;/i

function isInternalHop(value: string): boolean {
  const address = value.replace(/\s+/g, ' ').trim().match(GMAIL_INTERNAL_HOP)?.[1]
  return address !== undefined && address.includes(':') && isIpAddress(address)
}

/** Gmail's own `Received` for the hop, before its verdict is looked at. */
function gmailHop(headers: Header[]): { index: number; received: ReceivedHeader } | null {
  const index = headers.findIndex((header) => header.key === 'received' && !isInternalHop(header.value))
  if (index === -1) {
    return null
  }
  const received = parseReceived(headers[index].value)
  return received.by === GMAIL_MX && received.ip !== null ? { index, received } : null
}

/**
 * The hop at which Gmail accepted the message: the first `Received` header
 * below Gmail's internal hops, which must be `by mx.google.com` and record the
 * connecting server's IP. Gmail's own `Authentication-Results` is the first one
 * below that hop, before the next `Received`. Anything else, such as another
 * server's hop above Gmail's or a missing verdict, gives no hop.
 */
function findHop(headers: Header[]): ReceivingHop | null {
  const found = gmailHop(headers)
  if (!found) {
    return null
  }
  const { index, received } = found

  let authResults = null
  for (const header of headers.slice(index + 1)) {
    if (header.key === 'received') {
      break
    }
    if (header.key === 'authentication-results') {
      // Gmail writes its verdict directly below the hop, so the first one is
      // Gmail's; any other is the sender's and must not be read in its place.
      const parsed = parseAuthResults(header.value)
      authResults = parsed.authservId === GMAIL_AUTHSERV_ID ? parsed : null
      break
    }
  }
  if (!authResults) {
    return null
  }
  return { receiver: gmail.id, index, received, authResults, envelope: spfEnvelope(authResults) }
}

/**
 * Gmail wrote the hop, whether or not its verdict could be read: tells a
 * missing or unexpected verdict apart from mail Gmail didn't receive.
 */
const recognises = (headers: Header[]): boolean => gmailHop(headers) !== null

export const gmail: Receiver = { id: 'gmail', findHop, recognises }
