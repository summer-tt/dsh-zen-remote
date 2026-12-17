import { RelayError } from './relay-client.js'
import type { RelayClient, RelayClock } from './relay-client.js'
import { streamFailureInfo, streamRetryDelay } from './stream-admission.js'

export type SharedReadEndpoint = 'workspace/follow' | 'session/control'

const MAX_SUBSCRIBERS = 16
const MAX_QUEUED_FRAMES = 16
const JOIN_DELAY_MS = 25
const INITIAL_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

export interface SharedReadFrame {
  readonly frame: unknown
  /** Check immediately before applying the frame to a consumer's merger. */
  readonly current: () => boolean
  /** Already-applied workspace updates remain ordered across a same-pairing rollover. */
  readonly authorized: () => boolean
}

interface Subscriber {
  waitingForBaseline: boolean
  onRetry?: () => void
  offer(frame: SharedReadFrame): void
  clear(): void
  close(error?: Error): void
}

interface Attempt {
  readonly controller: AbortController
  served: boolean
  rotating: boolean
}

interface Group {
  readonly identity: object
  readonly serverId: string
  readonly subscribers: Set<Subscriber>
  attempt: Attempt | undefined
  retryDelay: number
  deliveryController: AbortController | undefined
  timer: unknown
  timerKind: 'join' | 'retry' | undefined
  unsubscribe: () => void
}

/** One remote read per endpoint and live pairing, with a fresh opening for every late join. */
export class SharedReadStreams {
  private readonly clients = new WeakMap<RelayClient, Map<SharedReadEndpoint, Group>>()

  constructor(
    private readonly clock: RelayClock,
    private readonly recordFailure: (endpoint: SharedReadEndpoint, code: string, info?: ReturnType<typeof streamFailureInfo>) => void,
  ) {}

