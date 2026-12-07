import { describe, expect, it } from 'vitest'
import { findReceivingHop, forwardingVerdicts } from '../functions/_lib/mail/forwarding'
import { parseHeaders } from '../functions/_lib/mail/parse'

// Infomaniak's view of a message forwarded by Cloudflare Email Routing, from
// real samples (#10), top down, with addresses replaced and signatures left out.
interface Delivery {
  returnPath?: string
  above?: string[]
  delivery?: string
  dkim?: string | null
  hop?: string
  sender?: string[]
  spf?: string | null
  after?: string[]
}

const delivered = ({
  returnPath = 'Return-Path: <SRS0=hQ8s=xj=live.example=friend@mydomain.example>',
  above = [],
  delivery = 'Received: from smtp-4-9000.mail.infomaniak.ch ([10.7.10.1]) by mda-4-0436.mail.infomaniak.ch with LMTP id 8LLdDBMjYWlXMwEAbmDlNQ (envelope-from <SRS0=hQ8s=xj=live.example=friend@mydomain.example>) for <me@inbox.example>; Wed, 02 Dec 2026 18:32:04 +0100',
  dkim = 'Authentication-Results: mx.infomaniak.com; dkim=pass (2048-bit key; unprotected) header.d=mydomain.example header.i=@mydomain.example header.a=rsa-sha256 header.s=cf2024-1 header.b=P2x1thB/; dkim=pass (2048-bit key; secure) header.d=cloudflare-email.net header.i=@cloudflare-email.net header.a=rsa-sha256 header.s=cf2024-1 header.b=XaYHG/sn; dkim=pass (2048-bit key; unprotected) header.d=live.example header.i=@live.example header.a=rsa-sha256 header.s=selector1 header.b=mr+JOHNh; dkim-atps=neutral',
  hop = 'Received: from i-bdj.cloudflare-email.net (i-bdj.cloudflare-email.net [104.30.8.139]) by smtp-4-9000.mail.infomaniak.ch (Postfix) with ESMTPS id 4jgxQT4Y58znvS for <me@inbox.example>; Wed,  2 Dec 2026 18:32:02 +0100 (CET)',
  sender = [],
  spf = 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=mydomain.example',
  after = [],
}: Delivery = {}) =>
  parseHeaders(
    [
      returnPath,
      'Delivered-To: me@inbox.example',
      ...above,
      delivery,
      ...(dkim ? [dkim] : []),
      hop,
      'X-Forwarded-To: me@inbox.example',
      'X-Forwarded-For: shop@mydomain.example me@inbox.example',
      'Received: from PA4PR04CU001.outbound.protection.outlook.com (2a01:111:f403:d20a::3) by cloudflare-email.net (cloudflare) id kA46hZHuo1PI for <shop@mydomain.example>; Wed, 02 Dec 2026 17:31:59 +0000',
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=live.example header.s=selector1; spf=pass smtp.mailfrom=friend@live.example',
      ...sender,
      'From: Friend <friend@live.example>',
      'To: shop@mydomain.example',
      'Subject: test',
      ...(spf ? [spf] : []),
      'X-Spam-Score: 0',
      'X-Rspamd-Action: no action',
      ...after,
      '',
      '',
    ].join('\r\n'),
  )

const record = [{ forwarder: 'cloudflare', scope: null, record: { alias: 'shop@mydomain.example', domain: 'mydomain.example' } }]
const failedCheck = (check: string, receiver: string | null = 'infomaniak') => [
  expect.objectContaining({ record: null, failure: expect.objectContaining({ check, receiver }) }),
]

// A sender's own result, below the hop, contradicting Infomaniak's.
const FORGED = 'Authentication-Results: mx.infomaniak.com; spf=fail smtp.mailfrom=mydomain.example; dkim=fail header.d=mydomain.example header.s=cf2024-1'

// Email Routing's signatures, as Infomaniak reports them above the hop.
const SIGNED = 'Authentication-Results: mx.infomaniak.com; dkim=pass header.d=mydomain.example header.s=cf2024-1; dkim=pass header.d=cloudflare-email.net header.s=cf2024-1'

