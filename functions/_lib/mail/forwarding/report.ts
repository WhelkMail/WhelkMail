import type { Header } from 'postal-mime'
import { dkimDomain, isIpAddress } from './headers'
import type { ReceivingHop } from './index'

/**
 * The diagnostic report for a failed forwarder check: the headers the checks
 * read, masked so the user can paste it into a public issue.
 *
 * Masked: every address's local part, every domain and host name that isn't a
 * known mail provider's (the user's own domains, and anything the sender
 * chose), subdomain labels included, and IP addresses outside the forwarders'
 * published ranges, and DKIM selectors other than Cloudflare's and generic
 * ones. Signature values are cut. Provider host names, those selectors and
 * authentication results stay, as they're what a report needs.
 */

/** Headers a report includes; everything else is left out. */
const REPORTED = new Set([
  'received',
  'authentication-results',
  'arc-authentication-results',
  'received-spf',
  'dkim-signature',
  'x-forwarded-for',
  'x-forwarded-to',
  'return-path',
])

/** Mail providers' own domains, and their subdomains, which stay readable. */
const PROVIDER_DOMAINS = [
  'cloudflare-email.net',
  'cloudflare-email.org',
  'cloudflare-email.com',
  'cloudflare-smtp.net',
  'cloudflare-smtp.com',
  'cloudflare.net',
  'google.com',
  'gmail.com',
  'googlemail.com',
  '1e100.net',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'proton.me',
  'protonmail.com',
  'protonmail.ch',
  'infomaniak.com',
  'infomaniak.ch',
  'ikmail.com',
]

/**
 * `text` without signature values, which are long and of no use in a report,
 * DKIM's copied headers, or delivery ids, which pin down the exact message and say nothing about the
 * checks.
 */
