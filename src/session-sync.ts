import { type RelayClock, RelayError } from './relay-client.js'
import { listFailureCode } from './session-list-requests.js'
import { isPlainObject } from './plain-object.js'

const results = ['applied', 'suspended', 'stale', 'invalid', 'incomplete', 'unauthorized'] as const
type Outcome = typeof results[number]
interface Receipt {
  serverId: string
  revision: number
  routeEpoch?: string
  result: Outcome
  relayReuseVersion?: 1
}
export interface SyncRequest {
  clientId: string
  serverId?: string
  receipt?: Receipt
}

/** Accept only the negotiated local protocol. A receipt cannot also request a read. */
export function syncRequest(input: unknown): SyncRequest | undefined {
  if (!isPlainObject(input) || input.incrementalRelay !== true || input.relaySnapshotVersion !== 1 ||
    input.relaySyncVersion !== 1 || typeof input.relayEventClientId !== 'string' || !input.relayEventClientId) return
  const clientId = input.relayEventClientId
  if (Object.keys(input).length === 4) return { clientId }
  if (Object.keys(input).length !== 5) return
  if (typeof input.relaySyncServerId === 'string' && input.relaySyncServerId) return { clientId, serverId: input.relaySyncServerId }
  const ack = input.relaySyncAck
  if (!isPlainObject(ack) || typeof ack.serverId !== 'string' || !Number.isSafeInteger(ack.revision) ||
    (ack.routeEpoch !== undefined && typeof ack.routeEpoch !== 'string') || !results.includes(ack.result as Outcome)) return
  return { clientId, serverId: ack.serverId, receipt: {
    serverId: ack.serverId, revision: ack.revision as number, result: ack.result as Outcome,
    ...(ack.relayReuseVersion === 1 && { relayReuseVersion: 1 }),
    ...(typeof ack.routeEpoch === 'string' && { routeEpoch: ack.routeEpoch }),
  } }
}

export interface WindowStatus {
  windowId: string
  authorization: 'waiting' | 'ready' | 'legacy' | 'revoked'
  application: 'pending' | 'delivered' | 'applied' | 'failed'
  revision?: number
  reason?: Outcome | 'timeout' | 'read-failed' | 'events-unavailable'
}

interface RowIndex {
  revision: number
  rows: Map<string, { index: number; json: string }>
}

/** A delivery is tied to one event leg, even when several windows share a physical RPC. */
export class WindowSessionSync {
  private rows?: RowIndex['rows']
  private reuse?: boolean
  private timer?: unknown
  private retries = 0
  private delivery?: { revision: number; routeEpoch?: string; current: () => boolean; complete: boolean }
  private state: WindowStatus

  constructor(
    windowId: string,
    private readonly clock: RelayClock,
    private readonly retry: () => void,
    private readonly failure: () => void,
    private readonly record: (status: WindowStatus) => void,
  ) {
    this.state = { windowId, authorization: 'waiting', application: 'pending' }
  }

  snapshot(): WindowStatus { return { ...this.state } }

  cancel(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer)
    this.timer = undefined
    this.delivery = undefined
  }

  /** Only the exact window that applied this complete list can resolve its ordinals. */
  takeBase(): RowIndex | undefined {
    if (this.reuse && this.rows && this.state.application === 'applied' && this.state.revision !== undefined) {
      return { revision: this.state.revision, rows: this.rows }
    }
    return undefined
  }

  /** Compare the complete, authorized wire values. Retain at most one bounded index per window and Host. */
  encode(items: Record<string, unknown>[], base?: RowIndex) {
    if (this.reuse === false || items.length < 128 || items.length > 8192) return { items }
    const rows: RowIndex['rows'] = new Map()
    const encoded: (number | Record<string, unknown>)[] = []
    let length = 0
    let reused = false
    for (const item of items) {
      if (typeof item.sessionId !== 'string') return { items }
      const json = JSON.stringify(item)
      length += json.length
      if (length > 4 * 1024 * 1024) return { items }
      const prior = base?.rows.get(item.sessionId)
      if (prior && prior.json === json) {
        rows.set(item.sessionId, { index: encoded.length, json: prior.json })
        encoded.push(prior.index)
        reused = true
      } else {
        rows.set(item.sessionId, { index: encoded.length, json })
        encoded.push(item)
      }
    }
    this.rows = rows
    return { items: encoded, relayReuseVersion: 1, ...(base && reused && { reuseRevision: base.revision }) }
  }

  forgetRows(): void { this.rows = undefined }

  pending(authorization: WindowStatus['authorization'], reset = false): void {
    this.cancel()
    this.rows = undefined
    if (reset) this.retries = 0
    this.state = { windowId: this.state.windowId, authorization, application: 'pending' }
  }

  delivered(revision: number, routeEpoch: string | undefined, current: () => boolean, complete: boolean): void {
    this.cancel()
    this.delivery = { revision, routeEpoch, current, complete }
    this.state = { ...this.state, revision, application: 'delivered' }
    this.record(this.snapshot())
    this.timer = this.clock.setTimeout(() => this.fail('timeout', true), 15_000)
  }

  receive(receipt: Receipt): void {
    const sent = this.delivery
    if (!sent || sent.revision !== receipt.revision || sent.routeEpoch !== receipt.routeEpoch || !sent.current()) return
    this.cancel()
    if (receipt.result !== 'applied' || !sent.complete) {
      this.fail(receipt.result === 'applied' ? 'incomplete' : receipt.result, receipt.result !== 'unauthorized')
      return
    }
    this.retries = 0
    if (this.rows) this.reuse = receipt.relayReuseVersion === 1
    if (!this.reuse) this.rows = undefined
    this.state = { ...this.state, application: 'applied' }
    this.record(this.snapshot())
  }

  fail(reason: WindowStatus['reason'], retry = false): void {
    this.cancel()
    this.rows = undefined
    this.state = { ...this.state, application: 'failed', reason }
    this.record(this.snapshot())
    this.failure()
    // A damaged list or lost receipt should not cause an unbounded RPC loop.
    if (!retry || this.retries >= 3) return
    const delay = Math.round(RETRY_MS[this.retries++] * (0.8 + 0.4 * this.clock.random()))
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined
      this.retry()
    }, delay)
  }
}