describe('Infomaniak receiver', () => {
  it('validates a genuine forward', async () => {
    expect(forwardingVerdicts(await delivered())).toEqual(record)
  })

  it('reads the hop, its DKIM result and the envelope from above the hop', async () => {
    const hop = findReceivingHop((await delivered()).headers)
    expect(hop).toMatchObject({ receiver: 'infomaniak', received: { host: 'i-bdj.cloudflare-email.net', ip: '104.30.8.139' }, envelope: { domain: 'mydomain.example' } })
    expect(hop?.authResults?.authservId).toBe('mx.infomaniak.com')
    expect(hop?.authResults?.results.map((result) => result.method)).toEqual(['dkim', 'dkim', 'dkim', 'dkim-atps'])
  })

  it.each([
    ['an SRS address', 'Return-Path: <SRS0=hQ8s=xj=live.example=friend@mydomain.example>'],
    ['a cfbounces address', 'Return-Path: <cfbounces+ndrdrop@mydomain.example>'],
    ['the domain alone', 'Return-Path: <mydomain.example>'],
  ])('takes the envelope from a Return-Path with %s', async (_, returnPath) => {
    expect(forwardingVerdicts(await delivered({ returnPath }))).toEqual(record)
  })

  // The SPF result at the end sits where a sender's own would, so nothing
  // there changes the outcome.
  it.each<[string, Delivery]>([
    ['no SPF result at the end', { spf: null }],
    ['a failing one', { spf: 'Authentication-Results: mx.infomaniak.com; spf=fail smtp.mailfrom=mydomain.example' }],
    ['one for another domain', { spf: 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=otherdomain.example' }],
    ['a forged one below the hop as well', { sender: [FORGED] }],
    ['a forged one in place of it', { spf: null, sender: [FORGED] }],
    ['another result after it', { after: ['Authentication-Results: mx.example; spf=fail smtp.mailfrom=mydomain.example'] }],
  ])('ignores the end of the message, with %s', async (_, options) => {
    expect(forwardingVerdicts(await delivered(options))).toEqual(record)
  })

  describe('gives no verdict, failing closed', () => {
    it.each<[string, Delivery]>([
      ['no DKIM result', { dkim: null }],
      ['an empty Return-Path', { returnPath: 'Return-Path: <>' }],
      ['no Return-Path', { returnPath: 'X-Placeholder: none' }],
      ['a second Return-Path above the delivery', { above: ['Return-Path: <bounce@otherdomain.example>'] }],
    ])('with %s', async (_, options) => {
      expect(forwardingVerdicts(await delivered(options))).toEqual(failedCheck('verdict'))
    })
  })

  it('fails a Return-Path on another domain than the alias', async () => {
    const email = await delivered({ returnPath: 'Return-Path: <bounce@otherdomain.example>' })
    expect(forwardingVerdicts(email)).toEqual(failedCheck('envelope'))
  })

  // A message sent through Email Sending, carrying replayed signatures for the
  // zone and for Email Routing, and a forged Email Routing Received for an
  // alias on the zone as the first one below the hop.
  describe('with a replayed forward sent through Email Sending', () => {
    const replay = (hop: string) =>
      delivered({
        returnPath: 'Return-Path: <bounce@sender.example>',
        delivery: 'Received: from smtp-4-9000.mail.infomaniak.ch ([10.7.10.1]) by mda-4-0436.mail.infomaniak.ch with LMTP id x (envelope-from <bounce@sender.example>) for <me@inbox.example>; date',
        dkim: SIGNED,
        hop,
      })

    it('fails the hop check', async () => {
      const email = await replay('Received: from bg-bag.cloudflare-smtp.net (bg-bag.cloudflare-smtp.net [104.30.16.106]) by smtp-4-9000.mail.infomaniak.ch (Postfix) with ESMTPS id x for <me@inbox.example>; date')
      expect(forwardingVerdicts(email)).toEqual(failedCheck('hop'))
    })

    it('fails the envelope check even if the hop looked like Email Routing', async () => {
      const email = await replay('Received: from i-bdj.cloudflare-email.net (i-bdj.cloudflare-email.net [104.30.8.139]) by smtp-4-9000.mail.infomaniak.ch (Postfix) with ESMTPS id x for <me@inbox.example>; date')
      const [verdict] = forwardingVerdicts(email)
      expect(verdict).toEqual(failedCheck('envelope')[0])
    })
  })

  describe('failure report', () => {
    const ownResults = (report: string) => report.split('\n').filter((line) => line.startsWith('Authentication-Results: mx.infomaniak.com;'))

    it('includes the Return-Path and both of Infomaniak’s results when a check fails', async () => {
      const [verdict] = forwardingVerdicts(await delivered({ returnPath: 'Return-Path: <bounce@otherdomain.example>' }))
      expect(verdict.failure?.check).toBe('envelope')
      const results = ownResults(verdict.failure!.report)
      expect(results).toHaveLength(2)
      expect(results[0]).toContain('dkim=pass')
      expect(results[1]).toContain('spf=pass')
      expect(verdict.failure!.report).toMatch(/^Return-Path: /m)
    })

    it('includes every result at the end when the verdict is refused', async () => {
      const [verdict] = forwardingVerdicts(await delivered({ returnPath: 'Return-Path: <>', after: ['Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=otherdomain.example'] }))
      expect(verdict.failure?.check).toBe('verdict')
      const results = ownResults(verdict.failure!.report)
      expect(results).toHaveLength(3)
      expect(results[2]).toContain('spf=pass')
    })
  })

  it('doesn’t recognise a hop below another server’s', async () => {
    const email = await delivered({ above: ['Received: from mail.attacker.example (mail.attacker.example [198.51.100.7]) by mx.attacker.example with ESMTPS id x; date'] })
    expect(findReceivingHop(email.headers)).toBeNull()
    expect(forwardingVerdicts(email)).toEqual(failedCheck('receiver', null))
  })

  it('doesn’t take a hop that isn’t Infomaniak’s inbound server', async () => {
    const email = await delivered({
      hop: 'Received: from i-bdj.cloudflare-email.net (i-bdj.cloudflare-email.net [104.30.8.139]) by smtp.attacker.example (Postfix) with ESMTPS id x; date',
    })
    expect(findReceivingHop(email.headers)).toBeNull()
  })
})
