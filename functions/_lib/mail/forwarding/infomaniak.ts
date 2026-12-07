import type { Header } from 'postal-mime'
import { mailFromDomain, parseAuthResults, parseReceived, type ReceivedHeader } from './headers'
import type { Receiver, ReceivingHop } from './index'

/**
 * Infomaniak as the receiving provider. Checked against messages Cloudflare
 * Email Routing forwarded to an Infomaniak mailbox (#10).
 *
 * Infomaniak adds its own headers at the top of the message, except its SPF
 * result and spam filter headers, which it adds at the very end, after the
 * sender's. Read from the top, a message delivered by Infomaniak looks like
 * this:
 *
 *   Return-Path: <envelope sender>                                            written at delivery
 *   Delivered-To: …
 *   Received: from smtp-N.mail.infomaniak.ch ([<ip>]) by mda-N.mail.infomaniak.ch with LMTP id … for <…>   delivery to the mailbox
 *   Authentication-Results: mx.infomaniak.com; dkim=…; dkim-atps=neutral      DKIM only
 *   Received: from <helo> (<rdns> [<ip>]) by smtp-N.mail.infomaniak.ch (Postfix) with ESMTPS id … for <…>   the hop
 *   …                                                                          everything here came from the sender
 *   Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=<domain>   SPF only
 *   X-Spam-…, X-Infomaniak-…, X-Rspamd-…                                       spam filter headers
 *
 * Only what Infomaniak writes above the hop is read: its DKIM result, and the
 * envelope sender from the `Return-Path`. The SPF result at the end sits where
 * a sender's forged one would, so it plays no part in the verdict; it only
 * appears in the failure report.
 *
 * The values below are what the checks depend on; update them here if
 * Infomaniak changes its headers.
 */

/** Infomaniak's inbound servers, in the hop's `by` clause. */
const INFOMANIAK_MX = /^smtp-[a-z0-9-]+\.mail\.infomaniak\.ch$/

/** Infomaniak's mailbox servers, in the `by` clause of the delivery above the hop. */
const INFOMANIAK_MDA = /^mda-[a-z0-9-]+\.mail\.infomaniak\.ch$/

/** Authserv-id of Infomaniak's own `Authentication-Results`. */
const INFOMANIAK_AUTHSERV_ID = 'mx.infomaniak.com'

/**
 * Infomaniak's hop, before its verdict is looked at: the first `Received` must
 * be the delivery to the mailbox and the second the hop, which must record the
 * connecting server's IP. Any other trace above the hop belongs to another
 * server and gives no hop.
 */
function infomaniakHop(headers: Header[]): { delivery: number; index: number; received: ReceivedHeader } | null {
  const traces = headers.flatMap((header, index) => (header.key === 'received' ? [index] : []))
  const [delivery, index] = traces
  if (delivery === undefined || index === undefined) {
    return null
  }
  const deliveredBy = parseReceived(headers[delivery].value).by
  const received = parseReceived(headers[index].value)
  if (deliveredBy === null || !INFOMANIAK_MDA.test(deliveredBy) || received.by === null || !INFOMANIAK_MX.test(received.by) || received.ip === null) {
    return null
  }
  return { delivery, index, received }
}

/**
 * Domain of the envelope sender, from the one `Return-Path` above the delivery
 * to the mailbox: Infomaniak writes it at delivery, so a sender's own can only
 * sit below the hop. Null without exactly one, or for an empty one.
 */
function envelopeDomain(headers: Header[], delivery: number): string | null {
  const paths = headers.slice(0, delivery).filter((header) => header.key === 'return-path')
  if (paths.length !== 1) {
    return null
  }
  const address = paths[0].value.trim().replace(/^<(.*)>$/, '$1')
  return address ? mailFromDomain(address) : null
}

/**
 * The hop at which Infomaniak accepted the message, with its verdict: the one
 * `mx.infomaniak.com` result between the delivery and the hop, and the
 * envelope sender's domain from the `Return-Path`. Without exactly one of
 * each, or with an empty `Return-Path`, there's no hop.
 */
function findHop(headers: Header[]): ReceivingHop | null {
  const found = infomaniakHop(headers)
  if (!found) {
    return null
  }
  const { delivery, index, received } = found
  const own = headers
    .slice(delivery + 1, index)
    .filter((header) => header.key === 'authentication-results')
    .map((header) => parseAuthResults(header.value))
    .filter((parsed) => parsed.authservId === INFOMANIAK_AUTHSERV_ID)
  const envelope = envelopeDomain(headers, delivery)
  if (own.length !== 1 || envelope === null) {
    return null
  }
  return { receiver: infomaniak.id, index, received, authResults: own[0], envelope: { domain: envelope } }
}

/**
 * Infomaniak wrote the hop, whether or not its verdict could be read: tells a
 * missing or doubtful verdict apart from mail Infomaniak didn't receive.
 */
const recognises = (headers: Header[]): boolean => infomaniakHop(headers) !== null

/**
 * The headers shown in the report, outside its window: the `Return-Path`
 * above the delivery and every `Authentication-Results` between the delivery
 * and the hop, which the verdict is read from, plus Infomaniak's below the
 * hop and the last one in the message, which it isn't, so its SPF result
 * shows even though it isn't trusted.
 */
function reported(headers: Header[]): number[] {
  const found = infomaniakHop(headers)
  if (!found) {
    return []
  }
  const last = headers.findLastIndex((header) => header.key === 'authentication-results')
  return headers.flatMap((header, index) =>
    (header.key === 'return-path' && index < found.delivery) ||
    (header.key === 'authentication-results' &&
      ((index > found.delivery && index < found.index) ||
        (index > found.index && (index === last || parseAuthResults(header.value).authservId === INFOMANIAK_AUTHSERV_ID))))
      ? [index]
      : [],
  )
}

export const infomaniak: Receiver = { id: 'infomaniak', findHop, recognises, reported }
