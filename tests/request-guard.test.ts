import { describe, expect, it } from 'vitest'
import { originGuard } from '../functions/_lib/request-guard'

function post(path: string, origin?: string): Request {
  const headers = new Headers()
  if (origin) {
    headers.set('Origin', origin)
  }
  return new Request(`https://mail.example${path}`, { method: 'POST', headers })
}

describe('origin guard', () => {
  it('lets a same-origin mutation through', () => {
    expect(originGuard(post('/api/messages/send', 'https://mail.example'))).toBeNull()
  })

  it('rejects a foreign origin', () => {
    const response = originGuard(post('/api/messages/send', 'https://evil.example'))
    expect(response?.status).toBe(403)
  })

  it('rejects an authenticated mutation with no Origin', () => {
    const response = originGuard(post('/api/messages/send'))
    expect(response?.status).toBe(403)
  })

  it('lets a public endpoint through without Origin', () => {
    // Login/2FA carry no session cookie to ride, and the cron caller is not a
    // browser.
    expect(originGuard(post('/api/auth/login'))).toBeNull()
    expect(originGuard(post('/api/auth/2fa'))).toBeNull()
    expect(originGuard(post('/api/cron/notifications'))).toBeNull()
  })

  it('ignores Origin on read-only requests', () => {
    const request = new Request('https://mail.example/api/messages', {
      method: 'GET',
      headers: { Origin: 'https://evil.example' },
    })
    expect(originGuard(request)).toBeNull()
  })
})
