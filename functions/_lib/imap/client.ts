import { toBase64 } from '../crypto'
import { ALIAS_HEADERS, decodeHeaderBytes } from '../mail/parse'
import {
  mailSocketConnector,
  type MailSocketConfig,
  type MailSocketLike,
} from '../mail/socket'
import { bodyStructureHasAttachment, extractBodyStructure } from './bodystructure'

/**
 * Header fields read for every mirrored message.
 *
 * The forwarding headers are part of this list on purpose: `X-Original-To`,
 * `Delivered-To` and friends are the only place a forwarding alias appears when
 * the forwarder rewrites To, and a filter on "to" matches against them. Reading
 * only From/To/Subject made `aliases_json` empty for exactly those messages.
 */
export const IMAP_HEADER_FIELDS = [
  'FROM',
  'TO',
  'CC',
  'SUBJECT',
  'DATE',
  'MESSAGE-ID',
  'IN-REPLY-TO',
  'REFERENCES',
  ...[...ALIAS_HEADERS].map((name) => name.toUpperCase()),
  'RECEIVED',
  'X-WHELKMAIL-RESTORE',
].join(' ')

export type ImapSecurity = 'tls' | 'starttls'

export interface ImapConfig extends MailSocketConfig {
  security: ImapSecurity
}

export interface ImapFolder {
  name: string
  flags: string[]
}

export interface ImapHeader {
  uid: number
  flags: string[]
  size: number
  header: string
  hasAttachments: boolean
  /** Set by the folder helpers once SELECT reported it. */
  uidValidity?: number | null
}

interface ImapPart {
  line: string
  literal?: Uint8Array
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class ImapError extends Error {}

/**
 * Error from an APPEND. `appendOutcomeUnknown` is true when the payload had
 * already started to leave the client and the connection failed or timed out:
 * the server may have stored the message. A server rejection or a failure
 * before the payload was sent is a definite failure (false).
 */
export class ImapAppendError extends ImapError {
  readonly appendOutcomeUnknown: boolean

