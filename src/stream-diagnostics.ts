import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPlainObject } from './plain-object.js'
import { isRelayStreamEndpoint } from './relay-access.js'
import { readStreamRefusal } from './stream-admission.js'

const MAX_LIVE = 256
const MAX_CLOSED = 96
const MAX_REFUSED = 128
const MAX_BYTES = 256 * 1024
const DAY = 86_400_000
const scopes = new Set(['mainView', 'pendingHero', 'sidebarView', 'recentViews', 'other'])
const endpointOf = (name: string) => isRelayStreamEndpoint(name) ? name : 'other'
type Side = 'serving' | 'reader'
interface Entry {
  id: number
  side: Side
  endpoint: string
  serverId?: string
  deviceId?: string
  sessionKey?: string
  windowKey?: string
  source?: string
  started: number
  firstFrame?: number
  lastFrame?: number
  cancelled?: number
  released?: number
  outcome?: 'cancelled' | 'ended' | 'error'
}
interface Refusal {
  at: number
  side: Side
  endpoint: string
  serverId?: string
  windowKey?: string
  readersBySource?: Record<string, number>
  details: NonNullable<ReturnType<typeof readStreamRefusal>>
}

function host(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{8}$/i.test(value) ? value : undefined
}

// Reconstruct from an allowlist even for the local file. A malformed entry must
// never turn the debug report into a way to export arbitrary strings or keys.
function parseRefusal(row: unknown, now: number): Refusal | undefined {
  if (!isPlainObject(row) || typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at > now || row.at <= now - DAY ||
      (row.side !== 'serving' && row.side !== 'reader') || typeof row.endpoint !== 'string') return
  const details = readStreamRefusal(row.details)
  if (!details) return
  const counts: Record<string, number> = {}
  if (row.side === 'reader' && isPlainObject(row.readersBySource)) {
    for (const key of [...scopes, 'unknown']) {
      const n = row.readersBySource[key]
      if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= MAX_LIVE) counts[key] = n
    }
  }
  return { at: row.at, side: row.side, endpoint: endpointOf(row.endpoint), serverId: host(row.serverId),
    ...(Object.keys(counts).length > 0 && { readersBySource: counts }),
    windowKey: typeof row.windowKey === 'string' && /^[a-f0-9]{20}$/.test(row.windowKey) ? row.windowKey : undefined, details }
}

/** Local debug data only. Reader rows count logical consumers, not upstream quota tickets. */
export class StreamDiagnostics {
  private readonly salt = randomBytes(32)
  private readonly live = new Set<Entry>()
  private readonly closed: Entry[] = []
  private readonly refused: Refusal[] = []
  private readonly path?: string
  private next = 0
  private omitted = 0
  private timer?: NodeJS.Timeout
  private expiry?: NodeJS.Timeout
  private disposed = false
  private persistence: 'memory' | 'enabled' | 'failed' = 'memory'

  constructor(directory?: string, private readonly now = Date.now) {
    if (!directory) return
    this.path = join(directory, 'zen-stream-refusals.json')
    this.persistence = 'enabled'
    let fd: number | undefined
    try {
      fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('invalid refusal journal')
      const data = Buffer.alloc(stat.size)
      const rows: unknown = JSON.parse(data.toString('utf8', 0, readSync(fd, data)))
      if (!Array.isArray(rows)) throw new Error('invalid refusal journal')
      for (const row of rows.slice(-MAX_REFUSED)) {
        const safe = parseRefusal(row, now())
        if (safe) this.refused.push(safe)
      }
      if (rows.length !== this.refused.length) this.schedule()
      this.expire()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.persistence = 'failed'
    } finally {
      if (fd !== undefined) try { closeSync(fd) } catch { this.persistence = 'failed' }
    }
  }

  private key(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 && value.length <= 4096
      ? createHmac('sha256', this.salt).update(value).digest('hex').slice(0, 20) : undefined
  }