export type SyncTrigger = 'manual' | 'periodic' | 'visible' | 'online'
export type SyncReason = SyncTrigger | 'retry' | 'startup' | 'refresh' | 'summary' | 'reconnect' | 'negotiate'
export interface SessionSyncStatus {
  transport?: 'online' | 'offline'
  readState?: SessionSyncStatus['state']
  windows?: WindowStatus[]
  state: 'pending' | 'syncing' | 'ready' | 'stale' | 'retrying' | 'failed'
  reason?: SyncReason
  lastSuccessAt?: number
  lastError?: string
  failedSince?: number
  nextRetryAt?: number
  count?: number
  retryAttempt: number
}

const RETRY_MS = [1000, 3000, 10_000, 30_000, 60_000, 300_000]
const retryable = new Set(['request-timeout', 'server-restart', 'offline', 'gateway/service-unavailable', 'gateway/invocation-unavailable'])

/** One retry timer per authorized Host, even with several open windows. */
export class HostSessionSync {
  private readonly readers = new Map<object, (reason: SyncReason) => void>()
  private readonly windows = new Map<object, WindowSessionSync>()
  private readonly participants = new Set<object>()
  private timer?: unknown
  private generation = 0
  private status: SessionSyncStatus = { state: 'pending', retryAttempt: 0 }

  constructor(private readonly clock: RelayClock) {}

  subscribe(reader: object, refresh: (reason: SyncReason) => void): () => void {
    this.readers.set(reader, refresh)
    return () => {
      if (!this.readers.delete(reader)) return
      this.windows.get(reader)?.cancel()
      this.windows.delete(reader)
      // A targeted refresh may belong to just one of several open windows.
      const participated = this.participants.delete(reader)
      if (!this.readers.size || (participated && !this.participants.size)) this.pause()
    }
  }

  track(reader: object, window: WindowSessionSync): void {
    if (this.readers.has(reader)) this.windows.set(reader, window)
  }

  snapshot(): SessionSyncStatus {
    const windows = [...this.windows.values()].map(window => window.snapshot())
    const snapshot = { ...this.status, readState: this.status.state, windows }
    if (windows.some(window => window.application === 'failed')) snapshot.state = 'failed'
    else if (snapshot.state === 'ready' && windows.some(window => window.application !== 'applied')) snapshot.state = 'pending'
    return snapshot
  }

  request(reason: SyncTrigger | 'retry'): boolean {
    if (!this.readers.size || this.status.state === 'syncing') return false
    if (reason === 'periodic' || reason === 'visible') {
      if (this.timer !== undefined || this.status.state === 'failed') return false
      const age = this.clock.now() - (this.status.lastSuccessAt ?? -Infinity)
      if (age >= 0 && age < (reason === 'periodic' ? 300_000 : 60_000)) return false
    }
    for (const refresh of [...this.readers.values()]) refresh(reason)
    return true
  }

  private cancel(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer)
    this.timer = undefined
    delete this.status.nextRetryAt
  }

  pause(): void {
    this.participants.clear()
    this.generation++
    this.cancel()
    this.status.state = 'stale'
  }

  /** Concurrent stream consumers of the same physical read settle it only once. */
  start(reason: SyncReason, reader: object) {
    this.participants.add(reader)
    if (this.status.state !== 'syncing') {
      this.cancel()
      this.generation++
      this.status.state = 'syncing'
      this.status.reason = reason
    }
    const generation = this.generation
    return (error: unknown, count?: number, complete = true): void => {
      if (generation !== this.generation || this.status.state !== 'syncing' || !this.participants.has(reader)) return
      this.participants.clear()
      if (error === undefined) {
        if (complete) this.status = { state: 'ready', reason, lastSuccessAt: this.clock.now(), count, retryAttempt: 0 }
        else this.status.state = 'stale'
        return
      }
      const code = listFailureCode(error)
      if (code === 'aborted') { this.pause(); return }
      this.status.lastError = code
      this.status.failedSince ??= this.clock.now()
      if (!retryable.has(code) && !(error instanceof RelayError && [502, 503, 504].includes(error.status ?? 0) && code === 'relay-error')) {
        this.status.state = 'failed'
        return
      }
      const attempt = this.status.retryAttempt++
      const base = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]
      const delay = Math.round(base * (0.8 + this.clock.random() * 0.4))
      this.status.state = 'retrying'
      this.status.nextRetryAt = this.clock.now() + delay
      this.timer = this.clock.setTimeout(() => {
        if (generation !== this.generation) return
        this.timer = undefined
        delete this.status.nextRetryAt
        this.request('retry')
      }, delay)
    }
  }
}
