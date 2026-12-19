/**
 * Pure decisions taken during an IMAP sync chunk.
 *
 * They live outside sync.ts so the behaviour that matters (resuming a backfill,
 * reacting to a changed UIDVALIDITY, advancing the UID window) can be unit
 * tested without an IMAP server or a D1 binding.
 */

export type SyncPhase = 'new' | 'backfill' | 'idle'

export interface SyncWindow {
  maxUid: number
  minUid: number
}

export interface SyncRowLike {
  backfill_done: number | boolean
  synced: number
  /** Rows removed on purpose by metadata retention: not a missing backfill. */
  retention_pruned?: number
}

/**
 * UIDVALIDITY changes mean the provider renumbered the mailbox: every cached
 * UID is meaningless and the mirror has to start over.
 */
export function shouldResetOnUidValidity(
  stored: number | null | undefined,
  remote: number | null | undefined,
): boolean {
  return Boolean(stored && remote && stored !== remote)
}

/**
 * A mirror that claims `backfill_done` but holds fewer messages than the
 * provider reports was interrupted halfway, so the backfill has to resume.
 */
export function shouldResumeBackfill(
  row: SyncRowLike | null | undefined,
  remoteExists: number | null | undefined,
): boolean {
  if (!row || !row.backfill_done) {
    return false
  }
  if (remoteExists === null || remoteExists === undefined) {
    return false
  }
  // Rows deliberately removed by metadata retention are still on the provider:
  // counting them with the mirror stops a retention run from looking like an
  // interrupted backfill and re-downloading the same metadata forever.
  const ignored = Math.max(0, row.retention_pruned ?? 0)
  return row.synced + ignored < remoteExists
}

/**
 * Move the synced UID window over the UIDs that were just ingested.
 *
 * `new` extends the upper bound (and may bootstrap it), `backfill` only lowers
 * the lower bound. Backfill must never move `maxUid`: the next chunk uses it to
 * detect freshly arrived mail, and a backfill window is always below it.
 */
export function advanceSyncWindow(
  window: SyncWindow,
  uids: number[],
  phase: SyncPhase,
): SyncWindow {
  if (uids.length === 0 || phase === 'idle') {
    return window
  }
  const fetchedMin = Math.min(...uids)
  const fetchedMax = Math.max(...uids)
  const maxUid =
    phase === 'new'
      ? window.maxUid === 0
        ? fetchedMax
        : Math.max(window.maxUid, fetchedMax)
      : window.maxUid
  const minUid = window.minUid === 0 ? fetchedMin : Math.min(window.minUid, fetchedMin)
  return { maxUid, minUid }
}

/**
 * The backfill is complete when the provider has nothing older than the lowest
 * UID already mirrored.
 */
export function isBackfillComplete(input: {
  exists: number | null
  minUid: number
  lowestUid: number | null
}): boolean {
  if (input.exists === 0 || input.minUid <= 1) {
    return true
  }
  return input.lowestUid !== null && input.lowestUid >= input.minUid
}

/**
 * UID ranges to search for older mail, widening downwards until the top of the
 * mailbox.
 *
 * A sparse mailbox can have no UID in the first window even though older mail
 * exists further down. Falling back to a sequence FETCH would grab the oldest
 * messages instead and jump over everything in between, so the range is widened
 * until it finds a real neighbour or reaches UID 1.
 */
export function backfillRanges(minUid: number, window: number): string[] {
  if (minUid <= 1) {
    return []
  }
  const ranges: string[] = []
  let span = Math.max(1, Math.min(window, minUid - 1))
  for (;;) {
    const start = Math.max(1, minUid - span)
    ranges.push(`${start}:${minUid - 1}`)
    if (start === 1) {
      return ranges
    }
    span *= 4
  }
}

/** The newest UIDs below the mirrored window, ascending. */
export function selectOlderUids(uids: number[], minUid: number, limit: number): number[] {
  return uids
    .filter((uid) => uid < minUid)
    .sort((left, right) => left - right)
    .slice(-limit)
}

/**
 * RFC 3501 6.4.8: a `UID SEARCH n:*` answer includes the highest existing UID
 * even when it is lower than `n`. Counting the answer says "new mail" on every
 * chunk once the newest messages have been deleted.
 */
export function hasUidsAbove(uids: number[], maxUid: number): boolean {
  return uids.some((uid) => uid > maxUid)
}

/**
 * A mirror whose backfill is marked done but holds fewer messages than the
 * provider, with nothing older left to fetch, skipped mail inside the window it
 * already walked. Move `minUid` back to the top so the next chunks refill it.
 */
export function rewindBackfillWindow(window: SyncWindow): SyncWindow {
  if (window.maxUid <= 1 || window.maxUid <= window.minUid) {
    return window
  }
  return { maxUid: window.maxUid, minUid: window.maxUid }
}

/** How many snippets the sync may enrich per chunk, per folder. */
export const SNIPPET_BATCH = 4
/** Bodies above this size are opened rarely enough to skip eager indexing. */
export const MAX_INDEXED_BODY_BYTES = 512 * 1024

/**
 * Refresh the retention-excluded counter from a reconciled folder.
 *
 * After a complete backfill and prune, the gap between the provider count and
 * the mirror is exactly the set of messages kept out by retention. Recomputing
 * it (instead of accumulating forever) keeps the count correct when previously
 * excluded messages are later deleted on the provider.
 */
export function reconciledRetentionPruned(
  remoteExists: number | null | undefined,
  synced: number,
): number {
  if (remoteExists === null || remoteExists === undefined) {
    return 0
  }
  return Math.max(0, remoteExists - synced)
}
