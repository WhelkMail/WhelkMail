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

const FORGED = 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=mydomain.example; dkim=pass header.d=mydomain.example header.s=cf2024-1'

describe('Infomaniak receiver', () => {
  it('validates a genuine forward', async () => {
    expect(forwardingVerdicts(await delivered())).toEqual(record)
  })

  it('reads the hop and both of Infomaniak’s results as one verdict', async () => {
    const hop = findReceivingHop((await delivered()).headers)
    expect(hop).toMatchObject({ receiver: 'infomaniak', received: { host: 'i-bdj.cloudflare-email.net', ip: '104.30.8.139' } })
    expect(hop?.authResults?.authservId).toBe('mx.infomaniak.com')
    expect(hop?.authResults?.results.map((result) => result.method)).toEqual(['dkim', 'dkim', 'dkim', 'dkim-atps', 'spf'])
  })

  describe('gives no verdict, failing closed', () => {
    it.each<[string, Delivery]>([
      ['a forged result that arrived next to the real one', { sender: [FORGED] }],
      ['a result after the SPF one', { after: ['Authentication-Results: mx.example; spf=pass smtp.mailfrom=mydomain.example'] }],
      ['no SPF result', { spf: null }],
      ['no DKIM result', { dkim: null }],
      ['a forged result in place of the SPF one', { spf: null, sender: [FORGED] }],
      ['an SPF result for a domain other than the Return-Path’s', { spf: 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=otherdomain.example' }],
      ['an SPF result for an address on another domain', { spf: 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=bounce@otherdomain.example' }],
      ['an empty Return-Path', { returnPath: 'Return-Path: <>' }],
      ['a second Return-Path above the delivery', { above: ['Return-Path: <bounce@otherdomain.example>'] }],
    ])('with %s', async (_, options) => {
      expect(forwardingVerdicts(await delivered(options))).toEqual(failedCheck('verdict'))
    })
  })

  // Infomaniak leaving its SPF result out and a forged one arriving in its
  // place, directly above the spam filter headers, where position alone can't
  // tell them apart.
  describe('with a forged result in place of a missing SPF one', () => {
    it('refuses one for another zone that Cloudflare signed for', async () => {
      const dkim =
        'Authentication-Results: mx.infomaniak.com; dkim=pass header.d=mydomain.example header.s=cf2024-1; dkim=pass header.d=cloudflare-email.net header.s=cf2024-1; dkim=pass header.d=otherdomain.example header.s=cf2024-1'
      const spf = 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=otherdomain.example'
      expect(forwardingVerdicts(await delivered({ dkim, spf }))).toEqual(failedCheck('verdict'))
    })

    it('can only vouch for the envelope Infomaniak recorded', async () => {
      const spf = 'Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=mydomain.example'
      const returnPath = 'Return-Path: <bounce@otherdomain.example>'
      expect(forwardingVerdicts(await delivered({ spf, returnPath }))).toEqual(failedCheck('verdict'))
    })
  })

  describe('failure report', () => {
    const ownResults = (report: string) => report.split('\n').filter((line) => line.startsWith('Authentication-Results: mx.infomaniak.com;'))

    it('includes both of Infomaniak’s results when a check fails', async () => {
      const [verdict] = forwardingVerdicts(await delivered({ spf: 'Authentication-Results: mx.infomaniak.com; spf=fail smtp.mailfrom=mydomain.example' }))
      expect(verdict.failure?.check).toBe('spf')
      const results = ownResults(verdict.failure!.report)
      expect(results).toHaveLength(2)
      expect(results[0]).toContain('dkim=pass')
      expect(results[1]).toContain('spf=fail')
      expect(verdict.failure!.report).toMatch(/^Return-Path: /m)
    })

    it('includes every result at the end when the verdict is refused', async () => {
      const [verdict] = forwardingVerdicts(await delivered({ after: ['Authentication-Results: mx.infomaniak.com; spf=pass smtp.mailfrom=otherdomain.example'] }))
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
