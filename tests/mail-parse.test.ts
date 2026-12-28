import { describe, expect, it } from 'vitest'
import {
  aliasAddresses,
  bodyText,
  cleanPreviewText,
  dateOf,
  decodeHeaderBytes,
  parseFull,
  parseHeaders,
  toMailbox,
  toMailboxes,
} from '../functions/_lib/mail/parse'

describe('mail parsing', () => {
  it('parses common headers', async () => {
    const email = await parseHeaders(
      [
        'From: Mario Rossi <mario@example.com>',
        'To: Anna <anna@example.com>, me@example.com',
        'Subject: Ciao',
        'Date: Wed, 01 Jan 2026 10:00:00 +0000',
        'Message-ID: <abc@example.com>',
      ].join('\r\n'),
    )
    expect(email.subject).toBe('Ciao')
    expect(email.messageId).toBe('<abc@example.com>')
    expect(toMailbox(email.from)).toEqual({ name: 'Mario Rossi', email: 'mario@example.com' })
    expect(toMailboxes(email.to)).toEqual([
      { name: 'Anna', email: 'anna@example.com' },
      { name: null, email: 'me@example.com' },
    ])
    expect(dateOf(email)).toBe('2026-01-01T10:00:00.000Z')
  })

  it('strips zero-width and numeric layout entities left by image templates', async () => {
    const email = await parseHeaders(
      [
        'From: mario@example.com',
        'Subject: immagine',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>&zwnj; &#847; &#8199; &#8204; <img src="cid:logo"> &nbsp; Ciao&nbsp;mondo &amp; amici &#x200D;</p>',
      ].join('\r\n'),
    )
    const text = bodyText(email)
    expect(text).not.toMatch(/zwnj/i)
    expect(text).not.toContain('&#')
    expect(text).not.toContain('\u200c')
    expect(text).not.toContain('\u034f')
    expect(text).not.toContain('\u2007')
    expect(text).toContain('Ciao')
    expect(text).toContain('mondo')
    expect(text).toContain('& amici')
  })

  it('keeps literal HTML entities in a text/plain message', async () => {
    const email = await parseHeaders(
      [
        'From: mario@example.com',
        'Subject: testo',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Il codice è &lt;script&gt;alert(1)&lt;/script&gt; e &amp; &#169;',
      ].join('\r\n'),
    )
    const text = bodyText(email)
    // A text/plain part must not be HTML-decoded.
    expect(text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(text).toContain('&amp;')
    expect(text).toContain('&#169;')
  })

  it('cleans a snippet stored before the parser handled the entities', () => {
    const legacy = '&#847;  &#8199; &#847;  &#8199; &zwnj; Anteprima'
    expect(cleanPreviewText(legacy)).toBe('Anteprima')
  })

  it('falls back to a plain text version of HTML', async () => {
    const email = await parseHeaders(
      [
        'From: mario@example.com',
        'Subject: HTML',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>Prima riga</p><p>Seconda riga</p>',
      ].join('\r\n'),
    )
    expect(bodyText(email)).toContain('Prima riga')
    expect(bodyText(email)).toContain('Seconda riga')
    expect(bodyText(email)).not.toContain('<p>')
  })
})

describe('alias addresses', () => {
  it('keeps header order, topmost first, and reads Cloudflare\'s X-Forwarded-For', async () => {
    // Header order of a message forwarded by Cloudflare Email Routing to Gmail,
    // with addresses replaced. The sender added a forged X-Original-To and
    // X-Forwarded-For; Cloudflare kept them, below its own headers.
    const email = await parseHeaders(
      [
        'Delivered-To: me+tag@gmail.example',
        'Received: from i-ba.cloudflare-email.net by mx.google.com with ESMTPS id abc for <me+tag@gmail.example>; Sun, 15 Nov 2026 03:27:08 -0800',
        'X-Forwarded-To: me+tag@gmail.example',
        'X-Forwarded-For: shop@mydomain.example me+tag@gmail.example',
        'Received: from bg-bag.cloudflare-smtp.net by cloudflare-email.net (cloudflare) id ZTn9WuWCLpyF for <shop@mydomain.example>; Sun, 15 Nov 2026 11:27:02 +0000',
        'To: shop@mydomain.example',
        'X-Original-To: forged-a@mydomain.example',
        'X-Forwarded-For: forged-b@mydomain.example',
      ].join('\r\n'),
    )
    expect(aliasAddresses(email)).toEqual([
      'me+tag@gmail.example',
      'shop@mydomain.example',
      'forged-a@mydomain.example',
      'forged-b@mydomain.example',
    ])
  })
})

describe('alias address extraction', () => {
  it('keeps the whole local part instead of cutting it at = or !', async () => {
    const email = await parseHeaders(
      ['X-Forwarded-For: shop=orders@mydomain.example me@gmail.example', 'X-Original-To: a!b@mydomain.example'].join('\r\n'),
    )
    expect(aliasAddresses(email)).toEqual(['shop=orders@mydomain.example', 'me@gmail.example', 'a!b@mydomain.example'])
  })
})

describe('raw header decoding (GBK fallback)', () => {
  const gbkTencent = new Uint8Array([204, 218, 209, 182, 198, 243, 210, 181, 211, 202, 207, 228]) // 腾讯企业邮箱 in GBK
  const ascii = (text: string) => new TextEncoder().encode(text)
  const join = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0))
    let offset = 0
    for (const part of parts) { out.set(part, offset); offset += part.byteLength }
    return out
  }

  it('decodes a raw GBK display name', () => {
    const header = join(ascii('From: '), gbkTencent, ascii(' <admin@exmail.qq.com>\r\n'))
    expect(decodeHeaderBytes(header)).toBe('From: 腾讯企业邮箱 <admin@exmail.qq.com>\r\n')
  })

  it('keeps valid UTF-8 as UTF-8', () => {
    const header = ascii('From: 腾讯企业邮箱 <admin@example.com>\r\nSubject: café\r\n')
    expect(decodeHeaderBytes(header)).toBe('From: 腾讯企业邮箱 <admin@example.com>\r\nSubject: café\r\n')
  })

  it('leaves RFC 2047 encoded-words for the parser', async () => {
    const header = 'From: =?UTF-8?B?6IW+6K6v?= <admin@example.com>\r\n'
    expect(decodeHeaderBytes(ascii(header))).toBe(header)
    const email = await parseHeaders(header.trimEnd())
    expect(toMailbox(email.from).name).toBe('腾讯')
  })

  it('does not reinterpret Latin-1 / windows-1252 single high bytes as GBK', () => {
    const latin1 = new Uint8Array([...ascii('From: caf'), 0xe9, ...ascii(' <a@example.com>\r\n')])
    const decoded = decodeHeaderBytes(latin1)
    expect(decoded).not.toContain('café')
    expect(decoded).toContain('\uFFFD')
    const smartQuotes = new Uint8Array([...ascii('Subject: '), 0x93, ...ascii('hello'), 0x94, ...ascii('\r\n')])
    expect(decodeHeaderBytes(smartQuotes)).toContain('\uFFFD')
  })

  it('decodes line by line when UTF-8 and GBK lines are mixed', () => {
    const header = join(
      ascii('Subject: café\r\nFrom: '), gbkTencent, ascii(' <admin@exmail.qq.com>\r\n'),
    )
    expect(decodeHeaderBytes(header)).toBe(
      'Subject: café\r\nFrom: 腾讯企业邮箱 <admin@exmail.qq.com>\r\n',
    )
  })

  it('preserves the original MIME body bytes when the header is re-encoded', async () => {
    const body = 'Body caf\xe9 in Latin-1, declared as such.'
    const raw = join(
      ascii('From: '), gbkTencent, ascii(' <admin@exmail.qq.com>\r\n'),
      ascii('Subject: test\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\n'),
      new Uint8Array([...body].map((c) => c.charCodeAt(0))),
    )
    const email = await parseFull(raw)
    expect(toMailbox(email.from).name).toBe('腾讯企业邮箱')
    expect(email.text).toContain('Body café in Latin-1')
  })

  it('keeps the original bytes of header lines the GBK check rejects', async () => {
    // A GBK display name next to a raw Latin-1 subject byte: only the GBK
    // line may be re-encoded. Re-encoding the whole header block would turn
    // the Latin-1 byte into a UTF-8 replacement character before the parser
    // sees it; preserved, the parser decodes it as é.
    const raw = join(
      ascii('From: '), gbkTencent, ascii(' <admin@exmail.qq.com>\r\n'),
      ascii('Subject: caf'), new Uint8Array([0xe9]), ascii('\r\n\r\nbody'),
    )
    const email = await parseFull(raw)
    expect(toMailbox(email.from).name).toBe('腾讯企业邮箱')
    expect(email.subject).toBe('café')
  })
})