  constructor(message: string, appendOutcomeUnknown: boolean) {
    super(message)
    this.appendOutcomeUnknown = appendOutcomeUnknown
  }
}

class ImapTimeoutError extends ImapError {}

const COMMAND_TIMEOUT_MS = 20_000
/** Largest IMAP literal this client buffers (a Worker has 128 MB of memory; the MIME parser makes extra copies). */
export const MAX_LITERAL_BYTES = 32 * 1024 * 1024
/** Largest total literal payload accepted for a single command. */
export const MAX_COMMAND_BYTES = 72 * 1024 * 1024
/** Largest single response line; a longer unterminated line is a protocol error. */
export const MAX_LINE_BYTES = 2 * 1024 * 1024

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ImapTimeoutError(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function quote(value: string): string {
  const safe = value.replace(/[\r\n\0]/g, ' ')
  return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** The socket surface this client relies on (swappable in tests). */
export type ImapSocketLike = MailSocketLike

export type ImapConnector = (config: ImapConfig) => ImapSocketLike

const defaultConnector: ImapConnector = (config) => mailSocketConnector()(config)

function parseSearchParts(parts: ImapPart[]): number[] {
  const line = parts.map((part) => part.line).find((item) => item.startsWith('* SEARCH'))
  if (!line) {
    return []
  }
  return line
    .slice('* SEARCH'.length)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter((value) => Number.isFinite(value))
}

export class ImapConnection {
  private socket: ImapSocketLike
  private reader!: ReadableStreamDefaultReader<Uint8Array>
  private writer!: WritableStreamDefaultWriter<Uint8Array>
  /**
   * Bytes received but not consumed yet, as a queue of chunks with a read
   * offset. The previous version concatenated every new block into one array,
   * which is O(n^2) for a large IMAP literal: reading a 10 MB message copied
   * the already-read part once per network block.
   */
  private chunks: Uint8Array[] = []
  private head = 0
  private buffered = 0
  private tagCounter = 0
  private commandTimeoutMs: number
  private capabilities: Set<string> | null = null

  constructor(socket: ImapSocketLike, commandTimeoutMs = COMMAND_TIMEOUT_MS) {
    this.socket = socket
    this.commandTimeoutMs = commandTimeoutMs
  }

  static async open(
    config: ImapConfig,
    timeoutMs = 20_000,
    connector: ImapConnector = defaultConnector,
  ): Promise<ImapConnection> {
    const socket = connector(config)
    const connection = new ImapConnection(socket, timeoutMs)
    try {
      await withTimeout(socket.opened, timeoutMs, 'IMAP connection timed out')
    } catch (error) {
      // The open can time out before attach(), so close the raw socket here:
      // otherwise it is never released.
      connection.close()
      throw error
    }
    connection.attach()
    let greeting: string
    try {
      greeting = await withTimeout(connection.readLine(), timeoutMs, 'IMAP greeting timed out')
    } catch (error) {
      connection.close()
      throw error
    }
    if (!greeting.toUpperCase().startsWith('* OK')) {
      connection.close()
      throw new ImapError(`Unexpected IMAP greeting: ${greeting}`)
    }
    if (config.security === 'starttls') {
      await connection.upgradeTls(timeoutMs)
    }
    return connection
  }

  private attach(): void {
    this.chunks = []
    this.head = 0
    this.buffered = 0
    this.reader = this.socket.readable.getReader()
    this.writer = this.socket.writable.getWriter()
  }

  private async upgradeTls(timeoutMs: number): Promise<void> {
    // Everything happens inside the guard: a rejected STARTTLS, a throwing
    // startTls() and a timed-out upgrade all leave the connection unusable, so
    // none of them may leak the socket.
    try {
      const result = await this.command('STARTTLS')
      if (!result.ok) {
        throw new ImapError('STARTTLS rejected by the IMAP server')
      }
      try {
        this.reader.releaseLock()
      } catch {
        // ignore
      }
      try {
        this.writer.releaseLock()
      } catch {
        // ignore
      }
      const upgraded = this.socket.startTls()
      this.socket = upgraded
      await withTimeout(upgraded.opened, timeoutMs, 'IMAP TLS upgrade timed out')
      this.attach()
    } catch (error) {
      this.close()
      throw error
    }
  }

  /** Pull one block from the socket into the queue. */
  private async fill(): Promise<void> {
    const { value, done } = await this.reader.read()
    if (done || !value) {
      throw new ImapError('IMAP connection closed')
    }
    if (value.byteLength === 0) {
      return
    }
    this.chunks.push(value)
    this.buffered += value.byteLength
  }

  private async ensure(needed: number): Promise<void> {
    while (this.buffered < needed) {
      await this.fill()
    }
  }

  /**
   * Offset of the next CRLF, counting from the read head, or -1.
   * Scans the queue without copying; a CR/LF pair split across two blocks is
   * handled by peeking at the first byte of the following chunk.
   */
  private findCrlf(): number {
    let consumed = 0
    for (let index = 0; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index]
      const start = index === 0 ? this.head : 0
      for (let position = start; position < chunk.length; position += 1) {
        if (chunk[position] !== 13) {
          continue
        }
        if (position + 1 < chunk.length) {
          if (chunk[position + 1] === 10) {
            return consumed + (position - start)
          }
          continue
        }
        const next = this.chunks[index + 1]
        if (next && next.length > 0 && next[0] === 10) {
          return consumed + (position - start)
        }
      }
      consumed += chunk.length - start
    }
    return -1
  }

  /** Copy exactly `length` bytes out of the queue and drop them from it. */
  private take(length: number): Uint8Array {
    const out = new Uint8Array(length)
    let written = 0
    while (written < length) {
      const chunk = this.chunks[0]
      const available = chunk.length - this.head
      const size = Math.min(available, length - written)
      out.set(chunk.subarray(this.head, this.head + size), written)
      written += size
      this.head += size
      this.buffered -= size
      if (this.head >= chunk.length) {
        this.chunks.shift()
        this.head = 0
      }
    }
    return out
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const at = this.findCrlf()
      if (at >= 0) {
        const line = decoder.decode(this.take(at))
        this.take(2)
        return line
      }
      if (this.buffered > MAX_LINE_BYTES) {
        throw new ImapError(
          `IMAP response line exceeds the ${MAX_LINE_BYTES} byte limit`,
        )
      }
      await this.fill()
    }
  }

  private async readBytes(length: number): Promise<Uint8Array> {
    await this.ensure(length)
    return this.take(length)
  }

  private async writeLine(line: string): Promise<void> {
    await this.writer.write(encoder.encode(`${line}\r\n`))
  }

  private async command(
    command: string,
    onContinuation?: () => Promise<void>,
  ): Promise<{ parts: ImapPart[]; status: string; ok: boolean }> {
    try {
      return await withTimeout(
        this.executeCommand(command, onContinuation),
        this.commandTimeoutMs,
        `IMAP operation timed out: ${command.split(' ')[0]}`,
      )
    } catch (error) {
      if (error instanceof ImapTimeoutError) {
        this.close()
      }
      throw error
    }
  }

  private async executeCommand(
    command: string,
    onContinuation?: () => Promise<void>,
  ): Promise<{ parts: ImapPart[]; status: string; ok: boolean }> {
    const tag = `A${++this.tagCounter}`
    await this.writeLine(`${tag} ${command}`)
    const parts: ImapPart[] = []
    let status = ''
    let literalBytes = 0
    while (true) {
      const line = await this.readLine()
      if (line.startsWith('+')) {
        if (onContinuation) {
          await onContinuation()
          continue
        }
        await this.writeLine('')
        continue
      }
      if (line.startsWith(`${tag} `)) {
        status = line
        break
      }
      const literal = line.match(/\{(\d+)\}$/)
      if (literal) {
        const size = Number(literal[1])
        if (!Number.isFinite(size) || size > MAX_LITERAL_BYTES) {
          // A Worker has 128 MB: buffering an endless literal must fail loudly
          // instead of exhausting it.
          throw new ImapError(
            `IMAP literal of ${size} bytes exceeds the ${MAX_LITERAL_BYTES} byte limit`,
          )
        }
        literalBytes += size
        if (literalBytes > MAX_COMMAND_BYTES) {
          throw new ImapError(
            `IMAP response of ${literalBytes} bytes exceeds the ${MAX_COMMAND_BYTES} byte limit`,
          )
        }
        const bytes = await this.readBytes(size)
        parts.push({ line, literal: bytes })
        await this.readLine()
        continue
      }
      parts.push({ line })
    }
    const ok = /^\S+ OK\b/i.test(status)
    if (!ok) {
      throw new ImapError(status)
    }
    return { parts, status, ok }
  }

  async login(username: string, password: string): Promise<void> {
    await this.command(`LOGIN ${quote(username)} ${quote(password)}`)
  }

  async authenticateXoauth2(username: string, accessToken: string): Promise<void> {
    const payload = `user=${username}\x01auth=Bearer ${accessToken}\x01\x01`
    const encoded = toBase64(encoder.encode(payload))
    await this.command('AUTHENTICATE XOAUTH2', async () => {
      await this.writeLine(encoded)
    })
  }

  async listFolders(): Promise<ImapFolder[]> {
    const { parts } = await this.command('LIST "" "*"')
    const folders: ImapFolder[] = []
    for (const part of parts) {
      const match = part.line.match(/^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\.)*"|NIL) (.+)$/)
      if (!match) {
        continue
      }
      const flags = match[1].split(/\s+/).filter(Boolean)
      let raw = match[2].trim()
      let name = raw
      if (raw.startsWith('"') && raw.endsWith('"')) {
        raw = raw.slice(1, -1)
        name = raw.replace(/\\(["\\])/g, '$1')
      }
      folders.push({ name, flags })
    }
    return folders
  }

  async select(folder: string): Promise<void> {
    await this.selectWithDetails(folder)
  }

  async selectWithDetails(folder: string): Promise<{
    uidValidity: number | null
    uidNext: number | null
    exists: number | null
  }> {
    const { parts } = await this.command(`SELECT ${quote(folder)}`)
    let uidValidity: number | null = null
    let uidNext: number | null = null
    let exists: number | null = null
    for (const part of parts) {
      const validity = part.line.match(/\[UIDVALIDITY (\d+)\]/i)
      if (validity) {
        uidValidity = Number(validity[1])
      }
      const next = part.line.match(/\[UIDNEXT (\d+)\]/i)
      if (next) {
        uidNext = Number(next[1])
      }
      const count = part.line.match(/^\* (\d+) EXISTS/)
      if (count) {
        exists = Number(count[1])
      }
    }
    return { uidValidity, uidNext, exists }
  }

  async searchAll(): Promise<number[]> {
    return this.searchUids('1:*')
  }

  async searchUids(range: string): Promise<number[]> {
    const { parts } = await this.command(`UID SEARCH UID ${range}`)
    return parseSearchParts(parts)
  }

  /** UIDs whose header `field` contains `value` (RFC 3501 HEADER search). */
  async searchHeader(field: string, value: string): Promise<number[]> {
    const { parts } = await this.command(`UID SEARCH HEADER ${field} ${quote(value)}`)
    return parseSearchParts(parts)
  }

  /** UIDs currently flagged `\Deleted` in the selected mailbox. */
  async searchDeletedUids(): Promise<number[]> {
    const { parts } = await this.command('UID SEARCH DELETED')
    return parseSearchParts(parts)
  }

  async searchRecentUids(limit: number, uidNext: number | null): Promise<number[]> {
    if (uidNext !== null && uidNext > 1) {
      const window = Math.max(limit * 4, 100)
      const start = Math.max(1, uidNext - window)
      const uids = await this.searchUids(`${start}:*`)
      return uids.slice(-limit)
    }
    return (await this.searchAll()).slice(-limit)
  }

  async firstUid(): Promise<number | null> {
    const { parts } = await this.command('FETCH 1 (UID)')
    for (const part of parts) {
      const match = part.line.match(/\bUID (\d+)/)
      if (match) {
        return Number(match[1])
      }
    }
    return null
  }

  async fetchFlags(uids: number[]): Promise<{ uid: number; flags: string[] }[]> {
    if (uids.length === 0) {
      return []
    }
    const { parts } = await this.command(`UID FETCH ${uids.join(',')} (UID FLAGS)`)
    const result: { uid: number; flags: string[] }[] = []
    for (const part of parts) {
      const uidMatch = part.line.match(/\bUID (\d+)/)
      if (!uidMatch) {
        continue
      }
      const flagsMatch = part.line.match(/\bFLAGS \(([^)]*)\)/)
      result.push({
        uid: Number(uidMatch[1]),
        flags: flagsMatch ? flagsMatch[1].split(/\s+/).filter(Boolean) : [],
      })
    }
    return result
  }

  async fetchHeaders(uids: number[]): Promise<ImapHeader[]> {
    if (uids.length === 0) {
      return []
    }
    const { parts } = await this.command(
      `UID FETCH ${uids.join(',')} (UID FLAGS RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (${IMAP_HEADER_FIELDS})])`,
    )
    const headers: ImapHeader[] = []
    for (const part of parts) {
      if (!part.literal) {
        continue
      }
      const uidMatch = part.line.match(/\bUID (\d+)/)
      if (!uidMatch) {
        continue
      }
      const flagsMatch = part.line.match(/\bFLAGS \(([^)]*)\)/)
      const sizeMatch = part.line.match(/\bRFC822\.SIZE (\d+)/)
      headers.push({
        uid: Number(uidMatch[1]),
        flags: flagsMatch ? flagsMatch[1].split(/\s+/).filter(Boolean) : [],
        size: sizeMatch ? Number(sizeMatch[1]) : part.literal.byteLength,
        header: decodeHeaderBytes(part.literal),
        hasAttachments: bodyStructureHasAttachment(extractBodyStructure(part.line)),
      })
    }
    return headers
  }

  async fetchFull(uid: number, markSeen = false): Promise<Uint8Array> {
    const { parts } = await this.command(`UID FETCH ${uid} (BODY${markSeen ? '' : '.PEEK'}[])`)
    const part = parts.find((item) => item.literal)
    if (!part?.literal) {
      throw new ImapError(`Message ${uid} not found`)
    }
    return part.literal
  }

  async fetchFullMany(uids: number[]): Promise<Map<number, Uint8Array>> {
    const result = new Map<number, Uint8Array>()
    if (uids.length === 0) {
      return result
    }
    const { parts } = await this.command(
      `UID FETCH ${uids.join(',')} (UID BODY.PEEK[])`,
    )
    for (const part of parts) {
      if (!part.literal) {
        continue
      }
      const match = part.line.match(/\bUID (\d+)/)
      if (match) {
        result.set(Number(match[1]), part.literal)
      }
    }
    return result
  }

  async markSeen(uid: number): Promise<void> {
    await this.setSeen([uid], true)
  }

  async setSeen(uids: number[], seen: boolean): Promise<void> {
    if (uids.length === 0) {
      return
    }
    await this.command(`UID STORE ${uids.join(',')} ${seen ? '+' : '-'}FLAGS (\\Seen)`)
  }

  /** Mark every message in the selected mailbox as read or unread in one STORE. */
  async setFolderSeen(seen: boolean): Promise<void> {
    await this.command(`UID STORE 1:* ${seen ? '+' : '-'}FLAGS (\\Seen)`)
  }

  async deleteMessage(uid: number): Promise<void> {
    await this.deleteMany([uid])
  }

  async deleteMany(uids: number[]): Promise<void> {
    if (uids.length === 0) {
      return
    }
    const set = uids.join(',')
    await this.command(`UID STORE ${set} +FLAGS (\\Deleted)`)
    if (await this.supportsUidPlus()) {
      await this.command(`UID EXPUNGE ${set}`)
      return
    }
    await this.expungeOnly(uids)
  }

  /** UID EXPUNGE comes from UIDPLUS; not every server advertises it. */
  private async supportsUidPlus(): Promise<boolean> {
    try {
      return (await this.loadCapabilities()).has('UIDPLUS')
    } catch {
      // Cannot prove support: use the safe path rather than a plain EXPUNGE.
      return false
    }
  }

  private async loadCapabilities(): Promise<Set<string>> {
    if (this.capabilities) {
      return this.capabilities
    }
    const { parts } = await this.command('CAPABILITY')
    const capabilities = new Set<string>()
    for (const part of parts) {
      const match = part.line.match(/^\* CAPABILITY (.+)$/i)
      if (!match) {
        continue
      }
      for (const token of match[1].trim().split(/\s+/)) {
        if (token) {
          capabilities.add(token.toUpperCase())
        }
      }
    }
    this.capabilities = capabilities
    return capabilities
  }

  /**
   * Expunge only the given UIDs on a server without UIDPLUS.
   *
   * A plain `EXPUNGE` removes *every* message already flagged `\Deleted` in the
   * mailbox, including messages another client marked but did not expunge yet.
   * To avoid destroying those, clear their flag first, expunge (which now only
   * removes ours), then restore it. This is best effort: a message flagged by
   * another client in the tiny window between the search and the EXPUNGE can
   * still be lost, but that is far safer than an unconditional global EXPUNGE.
   */
  private async expungeOnly(uids: number[]): Promise<void> {
    const target = new Set(uids)
    const deleted = (await this.searchDeletedUids()).filter((uid) => !target.has(uid))
    if (deleted.length > 0) {
      await this.command(`UID STORE ${deleted.join(',')} -FLAGS (\\Deleted)`)
    }
    try {
      await this.command('EXPUNGE')
    } finally {
      if (deleted.length > 0) {
        // Restore even if the EXPUNGE failed: otherwise the messages the user
        // marked in another client silently lose their \Deleted state.
        await this.command(`UID STORE ${deleted.join(',')} +FLAGS (\\Deleted)`).catch(
          () => undefined,
        )
      }
    }
  }

  async copy(uid: number, folder: string): Promise<void> {
    await this.copyMany([uid], folder)
  }

  async copyMany(uids: number[], folder: string): Promise<void> {
    if (uids.length === 0) {
      return
    }
    await this.command(`UID COPY ${uids.join(',')} ${quote(folder)}`)
  }

  /**
   * Move messages in one atomic step when the server advertises MOVE
   * (RFC 6851), otherwise copy and delete. A single UID MOVE cannot leave a
   * message copied twice if the connection drops between COPY and STORE.
   */
  async moveMany(uids: number[], folder: string): Promise<void> {
    if (uids.length === 0) {
      return
    }
    if (await this.supports('MOVE')) {
      await this.command(`UID MOVE ${uids.join(',')} ${quote(folder)}`)
      return
    }
    await this.copyMany(uids, folder)
    await this.deleteMany(uids)
  }

  async supports(capability: string): Promise<boolean> {
    try {
      return (await this.loadCapabilities()).has(capability.toUpperCase())
    } catch {
      return false
    }
  }

  async create(folder: string): Promise<void> {
    await this.command(`CREATE ${quote(folder)}`)
  }

  async append(
    folder: string,
    message: Uint8Array,
    flags = '(\\Seen)',
  ): Promise<{ uid: number | null; uidValidity: number | null }> {
    this.appendPayloadStarted = false
    try {
      return await withTimeout(
        this.executeAppend(folder, message, flags),
        COMMAND_TIMEOUT_MS,
        'IMAP APPEND timed out',
      )
    } catch (error) {
      if (error instanceof ImapTimeoutError) {
        this.close()
        throw new ImapAppendError(
          this.appendPayloadStarted
            ? 'IMAP APPEND timed out after the message was sent'
            : 'IMAP APPEND timed out before the message was sent',
          this.appendPayloadStarted,
        )
      }
      if (error instanceof ImapAppendError) {
        throw error
      }
      if (this.appendPayloadStarted) {
        throw new ImapAppendError(
          error instanceof Error ? error.message : String(error),
          true,
        )
      }
      throw error
    }
  }

  private appendPayloadStarted = false

  private async executeAppend(
    folder: string,
    message: Uint8Array,
    flags: string,
  ): Promise<{ uid: number | null; uidValidity: number | null }> {
    const tag = `A${++this.tagCounter}`
    await this.writeLine(`${tag} APPEND ${quote(folder)} ${flags} {${message.length}}`)
    const continuation = await this.readLine()
    if (!continuation.startsWith('+')) {
      throw new ImapAppendError(`APPEND rejected: ${continuation}`, false)
    }
    this.appendPayloadStarted = true
    try {
      await this.writer.write(message)
      await this.writeLine('')
      while (true) {
        const line = await this.readLine()
        if (line.startsWith(`${tag} `)) {
          if (!/^\S+ OK\b/i.test(line)) {
            throw new ImapAppendError(line, false)
          }
          const appendUid = line.match(/\[APPENDUID\s+(\d+)\s+(\d+)\]/i)
          return appendUid
            ? { uid: Number(appendUid[2]), uidValidity: Number(appendUid[1]) }
            : { uid: null, uidValidity: null }
        }
      }
    } catch (error) {
      if (error instanceof ImapAppendError) {
        throw error
      }
      throw new ImapAppendError(
        error instanceof Error ? error.message : String(error),
        true,
      )
    }
  }

  async logout(): Promise<void> {
    try {
      await this.command('LOGOUT')
    } catch {
      // ignore
    }
    this.close()
  }

  close(): void {
    try {
      this.reader?.releaseLock()
    } catch {
      // ignore
    }
    try {
      // close() returns a promise that rejects when the stream already errored.
      void this.writer?.close().catch(() => undefined)
    } catch {
      // ignore
    }
    try {
      this.socket.close()
    } catch {
      // ignore
    }
  }
}
