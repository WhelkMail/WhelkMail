import { type AuthResult, dkimDomain, mailFromDomain, parseReceived } from './headers'
import type { Forwarder, ForwarderContext, ForwarderFailed, ForwarderRecord, ReceivingHop } from './index'
import { inRange } from './ip'

/**
 * Cloudflare Email Routing as a forwarder.
 *
 * Read from the receiving server's hop, a forwarded message looks like this:
 *
 *   Received: from x.cloudflare-email.net (x.cloudflare-email.net. [104.30.x.x]) by <receiver>   the hop
 *   Authentication-Results: <receiver>; dkim=pass header.i=@<zone> header.s=cf2024-1;
 *     dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=…@<zone>
 *   DKIM-Signature: d=<zone>; s=cf2024-1; …       Cloudflare's block: neither signature covers
 *   DKIM-Signature: d=cloudflare-email.net; …      X-Forwarded-For or Received
 *   X-Forwarded-To: <destination>
 *   X-Forwarded-For: <alias> <destination>
 *   Received: from <sender> (<ip>) by cloudflare-email.net (cloudflare) id … for <alias>
 *   …                                              the sender's headers, where forgeries go
 *
 * The envelope sender is on the zone: `cfbounces+…@<zone>`, or an SRS address
 * (`SRS0=…@<zone>`) for mail from elsewhere. Cloudflare Email Sending uses the
 * same IP range, so the range alone doesn't show a forward. Its mail has been
 * seen from `*.cloudflare-smtp.net`, a name the postmaster page doesn't list,
 * so what really separates the two is Email Routing's signature and its
 * `Received` below the hop.
 *
 * The values below are what the checks depend on; update them here if
 * Cloudflare changes its servers, addresses or signing key.
 */

/** Cloudflare's email servers, from `_spf.mx.cloudflare.net`. */
const CLOUDFLARE_RANGES = ['104.30.0.0/19', '2405:8100:c000::/38']

/**
 * Email Routing's outbound host names: the reverse DNS of its servers is a
 * name under one of these. Each has its own part of the range (`.net` in
 * `104.30.0.0/22` and `104.30.8.0/22`, `.org` in `104.30.4.0/22`, `.com` in
 * `104.30.12.0/22`); only `.net` has been seen in forwarded mail so far.
 */
const ROUTING_HOSTS = ['cloudflare-email.net', 'cloudflare-email.org', 'cloudflare-email.com']

/** The `by` name in Email Routing's own `Received`, written when it accepts the message. */
const ROUTING_BY = 'cloudflare-email.net'

/** Selector Cloudflare signs with, as the zone and as itself. */
const SELECTOR = 'cf2024-1'

/**
 * Domains Email Routing signs as itself. Forwarded mail has been seen signed
 * as `cloudflare-email.net`, while Cloudflare's postmaster page names
 * `email.cloudflare.net`; all four publish the same `cf2024-1` key.
 */
const ROUTING_DKIM_DOMAINS = ['cloudflare-email.net', 'cloudflare-email.org', 'cloudflare-email.com', 'email.cloudflare.net']

/** Cloudflare's own signing domains, for Email Routing and Email Sending. */
const CLOUDFLARE_DKIM_DOMAINS = [...ROUTING_DKIM_DOMAINS, 'cloudflare-smtp.net', 'cloudflare-smtp.com']

const inCloudflareRange = (ip: string | null): boolean => ip !== null && CLOUDFLARE_RANGES.some((range) => inRange(ip, range))

const isRoutingHost = (host: string | null): boolean => host !== null && ROUTING_HOSTS.some((suffix) => host.endsWith(`.${suffix}`))

const cloudflareSigned = (result: AuthResult): boolean =>
  result.method === 'dkim' && result.result === 'pass' && result.props['header.s']?.toLowerCase() === SELECTOR

/**
 * Signs of Email Routing, any of which marks the message as Cloudflare's: the
 * receiving server's hop is from Cloudflare, Email Routing's own `Received`
 * appears anywhere, or the receiving server saw a passing Cloudflare signature
 * for a domain other than Cloudflare's own. Every domain is then governed.
 */
