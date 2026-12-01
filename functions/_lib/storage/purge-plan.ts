import { parseImapPointer } from '../../../shared/relay-copy'

/**
 * Which objects an account deletion has to remove, grouped by the backend that
 * wrote them.
 *
 * Pure on purpose: the decision is easy to get wrong (a pointer is a message in
 * someone else's mailbox, a legacy archive row has no backend) and this way it
 * can be tested without D1 or IMAP.
 */
export interface PurgePlan {
  /** Object keys of relay copies (`messages.storage_key`). */
  copies: Map<string, Set<string>>
  /** Object keys of archived IMAP bodies (`imap_messages.archive_key`). */
  archives: Map<string, Set<string>>
}

/** Backends to try for rows archived before `archive_driver` existed. */
export const LEGACY_ARCHIVE_DRIVERS = ['drive', 'r2'] as const

export function planAccountPurge(
  copies: Array<{ driver: string | null; key: string | null }>,
  archives: Array<{ driver: string | null; key: string | null }>,
): PurgePlan {
  const plan: PurgePlan = { copies: new Map(), archives: new Map() }
  const add = (bucket: Map<string, Set<string>>, driver: string | null, key: string | null): void => {
    if (!driver || !key) {
      return
    }
    const keys = bucket.get(driver) ?? new Set<string>()
    keys.add(key)
    bucket.set(driver, keys)
  }

  for (const row of copies) {
    // A pointer refers to a message kept in an IMAP mailbox: deleting the
    // account must never remove mail from the provider.
    if (row.key && !parseImapPointer(row.key)) {
      add(plan.copies, row.driver, row.key)
    }
  }

  for (const row of archives) {
    if (!row.key) {
      continue
    }
    // Without a usable driver there is no way to know which backend wrote the
    // object, so it is removed from both (the wrong attempt is a harmless
    // no-op). The migration backfill stores the sentinel `archive` for old rows
    // that never recorded a driver, so anything that is not `r2`/`drive` is
    // treated as legacy instead of being passed to an unknown backend.
    const known = row.driver === 'r2' || row.driver === 'drive'
    const drivers = known && row.driver ? [row.driver] : LEGACY_ARCHIVE_DRIVERS
    for (const driver of drivers) {
      add(plan.archives, driver, row.key)
    }
  }

  return plan
}

/**
 * Which backends a single archived object must be removed from.
 *
 * A recorded driver is authoritative: removing only from that backend avoids a
 * false positive, because deleting a missing key from the *other* backend also
 * "succeeds" (R2 deletes idempotently, Drive treats 404 as success) and would
 * drop the reference while the object is still on the real backend. Only an
 * unknown/legacy driver is attempted on both.
 */
export interface ArchiveRemovalPlan {
  known: boolean
  drivers: Array<'r2' | 'drive'>
}

export function archiveRemovalPlan(
  driver: string | null | undefined,
): ArchiveRemovalPlan {
  if (driver === 'r2' || driver === 'drive') {
    return { known: true, drivers: [driver] }
  }
  return { known: false, drivers: [...LEGACY_ARCHIVE_DRIVERS] }
}

/**
 * Whether the reference may be dropped after attempting a removal.
 *
 * A known driver with no configured backend, or an unknown driver where one of
 * the candidate backends is not available, must keep the reference: the object
 * may still be there (a delete on the *other* backend "succeeds" for a missing
 * key), so dropping it would lose track of the archived copy.
 */
export function archiveRemovalOutcome(input: {
  known: boolean
  attempted: boolean
  unavailable: boolean
  failed: boolean
}): 'removed' | 'keep' {
  if (!input.attempted || input.failed) {
    return 'keep'
  }
  if (!input.known && input.unavailable) {
    return 'keep'
  }
  return 'removed'
}
