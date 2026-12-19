/** Error raised when a folder's UIDVALIDITY no longer matches a message reference. */
export class UidValidityChangedError extends Error {
  readonly code = 'uidvalidity_changed'
  readonly expected: number | null
  readonly actual: number | null

  constructor(folder: string, expected: number | null, actual: number | null) {
    super(
      `UIDVALIDITY of folder "${folder}" changed (expected ${expected ?? 'unknown'}, server reported ${actual ?? 'none'}); run a new sync before retrying`,
    )
    this.expected = expected
    this.actual = actual
  }
}

/**
 * A legacy reference (an id or relay pointer written before UIDVALIDITY became
 * part of the identity) could not be tied to a mirror row, so the operation
 * cannot prove it targets the intended message. Fail closed instead of acting
 * on whichever message now owns that UID.
 */
export class UidValidityUnverifiedError extends Error {
  readonly code = 'uidvalidity_unverified'
  readonly folder: string

  constructor(folder: string) {
    super(
      `The identity of the message in folder "${folder}" cannot be verified (UIDVALIDITY missing); run a new sync before retrying`,
    )
    this.folder = folder
  }
}

/**
 * The APPEND itself succeeded, but the server did not return APPENDUID and the
 * appended message could not be identified uniquely. Callers must not guess a
 * UID for any follow-up destructive operation.
 */
export class AppendIdentificationError extends Error {
  readonly code = 'append_uid_unknown'
  readonly appendSucceeded = true

  constructor(message: string) {
    super(message)
  }
}
