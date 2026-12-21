/**
 * In-flight retrieval coordinator for remote session history.
 *
 * The coordinator is deliberately independent of the relay interceptor and
 * the relay client. Callers inject three fetchers:
 *
 * - `fetchPage`: one `session/page` fetch;
 * - `fetchColdSafeSnapshot`: one cold-safe single-frame snapshot pull (never a
 *   foreground `session/follow` stream and never an `activate: true` stream);
 * - `revalidate`: one background revalidation fetch (snapshot or page).
 *
 * Each operation kind has its own dedup key namespace, so a cold-safe
 * snapshot request can never satisfy a page fetch or a revalidation (and vice
 * versa). Concurrent callers for the same key share one in-flight operation:
 *
 * - Subscribers are reference-counted: aborting one subscriber rejects only
 *   that subscriber and leaves the shared fetch alive for the others.
 * - When the last subscriber cancels, the coordinator aborts the fetch signal
 *   and forgets the operation.
 * - The operation that created a map entry owns it; settling an operation
 *   only removes the entry when that same operation still owns it. A late
 *   response from an abandoned/fenced/superseded operation is discarded and
 *   reported through `onDiscard` instead of resolving subscribers or touching
 *   a newer operation with the same key.
 * - Namespace and generation fences (`fenceNamespace`, `fenceServer`,
 *   `fenceAll`, `dispose`, or an injected `isNamespaceCurrent`) abort active
 *   operations, reject their subscribers with `code: 'fenced'`/`'disposed'`,
 *   and discard any late fetch settlement. Explicit `generation` values let
 *   a stale caller fail closed instead of joining a newer generation.
 */

import {
  canonicalizeHistoryPageParams,
  historyNamespaceKey,
  historyPageParamsKey,
  isHistoryNamespace,
  normalizeHistoryAddressSelector,
  type HistoryAddressIdentity,
  type HistoryAddressSelector,
  type HistoryNamespace,
  type HistoryPageCanonicalParams,
} from './history-types.js'
import { isPlainObject as isRecord } from './plain-object.js'

export const HISTORY_RETRIEVAL_KINDS = ['page-fetch', 'cold-safe-snapshot', 'revalidation'] as const

export type HistoryRetrievalKind = (typeof HISTORY_RETRIEVAL_KINDS)[number]

export type HistoryRetrievalErrorCode =
  | 'invalid-request'
  | 'fenced'
  | 'aborted'
  | 'disposed'
  | 'no-fetcher'

export interface HistoryRetrievalErrorOptions {
  readonly kind?: HistoryRetrievalKind
  readonly key?: string
  readonly cause?: unknown
}

export class HistoryRetrievalError extends Error {
  readonly code: HistoryRetrievalErrorCode
  readonly kind?: HistoryRetrievalKind
  readonly key?: string

  constructor(code: HistoryRetrievalErrorCode, message: string, options: HistoryRetrievalErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'HistoryRetrievalError'
    this.code = code
    this.kind = options.kind
    this.key = options.key
  }
}

export function isHistoryRetrievalError(
  value: unknown,
  code?: HistoryRetrievalErrorCode,
): value is HistoryRetrievalError {
  return value instanceof HistoryRetrievalError && (code === undefined || value.code === code)
}

export type HistoryRetrievalDiscardReason =
  | 'aborted'
  | 'fenced'
  | 'disposed'
  | 'late-ownership'
  | 'namespace-changed'

export interface HistoryRetrievalDiscardEvent {
  readonly operationId: number
  readonly key: string
  readonly kind: HistoryRetrievalKind
  readonly namespaceKey: string
  readonly generation: number
  readonly reason: HistoryRetrievalDiscardReason
  readonly outcome: 'resolved' | 'rejected'
}

export interface HistoryRetrievalClock {
  now(): number
}

export interface HistoryRetrievalSubscriberOptions {
  readonly signal?: AbortSignal
}

export interface HistoryRetrievalContextFields {
  readonly key: string
  readonly operationId: number
  readonly namespace: HistoryNamespace
  readonly namespaceKey: string
  readonly generation: number
  readonly startedAt: number
  readonly address: HistoryAddressSelector
  readonly identity: HistoryAddressIdentity
}

export interface HistoryPageFetchContext extends HistoryRetrievalContextFields {
  readonly kind: 'page-fetch'
  readonly params: HistoryPageCanonicalParams
  readonly throughSeq?: number
  readonly headerFingerprint?: string
  readonly variant?: string
  readonly payload?: unknown
}

export interface HistoryRetrievalTurnWindow {
  readonly minMessages?: number
  readonly minTurns?: number
}

export interface HistoryColdSafeSnapshotContext extends HistoryRetrievalContextFields {
  readonly kind: 'cold-safe-snapshot'
  readonly knownCursor?: number
  readonly maxMessages?: number
  readonly minMessages?: number
  readonly minTurns?: number
  readonly assistantStream?: boolean
  readonly variant?: string
  readonly payload?: unknown
}

export type HistoryRevalidationTarget = 'page' | 'snapshot'

export interface HistoryRevalidationContext extends HistoryRetrievalContextFields {
  readonly kind: 'revalidation'
  readonly target: HistoryRevalidationTarget
  readonly knownCursor?: number
  readonly headerFingerprint?: string
  readonly params?: HistoryPageCanonicalParams
  readonly maxMessages?: number
  readonly minMessages?: number
  readonly minTurns?: number
  readonly assistantStream?: boolean
  readonly variant?: string
  readonly payload?: unknown
}

