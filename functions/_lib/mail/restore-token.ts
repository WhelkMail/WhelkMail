/**
 * Dedicated header for a copy appended by the archive restore endpoint.
 *
 * The original Message-ID cannot distinguish the restored copy from another
 * copy of the same email (for example one still in Trash), so every restore
 * attempt stamps a unique token header on the appended bytes. The archive row
 * stores the token and destination folder; the sync flags exactly the message
 * carrying that token in that folder and confirms interrupted restores.
 */
export const RESTORE_HEADER = 'X-WhelkMail-Restore'

const encoder = new TextEncoder()

export function injectRestoreToken(message: Uint8Array, token: string): Uint8Array {
  const prefix = encoder.encode(`${RESTORE_HEADER}: ${token}\r\n`)
  const bytes = new Uint8Array(prefix.byteLength + message.byteLength)
  bytes.set(prefix, 0)
  bytes.set(message, prefix.byteLength)
  return bytes
}

export function restoreTokenFromHeader(raw: string): string | null {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ')
  const match = unfolded.match(/^x-whelkmail-restore:\s*([^\s]+)/im)
  return match?.[1]?.trim() || null
}
