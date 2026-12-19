import { describe, expect, it } from 'vitest'
import { parseRouteLocation, routeUrl } from '../src/lib/app-route'

describe('app route parsing', () => {
  it('recognises the archive section', () => {
    expect(parseRouteLocation('/archive', '?account=acc')).toMatchObject({
      view: 'archive',
      accountId: 'acc',
    })
    expect(routeUrl(parseRouteLocation('/archive', '?account=acc'))).toBe('/archive?account=acc')
  })

  it('keeps settings tabs and accounts in the URL', () => {
    const route = parseRouteLocation('/settings/security', '?account=acc')
    expect(route).toMatchObject({ view: 'settings', settingsTab: 'security', accountId: 'acc' })
    expect(routeUrl(route)).toBe('/settings/security?account=acc')
  })

  it('accepts custom folders and legacy message query links', () => {
    const custom = parseRouteLocation('/folder/c%3Aarchive', '?message=r_123')
    expect(custom).toMatchObject({ folder: 'c:archive', messageId: 'r_123' })
    const legacy = parseRouteLocation('/', '?message=i_a.b.1')
    expect(legacy).toMatchObject({ view: 'mail', folder: 'inbox', messageId: 'i_a.b.1' })
  })
})