const cutValues = (text: string): string =>
  text
    // DKIM `z=` copies headers such as From and To, which the report leaves out.
    .replace(/(^|[\s;])(bh|b|z)\s*=[^;]*/g, '$1$2=…')
    .replace(/\bheader\.b\s*=\s*(?:"[^"]*"|[^\s;]+)/gi, 'header.b=…')
    .replace(/\bid\s+[^\s;()]+/g, 'id …')

/**
 * Selectors whose shape alone says nothing about anyone: Cloudflare-style ones
 * (`cf2024-1`, a rotated `cf2025-1`, `cf-bounce`), which Cloudflare also uses
 * when signing as the user's domain and the checks read, and generic ones
 * (`20260707`, `selector1`, `s1024`, `arc-20260327`). Only these exact
 * shapes: a longer number could be anything, such as a phone number.
 */
const GENERIC_SELECTOR = /^(?:cf\d{4}-\d{1,2}|cf-bounce|selector[12]|s\d{3,4}|\d{8}|arc-\d{8})$/i

// A selector, and the domain it signs for: DKIM `d=` or `header.d=`, or the
// domain of `header.i=`, in the same signature or result.
const SELECTOR = /(^|[\s;.])(s|header\.s)\s*=\s*([^\s;]+)/g
const SIGNING_DOMAIN = /(?:^|[\s;.])(?:d|header\.d)\s*=\s*"?([^\s;"]+)|\bheader\.i\s*=\s*"?[^\s;"@]*@([^\s;"]+)/i

/** Local parts that say nothing about the user. */
const PUBLIC_LOCAL_PARTS = new Set(['postmaster', 'mailer-daemon'])

/** How many `Received` headers a report covers when no receiver recognised the hop. */
const UNRECOGNISED_RECEIVED = 3

const isProviderDomain = (domain: string): boolean =>
  PROVIDER_DOMAINS.some((provider) => domain === provider || domain.endsWith(`.${provider}`))

/**
 * The part of a domain its owner registered, roughly: the last two labels, or
 * three under a two-letter country code with a short second level (`co.uk`).
 */
function registeredDomain(domain: string): string {
  const labels = domain.split('.')
  const keep = labels.length > 2 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2
  return labels.slice(-keep).join('.')
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Characters an unquoted local part may hold, internationalised ones included.
const LOCAL_CHAR = "[\\p{L}\\p{N}\\p{M}._%+=!#$&'*/?^`{|}~-]"
// An address: an optional authentication property (`smtp.mailfrom=`,
// `header.i=`), split off before masking, then a quoted local part (escapes
// included) or an unquoted one, starting where the local part does so long
// tokens stay linear; then a domain, internationalised or a literal.
const ADDRESS = new RegExp(
  `(?<!${LOCAL_CHAR})((?:(?:smtp|header|body|policy)\\.[a-z0-9_-]+\\s*=\\s*)?"(?:[^"\\\\]|\\\\.)*"|${LOCAL_CHAR}*)@([\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)+|\\[[^\\]]*\\])`,
  'giu',
)
const PROPERTY_KEY = /^(?:smtp|header|body|policy)\.[a-z0-9_-]+\s*=\s*/i
// Whatever is left before an `@` once addresses are masked: anything other
// than a placeholder is masked too, in case an address took a form not read above.
const LEFT_BEFORE_AT = /(?<![^\s<>"(),;:=@[\]])([^\s<>"(),;:=@[\]]+)@/gu
const MASKED_LOCAL = /^(?:(?:srs[01]=|cfbounces\+)?user\d+|postmaster|mailer-daemon)$/i
// Domains named on their own: DKIM `d=`, and properties of results, quoted or
// not, with or without spaces around `=`.
const DOMAIN_PROPERTY = /\b(?:d|header\.d|header\.from|spfdomain|dkdomain|fromdomain)\s*=\s*"?([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/gi
// Host names anywhere else: `Received` hosts, authserv-ids, details. Not a
// property key (`header.i=`), and the last label must be letters.
const HOST_NAME = /(?<![\w.@-])((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,63})(?![\w-]|\.[\w-]|\s*=)/g
// IPv6 first, with a dotted IPv4 tail tried before a last hex group, so the
// whole address is matched and not only its tail.
const IPV6_BODY = '(?:[0-9a-f]{0,4}:){2,7}(?:\\d{1,3}(?:\\.\\d{1,3}){3}|[0-9a-f]{1,4})?'
const IPV6_LITERAL = new RegExp(`\\bIPv6:(${IPV6_BODY})(?![\\w:.])`, 'gi')
const IPV6 = new RegExp(`(?<![\\w:.])${IPV6_BODY}(?![\\w:.])`, 'gi')
const IPV4 = /(?<![\w.:])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g

class Masker {
  private readonly domains = new Map<string, string>()
  private readonly locals = new Map<string, string>()
  private readonly labels = new Map<string, string>()
  private readonly selectors = new Map<string, string>()
  private readonly keepIp: (ip: string) => boolean
  /** `domain|selector` of each signature the receiving server verified (`dkim=pass`). */
  private readonly verified: Set<string>

  constructor(keepIp: (ip: string) => boolean, verified: Set<string>) {
    this.keepIp = keepIp
    this.verified = verified
  }

  /**
   * Whether a selector stays readable: a generic one, or a known provider's
   * that the receiving server verified. A `d=` or a result elsewhere is only a
   * claim, so a custom selector next to a provider's domain stays masked
   * unless the receiving server's verdict passed that exact signature.
   */
  private isReadableSelector(selector: string, domain: string | null): boolean {
    return (
      GENERIC_SELECTOR.test(selector) ||
      (domain !== null && isProviderDomain(domain) && this.verified.has(`${domain}|${selector.toLowerCase()}`))
    )
  }

  /** Registers the domains in `texts`, so each is masked the same way everywhere. */
  learn(texts: string[]): void {
    for (const text of texts) {
      for (const [, , domain] of text.matchAll(ADDRESS)) {
        if (!domain.startsWith('[')) {
          this.learnDomain(domain)
        }
      }
      for (const [, domain] of text.matchAll(DOMAIN_PROPERTY)) {
        this.learnDomain(domain)
      }
      for (const [, host] of text.matchAll(HOST_NAME)) {
        this.learnDomain(host)
      }
    }
  }

  private learnDomain(value: string): void {
    const domain = value.toLowerCase().replace(/\.$/, '')
    if (isProviderDomain(domain)) {
      return
    }
    const registered = registeredDomain(domain)
    if (!this.domains.has(registered)) {
      this.domains.set(registered, `domain${this.domains.size + 1}.example`)
    }
  }

  mask(text: string): string {
    let masked = this.maskSelectors(text)
    // Longest first, so a domain inside another is handled with it. Every
    // label in front of a masked domain is masked too, each the same way
    // everywhere, so `a.b.mydomain` stays a subdomain of `b.mydomain`.
    for (const [domain, placeholder] of [...this.domains].sort(([a], [b]) => b.length - a.length)) {
      masked = masked.replace(
        new RegExp(`(?<![\\p{L}\\p{N}_.-])((?:[\\p{L}\\p{N}_-]+\\.)*)${escape(domain)}(?![\\p{L}\\p{N}-])`, 'giu'),
        (_match, prefix: string) => `${this.maskLabels(prefix)}${placeholder}`,
      )
    }
    masked = masked.replace(ADDRESS, (_match, local: string, domain: string) => {
      const key = local.match(PROPERTY_KEY)?.[0] ?? ''
      return `${key}${this.maskLocal(local.slice(key.length))}@${domain}`
    })
    return masked
      .replace(IPV6_LITERAL, (literal, ip: string) => (!isIpAddress(ip) || this.keepIp(ip) ? literal : 'IPv6:ipv6'))
      .replace(IPV6, (ip) => (!isIpAddress(ip) || this.keepIp(ip) ? ip : 'ipv6'))
      .replace(IPV4, (ip) => (!isIpAddress(ip) || this.keepIp(ip) ? ip : 'ipv4'))
      .replace(LEFT_BEFORE_AT, (match, local: string) => (MASKED_LOCAL.test(local) ? match : 'user@'))
  }

  /**
   * `text` with selectors masked unless readable. A DKIM-Signature is one
   * signature, so its `d=` counts for the whole header; elsewhere each result
   * (between `;`) has its own.
   */
  private maskSelectors(text: string): string {
    const signature = /^DKIM-Signature:/i.test(text)
    const domainOf = (part: string): string | null => {
      const found = part.match(SIGNING_DOMAIN)
      const domain = found?.[1] ?? found?.[2]
      return domain ? domain.toLowerCase().replace(/\.$/, '') : null
    }
    const mask = (part: string, domain: string | null) =>
      part.replace(SELECTOR, (match, before: string, key: string, selector: string) =>
        this.isReadableSelector(selector, domain) ? match : `${before}${key}=${this.maskSelector(selector)}`,
      )
    if (signature) {
      return mask(text, domainOf(text))
    }
    return text
      .split(';')
      .map((part) => mask(part, domainOf(part)))
      .join(';')
  }

  private maskSelector(selector: string): string {
    const key = selector.toLowerCase()
    if (!this.selectors.has(key)) {
      this.selectors.set(key, `selector-${this.selectors.size + 1}`)
    }
    return this.selectors.get(key)!
  }

  /** `a.b.` as `sub1.sub2.`, each label masked the same way everywhere. */
  private maskLabels(prefix: string): string {
    return prefix
      .split('.')
      .slice(0, -1)
      .map((label) => {
        const key = label.toLowerCase()
        if (!this.labels.has(key)) {
          this.labels.set(key, `sub${this.labels.size + 1}`)
        }
        return `${this.labels.get(key)}.`
      })
      .join('')
  }

  private maskLocal(local: string): string {
    if (local === '' || PUBLIC_LOCAL_PARTS.has(local.toLowerCase())) {
      return local
    }
    const key = local.toLowerCase()
    if (!this.locals.has(key)) {
      this.locals.set(key, `user${this.locals.size + 1}`)
    }
    // Keep the shape of a forwarder's envelope sender, which the checks read.
    const prefix = local.match(/^(?:srs[01]=|cfbounces\+)/i)?.[0] ?? ''
    return `${prefix}${this.locals.get(key)}`
  }
}

/**
 * The headers the checks read: from the receiving server's hop down to the
 * first `Received` below it, or, without a recognised hop, the top of the
 * message down to its third `Received`; plus the `extra` ones a receiver reads
 * outside that window, in the message's order.
 */
function reportedHeaders(headers: Header[], hop: ReceivingHop | null, extra: number[]): Header[] {
  let start = 0
  let end: number
  if (hop) {
    start = hop.index
    end = headers.findIndex((header, index) => index > hop.index && header.key === 'received') + 1
  } else {
    let seen = 0
    end = headers.findIndex((header) => header.key === 'received' && ++seen === UNRECOGNISED_RECEIVED) + 1
  }
  const indices = new Set(extra.filter((index) => index >= 0 && index < headers.length))
  for (let index = start; index < (end === 0 ? headers.length : end); index++) {
    indices.add(index)
  }
  return [...indices]
    .sort((a, b) => a - b)
    .map((index) => headers[index])
    .filter((header) => REPORTED.has(header.key))
}

export interface FailureReport {
  detail: string | null
  report: string
}

/**
 * The masked report for a failed check: the headers the checks read, one per
 * line, and the failed check's masked detail.
 */
export function failureReport({
  headers,
  hop,
  extra = [],
  detail,
  keepIp,
}: {
  headers: Header[]
  hop: ReceivingHop | null
  /** Headers the receiver reads outside the report's window, by index. */
  extra?: number[]
  detail: string | null
  keepIp: (ip: string) => boolean
}): FailureReport {
  const lines = reportedHeaders(headers, hop, extra).map(
    (header) => `${header.originalKey ?? header.key}: ${cutValues(header.value.replace(/\s+/g, ' ').trim())}`,
  )
  // Only the receiving server's own verdict says which signatures are real.
  const verified = new Set(
    (hop?.authResults?.results ?? [])
      .filter((result) => result.method === 'dkim' && result.result === 'pass' && result.props['header.s'])
      .map((result) => `${dkimDomain(result)}|${result.props['header.s'].toLowerCase()}`),
  )
  const masker = new Masker(keepIp, verified)
  masker.learn([...lines, detail ?? ''])
  return {
    detail: detail === null ? null : masker.mask(detail),
    report: lines.map((line) => masker.mask(line)).join('\n'),
  }
}
