import { RelayError, type RelayClient, type RelayClock } from './relay-client.js'

type Source = 'list' | 'summary' | 'status'

export interface SessionListDiagnostic {
  time: string
  serverId: string
  sources: Source[]
  elapsedMs: number
  count?: number
  bytes?: number
  code: string
}

interface Flight {
  sequence: number
  client: RelayClient
  serverId: string
  key: string
  pairing: object
  unshared: Set<string>
  sources: Set<Source>
  controller: AbortController
  consumers: Set<(error: unknown, value?: unknown) => void>
  off: () => void
  started: number
}

export function listFailureCode(error: unknown): string {
  if (!(error instanceof RelayError)) return 'internal'
  // A relay may supply arbitrary text in the code field. Never copy it into diagnostics.
  switch (error.code) {
    case 'offline': case 'server-restart': case 'request-timeout': case 'aborted':
    case 'gateway/service-unavailable': case 'invalid-list': case 'forbidden': case 'unauthorized':
    case 'incompatible': case 'unpaired': case 'revoked': case 'not-shared':
    case 'gateway/arguments-invalid': case 'gateway/input-invalid': case 'gateway/method-not-found': case 'gateway/invocation-unavailable':
      return error.code
    default: return 'relay-error'
  }
}

/** A damaged row must not turn a partial inventory into evidence for deletion. */
function validSessionList(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('items' in value) || !Array.isArray(value.items)) return false
  if ('hasMore' in value && typeof value.hasMore !== 'boolean') return false
  const seen = new Set<string>()
  for (const row of value.items) {
    if (!row || typeof row.sessionId !== 'string' || !row.sessionId || seen.has(row.sessionId)) return false
    seen.add(row.sessionId)
  }
  return true
}

/** One install owns the pending reads. A serving-period change cancels all readers of that client. */
export class SessionListRequests {
  private readonly pending = new Set<Flight>()
  private sequence = 0
  /** A new route may share reads begun after authorization, never a pre-authorization read. */
  get lastStarted(): number { return this.sequence }
  readonly recent: SessionListDiagnostic[] = []

  constructor(
    private readonly clock: RelayClock,
    readonly pairingOf: (client: RelayClient, serverId: string) => object | undefined,
    private readonly received: (serverId: string, value: unknown, fromList: boolean) => void,
    private readonly failure: (endpoint: string, code: string) => void,
  ) {}

  read(client: RelayClient, serverId: string, args: object, sources: Source[], signal?: AbortSignal, after = 0): Promise<unknown> {
    const pairing = this.pairingOf(client, serverId)
    if (signal?.aborted || !pairing) return Promise.reject(new RelayError('aborted'))
    const key = JSON.stringify(args)
    const existing = [...this.pending].find(f => f.sequence > after && f.client === client && f.serverId === serverId && f.pairing === pairing && f.key === key)
    const flight: Flight = existing ?? {
      sequence: ++this.sequence,
      client, serverId, key, pairing, unshared: new Set(), started: this.clock.now(), controller: new AbortController(),
      sources: new Set(), consumers: new Set(), off: () => {},
    }
    for (const source of sources) flight.sources.add(source)
    const result = new Promise<unknown>((resolve, reject) => {
      const complete = (error: unknown, value?: unknown): void => {
        signal?.removeEventListener('abort', abort)
        flight.consumers.delete(complete)
        if (error === undefined) resolve(value)
        else reject(error)
      }
      const abort = (): void => {
        complete(new RelayError('aborted'))
        if (!flight.consumers.size) this.cancel(flight)
      }
      flight.consumers.add(complete)
      signal?.addEventListener('abort', abort, { once: true })
    })
    if (!existing) {
      this.pending.add(flight)
      try {
        flight.off = client.subscribe(state => {
          if (state !== 'online' || this.pairingOf(client, serverId) !== pairing) this.cancel(flight)
        })
        void client.invoke('session', 'list', args, flight.controller.signal).then(
          value => this.finish(flight, undefined, value),
          error => this.finish(flight, error ?? new RelayError('internal')),
        )
      } catch (error) {
        this.finish(flight, error ?? new RelayError('internal'))
      }
    }
    return result
  }

  checkPairings(): void {
    for (const f of this.pending) if (this.pairingOf(f.client, f.serverId) !== f.pairing) this.cancel(f)
  }

  unshare(serverId: string, sessionId: string): void {
    for (const f of this.pending) if (f.serverId === serverId) f.unshared.add(sessionId)
  }

  invalidate(serverId?: string): void {
    for (const f of this.pending) if (serverId === undefined || f.serverId === serverId) this.cancel(f)
  }

  private cancel(flight: Flight): void {
    this.finish(flight, new RelayError('aborted'))
    flight.controller.abort()
  }

  private finish(flight: Flight, error: unknown, value?: unknown): void {
    if (!this.pending.delete(flight)) return
    flight.off()
    const { client, serverId, started, sources } = flight
    if (this.pairingOf(client, serverId) !== flight.pairing) error = new RelayError('aborted')
    if (error === undefined && !validSessionList(value)) error = new RelayError('invalid-list')
    const code = error === undefined ? 'ok' : listFailureCode(error)
    const record: SessionListDiagnostic = {
      time: new Date().toISOString(), serverId, sources: [...sources], code,
      elapsedMs: Math.max(0, this.clock.now() - started),
    }
    if (error === undefined) {
      const items = (value as { items?: unknown } | undefined)?.items
      if (Array.isArray(items)) {
        record.count = items.length
        try {
          record.bytes = Buffer.byteLength(JSON.stringify(value))
          if (flight.unshared.size) {
            value = { ...value as object, items: items.filter(row => !flight.unshared.has(row?.sessionId ?? row?.id)) }
          }
          this.received(serverId, value, sources.has('list'))
        } catch (cause) {
          // Invalid payloads or metadata observers must never strand readers.
          error = cause ?? new RelayError('internal')
          record.code = 'internal'
          this.failure('session/list', record.code)
        }
      }
    } else if (code !== 'aborted') this.failure('session/list', code)
    if (this.recent.length >= 64) this.recent.shift()
    this.recent.push(record)
    for (const complete of flight.consumers) complete(error, value)
  }
}
