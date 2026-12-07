import type { Header } from 'postal-mime'
import { isIpAddress, parseAuthResults, parseReceived, type ReceivedHeader, spfEnvelope } from './headers'
import type { Receiver, ReceivingHop } from './index'

/**
 * Yahoo Mail as the receiving provider. Checked against messages Cloudflare
 * Email Routing forwarded to a Yahoo mailbox (#10).
 *
 * Yahoo adds its own headers at the top of the message. Its hop records the
 * connecting server's IP and HELO name, but no reverse DNS, and names Yahoo's
 * server only by a private IP, so Yahoo is recognised by its internal hop
 * above. Read from the top, a message delivered by Yahoo looks like this:
 *
 *   Received: from <ip> by <server>.yahoo.com pod-id … with HTTP;           Yahoo's internal hop (or HTTPS)
 *   Return-Path: …
 *   X-Originating-Ip: [<ip>]
 *   Received-SPF: …
 *   Authentication-Results: mta.yahoo.com; …                                Yahoo's own verdict
 *   X-Apparently-To: …
 *   X-YMailISG: …
 *   Received: from <ip> (EHLO <helo>) by <private ip> with SMTPs (…); …    the hop
 *   …                                                                       everything below came from the sender
 *
 * The values below are what the checks depend on; update them here if Yahoo
 * changes its headers.
 */

/** Domain of the server in Yahoo's internal hop. */
const YAHOO_DOMAIN = '.yahoo.com'

/** Yahoo's internal hop ends with `with HTTP` or `with HTTPS` before the date. */
const YAHOO_INTERNAL = /\swith\s+HTTPS?\s*;/i

/** Yahoo's hop: the connecting IP, its HELO name, and Yahoo's server, by IP. */
const YAHOO_HOP = /^from\s+(\S+)\s+\(EHLO\s+([^\s()]+)\)\s+by\s+(\S+)\s+with\s+E?SMTPS?\b/i

/** Authserv-id of Yahoo's own `Authentication-Results`. */
const YAHOO_AUTHSERV_ID = 'mta.yahoo.com'

/** Yahoo's hop, read with the one format Yahoo writes, or null. */
function parseHop(value: string): ReceivedHeader | null {
  const match = value.replace(/\s+/g, ' ').trim().match(YAHOO_HOP)
  if (!match || !isIpAddress(match[1]) || !isIpAddress(match[3])) {
    return null
  }
  // Yahoo looks up no host name: the HELO name is the sender's own claim.
  return { helo: match[2].toLowerCase(), host: null, ip: match[1].toLowerCase(), by: match[3].toLowerCase(), for: null }
}

/**
 * Yahoo's hop, before its verdict is looked at: the first `Received` must be
 * Yahoo's internal hop and the second the hop. Anything else gives no hop.
 */
function yahooHop(headers: Header[]): { internal: number; index: number; received: ReceivedHeader } | null {
  const traces = headers.flatMap((header, index) => (header.key === 'received' ? [index] : []))
  const [internal, index] = traces
  if (internal === undefined || index === undefined) {
    return null
  }
  const internalBy = parseReceived(headers[internal].value).by
  if (internalBy === null || !internalBy.endsWith(YAHOO_DOMAIN) || !YAHOO_INTERNAL.test(headers[internal].value)) {
    return null
  }
  const received = parseHop(headers[index].value)
  return received ? { internal, index, received } : null
}

/**
 * The hop at which Yahoo accepted the message, with Yahoo's verdict: the one
 * `mta.yahoo.com` result between its internal hop and the hop. Without exactly
 * one, there's no hop.
 */
function findHop(headers: Header[]): ReceivingHop | null {
  const found = yahooHop(headers)
  if (!found) {
    return null
  }
  const { internal, index, received } = found
  const own = headers
    .slice(internal + 1, index)
    .filter((header) => header.key === 'authentication-results')
    .map((header) => parseAuthResults(header.value))
    .filter((parsed) => parsed.authservId === YAHOO_AUTHSERV_ID)
  if (own.length !== 1) {
    return null
  }
  return { receiver: yahoo.id, index, received, authResults: own[0], envelope: spfEnvelope(own[0]), reverseDns: false }
}

/**
 * Yahoo wrote the hop, whether or not its verdict could be read: tells a
 * missing verdict apart from mail Yahoo didn't receive.
 */
const recognises = (headers: Header[]): boolean => yahooHop(headers) !== null

/**
 * The headers the verdict is read from, outside the report's window: Yahoo's
 * internal hop and everything between it and the hop, such as its own result,
 * so a missing or extra one shows in the report.
 */
function reported(headers: Header[]): number[] {
  const found = yahooHop(headers)
  if (!found) {
    return []
  }
  return headers.flatMap((_, index) => (index >= found.internal && index < found.index ? [index] : []))
}

export const yahoo: Receiver = { id: 'yahoo', findHop, recognises, reported }