export interface HistoryPageFetchKeyOptions {
  readonly throughSeq?: number
  readonly headerFingerprint?: string
  readonly variant?: string
}

export interface HistoryPageFetchRequest extends HistoryPageFetchKeyOptions {
  readonly namespace: HistoryNamespace
  readonly address: HistoryAddressSelector | string
  readonly params?: HistoryPageCanonicalParams | Readonly<Record<string, unknown>>
  readonly payload?: unknown
  readonly generation?: number
}

export interface HistoryColdSafeSnapshotKeyOptions {
  readonly knownCursor?: number
  readonly maxMessages?: number
  readonly minMessages?: number
  readonly minTurns?: number
  readonly turnWindow?: HistoryRetrievalTurnWindow
  readonly assistantStream?: boolean
  readonly variant?: string
}

export interface HistoryColdSafeSnapshotRequest extends HistoryColdSafeSnapshotKeyOptions {
  readonly namespace: HistoryNamespace
  readonly address: HistoryAddressSelector | string
  readonly payload?: unknown
  readonly generation?: number
}

export interface HistoryRevalidationKeyOptions {
  readonly target?: HistoryRevalidationTarget
  readonly knownCursor?: number
  readonly headerFingerprint?: string
  readonly params?: HistoryPageCanonicalParams | Readonly<Record<string, unknown>>
  readonly maxMessages?: number
  readonly minMessages?: number
  readonly minTurns?: number
  readonly turnWindow?: HistoryRetrievalTurnWindow
  readonly assistantStream?: boolean
  readonly variant?: string
}

export interface HistoryRevalidationRequest extends HistoryRevalidationKeyOptions {
  readonly namespace: HistoryNamespace
  readonly address: HistoryAddressSelector | string
  readonly payload?: unknown
  readonly generation?: number
}

export type HistoryRetrievalFetcher<TContext, TResult> =
  (context: TContext, signal: AbortSignal) => TResult | Promise<TResult>

export interface HistoryRetrievalCoordinatorOptions<
  TPage = unknown,
  TSnapshot = unknown,
  TRevalidation = unknown,
> {
  /** Performs one page fetch. Receives the coordinator-owned AbortSignal. */
  readonly fetchPage?: HistoryRetrievalFetcher<HistoryPageFetchContext, TPage>
  /**
   * Performs one cold-safe snapshot pull (for example `fetchSessionSnapshot`).
   * Must not open an `activate: true` foreground stream.
   */
  readonly fetchColdSafeSnapshot?: HistoryRetrievalFetcher<HistoryColdSafeSnapshotContext, TSnapshot>
  /** Performs one background snapshot/page revalidation fetch. */
  readonly revalidate?: HistoryRetrievalFetcher<HistoryRevalidationContext, TRevalidation>
  /** Optional live-namespace check; `false` (or a throw) fails closed as fenced. */
  readonly isNamespaceCurrent?: (namespace: HistoryNamespace) => boolean
  /** Injectable clock used for operation `startedAt` timestamps. */
  readonly clock?: HistoryRetrievalClock
  /** Observes late fetch settlements that were discarded instead of delivered. */
  readonly onDiscard?: (event: HistoryRetrievalDiscardEvent) => void
}

export interface HistoryRetrievalInFlightInfo {
  readonly operationId: number
  readonly key: string
  readonly kind: HistoryRetrievalKind
  readonly namespaceKey: string
  readonly generation: number
  readonly subscribers: number
  readonly startedAt: number
}

export interface HistoryRetrievalStats {
  readonly disposed: boolean
  readonly inFlightCount: number
  readonly subscriberCount: number
  readonly namespaceCount: number
  readonly discardedLateResponses: number
  readonly inFlight: readonly HistoryRetrievalInFlightInfo[]
}

export interface HistoryRetrievalCoordinator<
  TPage = unknown,
  TSnapshot = unknown,
  TRevalidation = unknown,
> {
  fetchPage(request: HistoryPageFetchRequest, options?: HistoryRetrievalSubscriberOptions): Promise<TPage>
  fetchColdSafeSnapshot(
    request: HistoryColdSafeSnapshotRequest,
    options?: HistoryRetrievalSubscriberOptions,
  ): Promise<TSnapshot>
  revalidate(
    request: HistoryRevalidationRequest,
    options?: HistoryRetrievalSubscriberOptions,
  ): Promise<TRevalidation>
  /** Advance a namespace generation and abort/discard its in-flight operations. */
  fenceNamespace(namespace: HistoryNamespace): number
  /** Advance every known namespace generation for one server. */
  fenceServer(serverId: string): number
  /** Advance every known namespace generation in the coordinator. */
  fenceAll(): number
  /** Current generation for a namespace (starts at 1). */
  generation(namespace: HistoryNamespace): number
  hasInFlight(key: string): boolean
  stats(): HistoryRetrievalStats
  dispose(): void
}

type Normalized<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string }

function normalized<T>(value: T): Normalized<T> {
  return { ok: true, value }
}

function invalid<T = never>(reason: string): Normalized<T> {
  return { ok: false, reason }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isCursorValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1 && !Object.is(value, -0)
}

function normalizeNamespaceInput(value: unknown): HistoryNamespace | undefined {
  if (!isHistoryNamespace(value)) return undefined
  return { serverId: value.serverId, pairingEpoch: value.pairingEpoch }
}