function identify({ headers, hop }: ForwarderContext): { scope: string[] | null } | undefined {
  const fromCloudflare = hop !== null && (inCloudflareRange(hop.received.ip) || isRoutingHost(hop.received.host))
  const routingHop = headers.some((header) => header.key === 'received' && parseReceived(header.value).by === ROUTING_BY)
  const zoneSigned =
    hop?.authResults?.results.some((result) => {
      const domain = dkimDomain(result)
      return cloudflareSigned(result) && domain !== null && !CLOUDFLARE_DKIM_DOMAINS.includes(domain)
    }) ?? false
  return fromCloudflare || routingHop || zoneSigned ? { scope: null } : undefined
}

/**
 * The name the hop's server goes by: its reverse DNS, as the receiving server
 * looked it up. A receiver that looks up none (Yahoo) records only the HELO
 * name, which then stands in, but only from Cloudflare's range: a server
 * there is Cloudflare's, and Cloudflare chooses the name it gives itself. A
 * lookup that found nothing gives no name.
 *
 * Source: Cloudflare's postmaster page lists `cloudflare-email.net`, `.org`
 * and `.com` as the HELO/EHLO names of its email servers, each with a
 * matching PTR record, and `104.30.0.0/19` and `2405:8100:c000::/38` as their
 * outbound range
 * (https://developers.cloudflare.com/email-routing/postmaster/#outbound-hostnames).
 * The IPv4 range is a dedicated ARIN allocation, `CLOUDFLAREEMAIL`.
 */
function hopName(hop: ReceivingHop): string | null {
  const { host, helo, ip } = hop.received
  return host ?? (hop.reverseDns === false && inCloudflareRange(ip) ? helo : null)
}

/**
 * Email Routing's record of the alias. Every check reads only what the
 * receiving server wrote, or the header directly below its hop:
 *
 * - the hop is from Cloudflare's range and its reverse DNS is Email Routing's
 *   (see `hopName`);
 * - the first `Received` below the hop is Email Routing's, and its `for`
 *   address is the alias, whose domain is the zone;
 * - the envelope sender, as the receiving server attests it, is on the zone;
 * - Cloudflare's signatures as the zone and as Email Routing passed.
 *
 * Signatures can be replayed into another message, so they alone don't tie
 * the alias to the hop. The envelope sender can't: it's what the server that
 * connected used, and Email Routing puts it on the zone it routed for
 * (`cfbounces+…@<zone>` or `SRS0=…@<zone>`). The hop name check comes on top,
 * keeping out Email Sending, whose envelope is on its sender's domain.
 *
 * Otherwise returns the first check that failed (`hop`, `verdict`,
 * `routing-received`, `alias`, `spf`, `envelope`, `zone-signature`,
 * `forwarder-signature`).
 */
function validate({ headers, hop }: ForwarderContext & { hop: ReceivingHop }): ForwarderRecord | ForwarderFailed {
  const { ip } = hop.received
  const name = hopName(hop)
  if (!inCloudflareRange(ip) || !isRoutingHost(name)) {
    return { failed: 'hop', detail: `${name ?? 'unknown'} [${ip ?? 'unknown'}]` }
  }
  const authResults = hop.authResults
  if (!authResults) {
    return { failed: 'verdict' }
  }
  const below = headers.slice(hop.index + 1).find((header) => header.key === 'received')
  const routing = below ? parseReceived(below.value) : null
  if (routing?.by !== ROUTING_BY) {
    return { failed: 'routing-received', detail: routing ? `by ${routing.by ?? 'unknown'}` : 'none below the hop' }
  }
  const zone = routing.for?.includes('@') ? mailFromDomain(routing.for) : null
  if (!routing.for || !zone) {
    return { failed: 'alias' }
  }
  if (hop.envelope.domain === null) {
    return { failed: 'spf', detail: hop.envelope.detail ?? null }
  }
  if (hop.envelope.domain !== zone) {
    return { failed: 'envelope', detail: `envelope on ${hop.envelope.domain}, alias on ${zone}` }
  }
  const signedAs = (domains: string[]) =>
    authResults.results.some((result) => {
      const domain = dkimDomain(result)
      return cloudflareSigned(result) && domain !== null && domains.includes(domain)
    })
  if (!signedAs([zone])) {
    return { failed: 'zone-signature' }
  }
  if (!signedAs(ROUTING_DKIM_DOMAINS)) {
    return { failed: 'forwarder-signature' }
  }
  return { alias: routing.for, domain: zone }
}

export const cloudflare: Forwarder = { id: 'cloudflare', ranges: CLOUDFLARE_RANGES, identify, validate }
