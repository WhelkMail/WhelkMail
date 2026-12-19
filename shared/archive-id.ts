/**
 * Ids for archive entries exposed to the client.
 *
 * The archive index has its own UUID for every stored object: opening and
 * downloading through it keeps working when the mirror row or the provider copy
 * is gone, instead of relying on the original IMAP message id.
 */
const PREFIX = 'a_'

export function archiveMessageId(id: string): string {
  return `${PREFIX}${id}`
}

export function parseArchiveMessageId(value: string | null | undefined): string | null {
  if (!value || !value.startsWith(PREFIX)) {
    return null
  }
  const id = value.slice(PREFIX.length)
  return id.length > 0 ? id : null
}
