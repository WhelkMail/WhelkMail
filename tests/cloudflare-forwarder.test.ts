import { describe, expect, it } from 'vitest'
import { forwardingVerdicts, type Receiver } from '../functions/_lib/mail/forwarding'
import { gmail } from '../functions/_lib/mail/forwarding/gmail'
import { aliasAddresses, parseHeaders, verifiedDomains } from '../functions/_lib/mail/parse'
import { pickDomainAlias, pickReplyAccount } from '../shared/from-address'

// Gmail's view of messages forwarded by Cloudflare Email Routing, from real
// samples, top down, with addresses replaced and signatures left out.
interface Forward {
  hop?: string
  verdict?: string
  routing?: string
  below?: string[]
}

const forward = ({
  hop = 'Received: from i-ba.cloudflare-email.net (i-ba.cloudflare-email.net. [104.30.8.10]) by mx.google.com with ESMTPS id ffacd0b85a97d-4a650d2e97dsi1050818f8f.29.2026.11.17.13.39.36 for <me@gmail.example> (version=TLS1_3 cipher=TLS_AES_128_GCM_SHA256 bits=128/128); Tue, 17 Nov 2026 13:39:38 -0800 (PST)',
  verdict = 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1 header.b=V4b6JBbZ; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1 header.b=bjyJ2Rd8; dkim=pass header.i=@notifications.mydomain.example header.s=cf-bounce header.b=BZ5COTQq; dkim=pass header.i=@cloudflare-smtp.net header.s=cf2024-1 header.b="V/sqBhng"; spf=pass (google.com: domain of cfbounces+ndrdrop@mydomain.example designates 104.30.8.10 as permitted sender) smtp.mailfrom=cfbounces+ndrdrop@mydomain.example; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=notifications.mydomain.example',
  routing = 'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id hvutSykKNXV6 for <proxmox@mydomain.example>; Tue, 17 Nov 2026 21:39:33 +0000',
  below = [],
}: Forward = {}) =>
  parseHeaders(
    [
      'Delivered-To: me@gmail.example',
      'Received: by 2002:a05:7108:63a1:b0:62f:c5fe:dec5 with SMTP id a1csp2206481gdr; Tue, 17 Nov 2026 13:39:38 -0800 (PST)',
      'X-Forwarded-Encrypted: i=3; AAAAexampleexampleexampleexample==@gmail.example',
      'X-Received: by 2002:a05:600c:4e0d:b0:4a2:47:b79c with SMTP id 5b1f17b1804b1-4bb7da48c41mr9431555e9.32.1794951578695; Tue, 17 Nov 2026 13:39:38 -0800 (PST)',
      'Return-Path: <cfbounces+ndrdrop@mydomain.example>',
      hop,
      'Received-SPF: pass (google.com: domain of cfbounces+ndrdrop@mydomain.example designates 104.30.8.10 as permitted sender) client-ip=104.30.8.10;',
      verdict,
      'X-Forwarded-To: me@gmail.example',
      `X-Forwarded-For: ${routing.match(/for <([^>]+)>/)?.[1] ?? 'proxmox@mydomain.example'} me@gmail.example`,
      routing,
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=notifications.mydomain.example header.s=cf-bounce',
      ...below,
      'From: "WhelkMail header test" <header-test@notifications.mydomain.example>',
      'To: proxmox@mydomain.example',
      'Subject: test',
      '',
      '',
    ].join('\r\n'),
  )

// Another zone's Email Routing (otherdomain.example) forwarding a message that
// carries a forged alias for mydomain.example below Cloudflare's block.
const otherZone = () =>
  forward({
    hop: 'Received: from ba-ee.cloudflare-email.net (ba-ee.cloudflare-email.net. [104.30.10.44]) by mx.google.com with ESMTPS id ffacd0b85a97d-4a65821be0csi1006696f8f.205.2026.11.17.13.39.31 for <me@gmail.example>; Tue, 17 Nov 2026 13:39:31 -0800 (PST)',
    verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@otherdomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; dkim=pass header.i=@notifications.mydomain.example header.s=cf-bounce; dkim=pass header.i=@cloudflare-smtp.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@otherdomain.example',
    routing: 'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id mEGiICPPdocG for <test@otherdomain.example>; Tue, 17 Nov 2026 21:39:30 +0000',
    below: ['X-Original-To: proxmox@mydomain.example', 'X-Forwarded-For: proxmox@mydomain.example me@gmail.example'],
  })

