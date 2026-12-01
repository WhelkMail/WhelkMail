/**
 * Whether `TOKEN_ENC_KEY` is a usable AES-256 key: valid base64 that decodes to
 * exactly 32 bytes. Checked at startup and surfaced by the health endpoint so a
 * malformed key fails clearly instead of at the first credential operation.
 */
export function tokenKeyProblem(value: string | null | undefined): string | null {
  if (!value) {
    return 'TOKEN_ENC_KEY is missing'
  }
  let length: number
  try {
    length = atob(value).length
  } catch {
    return 'TOKEN_ENC_KEY is not valid base64'
  }
  if (length !== 32) {
    return `TOKEN_ENC_KEY must decode to 32 bytes (got ${length})`
  }
  return null
}
