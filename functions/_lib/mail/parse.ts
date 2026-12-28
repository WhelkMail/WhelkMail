import PostalMime, { type Address, type Email } from 'postal-mime'
import type { AttachmentMeta, Mailbox } from '../../../shared/types'
import { toBase64 } from '../crypto'

/**
 * Decode raw header bytes. Some senders (Tencent Exmail system mail) put raw
 * GBK bytes in display names instead of RFC 2047 encoded-words; decoding
 * those as UTF-8 produces replacement characters.
 *
 * The fallback is deliberately conservative and applied per header line, so
 * a valid UTF-8 line is never reinterpreted because another line is GBK:
 * a line is decoded as GBK only when it is not valid UTF-8, every non-ASCII
 * byte forms a structurally valid GBK pair, decoding yields no replacement
 * characters, and every decoded non-ASCII character is a CJK ideograph or
 * fullwidth punctuation. Anything else (Latin-1 / windows-1252 single high
 * bytes, stray continuation bytes, ...) keeps the previous lossy UTF-8
 * decoding instead of being guessed at. RFC 2047 encoded-words are pure
 * ASCII and pass through untouched for the parser to decode.
 */
export function decodeHeaderBytes(bytes: Uint8Array): string {
  return splitHeaderLines(bytes).map(decodeHeaderLine).join('')
}

function splitHeaderLines(bytes: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = []
  let start = 0
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 10) {
      lines.push(bytes.subarray(start, i + 1))
      start = i + 1
    }
  }
  if (start < bytes.byteLength) lines.push(bytes.subarray(start))
  return lines
}

function decodeHeaderLine(line: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(line)
  } catch {
    // fall through to the conservative GBK check
  }
  return decodeGbkLine(line) ?? new TextDecoder('utf-8').decode(line)
}

/** The GBK decoding of a line, or null when the conservative check rejects it. */
function decodeGbkLine(line: Uint8Array): string | null {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(line)
    return null // valid UTF-8 is never reinterpreted as GBK
  } catch {
    // not valid UTF-8; fall through to the conservative GBK check
  }
  if (!looksLikeGbk(line)) return null
  const decoded = new TextDecoder('gbk').decode(line)
  return !decoded.includes('\uFFFD') && [...decoded].every(isAsciiOrCjk) ? decoded : null
}

/**
 * The header block with only the lines accepted as GBK re-encoded as UTF-8;
 * every other line keeps its original bytes, so a line the GBK check rejects
 * (Latin-1 / windows-1252 high bytes, ...) reaches the parser exactly as it
 * arrived instead of being lossily re-encoded. Null when no line is GBK.
 */
function rewriteGbkHeaderLines(head: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = []
  let rewrote = false
  for (const line of splitHeaderLines(head)) {
    const gbk = decodeGbkLine(line)
    if (gbk === null) {
      parts.push(line)
    } else {
      parts.push(new TextEncoder().encode(gbk))
      rewrote = true
    }
  }
  if (!rewrote) return null
  const out = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** Every non-ASCII byte must be part of a valid GBK double-byte pair. */
function looksLikeGbk(bytes: Uint8Array): boolean {
  let pairs = 0
  for (let i = 0; i < bytes.byteLength; i++) {
    const byte = bytes[i]
    if (byte < 0x80) continue
    const trail = bytes[i + 1]
    if (byte < 0x81 || byte > 0xfe || trail === undefined || trail < 0x40 || trail > 0xfe || trail === 0x7f) {
      return false
    }
    pairs++
    i++
  }
  return pairs > 0
}

function isAsciiOrCjk(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (
    code < 0x80 ||
    (code >= 0x3000 && code <= 0x303f) || // CJK punctuation
    (code >= 0x3400 && code <= 0x4dbf) || // CJK ext. A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK unified
    (code >= 0xff00 && code <= 0xffef) // fullwidth forms
  )
}

export async function parseHeaders(header: string): Promise<Email> {
  return PostalMime.parse(`${header}\r\n\r\n`)
}

export async function parseFull(bytes: Uint8Array): Promise<Email> {
  // Re-encode only the header lines the conservative decoder accepts as GBK
  // (raw GBK display names), so the parser does not mangle them; lines it
  // rejects and the body keep their original bytes and declared charset
  // handling, byte for byte.
  const split = indexOfHeaderEnd(bytes)
  if (split > 0) {
    const head = rewriteGbkHeaderLines(bytes.subarray(0, split))
    if (head !== null) {
      const merged = new Uint8Array(head.byteLength + (bytes.byteLength - split))
      merged.set(head, 0)
      merged.set(bytes.subarray(split), head.byteLength)
      return PostalMime.parse(merged.buffer as ArrayBuffer)
    }
  }
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  return PostalMime.parse(buffer)
}

function indexOfHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.byteLength; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i
    }
  }
  for (let i = 0; i + 1 < bytes.byteLength; i++) {
    if (bytes[i] === 10 && bytes[i + 1] === 10) {
      return i
    }
  }
  return -1
}

