import { describe, expect, it } from 'vitest'
import { findReceivingHop, forwardingVerdicts } from '../functions/_lib/mail/forwarding'
import { parseHeaders } from '../functions/_lib/mail/parse'

// Yahoo's view of a message forwarded by Cloudflare Email Routing, from real
// samples (#10), top down, with addresses replaced and signatures left out.
interface Delivery {
  internal?: string
  verdict?: string | null
  hop?: string
  sender?: string[]
}

const delivered = ({
  internal = 'Received: from 127.0.0.1 by atlas-production.v2-mail-prod1-gq1.omega.yahoo.com pod-id atlas--production-gq1-6dd6664968-sfrzq.gq1.yahoo.com with HTTP; Wed, 2 Dec 2026 17:27:49 +0000',
  verdict = 'Authentication-Results: mta.yahoo.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1 arc_overridden_status=NOT_OVERRIDDEN; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1 arc_overridden_status=NOT_OVERRIDDEN; dkim=pass header.i=@proton.example header.s=protonmail3 arc_overridden_status=NOT_OVERRIDDEN; spf=pass smtp.mailfrom=mydomain.example arc_overridden_status=NOT_OVERRIDDEN; dmarc=pass(p=QUARANTINE) header.from=proton.example arc_overridden_status=NOT_OVERRIDDEN;',
  hop = 'Received: from 104.30.10.199 (EHLO ba-bjj.cloudflare-email.net) by 10.253.62.170 with SMTPs (version=TLS1_3 cipher=TLS_AES_128_GCM_SHA256); Wed, 02 Dec 2026 17:27:49 +0000',
  sender = [],
}: Delivery = {}) =>
  parseHeaders(
    [
      internal,
      'Return-Path: <SRS0=x77_=vj=proton.example=friend@mydomain.example>',
      'X-Originating-Ip: [104.30.10.199]',
      'Received-SPF: pass (domain of mydomain.example designates 104.30.10.199 as permitted sender)',
      ...(verdict ? [verdict] : []),
      'X-Apparently-To: me@inbox.example; Wed, 2 Dec 2026 17:27:49 +0000',
      'X-YMailISG: AAAAexample',
      hop,
      'X-Forwarded-To: me@inbox.example',
      'X-Forwarded-For: shop@mydomain.example me@inbox.example',
      'Received: from mail-10697.proton.example (79.135.106.97) by cloudflare-email.net (cloudflare) id hvutSykKNXV6 for <shop@mydomain.example>; Wed, 02 Dec 2026 17:27:45 +0000',
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=proton.example header.s=protonmail3; spf=pass smtp.mailfrom=friend@proton.example',
      ...sender,
      'From: Friend <friend@proton.example>',
      'To: shop@mydomain.example',
      'Subject: test',
      '',
      '',
    ].join('\r\n'),
  )

const record = [{ forwarder: 'cloudflare', scope: null, record: { alias: 'shop@mydomain.example', domain: 'mydomain.example' } }]
const failedCheck = (check: string, receiver: string | null = 'yahoo') => [
  expect.objectContaining({ record: null, failure: expect.objectContaining({ check, receiver }) }),
]

