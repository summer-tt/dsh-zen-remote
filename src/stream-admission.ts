import { createHmac, randomBytes } from 'node:crypto'
import { diagnosticId } from './connection-diagnostics.js'
import { isPlainObject } from './plain-object.js'
import { isRelayStreamEndpoint } from './relay-access.js'

const DEFAULT_LIMIT = 32
const MAX_LIMIT = 128
const guarantees = new Map([
  ['$zr/events', 6], ['session/control', 2], ['workspace/follow', 2], ['session/follow', 3],
])
const guaranteedTotal = [...guarantees.values()].reduce((sum, count) => sum + count, 0)

/** A point-in-time measurement of admitted streams, excluding the refused attempt. */
export interface StreamRefusal {
  serverId: string
  deviceId: string
  endpoint: string
  reason: 'device-limit' | 'reserved-capacity'
  activeStreams: number
  limit: number
  reserved: number
  streamsByEndpoint: Record<string, number>
  oldestStreamAgeMs: number
}

type Ticket = { ok: true; release(): void } | { ok: false; details: StreamRefusal }
interface ActiveStream { endpoint: string; started: number }

function validServerId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{8}$/i.test(id)
}

/** One instance per serving relay. The caller authenticates the device and authorizes the method first. */
export class StreamAdmission {
  private readonly devices = new Map<string, Set<ActiveStream>>()
  private readonly salt = randomBytes(32)

  constructor(
    private readonly serverId: string,
    private readonly getLimit?: () => unknown,
    private readonly onRefusal?: (report: StreamRefusal) => void,
    private readonly now: () => number = Date.now,
  ) {}

  deviceKey(device: string): string {
    return createHmac('sha256', this.salt).update(device).digest('hex').slice(0, 24)
  }

  acquire(device: string, endpoint: string): Ticket {
    const configured = this.getLimit?.()
    const limit = typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 1 && configured <= MAX_LIMIT
      ? configured : DEFAULT_LIMIT
    const started = this.now()
    const streams = this.devices.get(device) ?? new Set<ActiveStream>()
    // At most 128 entries, even after a live limit reduction. Derive all counters
    // from the same live tickets so cancellation cannot skew per-endpoint counts.
    const counts: Record<string, number> = {}
    let oldest = started
    for (const stream of streams) {
      counts[stream.endpoint] = (counts[stream.endpoint] ?? 0) + 1
      oldest = Math.min(oldest, stream.started)
    }
    // Very small custom limits retain at least one shared slot. Each new
    // critical stream consumes its own unused guarantee before shared space.
    let reserved = 0
    let usesGuarantee = false
    for (const [key, minimum] of guarantees) {
      const target = limit > guaranteedTotal ? minimum : Math.floor(minimum * (limit - 1) / guaranteedTotal)
      const unused = Math.max(0, target - (counts[key] ?? 0))
      reserved += unused
      if (endpoint === key && unused > 0) usesGuarantee = true
    }
    const safeEndpoint = isRelayStreamEndpoint(endpoint) ? endpoint : 'other'
    if (streams.size + 1 + reserved - Number(usesGuarantee) > limit) {
      const details: StreamRefusal = {
        serverId: validServerId(this.serverId) ? this.serverId : '',
        deviceId: this.deviceKey(device),
        endpoint: safeEndpoint,
        reason: streams.size >= limit ? 'device-limit' : 'reserved-capacity',
        activeStreams: streams.size, limit, reserved, streamsByEndpoint: counts,
        oldestStreamAgeMs: Math.max(0, started - oldest),
      }
      try { this.onRefusal?.(details) } catch { /* Telemetry cannot change the admission result. */ }
      return { ok: false, details }
    }
    const ticket = { endpoint: safeEndpoint, started }
    streams.add(ticket)
    this.devices.set(device, streams)
    return {
      ok: true,
      release: () => {
        if (streams.delete(ticket) && streams.size === 0) this.devices.delete(device)
      },
    }
  }
}

/** Only endpoint counts and bounded counters may cross from an untrusted response into diagnostics. */
export function readStreamRefusal(raw: unknown): Omit<StreamRefusal, 'serverId' | 'endpoint'> | undefined {
  if (!isPlainObject(raw)) return undefined
  const { deviceId, reason, activeStreams, limit, reserved, streamsByEndpoint, oldestStreamAgeMs } = raw
  if (typeof deviceId !== 'string' || !/^[a-f0-9]{24}$/.test(deviceId) ||
      (reason !== 'device-limit' && reason !== 'reserved-capacity') ||
      !count(activeStreams, MAX_LIMIT) || !count(limit, MAX_LIMIT) || limit === 0 ||
      !count(reserved, guaranteedTotal) || !count(oldestStreamAgeMs, Number.MAX_SAFE_INTEGER) ||
      !isPlainObject(streamsByEndpoint)) return undefined
  const counts: Record<string, number> = {}
  let total = 0
  for (const [key, value] of Object.entries(streamsByEndpoint)) {
    if (!count(value, MAX_LIMIT) || value === 0) return undefined
    total += value
    if (total > activeStreams) return undefined
    const endpoint = isRelayStreamEndpoint(key) ? key : 'other'
    counts[endpoint] = (counts[endpoint] ?? 0) + value
  }
  if (total !== activeStreams) return undefined
  return { deviceId, reason, activeStreams, limit, reserved, streamsByEndpoint: counts, oldestStreamAgeMs }
}

function count(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

interface StreamContext {
  serverId?: string
  endpoint: string
  windowId?: string
  shared?: boolean
  subscriberCount?: number
  retryDelayMs?: number
}

type FailureInfo = Partial<Omit<StreamRefusal, 'reason' | 'endpoint'>> & Omit<StreamContext, 'endpoint'> & {
  reason?: StreamRefusal['reason'] | 'local-subscriber-limit' | 'unknown-limit'
}

/** Use local routing facts for attribution. Shared reads belong to the group, never the first window. */
export function streamFailureInfo(error: unknown, context: StreamContext): FailureInfo {
  if (!isStreamLimit(error)) return {}
  const { serverId, windowId, shared, subscriberCount, retryDelayMs } = context
  const local = error.status === undefined && error.reason === 'local-subscriber-limit'
  const details = local ? undefined : readStreamRefusal(error.details)
  return {
    ...details,
    reason: local ? 'local-subscriber-limit' : details?.reason ?? 'unknown-limit',
    ...(validServerId(serverId) && { serverId }),
    ...(shared && { shared: true }),
    ...(shared && count(subscriberCount, MAX_LIMIT) && { subscriberCount }),
    ...(!shared && diagnosticId(windowId) && { windowId }),
    ...(count(retryDelayMs, Number.MAX_SAFE_INTEGER) && { retryDelayMs }),
  }
}

function isStreamLimit(error: unknown): error is { code: 'too-many-streams'; status?: number; reason?: string; details?: unknown } {
  return isPlainObject(error) && error.code === 'too-many-streams'
}

/** Jitter each stream's own exponential backoff. Keep the caller's cap and prioritize critical traffic. */
export function streamRetryDelay(error: unknown, endpoint: string, baseMs: number, random: () => number): number {
  if (!isStreamLimit(error) || error.status !== 429) return baseMs
  const factor = guarantees.has(endpoint) ? 0.6 : 0.8
  return Math.round(baseMs * (factor + 0.2 * random()))
}
