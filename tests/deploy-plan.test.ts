import { describe, expect, it } from 'vitest'
import { PLAN_MESSAGES, planDatabase } from '../scripts/deploy-plan.mjs'

function state(overrides = {}) {
  return {
    initialized: false,
    registry: false,
    unknown: false,
    initRequested: false,
    ...overrides,
  }
}

describe('deploy database plan', () => {
  it('bootstraps a database that does not exist yet', () => {
    expect(planDatabase(state({ initialized: false }))).toBe('bootstrap')
  })

  it('upgrades an existing database with a registry before deploying', () => {
    // The code being published may need the pending migrations, so they run first
    // and --mark-applied is not involved.
    expect(planDatabase(state({ initialized: true, registry: true }))).toBe('upgrade')
  })

  it('refuses a database without a registry instead of guessing', () => {
    expect(planDatabase(state({ initialized: true, registry: false }))).toBe('manual')
  })

  it('stops when the database cannot be read', () => {
    expect(planDatabase(state({ unknown: true }))).toBe('unreachable')
  })

  it('treats an unreadable database as new only when --init-db is passed', () => {
    expect(planDatabase(state({ unknown: true, initRequested: true }))).toBe('bootstrap')
  })

  it('does not let --init-db override a known legacy database', () => {
    expect(planDatabase(state({ initialized: true, registry: false, initRequested: true }))).toBe(
      'manual',
    )
  })

  it('explains what to do in both stopping cases', () => {
    expect(PLAN_MESSAGES.manual).toContain('--mark-applied')
    expect(PLAN_MESSAGES.unreachable).toContain('--init-db')
  })
})