function normalizeAddressInput(value: unknown): HistoryAddressIdentity | undefined {
  if (typeof value === 'string') {
    if (value === '') return undefined
    return normalizeHistoryAddressSelector({ kind: 'session', sessionId: value })
  }
  return normalizeHistoryAddressSelector(value)
}

function normalizeHeaderFingerprint(value: unknown): Normalized<string | undefined> {
  if (value === undefined) return normalized(undefined)
  if (typeof value !== 'string' || value === '') {
    return invalid('headerFingerprint must be a non-empty string')
  }
  return normalized(value)
}

function normalizeVariant(value: unknown): Normalized<string | undefined> {
  if (value === undefined) return normalized(undefined)
  if (typeof value !== 'string' || value === '') {
    return invalid('variant must be a non-empty string')
  }
  return normalized(value)
}

function normalizeGeneration(value: unknown): Normalized<number | undefined> {
  if (value === undefined) return normalized(undefined)
  if (!isPositiveSafeInteger(value)) return invalid('generation must be a positive safe integer')
  return normalized(value)
}

interface NormalizedSnapshotOptions {
  readonly knownCursor?: number
  readonly maxMessages?: number
  readonly minMessages?: number
  readonly minTurns?: number
  readonly assistantStream?: boolean
  readonly variant?: string
}

function normalizeSnapshotOptions(input: Record<string, unknown>): Normalized<NormalizedSnapshotOptions> {
  const rawParams: Record<string, unknown> = {}
  for (const field of ['maxMessages', 'minMessages', 'minTurns', 'turnWindow'] as const) {
    if (input[field] !== undefined) rawParams[field] = input[field]
  }
  const params = canonicalizeHistoryPageParams(rawParams)
  if (params === undefined) return invalid('invalid snapshot window options')
  if (input.knownCursor !== undefined && !isCursorValue(input.knownCursor)) {
    return invalid('knownCursor must be a safe integer >= -1')
  }
  if (input.assistantStream !== undefined && typeof input.assistantStream !== 'boolean') {
    return invalid('assistantStream must be a boolean')
  }
  const variant = normalizeVariant(input.variant)
  if (!variant.ok) return variant
  return normalized({
    ...(input.knownCursor !== undefined ? { knownCursor: input.knownCursor as number } : {}),
    ...(params.maxMessages !== undefined ? { maxMessages: params.maxMessages } : {}),
    ...(params.minMessages !== undefined ? { minMessages: params.minMessages } : {}),
    ...(params.minTurns !== undefined ? { minTurns: params.minTurns } : {}),
    ...(input.assistantStream !== undefined ? { assistantStream: input.assistantStream as boolean } : {}),
    ...(variant.value !== undefined ? { variant: variant.value } : {}),
  })
}

interface NormalizedPageFetch {
  readonly key: string
  readonly namespace: HistoryNamespace
  readonly namespaceKey: string
  readonly identity: HistoryAddressIdentity
  readonly params: HistoryPageCanonicalParams
  readonly throughSeq?: number
  readonly headerFingerprint?: string
  readonly variant?: string
  readonly payload?: unknown
  readonly hasPayload: boolean
  readonly generation?: number
}

function normalizePageFetchFields(input: Record<string, unknown>): Normalized<NormalizedPageFetch> {
  const namespace = normalizeNamespaceInput(input.namespace)
  if (namespace === undefined) return invalid('namespace must be a valid history namespace')
  const identity = normalizeAddressInput(input.address)
  if (identity === undefined) return invalid('address must be a valid history address selector or session id')
  const params = canonicalizeHistoryPageParams(input.params === undefined ? {} : input.params)
  if (params === undefined) return invalid('params must be valid history page params')
  if (input.throughSeq !== undefined && !isCursorValue(input.throughSeq)) {
    return invalid('throughSeq must be a safe integer >= -1')
  }
  const headerFingerprint = normalizeHeaderFingerprint(input.headerFingerprint)
  if (!headerFingerprint.ok) return headerFingerprint
  const variant = normalizeVariant(input.variant)
  if (!variant.ok) return variant
  const generation = normalizeGeneration(input.generation)
  if (!generation.ok) return generation
  const namespaceKey = historyNamespaceKey(namespace)
  const key = JSON.stringify([
    'page-fetch',
    namespaceKey,
    identity.originalSessionId,
    identity.addressKey,
    historyPageParamsKey(params),
    input.throughSeq ?? null,
    headerFingerprint.value ?? null,
    variant.value ?? null,
  ])
  const hasPayload = Object.hasOwn(input, 'payload') && input.payload !== undefined
  return normalized({
    key,
    namespace,
    namespaceKey,
    identity,
    params,
    ...(input.throughSeq !== undefined ? { throughSeq: input.throughSeq as number } : {}),
    ...(headerFingerprint.value !== undefined ? { headerFingerprint: headerFingerprint.value } : {}),
    ...(variant.value !== undefined ? { variant: variant.value } : {}),
    hasPayload,
    ...(hasPayload ? { payload: input.payload } : {}),
    ...(generation.value !== undefined ? { generation: generation.value } : {}),
  })
}

interface NormalizedColdSafeSnapshot {
  readonly key: string
  readonly namespace: HistoryNamespace
  readonly namespaceKey: string
  readonly identity: HistoryAddressIdentity
  readonly options: NormalizedSnapshotOptions
  readonly payload?: unknown
  readonly hasPayload: boolean
  readonly generation?: number
}