export function toMailbox(address: Address | undefined): Mailbox {
  return {
    name: address?.name?.trim() ? address.name.trim() : null,
    email: address?.address ?? '',
  }
}

export function toMailboxes(addresses: Address[] | undefined): Mailbox[] {
  return (addresses ?? []).map(toMailbox)
}

export function dateOf(email: Email, fallback = new Date()): string {
  if (!email.date) {
    return fallback.toISOString()
  }
  const parsed = new Date(email.date)
  return Number.isNaN(parsed.getTime()) ? fallback.toISOString() : parsed.toISOString()
}

export function bodyText(email: Email): string {
  if (email.text && email.text.trim()) {
    // A real text/plain part: entities are literal text, so only invisible
    // layout characters are removed, never HTML-decoded.
    return stripInvisible(email.text)
  }
  if (email.html) {
    return stripHtml(email.html)
  }
  return ''
}

/**
 * Zero-width / invisible characters used for HTML layout. Templates that lay
 * out images often pad with `&zwnj;` (U+200C) and friends; left in the text they
 * leak into the list snippet as literal `&zwnj;` (rendered `&amp;zwnj;`).
 */
const INVISIBLE_CODEPOINTS = new Set([
  0x00ad, 0x034f, 0x061c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0x2061,
  0x2062, 0x2063, 0x2064, 0xfeff,
  // Bidi embedding/isolate controls: invisible, only used to order the layout.
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
])

/** Space-like code points (figures space, en/em spaces, …) that normalize to ' '. */
function isSpaceCodePoint(code: number): boolean {
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  )
}

/** A small set of the named entities that show up in email HTML. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hairsp: ' ',
  zwnj: '',
  zwj: '',
  lrm: '',
  rlm: '',
  shy: '',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  deg: '°',
  middot: '·',
  bull: '•',
  times: '×',
  divide: '÷',
  plusmn: '±',
}

function fromCodePoint(code: number): string | null {
  if (INVISIBLE_CODEPOINTS.has(code)) {
    return ''
  }
  if (isSpaceCodePoint(code)) {
    return ' '
  }
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
    return null
  }
  if (code >= 0xd800 && code <= 0xdfff) {
    return null
  }
  return String.fromCodePoint(code)
}

/** Decode named and numeric HTML entities in one pass. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      return fromCodePoint(code) ?? match
    }
    const value = NAMED_ENTITIES[body.toLowerCase()]
    return value === undefined ? match : value
  })
}

/**
 * Drop invisible characters and any zero-width/space entity tokens that remain
 * (for example after a template double-encoded `&amp;zwnj;`).
 */
export function stripInvisible(text: string): string {
  return (
    text
      // Numeric entities that are invisible or a space are neutralised; any
      // other numeric entity (e.g. `&#169;`) is left literal.
      .replace(/&(#x[0-9a-f]+|#\d+);/gi, (match, body: string) => {
        const hex = body[1] === 'x' || body[1] === 'X'
        const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
        if (INVISIBLE_CODEPOINTS.has(code)) {
          return ''
        }
        return isSpaceCodePoint(code) ? ' ' : match
      })
      .replace(/&(?:zwnj|zwj|lrm|rlm|shy|ZeroWidthSpace);/gi, '')
      .replace(/&(?:nbsp|ensp|emsp|thinsp|hairsp);/gi, ' ')
      .replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
      .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
  )
}

/**
 * One-line preview text for the list. Drops the invisible layout characters and
 * the invisible/space entities, which also remediates snippets stored before
 * the parser handled them (for example `&#847; &#8199;` from image templates)
 * without decoding entities that are real text, like `&lt;` or `&amp;`.
 */
export function cleanPreviewText(text: string): string {
  return stripInvisible(text)
    .replace(/\s+/g, ' ')
    .trim()
}