const record = (alias: string, domain = 'mydomain.example') => [{ forwarder: 'cloudflare', scope: null, record: { alias, domain } }]
const failed = [expect.objectContaining({ forwarder: 'cloudflare', scope: null, record: null })]
const failedCheck = (check: string) => [expect.objectContaining({ forwarder: 'cloudflare', scope: null, record: null, failure: expect.objectContaining({ check }) })]

describe('Cloudflare Email Routing forwarder', () => {
  it('validates a genuine forward', async () => {
    expect(forwardingVerdicts(await forward())).toEqual(record('proxmox@mydomain.example'))
  })

  it('reads the envelope from the SPF result for smtp.mailfrom, after one for the HELO', async () => {
    const verdict =
      'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=none smtp.helo=i-ba.cloudflare-email.net; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example'
    expect(forwardingVerdicts(await forward({ verdict }))).toEqual(record('proxmox@mydomain.example'))
  })

  // otherdomain.example's Email Routing forwards to an alias on mydomain.example,
  // which forwards on: both zones signed, and the last forward is the one read.
  it('validates the last forward of a chain through two zones', async () => {
    const email = await forward({
      verdict:
        'Authentication-Results: mx.google.com; dkim=pass header.i=@otherdomain.example header.s=cf2024-1; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=SRS0=ab12=xj=otherdomain.example=cfbounces+ndrdrop@mydomain.example',
      below: ['Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id y for <test@otherdomain.example>; date'],
    })
    expect(forwardingVerdicts(email)).toEqual(record('proxmox@mydomain.example'))
  })

  it('reads the zone from an SRS envelope sender', async () => {
    const email = await forward({
      verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; dkim=pass header.i=@onshape.example header.s=onshape7711; spf=pass (google.com: domain of srs0=-nk3=gj=go.onshape.example=bounce@mydomain.example designates 104.30.10.44 as permitted sender) smtp.mailfrom="SRS0=-Nk3=gj=go.onshape.example=bounce@mydomain.example"; dmarc=pass header.from=onshape.example',
      routing: 'Received: from mail02.onshape.example (129.145.76.21) by cloudflare-email.net (cloudflare) id PcIEjBEPtqrM for <onshape@mydomain.example>; Tue, 17 Nov 2026 17:00:20 +0000',
    })
    expect(forwardingVerdicts(email)).toEqual(record('onshape@mydomain.example'))
  })

  it('reads the zone from an smtp.mailfrom without a local part', async () => {
    const email = await forward({
      verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=mydomain.example',
    })
    expect(forwardingVerdicts(email)).toEqual(record('proxmox@mydomain.example'))
  })

  it.each([
    ['cloudflare-email.org', '104.30.4.10'],
    ['cloudflare-email.com', '104.30.12.10'],
  ])('accepts a hop from Email Routing’s %s servers', async (suffix, ip) => {
    const email = await forward({ hop: `Received: from a-b.${suffix} (a-b.${suffix}. [${ip}]) by mx.google.com with ESMTPS id c for <me@gmail.example>; date` })
    expect(forwardingVerdicts(email)).toEqual(record('proxmox@mydomain.example'))
  })

  it.each(['cloudflare-email.org', 'cloudflare-email.com', 'email.cloudflare.net'])('accepts Email Routing’s signature as %s', async (domain) => {
    const email = await forward({
      verdict: `Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@${domain} header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example`,
    })
    expect(forwardingVerdicts(email)).toEqual(record('proxmox@mydomain.example'))
  })

  it('ties a forward through another zone to that zone', async () => {
    expect(forwardingVerdicts(await otherZone())).toEqual(record('test@otherdomain.example', 'otherdomain.example'))
  })

  it("leaves messages with no sign of Cloudflare alone", async () => {
    const email = await parseHeaders(
      [
        'Received: by 2002:a05:6376:e0d0:b0:640:a071:94ef with SMTP id h16csp11640431gdt; Sun, 29 Nov 2026 05:42:09 -0800 (PST)',
        'Received: from mail-sor-f41.google.com (mail-sor-f41.google.com. [209.85.220.41]) by mx.google.com with SMTPS id a for <me@gmail.example>; date',
        'Authentication-Results: mx.google.com; dkim=pass header.i=@gmail.example header.s=20260707; spf=pass smtp.mailfrom=friend@gmail.example',
        'Subject: test',
        '',
        '',
      ].join('\r\n'),
    )
    expect(forwardingVerdicts(email)).toEqual([])
  })

  it('identifies Email Sending mail delivered directly, which then fails validation', async () => {
    const email = await parseHeaders(
      [
        'Received: by 2002:a05:7108:63a1:b0:62f:c5fe:dec5 with SMTP id a1csp1; date',
        'Received: from bg-bag.cloudflare-smtp.net (bg-bag.cloudflare-smtp.net. [104.30.16.106]) by mx.google.com with ESMTPS id b for <me@gmail.example>; date',
        'Authentication-Results: mx.google.com; dkim=pass header.i=@notifications.mydomain.example header.s=cf-bounce; dkim=pass header.i=@cloudflare-smtp.net header.s=cf2024-1; spf=pass smtp.mailfrom=b1a@cf-bounce.notifications.mydomain.example',
        'Subject: test',
        '',
        '',
      ].join('\r\n'),
    )
    expect(forwardingVerdicts(email)).toEqual(failed)
  })

  describe('from a receiver that looks up no reverse DNS', () => {
    // Gmail's layout, from a receiver that records only the HELO name.
    const noLookup: Receiver = {
      id: 'no-lookup',
      findHop: (headers) => {
        const hop = gmail.findHop(headers)
        return hop && { ...hop, reverseDns: false }
      },
    }
    const helo = (name: string, ip: string) => ({ hop: `Received: from ${name} (unknown [${ip}]) by mx.google.com with ESMTPS id c; date` })

    it('takes the HELO name from Cloudflare’s range', async () => {
      expect(forwardingVerdicts(await forward(helo('i-ba.cloudflare-email.net', '104.30.8.10')), [noLookup])).toEqual(record('proxmox@mydomain.example'))
    })

    it.each([
      ['a HELO claiming Email Routing from outside Cloudflare’s range', 'i-ba.cloudflare-email.net', '198.51.100.7'],
      ['a HELO from Email Sending', 'bg-bag.cloudflare-smtp.net', '104.30.16.106'],
    ])('fails closed with %s', async (_name, name, ip) => {
      expect(forwardingVerdicts(await forward(helo(name, ip)), [noLookup])).toEqual(failedCheck('hop'))
    })

    it('still fails a receiver whose lookup found nothing', async () => {
      expect(forwardingVerdicts(await forward(helo('i-ba.cloudflare-email.net', '104.30.8.10')))).toEqual(failedCheck('hop'))
    })
  })

  describe('fails closed', () => {
    it.each<[string, Forward, string]>([
      ['a hop outside Cloudflare’s range', { hop: 'Received: from i-ba.cloudflare-email.net (i-ba.cloudflare-email.net. [198.51.100.7]) by mx.google.com with ESMTPS id c; date' }, 'hop'],
      ['a hop from Email Sending', { hop: 'Received: from i-ba.cloudflare-email.net (bg-bag.cloudflare-smtp.net. [104.30.16.106]) by mx.google.com with ESMTPS id c; date' }, 'hop'],
      ['a hop with no reverse DNS name', { hop: 'Received: from i-ba.cloudflare-email.net (unknown [104.30.8.10]) by mx.google.com with ESMTPS id c; date' }, 'hop'],
      ['an smtp.mailfrom split by whitespace before its @', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=mydomain.example @otherdomain.example' }, 'spf'],
      ['failing SPF', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=softfail smtp.mailfrom=cfbounces+ndrdrop@mydomain.example' }, 'spf'],
      ['no signature as the zone', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example' }, 'zone-signature'],
      ['a failing signature as the zone', { verdict: 'Authentication-Results: mx.google.com; dkim=fail header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example' }, 'zone-signature'],
      ['the zone signed with another selector', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=s1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example' }, 'zone-signature'],
      ['only Email Sending’s signature as Cloudflare', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-smtp.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example' }, 'forwarder-signature'],
      ['a hop from Email Sending’s .com servers', { hop: 'Received: from a-b.cloudflare-smtp.com (a-b.cloudflare-smtp.com. [104.30.16.10]) by mx.google.com with ESMTPS id c; date' }, 'hop'],
      ['no signature as Email Routing', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example' }, 'forwarder-signature'],
      ['an envelope sender on another domain than the alias', { verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@otherdomain.example' }, 'envelope'],
      ['a different hop directly below the receiver’s', { routing: 'Received: from mail.attacker.example (198.51.100.7) by mx.attacker.example with ESMTPS id d for <proxmox@mydomain.example>; date' }, 'routing-received'],
      ['Email Routing’s hop with no for address', { routing: 'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id hvutSykKNXV6; date' }, 'alias'],
    ])('with %s', async (_name, overrides, check) => {
      expect(forwardingVerdicts(await forward(overrides))).toEqual(failedCheck(check))
    })

    it('drops an alias on another domain than the envelope sender', async () => {
      const email = await forward({
        routing: 'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id x for <proxmox@otherdomain.example>; date',
      })
      expect(forwardingVerdicts(email)).toEqual(failedCheck('envelope'))
    })

    // Another zone's forward carrying a replayed signature for mydomain.example,
    // with Email Routing's Received forged for an alias on it: the signatures
    // pass, but the envelope is still the other zone's.
    it('with a replayed signature and a forged Email Routing Received', async () => {
      const email = await forward({
        verdict: 'Authentication-Results: mx.google.com; dkim=pass header.i=@otherdomain.example header.s=cf2024-1; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@otherdomain.example',
        routing: 'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id x for <proxmox@mydomain.example>; date',
      })
      expect(forwardingVerdicts(email)).toEqual(failedCheck('envelope'))
    })

    it.each([
      ['a passing SPF result for the HELO only', 'spf=pass smtp.helo=i-ba.cloudflare-email.net'],
      ['a passing HELO result before a failing one for the envelope', 'spf=pass smtp.helo=i-ba.cloudflare-email.net; spf=fail smtp.mailfrom=cfbounces+ndrdrop@mydomain.example'],
    ])('with %s', async (_, spf) => {
      const verdict = `Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; ${spf}`
      expect(forwardingVerdicts(await forward({ verdict }))).toEqual(failedCheck('spf'))
    })

    it("when a sender forges Email Routing's Received under another provider's hop", async () => {
      const email = await parseHeaders(
        [
          'Received: by 2002:a05:6376:e0d0:b0:640:a071:94ef with SMTP id h16csp1; date',
          'Received: from mail-sor-f41.google.com (mail-sor-f41.google.com. [209.85.220.41]) by mx.google.com with SMTPS id a for <me@gmail.example>; date',
          'Authentication-Results: mx.google.com; dkim=pass header.i=@gmail.example header.s=20260707; spf=pass smtp.mailfrom=attacker@gmail.example',
          'X-Forwarded-For: proxmox@mydomain.example me@gmail.example',
          'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id x for <proxmox@mydomain.example>; date',
          'Subject: test',
          '',
          '',
        ].join('\r\n'),
      )
      expect(forwardingVerdicts(email)).toEqual(failed)
    })

    it('when no receiver recognises the hop', async () => {
      const email = await parseHeaders(
        [
          'Received: from i-ba.cloudflare-email.net (i-ba.cloudflare-email.net. [104.30.8.10]) by mx.other.example with ESMTPS id a; date',
          'Authentication-Results: mx.other.example; dkim=pass header.i=@mydomain.example header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+ndrdrop@mydomain.example',
          'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by cloudflare-email.net (cloudflare) id x for <proxmox@mydomain.example>; date',
          'Subject: test',
          '',
          '',
        ].join('\r\n'),
      )
      expect(forwardingVerdicts(email)).toEqual(failed)
    })
  })
})

describe('reply alias with the Cloudflare forwarder', () => {
  const relay = { id: 'relay', email: 'relay@mydomain.example', anyAddress: true }
  const pick = async (email: Awaited<ReturnType<typeof forward>>) => {
    const base = {
      accounts: [relay],
      receivingEmail: 'me@gmail.example',
      sent: false,
      from: 'header-test@notifications.mydomain.example',
      forwarded: aliasAddresses(email),
      verifiedDomains: verifiedDomains(email),
      recipients: [],
      forwarding: forwardingVerdicts(email),
    }
    return { account: pickReplyAccount(base), alias: pickDomainAlias({ ...base, domain: 'mydomain.example' }) }
  }

  it('replies from the alias of a genuine forward', async () => {
    expect(await pick(await forward())).toEqual({ account: { accountId: 'relay', alias: 'proxmox@mydomain.example' }, alias: 'proxmox@mydomain.example' })
  })

  it('ignores forged headers below a genuine forward', async () => {
    const email = await forward({ below: ['X-Original-To: shop@mydomain.example', 'X-Forwarded-For: shop@mydomain.example me@gmail.example'] })
    expect(await pick(email)).toEqual({ account: { accountId: 'relay', alias: 'proxmox@mydomain.example' }, alias: 'proxmox@mydomain.example' })
  })

  it('picks nothing on mydomain for a forward through another zone', async () => {
    expect(await pick(await otherZone())).toEqual({ account: null, alias: null })
  })
})

describe('failure report', () => {
  const failure = async (overrides: Forward, receivers?: Parameters<typeof forwardingVerdicts>[1]) => {
    const [verdict] = forwardingVerdicts(await forward(overrides), receivers)
    expect(verdict.record).toBeNull()
    return verdict.failure!
  }

  it("masks the user's addresses and domains, and keeps what the checks read", async () => {
    const { check, receiver, report } = await failure({}, [])
    expect(check).toBe('receiver')
    expect(receiver).toBeNull()
    expect(report).not.toMatch(/mydomain|proxmox|ndrdrop|me@/)
    expect(report).toContain('[104.30.8.10]')
    expect(report).toContain('by cloudflare-email.net (cloudflare)')
    expect(report).toContain('header.s=cf2024-1')
    expect(report).toContain('header.i=@cloudflare-email.net')
    // The same address and domain are masked the same way everywhere.
    const alias = report.match(/by cloudflare-email\.net \(cloudflare\) id … for <(user\d+@domain\d+\.example)>/)?.[1]
    expect(alias).toBeDefined()
    expect(report).toMatch(new RegExp(`^X-Forwarded-For: ${alias!.replace(/\./g, '\\.')} user\\d+@domain\\d+\\.example$`, 'm'))
    expect(report).toContain(`smtp.mailfrom=cfbounces+user`)
    expect(report).toContain(`@${alias!.split('@')[1]} designates 104.30.8.10`)
  })

  it('cuts signature values and leaves out headers the checks don’t read', async () => {
    const { report } = await failure({}, [])
    expect(report).toContain('header.b=…')
    expect(report).not.toMatch(/V4b6JBbZ|bjyJ2Rd8/)
    expect(report).not.toMatch(/^(From|To|Subject|Delivered-To):/m)
  })

  it("says the verdict failed, not the receiver, when Gmail's verdict is missing or another server's", async () => {
    const other = await failure({ verdict: 'Authentication-Results: mx.attacker.example; dkim=pass header.i=@mydomain.example header.s=cf2024-1; spf=pass smtp.mailfrom=cfbounces+x@mydomain.example' })
    expect(other).toMatchObject({ check: 'verdict', receiver: 'gmail' })
    const missing = await failure({ verdict: 'X-Note: no verdict' })
    expect(missing).toMatchObject({ check: 'verdict', receiver: 'gmail' })
  })

  it('masks delivery ids', async () => {
    const { receiver, report } = await failure({ hop: 'Received: from x.example (x.example. [198.51.100.7]) by mx.google.com with ESMTPS id ffacd0b85a97d-4a65 for <me@gmail.example>; date' })
    expect(receiver).toBe('gmail')
    expect(report).not.toMatch(/ffacd0b85a97d|hvutSykKNXV6/)
    expect(report).toContain('with ESMTPS id … for <')
  })

  it("masks IP addresses outside Cloudflare's ranges", async () => {
    const { check, detail, report } = await failure({
      hop: 'Received: from i-ba.cloudflare-email.net (mail.attacker.example. [198.51.100.7]) by mx.google.com with ESMTPS id c; date',
    })
    expect(check).toBe('hop')
    expect(detail).toMatch(/^sub\d+\.domain\d+\.example \[ipv4\]$/)
    expect(report).not.toContain('198.51.100.7')
    expect(report).toContain('(104.30.16.106)')
  })

  it('masks the detail like the report', async () => {
    const { check, detail, report } = await failure({
      routing: 'Received: from bg-bag.cloudflare-smtp.net (104.30.16.106) by mx.mydomain.example with ESMTPS id x for <proxmox@mydomain.example>; date',
    })
    expect(check).toBe('routing-received')
    expect(detail).toMatch(/^by sub\d+\.domain\d+\.example$/)
    expect(report).toContain(`${detail!.slice(3)} with ESMTPS`)
  })

  it('keeps the shape of an SRS envelope sender', async () => {
    const { report } = await failure(
      {
        verdict:
          'Authentication-Results: mx.google.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom="SRS0=-Nk3=gj=go.onshape.example=bounce@mydomain.example"; dmarc=pass header.from=onshape.example',
      },
      [],
    )
    expect(report).toMatch(/smtp\.mailfrom="SRS0=user\d+@domain1\.example"/)
    expect(report).not.toContain('onshape')
  })
})