function normalizeColdSafeSnapshotFields(input: Record<string, unknown>): Normalized<NormalizedColdSafeSnapshot> {
  const namespace = normalizeNamespaceInput(input.namespace)
  if (namespace === undefined) return invalid('namespace must be a valid history namespace')
  const identity = normalizeAddressInput(input.address)
  if (identity === undefined) return invalid('address must be a valid history address selector or session id')
  const options = normalizeSnapshotOptions(input)
  if (!options.ok) return options
  const generation = normalizeGeneration(input.generation)
  if (!generation.ok) return generation
  const namespaceKey = historyNamespaceKey(namespace)
  const key = JSON.stringify([
    'cold-safe-snapshot',
    namespaceKey,
    identity.originalSessionId,
    identity.addressKey,
    options.value.knownCursor ?? null,
    options.value.maxMessages ?? null,
    options.value.minMessages ?? null,
    options.value.minTurns ?? null,
    options.value.assistantStream ?? null,
    options.value.variant ?? null,
  ])
  const hasPayload = Object.hasOwn(input, 'payload') && input.payload !== undefined
  return normalized({
    key,
    namespace,
    namespaceKey,
    identity,
    options: options.value,
    hasPayload,
    ...(hasPayload ? { payload: input.payload } : {}),
    ...(generation.value !== undefined ? { generation: generation.value } : {}),
  })
}

interface NormalizedRevalidation {
  readonly key: string
  readonly namespace: HistoryNamespace
  readonly namespaceKey: string
  readonly identity: HistoryAddressIdentity
  readonly target: HistoryRevalidationTarget
  readonly headerFingerprint?: string
  readonly params?: HistoryPageCanonicalParams
  readonly options: NormalizedSnapshotOptions
  readonly payload?: unknown
  readonly hasPayload: boolean
  readonly generation?: number
}

function normalizeRevalidationFields(input: Record<string, unknown>): Normalized<NormalizedRevalidation> {
  const namespace = normalizeNamespaceInput(input.namespace)
  if (namespace === undefined) return invalid('namespace must be a valid history namespace')
  const identity = normalizeAddressInput(input.address)
  if (identity === undefined) return invalid('address must be a valid history address selector or session id')
  let target: HistoryRevalidationTarget
  if (input.target === undefined || input.target === 'snapshot') target = 'snapshot'
  else if (input.target === 'page') target = 'page'
  else return invalid('target must be page or snapshot')
  const options = normalizeSnapshotOptions(input)
  if (!options.ok) return options
  const headerFingerprint = normalizeHeaderFingerprint(input.headerFingerprint)
  if (!headerFingerprint.ok) return headerFingerprint
  let params: HistoryPageCanonicalParams | undefined
  if (input.params !== undefined) {
    params = canonicalizeHistoryPageParams(input.params)
    if (params === undefined) return invalid('params must be valid history page params')
  } else if (target === 'page') {
    params = {}
  }
  const generation = normalizeGeneration(input.generation)
  if (!generation.ok) return generation
  const namespaceKey = historyNamespaceKey(namespace)
  const key = JSON.stringify([
    'revalidation',
    namespaceKey,
    identity.originalSessionId,
    identity.addressKey,
    target,
    options.value.knownCursor ?? null,
    headerFingerprint.value ?? null,
    params === undefined ? null : historyPageParamsKey(params),
    options.value.maxMessages ?? null,
    options.value.minMessages ?? null,
    options.value.minTurns ?? null,
    options.value.assistantStream ?? null,
    options.value.variant ?? null,
  ])
  const hasPayload = Object.hasOwn(input, 'payload') && input.payload !== undefined
  return normalized({
    key,
    namespace,
    namespaceKey,
    identity,
    target,
    ...(headerFingerprint.value !== undefined ? { headerFingerprint: headerFingerprint.value } : {}),
    ...(params !== undefined ? { params } : {}),
    options: options.value,
    hasPayload,
    ...(hasPayload ? { payload: input.payload } : {}),
    ...(generation.value !== undefined ? { generation: generation.value } : {}),
  })
}

/**
 * Dedup key for one remote `session/page` fetch. The kind marker keeps it
 * disjoint from cold-safe snapshot and revalidation keys even when namespace,
 * address and params are identical.
 */
export function historyPageFetchDedupKey(
  namespace: HistoryNamespace,
  address: HistoryAddressSelector | string,
  params?: HistoryPageCanonicalParams | Readonly<Record<string, unknown>>,
  options: HistoryPageFetchKeyOptions = {},
): string | undefined {
  if (!isRecord(options)) return undefined
  const result = normalizePageFetchFields({
    ...options,
    namespace,
    address,
    ...(params !== undefined ? { params } : {}),
  })
  return result.ok ? result.value.key : undefined
}

/** Dedup key for one cold-safe snapshot pull (never a foreground stream). */
export function historyColdSafeSnapshotDedupKey(
  namespace: HistoryNamespace,
  address: HistoryAddressSelector | string,
  options: HistoryColdSafeSnapshotKeyOptions = {},
): string | undefined {
  if (!isRecord(options)) return undefined
  const result = normalizeColdSafeSnapshotFields({ ...options, namespace, address })
  return result.ok ? result.value.key : undefined
}