  start(side: Side, endpoint: string, serverId?: string, session?: string, window?: string, source?: unknown, deviceId?: string) {
    const row: Entry = { id: ++this.next, side, endpoint: endpointOf(endpoint), serverId: host(serverId),
      deviceId: deviceId && /^[a-f0-9]{24}$/.test(deviceId) ? deviceId : undefined,
      sessionKey: this.key(session), windowKey: this.key(window), started: this.now(),
      source: typeof source === 'string' && scopes.has(source) ? source : undefined }
    if (this.live.size < MAX_LIVE) this.live.add(row)
    else this.omitted++
    return {
      frame: () => {
        if (row.released !== undefined) return
        row.lastFrame = this.now()
        row.firstFrame ??= row.lastFrame
      },
      cancel: () => { if (row.released === undefined) row.cancelled ??= this.now() },
      release: (failed = false) => {
        if (row.released !== undefined) return
        row.released = this.now()
        row.outcome = failed ? 'error' : row.cancelled !== undefined ? 'cancelled' : 'ended'
        if (!this.live.delete(row)) this.omitted--
        this.closed.push(row)
        if (this.closed.length > MAX_CLOSED) this.closed.shift()
      },
    }
  }

  async *observe(frames: AsyncIterable<unknown>, endpoint: string, server: string, session?: string,
    window?: string, source?: unknown, signal?: AbortSignal): AsyncGenerator<unknown> {
    const row = this.start('reader', endpoint, server, session, window, source)
    if (signal?.aborted) row.cancel()
    else signal?.addEventListener('abort', row.cancel, { once: true })
    let failed = false
    try {
      for await (const frame of frames) {
        if (!isPlainObject(frame) || frame.type !== 'stream-pressure') row.frame()
        yield frame
      }
    } catch (err) {
      failed = !signal?.aborted
      throw err
    } finally {
      signal?.removeEventListener('abort', row.cancel)
      row.release(failed)
    }
  }

  refuse(side: Side, endpoint: string, info: { serverId?: string; windowId?: string }): void {
    if (this.disposed) return
    const now = this.now()
    const row = parseRefusal({ at: now, side, endpoint, serverId: info.serverId, windowKey: this.key(info.windowId), details: info }, now)
    if (!row) return
    if (side === 'reader' && row.serverId) {
      const counts: Record<string, number> = {}
      for (const active of this.live) {
        if (active.side !== side || active.serverId !== row.serverId || active.endpoint !== 'session/follow') continue
        const source = active.source ?? 'unknown'
        counts[source] = (counts[source] ?? 0) + 1
      }
      row.readersBySource = counts
    }
    this.refused.push(row)
    if (this.refused.length > MAX_REFUSED) this.refused.shift()
    this.schedule()
  }

  private schedule(): void {
    if (this.path && !this.timer) this.timer = setTimeout(() => this.flush(), 250).unref()
  }

  private expire(): void {
    clearTimeout(this.expiry)
    if (!this.disposed && this.path && this.refused.length) {
      const oldest = Math.min(...this.refused.map(row => row.at))
      this.expiry = setTimeout(() => this.schedule(), Math.max(1, oldest + DAY - this.now())).unref()
    }
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.expiry)
    this.flush()
  }

  // Batch writes outside admission. Atomic replacement also lets a subsequent
  // plugin instance read the last complete snapshot immediately after disposal.
  flush(): void {
    if (!this.path || !this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
    const temp = `${this.path}.${randomBytes(8).toString('hex')}`
    let created = false
    try {
      const recent = this.recent()
      this.refused.splice(0, this.refused.length, ...recent)
      const data = JSON.stringify(recent)
      if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('refusal journal size')
      const fd = openSync(temp, 'wx', 0o600)
      created = true
      try { writeFileSync(fd, data) } finally { closeSync(fd) }
      renameSync(temp, this.path)
      this.persistence = 'enabled'
      this.expire()
    } catch {
      this.persistence = 'failed'
      if (created) try { unlinkSync(temp) } catch { /* No retry inside the serving request. */ }
    }
  }

  private recent(): Refusal[] {
    const now = this.now()
    return this.refused.filter(row => row.at > now - DAY && row.at <= now)
  }

  snapshot() {
    const byEndpoint: Record<Side, Record<string, number>> = { reader: {}, serving: {} }
    for (const row of this.live) {
      const counts = byEndpoint[row.side]
      counts[row.endpoint] = (counts[row.endpoint] ?? 0) + 1
    }
    return { active: [...this.live].map(row => ({ ...row })), omitted: this.omitted,
      byEndpoint, released: this.closed.map(row => ({ ...row })), refusals: structuredClone(this.recent()), persistence: this.persistence }
  }
}