  async *open(client: RelayClient, endpoint: SharedReadEndpoint, signal: AbortSignal, onRetry?: () => void): AsyncGenerator<SharedReadFrame> {
    if (signal.aborted) return
    const [namespace, method] = endpoint.split('/') as [string, string]
    const identity = client.authenticatedCredentialsIdentity
    const serverId = client.handshakeInfo?.serverId
    if (identity === undefined || !serverId) {
      if (client.state !== 'online') return
      throw new RelayError('offline', 'remote read credentials are not authenticated')
    }
    let groups = this.clients.get(client)
    if (groups === undefined) {
      groups = new Map()
      this.clients.set(client, groups)
    }
    let group = groups.get(endpoint)
    // Ownership remains registered until the prior transport finishes cancellation.
    // A replacement authorization cannot join the old group, even before that happens.
    if (group !== undefined && (group.identity !== identity || group.serverId !== serverId)) {
      throw new RelayError('offline', 'previous remote read authorization is still closing')
    }
    if (group === undefined) {
      group = {
        identity, serverId, subscribers: new Set(), attempt: undefined,
        retryDelay: INITIAL_RETRY_MS, deliveryController: undefined,
        timer: undefined, timerKind: undefined, unsubscribe: () => {},
      }
      groups.set(endpoint, group)
    }
    if (group.subscribers.size >= MAX_SUBSCRIBERS) {
      const error = new RelayError('too-many-streams', 'local remote-read subscribers are full', undefined, 'local-subscriber-limit')
      this.recordFailure(endpoint, error.code, {
        ...streamFailureInfo(error, { serverId, endpoint, shared: true, subscriberCount: group.subscribers.size }),
        limit: MAX_SUBSCRIBERS,
      })
      throw error
    }
    const owner = group
    const registry = groups
    const authorized = (): boolean => client.handshakeInfo?.serverId === owner.serverId
      && client.authenticatedCredentialsIdentity === owner.identity
    const clearTimer = (): void => {
      if (owner.timerKind === undefined) return
      this.clock.clearTimeout(owner.timer)
      owner.timer = undefined
      owner.timerKind = undefined
    }
    const forget = (): void => {
      if (owner.subscribers.size !== 0 || owner.attempt !== undefined) return
      clearTimer()
      owner.unsubscribe()
      if (registry.get(endpoint) === owner) registry.delete(endpoint)
    }
    const retire = (): void => {
      clearTimer()
      for (const member of owner.subscribers) { member.clear(); member.close() }
      owner.deliveryController?.abort()
      forget()
    }
    const schedule = (kind: 'join' | 'retry', delay: number, callback: () => void): void => {
      if (owner.timerKind !== undefined) return
      owner.timerKind = kind
      owner.timer = this.clock.setTimeout(() => {
        owner.timerKind = undefined
        owner.timer = undefined
        callback()
      }, delay)
    }
    const start = (): void => {
      if (owner.attempt !== undefined || owner.subscribers.size === 0 || owner.timerKind !== undefined) return
      if (!authorized()) { retire(); return }
      if (client.state !== 'online') return
      for (const member of owner.subscribers) member.clear()
      owner.deliveryController?.abort()
      const attempt: Attempt = { controller: new AbortController(), served: false, rotating: false }
      owner.deliveryController = attempt.controller
      owner.attempt = attempt
      const current = (): boolean => !attempt.controller.signal.aborted && authorized()
      void (async () => {
        let retryDelayMs: number | undefined
        try {
          for await (const frame of client.openStream(namespace, method, {}, attempt.controller.signal)) {
            if (!current()) break
            attempt.served = true
            owner.retryDelay = INITIAL_RETRY_MS
            for (const member of owner.subscribers) {
              // Joiners after the first frame wait for a fresh Host opening.
              if (!member.waitingForBaseline) {
                member.offer({ frame, current, authorized })
              }
            }
          }
        } catch (error) {
          if (current()) {
            retryDelayMs = streamRetryDelay(error, endpoint, owner.retryDelay, () => this.clock.random())
            this.recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal', streamFailureInfo(error, {
              serverId, endpoint, shared: true, subscriberCount: owner.subscribers.size, retryDelayMs,
            }))
          }
        } finally {
          for (const member of owner.subscribers) member.waitingForBaseline = false
          owner.attempt = undefined
          clearTimer()
          if (owner.subscribers.size === 0) forget()
          else if (!authorized()) retire()
          else if (attempt.rotating) start()
          else {
            // The retry is internal. Let each waiting window finish its
            // initial restore without waiting through transport backoff.
            for (const member of owner.subscribers) member.onRetry?.()
            const delay = owner.retryDelay
            owner.retryDelay = Math.min(delay * 2, MAX_RETRY_MS)
            schedule('retry', retryDelayMs ?? delay, start)
          }
        }
      })()
    }
    const queued: SharedReadFrame[] = []
    let wake: (() => void) | undefined
    let ended = false
    let failure: Error | undefined
    const subscriber: Subscriber = {
      waitingForBaseline: owner.attempt?.served === true,
      ...(onRetry && { onRetry }),
      offer: frame => {
        if (queued.length >= MAX_QUEUED_FRAMES) {
          subscriber.clear()
          subscriber.close(new Error('shared relay stream consumer is too slow'))
        } else {
          queued.push(frame)
          wake?.()
        }
      },
      clear: () => { queued.length = 0 },
      close: error => {
        if (ended) return
        ended = true
        failure = error
        owner.subscribers.delete(subscriber)
        if (owner.subscribers.size === 0) {
          clearTimer()
          owner.deliveryController?.abort()
          forget()
        } else if (owner.timerKind === 'join' && ![...owner.subscribers].some(member => member.waitingForBaseline)) {
          clearTimer()
        }
        wake?.()
      },
    }
    const abort = (): void => { subscriber.clear(); subscriber.close() }
    if (owner.subscribers.size === 0 && owner.attempt === undefined) {
      owner.unsubscribe = client.subscribe(() => {
        if (!authorized()) retire()
        else if (client.state === 'online') start()
      })
    }
    owner.subscribers.add(subscriber)
    if (owner.timerKind === 'retry') onRetry?.()
    signal.addEventListener('abort', abort, { once: true })
    if (subscriber.waitingForBaseline) schedule('join', JOIN_DELAY_MS, () => {
      const prior = owner.attempt
      if (prior === undefined) return
      prior.rotating = true
      for (const member of owner.subscribers) member.clear()
      prior.controller.abort()
    })
    start()
    try {
      while (!signal.aborted && authorized()) {
        const frame = queued.shift()
        if (frame !== undefined) {
          if (frame.current()) yield frame
          continue
        }
        if (failure !== undefined) throw failure
        if (ended) return
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    } finally {
      signal.removeEventListener('abort', abort)
      abort()
    }
  }
}