/** Dedup key for one background revalidation fetch (snapshot or page target). */
export function historyRevalidationDedupKey(
  namespace: HistoryNamespace,
  address: HistoryAddressSelector | string,
  options: HistoryRevalidationKeyOptions = {},
): string | undefined {
  if (!isRecord(options)) return undefined
  const result = normalizeRevalidationFields({ ...options, namespace, address })
  return result.ok ? result.value.key : undefined
}

type OperationStatus = 'active' | 'settled' | 'abandoned' | 'fenced' | 'disposed' | 'stale'

interface InternalSubscriber {
  resolve(value: unknown): void
  reject(error: unknown): void
  cleanup(): void
  done: boolean
}

interface InternalOperation {
  readonly operationId: number
  readonly key: string
  readonly kind: HistoryRetrievalKind
  readonly namespace: HistoryNamespace
  readonly namespaceKey: string
  readonly generation: number
  readonly controller: AbortController
  readonly subscribers: Set<InternalSubscriber>
  readonly startedAt: number
  status: OperationStatus
  discardReason?: HistoryRetrievalDiscardReason
  discardRecorded: boolean
}

interface NamespaceState {
  readonly namespace: HistoryNamespace
  readonly namespaceKey: string
  readonly serverId: string
  generation: number
}

function invalidRequestError(kind: HistoryRetrievalKind, reason: string): HistoryRetrievalError {
  return new HistoryRetrievalError('invalid-request', `invalid ${kind} request: ${reason}`, { kind })
}

function fencedError(kind: HistoryRetrievalKind, key: string): HistoryRetrievalError {
  return new HistoryRetrievalError(
    'fenced',
    'history retrieval fenced by a newer namespace generation',
    { kind, key },
  )
}

function abortedError(kind: HistoryRetrievalKind, key: string, cause?: unknown): HistoryRetrievalError {
  return new HistoryRetrievalError('aborted', 'history retrieval subscriber aborted', {
    kind,
    key,
    ...(cause !== undefined ? { cause } : {}),
  })
}

function disposedError(kind: HistoryRetrievalKind, key: string): HistoryRetrievalError {
  return new HistoryRetrievalError('disposed', 'history retrieval coordinator disposed', { kind, key })
}