function toBytes(content: string | ArrayBuffer | Uint8Array): Uint8Array {
  if (typeof content === 'string') {
    return new TextEncoder().encode(content)
  }
  if (content instanceof Uint8Array) {
    return content
  }
  return new Uint8Array(content)
}

export function contentSize(content: string | ArrayBuffer | Uint8Array): number {
  return toBytes(content).byteLength
}

export function contentToBase64(content: string | ArrayBuffer | Uint8Array): string {
  return toBase64(toBytes(content))
}

export function attachmentMeta(email: Email): AttachmentMeta[] {
  return (email.attachments ?? []).map((attachment, index) => ({
    index,
    filename: attachment.filename || `allegato-${index + 1}`,
    contentType: attachment.mimeType || 'application/octet-stream',
    size: contentSize(attachment.content),
    contentId: attachment.contentId?.replace(/^<|>$/g, '') ?? null,
  }))
}

export function stripHtml(html: string): string {
  const withoutTags = html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return stripInvisible(decodeHtmlEntities(withoutTags))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Addresses that reveal which of *your* addresses received the message.
 *
 * A domain that only forwards (`EMAIL@DOMAIN.IT` → `EMAIL@PROVIDER.IT`) leaves
 * traces in the headers: the original `To` often survives, and forwarders add
 * `Delivered-To`, `X-Original-To`, `Envelope-To` or a `Received ... for <addr>`.
 * The reply composer uses these to answer from the address the message was
 * actually sent to, like Gmail does with its aliases.
 *
 * The result keeps header order, topmost first. Each server prepends its own
 * headers, so the forwarder's record comes before anything the original sender
 * wrote further down: `pickDomainAlias()` relies on that.
 */
export const ALIAS_HEADERS = new Set([
  'delivered-to',
  'x-delivered-to',
  'x-original-to',
  'envelope-to',
  'x-envelope-to',
  'x-forwarded-to',
  // Cloudflare Email Routing: "X-Forwarded-For: <alias> <destination>".
  'x-forwarded-for',
  'resent-to',
  'apparently-to',
])

// The whole local part, with every character RFC 5322 allows unquoted: a
// narrower set would cut shop=orders@DOMAIN.IT down to orders@DOMAIN.IT, a
// different address.
const ADDRESS_PATTERN = /[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

export function aliasAddresses(email: Email): string[] {
  const found = new Set<string>()
  const add = (value: string | null | undefined): void => {
    if (!value) {
      return
    }
    for (const match of value.match(ADDRESS_PATTERN) ?? []) {
      found.add(match.toLowerCase())
    }
  }

  for (const header of email.headers ?? []) {
    const key = header.key.toLowerCase()
    if (ALIAS_HEADERS.has(key)) {
      add(header.value)
      continue
    }
    if (key === 'received') {
      const forMatch = header.value.match(/for\s+<?([^\s<>;]+@[^\s<>;]+)>?/i)
      if (forMatch) {
        add(forMatch[1])
      }
    }
  }
  // Normally already found among the headers above; kept for a parse without them.
  add(email.deliveredTo)
  return [...found]
}

/**
 * Domains with a passing DKIM signature, as reported by the server that
 * delivered the message into this mailbox.
 *
 * Only the topmost Authentication-Results counts: the receiving server adds
 * it, while any further down could have been written by the sender. A
 * forwarder that signs with the forwarding domain (Cloudflare Email Routing
 * does) shows up here, which is what lets `pickDomainAlias()` trust the
 * forwarding headers for that domain. Mail delivered straight to the mailbox
 * can't carry a passing signature for a domain the sender doesn't control.
 */
export function verifiedDomains(email: Email): string[] {
  const results = (email.headers ?? []).find((header) => header.key.toLowerCase() === 'authentication-results')
  if (!results) {
    return []
  }
  const found = new Set<string>()
  for (const part of results.value.split(';')) {
    if (!/\bdkim\s*=\s*pass\b/i.test(part)) {
      continue
    }
    const signer =
      part.match(/\bheader\.d\s*=\s*"?([A-Za-z0-9.-]+)/i)?.[1] ??
      part.match(/\bheader\.i\s*=\s*"?[^\s;"@]*@([A-Za-z0-9.-]+)/i)?.[1]
    if (signer) {
      found.add(signer.toLowerCase().replace(/\.$/, ''))
    }
  }
  return [...found]
}
