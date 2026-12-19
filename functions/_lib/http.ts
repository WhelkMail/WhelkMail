export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const base = new Headers(headers)
  base.set('Content-Type', 'application/json; charset=utf-8')
  base.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(data), { status, headers: base })
}

export function fail(
  message: string,
  status = 400,
  detail?: string,
  code?: string,
  headers?: HeadersInit,
): Response {
  return json(
    {
      error: message,
      ...(detail ? { detail } : {}),
      ...(code ? { code } : {}),
    },
    status,
    headers,
  )
}

export function failCode(code: string, status = 400, detail?: string, message?: string): Response {
  return fail(message ?? code, status, detail, code)
}

export const MAX_JSON_BYTES = 32 * 1024 * 1024

export async function readJson<T>(request: Request): Promise<T> {
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    throw new HttpError(413, 'Payload too large')
  }
  // Content-Length is only a hint (chunked bodies and forged headers exist):
  // count the bytes while reading and stop at the same limit.
  let bytes: Uint8Array
  if (!request.body) {
    bytes = new Uint8Array(0)
  } else {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          break
        }
        if (!value || value.byteLength === 0) {
          continue
        }
        total += value.byteLength
        if (total > MAX_JSON_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new HttpError(413, 'Payload too large')
        }
        chunks.push(value)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // already released/cancelled
      }
    }
    bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

/** Map known error types to their API response, or null for unexpected errors. */
export function responseForError(error: unknown): Response | null {
  if (error instanceof HttpError) {
    return fail(error.message, error.status)
  }
  const errorMessage = error instanceof Error ? error.message : ''
  if (/no such (table|column)/i.test(errorMessage)) {
    return fail(
      'Database schema is outdated',
      503,
      'Run npm run db:migrate:remote (or npm run db:migrate:local) to update the database schema.',
      'schema_outdated',
    )
  }
  const code =
    error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (code === 'uidvalidity_changed' || code === 'uidvalidity_unverified') {
    const message =
      error instanceof Error
        ? error.message
        : 'Folder UIDVALIDITY could not be verified; run a new sync before retrying'
    return fail(message, 409, undefined, code)
  }
  if (code === 'append_uid_unknown') {
    const message =
      error instanceof Error
        ? error.message
        : 'The message was appended, but its UID could not be identified safely'
    return fail(message, 502, undefined, 'append_uid_unknown')
  }
  return null
}

export class HttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function requestOrigin(request: Request): string {
  const url = new URL(request.url)
  return url.origin
}

export function isSecure(request: Request): boolean {
  return new URL(request.url).protocol === 'https:'
}