function noFetcherError(kind: HistoryRetrievalKind, key: string): HistoryRetrievalError {
  return new HistoryRetrievalError('no-fetcher', `history retrieval has no ${kind} fetcher`, { kind, key })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createHistoryRetrievalCoordinator<
  TPage = unknown,
  TSnapshot = unknown,
  TRevalidation = unknown,
>(
  options: HistoryRetrievalCoordinatorOptions<TPage, TSnapshot, TRevalidation> = {},
): HistoryRetrievalCoordinator<TPage, TSnapshot, TRevalidation> {
  if (!isRecord(options)) throw new TypeError('options must be an object')

  const namespaceStates = new Map<string, NamespaceState>()
  const inFlight = new Map<string, InternalOperation>()
  let nextOperationId = 1
  let discardedLateResponses = 0
  let disposed = false

  function currentTime(): number {
    if (options.clock === undefined) return Date.now()
    const value = options.clock.now()
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }

  function namespaceIsCurrent(namespace: HistoryNamespace): boolean {
    const hook = options.isNamespaceCurrent
    if (hook === undefined) return true
    try {
      return hook({ serverId: namespace.serverId, pairingEpoch: namespace.pairingEpoch }) === true
    } catch {
      return false
    }
  }

  function removeOwnedOperation(op: InternalOperation): boolean {
    if (inFlight.get(op.key) !== op) return false
    inFlight.delete(op.key)
    return true
  }

  function discardReasonForStatus(status: OperationStatus): HistoryRetrievalDiscardReason {
    switch (status) {
      case 'abandoned':
        return 'aborted'
      case 'fenced':
        return 'fenced'
      case 'disposed':
        return 'disposed'
      case 'stale':
        return 'late-ownership'
      default:
        return 'aborted'
    }
  }

  function recordDiscard(op: InternalOperation, outcome: 'resolved' | 'rejected'): void {
    if (op.discardRecorded) return
    op.discardRecorded = true
    discardedLateResponses += 1
    const event: HistoryRetrievalDiscardEvent = {
      operationId: op.operationId,
      key: op.key,
      kind: op.kind,
      namespaceKey: op.namespaceKey,
      generation: op.generation,
      reason: op.discardReason ?? discardReasonForStatus(op.status),
      outcome,
    }
    try {
      options.onDiscard?.(event)
    } catch {
    }
  }

  function deactivateOperation(
    op: InternalOperation,
    status: 'abandoned' | 'fenced' | 'disposed' | 'stale',
    error: HistoryRetrievalError | undefined,
    discardReason: HistoryRetrievalDiscardReason,
  ): void {
    if (op.status !== 'active') return
    op.status = status
    op.discardReason = discardReason
    removeOwnedOperation(op)
    const subscribers = [...op.subscribers]
    op.subscribers.clear()
    for (const sub of subscribers) {
      if (sub.done) continue
      sub.done = true
      sub.cleanup()
      if (error !== undefined) sub.reject(error)
    }
    try {
      op.controller.abort(error)
    } catch {
    }
  }

  function deactivateMatchingOperations(
    namespaceKey: string,
    status: 'fenced' | 'disposed',
    errorFactory: (op: InternalOperation) => HistoryRetrievalError,
    discardReason: HistoryRetrievalDiscardReason,
  ): number {
    const operations: InternalOperation[] = []
    for (const op of inFlight.values()) {
      if (op.namespaceKey === namespaceKey && op.status === 'active') operations.push(op)
    }
    for (const op of operations) {
      deactivateOperation(op, status, errorFactory(op), discardReason)
    }
    return operations.length
  }

  function attachSubscriber<T>(
    op: InternalOperation,
    subscriberOptions: HistoryRetrievalSubscriberOptions | undefined,
  ): Promise<T> {
    const signal = subscriberOptions?.signal
    if (signal?.aborted === true) {
      return Promise.reject(abortedError(op.kind, op.key, signal.reason))
    }
    return new Promise<T>((resolve, reject) => {
      let listener: (() => void) | undefined
      let listening = false
      const cleanup = (): void => {
        if (listening && listener !== undefined && signal !== undefined) {
          signal.removeEventListener('abort', listener)
        }
        listening = false
        listener = undefined
      }
      const sub: InternalSubscriber = {
        resolve: (value) => resolve(value as T),
        reject,
        cleanup,
        done: false,
      }
      op.subscribers.add(sub)
      if (signal !== undefined) {
        listener = () => {
          if (sub.done) return
          const error = abortedError(op.kind, op.key, signal.reason)
          sub.done = true
          cleanup()
          const removed = op.subscribers.delete(sub)
          sub.reject(error)
          if (removed && op.status === 'active' && op.subscribers.size === 0) {
            deactivateOperation(op, 'abandoned', undefined, 'aborted')
          }
        }
        signal.addEventListener('abort', listener, { once: true })
        listening = true
        if (signal.aborted) listener()
      }
    })
  }

  function finishSubscribers(
    op: InternalOperation,
    fulfilled: boolean,
    value: unknown,
    error: unknown,
  ): void {
    const subscribers = [...op.subscribers]
    op.subscribers.clear()
    for (const sub of subscribers) {
      if (sub.done) continue
      sub.done = true
      sub.cleanup()
      if (fulfilled) sub.resolve(value)
      else sub.reject(error)
    }
  }

  interface CurrentState {
    readonly current: boolean
    readonly reason?: HistoryRetrievalDiscardReason
  }

  function operationCurrentState(op: InternalOperation): CurrentState {
    if (disposed) return { current: false, reason: 'disposed' }
    if (inFlight.get(op.key) !== op) return { current: false, reason: 'late-ownership' }
    const state = namespaceStates.get(op.namespaceKey)
    if (state === undefined || state.generation !== op.generation) return { current: false, reason: 'fenced' }
    if (!namespaceIsCurrent(op.namespace)) return { current: false, reason: 'namespace-changed' }
    return { current: true }
  }

  function discardActiveOperation(op: InternalOperation, reason: HistoryRetrievalDiscardReason): void {
    if (op.status !== 'active') return
    if (reason === 'namespace-changed') {
      const state = namespaceStates.get(op.namespaceKey)
      if (state !== undefined) state.generation += 1
      deactivateMatchingOperations(
        op.namespaceKey,
        'fenced',
        (peer) => fencedError(peer.kind, peer.key),
        'namespace-changed',
      )
      return
    }
    if (reason === 'disposed') {
      deactivateOperation(op, 'disposed', disposedError(op.kind, op.key), 'disposed')
      return
    }
    if (reason === 'fenced') {
      const state = namespaceStates.get(op.namespaceKey)
      if (state !== undefined && state.generation === op.generation) state.generation += 1
      deactivateMatchingOperations(
        op.namespaceKey,
        'fenced',
        (peer) => fencedError(peer.kind, peer.key),
        'fenced',
      )
      return
    }
    deactivateOperation(op, 'stale', fencedError(op.kind, op.key), 'late-ownership')
  }

  function handleFetchFulfilled(op: InternalOperation, value: unknown): void {
    if (op.status !== 'active') {
      recordDiscard(op, 'resolved')
      return
    }
    const current = operationCurrentState(op)
    if (!current.current) {
      discardActiveOperation(op, current.reason ?? 'fenced')
      recordDiscard(op, 'resolved')
      return
    }
    op.status = 'settled'
    removeOwnedOperation(op)
    finishSubscribers(op, true, value, undefined)
  }

  function handleFetchRejected(op: InternalOperation, error: unknown): void {
    if (op.status !== 'active') {
      recordDiscard(op, 'rejected')
      return
    }
    const current = operationCurrentState(op)
    if (!current.current) {
      discardActiveOperation(op, current.reason ?? 'fenced')
      recordDiscard(op, 'rejected')
      return
    }
    op.status = 'settled'
    removeOwnedOperation(op)
    finishSubscribers(op, false, undefined, error)
  }

  function requestOperation<T, TContext>(
    kind: HistoryRetrievalKind,
    key: string,
    namespace: HistoryNamespace,
    namespaceKey: string,
    requestedGeneration: number | undefined,
    fetcher: HistoryRetrievalFetcher<TContext, T> | undefined,
    buildContext: (operationId: number, startedAt: number, generation: number) => TContext,
    subscriberOptions: HistoryRetrievalSubscriberOptions | undefined,
  ): Promise<T> {
    if (disposed) return Promise.reject(disposedError(kind, key))
    if (subscriberOptions?.signal?.aborted === true) {
      return Promise.reject(abortedError(kind, key, subscriberOptions.signal.reason))
    }
    let state = namespaceStates.get(namespaceKey)
    if (state === undefined) {
      state = {
        namespace: { serverId: namespace.serverId, pairingEpoch: namespace.pairingEpoch },
        namespaceKey,
        serverId: namespace.serverId,
        generation: 1,
      }
      namespaceStates.set(namespaceKey, state)
    }
    const generation = requestedGeneration ?? state.generation
    if (generation !== state.generation) return Promise.reject(fencedError(kind, key))
    if (!namespaceIsCurrent(state.namespace)) {
      state.generation += 1
      deactivateMatchingOperations(namespaceKey, 'fenced', (op) => fencedError(op.kind, op.key), 'namespace-changed')
      return Promise.reject(fencedError(kind, key))
    }

    let existing = inFlight.get(key)
    if (existing !== undefined && (existing.status !== 'active' || existing.generation !== generation)) {
      if (inFlight.get(key) === existing) inFlight.delete(key)
      existing = undefined
    }
    if (existing !== undefined) {
      return attachSubscriber<T>(existing, subscriberOptions)
    }
    if (fetcher === undefined) return Promise.reject(noFetcherError(kind, key))

    const operationId = nextOperationId
    nextOperationId += 1
    const startedAt = currentTime()
    const controller = new AbortController()
    const op: InternalOperation = {
      operationId,
      key,
      kind,
      namespace: { serverId: namespace.serverId, pairingEpoch: namespace.pairingEpoch },
      namespaceKey,
      generation,
      controller,
      subscribers: new Set(),
      startedAt,
      status: 'active',
      discardRecorded: false,
    }
    inFlight.set(key, op)
    const resultPromise = attachSubscriber<T>(op, subscriberOptions)
    if (op.status !== 'active') return resultPromise

    const context = buildContext(operationId, startedAt, generation)
    let outcome: Promise<unknown>
    try {
      outcome = Promise.resolve(fetcher(context, controller.signal))
    } catch (error) {
      outcome = Promise.reject(error)
    }
    outcome.then(
      (value) => {
        handleFetchFulfilled(op, value)
      },
      (error) => {
        handleFetchRejected(op, error)
      },
    )
    return resultPromise
  }

  function fetchPage(
    request: HistoryPageFetchRequest,
    subscriberOptions?: HistoryRetrievalSubscriberOptions,
  ): Promise<TPage> {
    try {
      if (!isRecord(request)) return Promise.reject(invalidRequestError('page-fetch', 'request must be an object'))
      const result = normalizePageFetchFields(request)
      if (!result.ok) return Promise.reject(invalidRequestError('page-fetch', result.reason))
      const value = result.value
      return requestOperation<TPage, HistoryPageFetchContext>(
        'page-fetch',
        value.key,
        value.namespace,
        value.namespaceKey,
        value.generation,
        options.fetchPage,
        (operationId, startedAt, generation) => ({
          kind: 'page-fetch',
          key: value.key,
          operationId,
          namespace: value.namespace,
          namespaceKey: value.namespaceKey,
          generation,
          startedAt,
          address: value.identity.address,
          identity: value.identity,
          params: value.params,
          ...(value.throughSeq !== undefined ? { throughSeq: value.throughSeq } : {}),
          ...(value.headerFingerprint !== undefined ? { headerFingerprint: value.headerFingerprint } : {}),
          ...(value.variant !== undefined ? { variant: value.variant } : {}),
          ...(value.hasPayload ? { payload: value.payload } : {}),
        }),
        subscriberOptions,
      )
    } catch (error) {
      return Promise.reject(
        error instanceof HistoryRetrievalError
          ? error
          : invalidRequestError('page-fetch', messageOf(error)),
      )
    }
  }

  function fetchColdSafeSnapshot(
    request: HistoryColdSafeSnapshotRequest,
    subscriberOptions?: HistoryRetrievalSubscriberOptions,
  ): Promise<TSnapshot> {
    try {
      if (!isRecord(request)) {
        return Promise.reject(invalidRequestError('cold-safe-snapshot', 'request must be an object'))
      }
      const result = normalizeColdSafeSnapshotFields(request)
      if (!result.ok) return Promise.reject(invalidRequestError('cold-safe-snapshot', result.reason))
      const value = result.value
      return requestOperation<TSnapshot, HistoryColdSafeSnapshotContext>(
        'cold-safe-snapshot',
        value.key,
        value.namespace,
        value.namespaceKey,
        value.generation,
        options.fetchColdSafeSnapshot,
        (operationId, startedAt, generation) => ({
          kind: 'cold-safe-snapshot',
          key: value.key,
          operationId,
          namespace: value.namespace,
          namespaceKey: value.namespaceKey,
          generation,
          startedAt,
          address: value.identity.address,
          identity: value.identity,
          ...(value.options.knownCursor !== undefined ? { knownCursor: value.options.knownCursor } : {}),
          ...(value.options.maxMessages !== undefined ? { maxMessages: value.options.maxMessages } : {}),
          ...(value.options.minMessages !== undefined ? { minMessages: value.options.minMessages } : {}),
          ...(value.options.minTurns !== undefined ? { minTurns: value.options.minTurns } : {}),
          ...(value.options.assistantStream !== undefined ? { assistantStream: value.options.assistantStream } : {}),
          ...(value.options.variant !== undefined ? { variant: value.options.variant } : {}),
          ...(value.hasPayload ? { payload: value.payload } : {}),
        }),
        subscriberOptions,
      )
    } catch (error) {
      return Promise.reject(
        error instanceof HistoryRetrievalError
          ? error
          : invalidRequestError('cold-safe-snapshot', messageOf(error)),
      )
    }
  }

  function revalidate(
    request: HistoryRevalidationRequest,
    subscriberOptions?: HistoryRetrievalSubscriberOptions,
  ): Promise<TRevalidation> {
    try {
      if (!isRecord(request)) return Promise.reject(invalidRequestError('revalidation', 'request must be an object'))
      const result = normalizeRevalidationFields(request)
      if (!result.ok) return Promise.reject(invalidRequestError('revalidation', result.reason))
      const value = result.value
      return requestOperation<TRevalidation, HistoryRevalidationContext>(
        'revalidation',
        value.key,
        value.namespace,
        value.namespaceKey,
        value.generation,
        options.revalidate,
        (operationId, startedAt, generation) => ({
          kind: 'revalidation',
          key: value.key,
          operationId,
          namespace: value.namespace,
          namespaceKey: value.namespaceKey,
          generation,
          startedAt,
          address: value.identity.address,
          identity: value.identity,
          target: value.target,
          ...(value.options.knownCursor !== undefined ? { knownCursor: value.options.knownCursor } : {}),
          ...(value.headerFingerprint !== undefined ? { headerFingerprint: value.headerFingerprint } : {}),
          ...(value.params !== undefined ? { params: value.params } : {}),
          ...(value.options.maxMessages !== undefined ? { maxMessages: value.options.maxMessages } : {}),
          ...(value.options.minMessages !== undefined ? { minMessages: value.options.minMessages } : {}),
          ...(value.options.minTurns !== undefined ? { minTurns: value.options.minTurns } : {}),
          ...(value.options.assistantStream !== undefined ? { assistantStream: value.options.assistantStream } : {}),
          ...(value.options.variant !== undefined ? { variant: value.options.variant } : {}),
          ...(value.hasPayload ? { payload: value.payload } : {}),
        }),
        subscriberOptions,
      )
    } catch (error) {
      return Promise.reject(
        error instanceof HistoryRetrievalError
          ? error
          : invalidRequestError('revalidation', messageOf(error)),
      )
    }
  }

  function fenceNamespace(namespaceInput: HistoryNamespace): number {
    if (!isHistoryNamespace(namespaceInput)) {
      throw new TypeError('fenceNamespace requires a valid history namespace')
    }
    if (disposed) return 0
    const namespace = { serverId: namespaceInput.serverId, pairingEpoch: namespaceInput.pairingEpoch }
    const namespaceKey = historyNamespaceKey(namespace)
    let state = namespaceStates.get(namespaceKey)
    if (state === undefined) {
      state = { namespace, namespaceKey, serverId: namespace.serverId, generation: 1 }
      namespaceStates.set(namespaceKey, state)
    }
    state.generation += 1
    deactivateMatchingOperations(namespaceKey, 'fenced', (op) => fencedError(op.kind, op.key), 'fenced')
    return state.generation
  }

  function fenceServer(serverId: string): number {
    if (typeof serverId !== 'string' || serverId === '') {
      throw new TypeError('fenceServer requires a non-empty serverId')
    }
    if (disposed) return 0
    const states: NamespaceState[] = []
    for (const state of namespaceStates.values()) {
      if (state.serverId === serverId) states.push(state)
    }
    let fenced = 0
    for (const state of states) {
      state.generation += 1
      deactivateMatchingOperations(state.namespaceKey, 'fenced', (op) => fencedError(op.kind, op.key), 'fenced')
      fenced += 1
    }
    return fenced
  }

  function fenceAll(): number {
    if (disposed) return 0
    const states = [...namespaceStates.values()]
    for (const state of states) {
      state.generation += 1
      deactivateMatchingOperations(state.namespaceKey, 'fenced', (op) => fencedError(op.kind, op.key), 'fenced')
    }
    return states.length
  }

  function generation(namespaceInput: HistoryNamespace): number {
    if (!isHistoryNamespace(namespaceInput)) {
      throw new TypeError('generation requires a valid history namespace')
    }
    const state = namespaceStates.get(historyNamespaceKey(namespaceInput))
    return state?.generation ?? 1
  }

  function hasInFlight(key: string): boolean {
    return typeof key === 'string' && inFlight.has(key)
  }

  function stats(): HistoryRetrievalStats {
    const entries: HistoryRetrievalInFlightInfo[] = []
    let subscriberCount = 0
    for (const op of inFlight.values()) {
      if (op.status !== 'active') continue
      subscriberCount += op.subscribers.size
      entries.push({
        operationId: op.operationId,
        key: op.key,
        kind: op.kind,
        namespaceKey: op.namespaceKey,
        generation: op.generation,
        subscribers: op.subscribers.size,
        startedAt: op.startedAt,
      })
    }
    entries.sort((left, right) => left.operationId - right.operationId)
    return {
      disposed,
      inFlightCount: entries.length,
      subscriberCount,
      namespaceCount: namespaceStates.size,
      discardedLateResponses,
      inFlight: entries,
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    const operations = [...inFlight.values()]
    for (const op of operations) {
      if (op.status === 'active') {
        deactivateOperation(op, 'disposed', disposedError(op.kind, op.key), 'disposed')
      }
    }
    inFlight.clear()
    namespaceStates.clear()
  }

  return {
    fetchPage,
    fetchColdSafeSnapshot,
    revalidate,
    fenceNamespace,
    fenceServer,
    fenceAll,
    generation,
    hasInFlight,
    stats,
    dispose,
  }
}
