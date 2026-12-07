import type { Email, Header } from 'postal-mime'
import type { ForwarderVerdict } from '../../../../shared/forwarding'
import { domainOf } from '../../../../shared/from-address'
import { cloudflare } from './cloudflare'
import { gmail } from './gmail'
import { type AuthResults, type ReceivedHeader } from './headers'
import { infomaniak } from './infomaniak'
import { inRange } from './ip'
import { failureReport } from './report'
import { yahoo } from './yahoo'

/**
 * Validating forwarding headers against the forwarder that wrote them.
 *
 * Two kinds of rule work together:
 *
 * - A **receiver** knows how one receiving provider (the server that holds the
 *   mailbox WhelkMail reads) records the hop it accepted the message from: its
 *   own `Received` header and its own `Authentication-Results`. Only headers
 *   the receiving server wrote can be trusted, because everything below them
 *   came from the connecting server.
 * - A **forwarder** knows what one forwarding service (Cloudflare Email
 *   Routing, …) writes when it passes a message on, and checks that evidence
 *   from the receiving server's hop downwards.
 *
 * A forwarder first decides whether a message shows signs of having passed
 * through it (`identify`). Those signs may be forged, so they only ever make
 * the checks stricter. An identified message is then validated (`validate`)
 * from the receiver's hop. When no receiver recognises the hop, the message
 * fails closed: the verdict carries no record, and no forwarding header in its
 * scope is trusted. A failed verdict says which check failed and carries a
 * masked report of the headers, for the notice on the message. Messages no
 * forwarder identifies keep the existing DKIM-based rules (`verifiedDomains()`).
 */

export interface ReceivingHop {
  /** Id of the receiver that recognised the hop. */
  receiver: string
  /** Index in `email.headers` of the receiving server's own `Received` header. */
  index: number
  received: ReceivedHeader
  /** The receiving server's own `Authentication-Results`, if it wrote one. */
  authResults: AuthResults | null
  /**
   * Domain of the envelope sender, as the receiving server attests it: from its
   * own passing SPF result for `smtp.mailfrom` (Gmail, Yahoo), or from the
   * `Return-Path` it writes at delivery (Infomaniak). Null when it attests
   * none, with `detail` saying what it found instead (such as `spf=fail`).
   */
  envelope: { domain: string | null; detail?: string }
  /**
   * False when the receiving server looks up no reverse DNS at all (Yahoo), so
   * `received.host` is always null. A host of null otherwise means the lookup
   * found nothing.
   */
  reverseDns?: boolean
}

export interface Receiver {
  id: string
  /**
   * The hop at which this receiving provider accepted the message, or null when
   * the headers aren't this provider's or can't be read reliably.
   */
  findHop(headers: Header[]): ReceivingHop | null
  /**
   * Whether this provider wrote the receiving hop, even when `findHop` can't
   * use it (such as a missing or unexpected verdict). Only used to say why a
   * check failed, never to trust anything.
   */
  recognises?(headers: Header[]): boolean
  /**
   * Headers this provider reads that lie outside the failure report's window
   * (the hop down to the next `Received`), by index: such as its own results
   * above the hop or at the end of the message. Only used for the report, so
   * a failed check shows what it was given.
   */
  reported?(headers: Header[]): number[]
}

export interface ForwarderContext {
  headers: Header[]
  /** The receiving server's hop, when a receiver recognised it. */
  hop: ReceivingHop | null
}

export interface ForwarderRecord {
  /** The address the forwarder received the message for. */
  alias: string
  /** The domain the forwarding hop is tied to, such as the envelope sender's domain. */
  domain: string
}

/** A failed check: its code (`hop`, `spf`, …) and what it found instead. */
export interface ForwarderFailed {
  failed: string
  detail?: string | null
}

export interface Forwarder {
  id: string
  /** The forwarder's published server ranges, whose addresses a report leaves unmasked. */
  ranges?: string[]
  /**
   * Whether the message shows signs of this forwarder. Returns the domains whose
   * forwarding headers the forwarder's checks then govern (`null` for all of
   * them), or `undefined` when there are no signs.
   */
  identify(context: ForwarderContext): { scope: string[] | null } | undefined
  /**
   * The forwarder's record of the alias, when every check passes from the
   * receiving server's hop, or the first check that failed. Only called with a
   * hop.
   */
  validate(context: ForwarderContext & { hop: ReceivingHop }): ForwarderRecord | ForwarderFailed
}

/** Receiving providers with known hop formats. Added one per provider. */
export const RECEIVERS: Receiver[] = [gmail, yahoo, infomaniak]

/** Forwarders with provider-specific checks. */
export const FORWARDERS: Forwarder[] = [cloudflare]

/** The receiving server's hop, from the first receiver that recognises it. */
export function findReceivingHop(headers: Header[], receivers: Receiver[] = RECEIVERS): ReceivingHop | null {
  for (const receiver of receivers) {
    const hop = receiver.findHop(headers)
    if (hop) {
      return hop
    }
  }
  return null
}

/**
 * One verdict per forwarder that identifies the message. An empty list means
 * no forwarder applies, and the existing rules are used unchanged.
 */
export function forwardingVerdicts(
  email: Pick<Email, 'headers'>,
  receivers: Receiver[] = RECEIVERS,
  forwarders: Forwarder[] = FORWARDERS,
): ForwarderVerdict[] {
  if (forwarders.length === 0) {
    return []
  }
  const headers = email.headers ?? []
  const hop = findReceivingHop(headers, receivers)
  // A receiver that wrote the hop but whose verdict couldn't be used.
  const unusedReceiver = hop ? null : (receivers.find((receiver) => receiver.recognises?.(headers)) ?? null)
  const verdicts: ForwarderVerdict[] = []
  for (const forwarder of forwarders) {
    const identified = forwarder.identify({ headers, hop })
    if (!identified) {
      continue
    }
    const scope = identified.scope?.map((domain) => domain.toLowerCase()) ?? null
    const result: ForwarderRecord | ForwarderFailed = hop
      ? forwarder.validate({ headers, hop })
      : { failed: unusedReceiver ? 'verdict' : 'receiver' }
    if (!('failed' in result) && isTied(result)) {
      verdicts.push({ forwarder: forwarder.id, scope, record: { alias: result.alias.toLowerCase(), domain: result.domain.toLowerCase() } })
      continue
    }
    const failed: ForwarderFailed = 'failed' in result ? result : { failed: 'alias-domain' }
    const reporter = hop ? receivers.find((receiver) => receiver.id === hop.receiver) : unusedReceiver
    const { detail, report } = failureReport({
      headers,
      hop,
      extra: reporter?.reported?.(headers) ?? [],
      detail: failed.detail ?? null,
      keepIp: (ip) => forwarders.some((item) => item.ranges?.some((range) => inRange(ip, range))),
    })
    verdicts.push({
      forwarder: forwarder.id,
      scope,
      record: null,
      failure: { check: failed.failed, detail, receiver: hop?.receiver ?? unusedReceiver?.id ?? null, report },
    })
  }
  return verdicts
}

/**
 * A record only counts when its alias is on the domain the hop is tied to. A
 * forwarder that takes the domain from the alias (Cloudflare) always passes;
 * its own checks tie the domain to the hop.
 */
function isTied(record: ForwarderRecord): boolean {
  const domain = record.domain.trim().toLowerCase()
  return domain !== '' && domainOf(record.alias) === domain
}