describe('Yahoo receiver', () => {
  it('validates a genuine forward', async () => {
    expect(forwardingVerdicts(await delivered())).toEqual(record)
  })

  it('reads the IP and HELO name from the hop, with no host name', async () => {
    const hop = findReceivingHop((await delivered()).headers)
    expect(hop).toMatchObject({
      receiver: 'yahoo',
      received: { helo: 'ba-bjj.cloudflare-email.net', host: null, ip: '104.30.10.199', by: '10.253.62.170' },
      authResults: { authservId: 'mta.yahoo.com' },
    })
  })

  it('accepts the internal hop over HTTPS', async () => {
    const email = await delivered({ internal: 'Received: from 10.217.135.44 by atlas309.free.mail.ne1.yahoo.com pod-id NONE with HTTPS; Fri, 4 Dec 2026 16:15:05 +0000' })
    expect(forwardingVerdicts(email)).toEqual(record)
  })

  it('ignores a forged Yahoo result below the hop', async () => {
    const email = await delivered({
      verdict: 'Authentication-Results: mta.yahoo.com; spf=fail smtp.mailfrom=mydomain.example',
      sender: ['Authentication-Results: mta.yahoo.com; spf=pass smtp.mailfrom=mydomain.example; dkim=pass header.i=@mydomain.example header.s=cf2024-1'],
    })
    expect(forwardingVerdicts(email)).toEqual([expect.objectContaining({ record: null, failure: expect.objectContaining({ check: 'spf' }) })])
  })

  it('takes the envelope from its own SPF result for smtp.mailfrom', async () => {
    const hop = findReceivingHop((await delivered()).headers)
    expect(hop?.envelope).toEqual({ domain: 'mydomain.example' })
    const helo = 'Authentication-Results: mta.yahoo.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.helo=ba-bjj.cloudflare-email.net; spf=fail smtp.mailfrom=mydomain.example'
    expect(forwardingVerdicts(await delivered({ verdict: helo }))).toEqual(failedCheck('spf'))
  })

  it('fails an envelope on another domain than the alias', async () => {
    const verdict = 'Authentication-Results: mta.yahoo.com; dkim=pass header.i=@mydomain.example header.s=cf2024-1; dkim=pass header.i=@cloudflare-email.net header.s=cf2024-1; spf=pass smtp.mailfrom=otherdomain.example'
    expect(forwardingVerdicts(await delivered({ verdict }))).toEqual(failedCheck('envelope'))
  })

  it('gives no verdict without Yahoo’s result', async () => {
    expect(forwardingVerdicts(await delivered({ verdict: null }))).toEqual(failedCheck('verdict'))
  })

  it('fails a HELO claiming Email Routing from outside Cloudflare’s range', async () => {
    const email = await delivered({ hop: 'Received: from 198.51.100.7 (EHLO ba-bjj.cloudflare-email.net) by 10.253.62.170 with SMTPs; date' })
    expect(forwardingVerdicts(email)).toEqual(failedCheck('hop'))
  })

  it('fails a hop from Email Sending’s servers', async () => {
    const email = await delivered({ hop: 'Received: from 104.30.16.106 (EHLO bg-bag.cloudflare-smtp.net) by 10.253.62.170 with SMTPs; date' })
    expect(forwardingVerdicts(email)).toEqual(failedCheck('hop'))
  })

  describe('failure report', () => {
    const lines = (report: string) => report.split('\n')

    it('includes Yahoo’s result above the hop when a check fails', async () => {
      const [verdict] = forwardingVerdicts(await delivered({ verdict: 'Authentication-Results: mta.yahoo.com; spf=fail smtp.mailfrom=mydomain.example' }))
      expect(verdict.failure?.check).toBe('spf')
      const report = lines(verdict.failure!.report)
      const own = report.findIndex((line) => line.startsWith('Authentication-Results: mta.yahoo.com;'))
      expect(report[own]).toContain('spf=fail')
      expect(report.some((line) => line.startsWith('Received-SPF: '))).toBe(true)
      // In the message's order: above the hop.
      expect(own).toBeLessThan(report.findIndex((line) => line.startsWith('Received: from 104.30.10.199')))
    })

    it('includes every result above the hop when the verdict is refused', async () => {
      const second = 'Authentication-Results: mta.yahoo.com; spf=pass smtp.mailfrom=otherdomain.example'
      const email = await delivered({ verdict: `Authentication-Results: mta.yahoo.com; spf=pass smtp.mailfrom=mydomain.example\r\n${second}` })
      const [verdict] = forwardingVerdicts(email)
      expect(verdict.failure?.check).toBe('verdict')
      expect(lines(verdict.failure!.report).filter((line) => line.startsWith('Authentication-Results: mta.yahoo.com;'))).toHaveLength(2)
    })
  })

  it.each([
    ['another server’s hop above Yahoo’s', 'Received: from mail.attacker.example (mail.attacker.example [198.51.100.7]) by mx.attacker.example with HTTP; date'],
    ['an internal hop that isn’t Yahoo’s', 'Received: from 127.0.0.1 by mail.yahoo.com.attacker.example with HTTP; date'],
  ])('doesn’t recognise %s', async (_, internal) => {
    const email = await delivered({ internal })
    expect(findReceivingHop(email.headers)).toBeNull()
    expect(forwardingVerdicts(email)).toEqual(failedCheck('receiver', null))
  })
})
