/**
 * Pure in-memory cache for remote session snapshots and immutable `session/page`
 * windows (T2: `session-history-store`).
 *
 * Zero disk I/O and zero dependency on DSH internals:
 * - Four-tier quotas: global total bytes (`64 MiB`, snapshots + pages),
 *   per-server snapshot bytes (`24 MiB`), per-session snapshot admission cap
 *   (`8 MiB`, oversized snapshots bypass without evicting warm entries),
 *   per-server session count (`32`), and an independent `session/page`
 *   sub-budget (`16 MiB` / `128` pages, `4 MiB` single-page cap).
 * - Dual-tier LRU: `prewarmed` snapshots are always evicted before `visited`
 *   snapshots; a `visited` session refreshed by prewarm never downgrades.
 * - Contiguous live-stream appending with turn- and `sourceEventSeqs`-safe
 *   prefix trimming at `maxRecordsPerSession` (`600`).
 * - Namespaced `session/page` cache keyed by `HistoryNamespace` + canonical
 *   address + canonical request params, validating format version, range,
 *   dense sequence continuity, overlap consistency and header conflicts.
 * - Injectable clock for offline server TTL (`30 min`) and one-shot handoff
 *   slots (`2,000 ms`) that auto-close unconsumed upstream iterators.
 */

import { isPlainObject as isRecord } from './plain-object.js'
import {
  canonicalizeHistoryPageParams,
  historyNamespaceKey,
  historyPageLookupKey,
  historyPageParamsKey,
  isHistoryNamespace,
  isSupportedHistoryPageFormatVersion,
  matchHistoryNamespace,
  normalizeHistoryAddressSelector,
  normalizeHistoryPageRange,
  type HistoryAddressIdentity,
  type HistoryAddressSelector,
  type HistoryPageCanonicalParams,
  type HistoryPageRange,
  type HistoryPageRecord,
  type HistoryNamespace,
} from './history-types.js'

export const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_BYTES_PER_SERVER = 24 * 1024 * 1024
export const DEFAULT_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_PAGE_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_SINGLE_PAGE_BYTES = 4 * 1024 * 1024
export const DEFAULT_MAX_PAGES = 128
export const DEFAULT_MAX_SESSIONS_PER_SERVER = 32
export const DEFAULT_MAX_RECORDS_PER_SESSION = 600
export const DEFAULT_OFFLINE_TTL_MS = 30 * 60 * 1000
export const DEFAULT_HANDOFF_TTL_MS = 2_000

export type CacheTier = 'visited' | 'prewarmed'

export interface CacheClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const defaultClock: CacheClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    if (typeof timer.unref === 'function') timer.unref()
    return timer
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export type SessionAddressInput =
  | string
  | { kind: 'session'; sessionId: string }
  | { kind: 'subagent'; parentSessionId: string; childSessionId: string; mode?: string }

export interface NormalizedSessionAddress {
  addressKey: string
  sessionId: string
  parentSessionId?: string
  kind: 'session' | 'subagent'
  mode?: string
}

export interface CachedSnapshotFrame {
  type: 'snapshot'
  header?: unknown
  cursor: number
  records: unknown[]
  hasMore: boolean
  projections?: unknown
  assistantStream?: { revision: number }
  [key: string]: unknown
}

export interface CachedSnapshotEntry {
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  tier: CacheTier
  cursor: number
  stale: boolean
  truncatedUnsafe: boolean
  byteLength: number
  snapshot: CachedSnapshotFrame
}

export interface PageCacheKeyParams {
  beforeSeq?: number
  maxMessages?: number
  minMessages?: number
  minTurns?: number
}

export interface HistoryPageCacheLookupOptions {
  /** Live namespace; a rotated or malformed epoch fails closed as a miss. */
  currentNamespace?: HistoryNamespace
  /** Only answer when the cached page belongs to this header/history version. */
  headerFingerprint?: string
}

export interface SnapshotDeltaInput {
  baseCursor: number
  cursor: number
  records: unknown[]
  hasMore?: boolean
  projections?: unknown
  assistantStream?: unknown
}

export interface ClosableIterator {
  return?: () => unknown
}

export interface HandoffPayload {
  snapshot: unknown
  upstreamIterator?: ClosableIterator
  iterator?: ClosableIterator
  upstream?: ClosableIterator
  cleanup?: () => unknown
  [key: string]: unknown
}

export interface SessionHistoryCacheStats {
  totalBytes: number
  snapshotBytes: number
  pageBytes: number
  snapshotCount: number
  pageCount: number
  handoffCount: number
  serverCount: number
  prewarmedCount: number
  visitedCount: number
}

export interface SessionHistoryCacheOptions {
  maxTotalBytes?: number
  maxBytesPerServer?: number
  maxSnapshotBytes?: number
  maxPageBytes?: number
  maxSinglePageBytes?: number
  maxPages?: number
  maxSessionsPerServer?: number
  maxRecordsPerSession?: number
  offlineTtlMs?: number
  handoffTtlMs?: number
  clock?: CacheClock
}

export interface SessionHistoryCache {
  putSnapshot(serverId: string, address: SessionAddressInput, rawSnapshot: unknown, tier: CacheTier): boolean
  getSnapshot(
    serverId: string,
    address: SessionAddressInput,
    options?: { promoteToVisited?: boolean },
  ): CachedSnapshotEntry | undefined
  peekSnapshotMeta(
    serverId: string,
    address: SessionAddressInput,
  ): { cursor: number; stale: boolean; tier: CacheTier } | undefined
  appendRecord(serverId: string, address: SessionAddressInput, event: unknown): boolean
  applyDelta(serverId: string, address: SessionAddressInput, delta: SnapshotDeltaInput): CachedSnapshotFrame | undefined
  updateProjections(serverId: string, address: SessionAddressInput, projections: unknown): boolean
  markStale(serverId: string, address: SessionAddressInput): void
  getPage(
    namespace: HistoryNamespace,
    address: HistoryAddressSelector | SessionAddressInput,
    params?: HistoryPageCanonicalParams | PageCacheKeyParams | unknown,
    options?: HistoryPageCacheLookupOptions,
  ): HistoryPageRecord | undefined
  getPage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams): unknown | undefined
  putPage(record: HistoryPageRecord): boolean
  putPage(namespace: HistoryNamespace, page: HistoryPageRecord): boolean
  putPage(
    namespace: HistoryNamespace,
    address: HistoryAddressSelector | SessionAddressInput,
    params: HistoryPageCanonicalParams | PageCacheKeyParams | unknown,
    page: HistoryPageRecord,
  ): boolean
  putPage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams, value: unknown): boolean
  deletePage(
    namespace: HistoryNamespace,
    address: HistoryAddressSelector | SessionAddressInput,
    params?: HistoryPageCanonicalParams | PageCacheKeyParams | unknown,
  ): boolean
  deletePage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams): boolean
  markServerOffline(serverId: string): void
  markServerOnline(serverId: string): void
  deleteSessionFamily(
    serverId: string | HistoryNamespace,
    rootOrChildId: string,
    childrenOf?: (id: string) => Iterable<string> | undefined,
  ): void
  deleteNamespace(namespace: HistoryNamespace): void
  deleteServer(serverId: string): void
  clearAll(): void
  parkHandoff(serverId: string, address: SessionAddressInput, payload: HandoffPayload): void
  takeHandoff(serverId: string, address: SessionAddressInput): HandoffPayload | undefined
  stats(): SessionHistoryCacheStats
}

/**
 * Normalize a string sessionId or DSH address object (`session` / `subagent`)
 * into a collision-free key while preserving `sessionId` and `parentSessionId`.
 */
export function normalizeSessionAddress(input: unknown): NormalizedSessionAddress | undefined {
  if (typeof input === 'string') {
    if (input === '') return undefined
    return {
      kind: 'session',
      sessionId: input,
      addressKey: `session:${input}`,
    }
  }
  if (!isRecord(input)) return undefined
  if (input.kind === 'session') {
    if (typeof input.sessionId !== 'string' || input.sessionId === '') return undefined
    return {
      kind: 'session',
      sessionId: input.sessionId,
      addressKey: `session:${input.sessionId}`,
    }
  }
  if (input.kind === 'subagent') {
    if (
      typeof input.parentSessionId !== 'string' ||
      input.parentSessionId === '' ||
      typeof input.childSessionId !== 'string' ||
      input.childSessionId === ''
    ) {
      return undefined
    }
    const mode = typeof input.mode === 'string' && input.mode !== '' ? input.mode : undefined
    return {
      kind: 'subagent',
      sessionId: input.childSessionId,
      parentSessionId: input.parentSessionId,
      ...(mode !== undefined ? { mode } : {}),
      addressKey: `subagent:${JSON.stringify([input.parentSessionId, input.childSessionId, mode ?? ''])}`,
    }
  }
  return undefined
}

/**
 * Approximate in-memory weight of an arbitrary JSON-like JS value without
 * paying `JSON.stringify` CPU cost. Protects against cycles and extreme depth.
 */
export function estimateValueBytes(value: unknown, maxDepth = 32): number {
  const seen = new WeakSet<object>()
  const walk = (node: unknown, depth: number): number => {
    if (node === null || node === undefined) return 8
    const t = typeof node
    if (t === 'string') return (node as string).length * 2 + 24
    if (t === 'number' || t === 'boolean' || t === 'symbol' || t === 'function') return 8
    if (t === 'bigint') return 16
    if (typeof node !== 'object') return 8
    const obj = node as object
    if (obj instanceof ArrayBuffer) return obj.byteLength + 32
    if (ArrayBuffer.isView(obj)) return obj.byteLength + 32
    if (depth >= maxDepth) return 64
    if (seen.has(obj)) return 8
    seen.add(obj)
    if (Array.isArray(obj)) {
      let total = 32 + obj.length * 8
      for (let i = 0; i < obj.length; i += 1) {
        total += walk(obj[i], depth + 1)
      }
      return total
    }
    let total = 48
    const entries = Object.entries(obj as Record<string, unknown>)
    for (let i = 0; i < entries.length; i += 1) {
      const [key, val] = entries[i]!
      total += key.length * 2 + 24 + walk(val, depth + 1)
    }
    return total
  }
  return walk(value, 0)
}

function compositeKey(serverId: string, addressKey: string): string {
  return JSON.stringify([serverId, addressKey])
}

function pageCompositeKey(serverId: string, addressKey: string, params: PageCacheKeyParams): string {
  return JSON.stringify([
    serverId,
    addressKey,
    params.beforeSeq ?? null,
    params.maxMessages ?? null,
    params.minMessages ?? null,
    params.minTurns ?? null,
  ])
}

function pageRecordSeq(record: unknown): number | undefined {
  const ev = unwrapRecordEvent(record)
  if (ev === undefined) return undefined
  const seq = ev.seq
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 && !Object.is(seq, -0)
    ? seq
    : undefined
}

/** Structural JSON equality used to compare overlapping cached page records. */
function jsonValuesEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true
  if (depth >= 64 || typeof left !== typeof right) return false
  if (left === null || right === null || typeof left !== 'object') return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonValuesEqual(left[i], right[i], depth + 1)) return false
    }
    return true
  }
  if (Array.isArray(right)) return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  if (leftKeys.length !== Object.keys(rightRecord).length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key)) return false
    if (!jsonValuesEqual(leftRecord[key], rightRecord[key], depth + 1)) return false
  }
  return true
}

function recordsAgreeOnOverlap(
  left: readonly unknown[],
  leftFirst: number,
  right: readonly unknown[],
  rightFirst: number,
): boolean {
  const leftLast = leftFirst + left.length - 1
  const rightLast = rightFirst + right.length - 1
  const overlapStart = Math.max(leftFirst, rightFirst)
  const overlapEnd = Math.min(leftLast, rightLast)
  if (overlapStart > overlapEnd) return true
  for (let seq = overlapStart; seq <= overlapEnd; seq += 1) {
    if (!jsonValuesEqual(left[seq - leftFirst], right[seq - rightFirst])) return false
  }
  return true
}

function rangesOverlap(
  leftFirst: number | undefined,
  leftLast: number | undefined,
  rightFirst: number | undefined,
  rightLast: number | undefined,
): boolean {
  if (leftFirst === undefined || leftLast === undefined || rightFirst === undefined || rightLast === undefined) {
    return false
  }
  return leftFirst <= rightLast && rightFirst <= leftLast
}

function cloneJson<T>(value: T): T | undefined {
  try {
    return structuredClone(value)
  } catch {
    return undefined
  }
}

function isValidSnapshotShape(raw: Record<string, unknown>): boolean {
  return (
    raw.type === 'snapshot' &&
    typeof raw.cursor === 'number' &&
    Number.isSafeInteger(raw.cursor) &&
    raw.cursor >= -1 &&
    Array.isArray(raw.records)
  )
}

function sanitizeSnapshotFrame(raw: Record<string, unknown>): CachedSnapshotFrame {
  const records = (raw.records as unknown[]).slice()
  const cursor = raw.cursor as number
  const hasMore = Boolean(raw.hasMore)
  const out: CachedSnapshotFrame = {
    ...raw,
    type: 'snapshot',
    cursor,
    records,
    hasMore,
  }
  if ('assistantStream' in raw && raw.assistantStream !== undefined) {
    out.assistantStream = { revision: 0 }
  }
  return out
}

function snapshotOverheadBytes(frame: CachedSnapshotFrame): number {
  const { records: _records, ...rest } = frame
  return estimateValueBytes(rest)
}

function unwrapRecordEvent(record: unknown): Record<string, unknown> | undefined {
  if (!isRecord(record)) return undefined
  if (record.type === 'event' && isRecord(record.event)) return record.event
  return record
}

function normalizeWireRecord(record: unknown): { wire: Record<string, unknown>; event: Record<string, unknown> } | undefined {
  if (!isRecord(record)) return undefined
  if (record.type === 'event' && isRecord(record.event)) {
    return { wire: record, event: record.event }
  }
  return { wire: { type: 'event', event: record }, event: record }
}

function isTurnStartRecord(record: unknown): boolean {
  const ev = unwrapRecordEvent(record)
  return ev !== undefined && ev.type === 'turn/start'
}

function seqOfRecord(record: unknown): number | undefined {
  const ev = unwrapRecordEvent(record)
  if (ev === undefined) return undefined
  return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined
}

function sourceSeqBoundsOf(record: unknown): { maxOwn: number; minDep: number } {
  let maxOwn = -Infinity
  let minDep = Infinity
  const ev = unwrapRecordEvent(record)
  if (ev === undefined) return { maxOwn, minDep }
  if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
    maxOwn = Math.max(maxOwn, ev.seq)
  }
  if (Array.isArray(ev.sourceEventSeqs)) {
    for (const item of ev.sourceEventSeqs) {
      if (typeof item === 'number' && Number.isFinite(item)) {
        maxOwn = Math.max(maxOwn, item)
        minDep = Math.min(minDep, item)
      }
    }
  }
  return { maxOwn, minDep }
}

function unrefTimer(handle: unknown): void {
  if (handle !== null && typeof handle === 'object' && typeof (handle as { unref?: unknown }).unref === 'function') {
    ;(handle as { unref: () => void }).unref()
  }
}

function runHandoffCleanup(payload: HandoffPayload): void {
  if (typeof payload.cleanup === 'function') {
    try {
      void Promise.resolve(payload.cleanup()).catch(() => {})
    } catch {
    }
  }
  const iter = payload.upstreamIterator ?? payload.iterator ?? payload.upstream
  if (iter !== undefined && typeof iter.return === 'function') {
    try {
      void Promise.resolve(iter.return()).catch(() => {})
    } catch {
    }
  }
}

interface InternalSnapshotEntry {
  key: string
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  tier: CacheTier
  cursor: number
  stale: boolean
  truncatedUnsafe: boolean
  overheadBytes: number
  recordSizes: number[]
  byteLength: number
  snapshot: CachedSnapshotFrame
}

interface InternalPageEntry {
  key: string
  legacy: boolean
  serverId: string
  pairingEpoch?: string
  namespaceKey?: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  params?: HistoryPageCanonicalParams
  range?: HistoryPageRange
  firstSeq?: number
  lastSeq?: number
  hasMore?: boolean
  headerFingerprint?: string
  byteLength: number
  value?: unknown
  record?: HistoryPageRecord
}

interface ValidatedHistoryPage {
  namespace: HistoryNamespace
  identity: HistoryAddressIdentity
  params: HistoryPageCanonicalParams
  range: HistoryPageRange
  record: HistoryPageRecord
  firstSeq?: number
  lastSeq?: number
  hasMore: boolean
  headerFingerprint: string
  byteLength: number
}

function validateHistoryPageInput(
  namespaceInput: unknown,
  addressInput: unknown,
  paramsInput: unknown,
  pageInput: unknown,
): ValidatedHistoryPage | undefined {
  if (!isHistoryNamespace(namespaceInput)) return undefined
  const namespace: HistoryNamespace = {
    serverId: namespaceInput.serverId,
    pairingEpoch: namespaceInput.pairingEpoch,
  }
  if (!isRecord(pageInput)) return undefined
  const raw = pageInput as Record<string, unknown>
  const formatVersion = raw.formatVersion
  if (!isSupportedHistoryPageFormatVersion(formatVersion)) return undefined
  if (raw.serverId !== namespace.serverId || raw.pairingEpoch !== namespace.pairingEpoch) return undefined

  const recordAddress = normalizeHistoryAddressSelector(raw.address)
  if (recordAddress === undefined) return undefined
  const argumentIdentity = normalizeHistoryAddressSelector(addressInput)
  if (argumentIdentity === undefined) return undefined
  if (
    argumentIdentity.addressKey !== recordAddress.addressKey ||
    argumentIdentity.originalSessionId !== recordAddress.originalSessionId ||
    raw.addressKey !== recordAddress.addressKey ||
    raw.originalSessionId !== recordAddress.originalSessionId
  ) {
    return undefined
  }

  const recordParams = canonicalizeHistoryPageParams(raw.params)
  if (recordParams === undefined) return undefined
  let params: HistoryPageCanonicalParams | undefined
  if (paramsInput === undefined) {
    params = recordParams
  } else {
    params = canonicalizeHistoryPageParams(paramsInput)
    if (params === undefined || historyPageParamsKey(params) !== historyPageParamsKey(recordParams)) {
      return undefined
    }
  }
  if (raw.beforeSeq !== undefined) {
    if (
      typeof raw.beforeSeq !== 'number' ||
      !Number.isSafeInteger(raw.beforeSeq) ||
      raw.beforeSeq < 0 ||
      Object.is(raw.beforeSeq, -0) ||
      raw.beforeSeq !== params.beforeSeq
    ) {
      return undefined
    }
  }

  const range = normalizeHistoryPageRange(raw.range)
  if (range === undefined) return undefined
  if (
    params.beforeSeq !== undefined &&
    range.throughSeq !== undefined &&
    params.beforeSeq > range.throughSeq + 1
  ) {
    return undefined
  }

  if (!Array.isArray(raw.records)) return undefined
  const records = raw.records as unknown[]
  let firstSeq: number | undefined
  let lastSeq: number | undefined
  for (let i = 0; i < records.length; i += 1) {
    const seq = pageRecordSeq(records[i])
    if (seq === undefined) return undefined
    if (i === 0) firstSeq = seq
    else if (seq !== (firstSeq as number) + i) return undefined
    lastSeq = seq
  }
  if (firstSeq !== undefined) {
    if (range.startSeq !== undefined && range.startSeq !== firstSeq) return undefined
    if (range.endSeq !== undefined && range.endSeq !== lastSeq) return undefined
  } else if (range.startSeq !== undefined || range.endSeq !== undefined) {
    return undefined
  }

  if (typeof raw.hasMore !== 'boolean') return undefined
  const hasMore = raw.hasMore
  if (firstSeq === undefined) {
    if (hasMore) return undefined
    if (range.throughSeq !== undefined) {
      const end = Math.min(range.throughSeq + 1, params.beforeSeq ?? range.throughSeq + 1)
      if (end > 0) return undefined
    }
  } else {
    if (hasMore !== firstSeq > 0) return undefined
    if (params.beforeSeq !== undefined && (lastSeq as number) >= params.beforeSeq) return undefined
    if (range.throughSeq !== undefined) {
      const end = Math.min(range.throughSeq + 1, params.beforeSeq ?? range.throughSeq + 1)
      if (lastSeq !== end - 1) return undefined
    }
  }

  if (typeof raw.headerFingerprint !== 'string' || raw.headerFingerprint === '') return undefined
  if (typeof raw.writtenAt !== 'number' || !Number.isSafeInteger(raw.writtenAt) || raw.writtenAt < 0) return undefined

  const stored: HistoryPageRecord = {
    formatVersion,
    serverId: namespace.serverId,
    pairingEpoch: namespace.pairingEpoch,
    originalSessionId: argumentIdentity.originalSessionId,
    address: argumentIdentity.address,
    addressKey: argumentIdentity.addressKey,
    ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
    params,
    range,
    records: records.slice(),
    hasMore,
    writtenAt: raw.writtenAt,
    headerFingerprint: raw.headerFingerprint,
  }
  const cloned = cloneJson(stored)
  if (cloned === undefined) return undefined

  return {
    namespace,
    identity: argumentIdentity,
    params,
    range,
    record: cloned,
    ...(firstSeq !== undefined ? { firstSeq, lastSeq } : {}),
    hasMore,
    headerFingerprint: raw.headerFingerprint,
    byteLength: estimateValueBytes(cloned),
  }
}

interface InternalHandoffSlot {
  key: string
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  payload: HandoffPayload
  timer: unknown
}

export function createSessionHistoryCache(options: SessionHistoryCacheOptions = {}): SessionHistoryCache {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxBytesPerServer = options.maxBytesPerServer ?? DEFAULT_MAX_BYTES_PER_SERVER
  const maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES
  const maxPageBytes = options.maxPageBytes ?? DEFAULT_MAX_PAGE_BYTES
  const maxSinglePageBytes = options.maxSinglePageBytes ?? DEFAULT_MAX_SINGLE_PAGE_BYTES
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const maxSessionsPerServer = options.maxSessionsPerServer ?? DEFAULT_MAX_SESSIONS_PER_SERVER
  const maxRecordsPerSession = options.maxRecordsPerSession ?? DEFAULT_MAX_RECORDS_PER_SESSION
  const offlineTtlMs = options.offlineTtlMs ?? DEFAULT_OFFLINE_TTL_MS
  const handoffTtlMs = options.handoffTtlMs ?? DEFAULT_HANDOFF_TTL_MS
  const clock = options.clock ?? defaultClock

  const snapshots = new Map<string, InternalSnapshotEntry>()
  const serverSnapshotMaps = new Map<string, Map<string, InternalSnapshotEntry>>()
  const serverBytes = new Map<string, number>()
  const pages = new Map<string, InternalPageEntry>()
  const handoffs = new Map<string, InternalHandoffSlot>()
  const offlineTimers = new Map<string, unknown>()

  let snapshotBytesTotal = 0
  let pageBytesTotal = 0
  let prewarmedCount = 0
  let visitedCount = 0

  function touchSnapshotLru(entry: InternalSnapshotEntry): void {
    snapshots.delete(entry.key)
    snapshots.set(entry.key, entry)
    const srvMap = serverSnapshotMaps.get(entry.serverId)
    if (srvMap !== undefined) {
      srvMap.delete(entry.key)
      srvMap.set(entry.key, entry)
    }
  }

  function touchPageLru(entry: InternalPageEntry): void {
    pages.delete(entry.key)
    pages.set(entry.key, entry)
  }

  function removeSnapshot(entry: InternalSnapshotEntry): void {
    if (!snapshots.delete(entry.key)) return
    snapshotBytesTotal -= entry.byteLength
    if (entry.tier === 'prewarmed') prewarmedCount -= 1
    else visitedCount -= 1
    const srvMap = serverSnapshotMaps.get(entry.serverId)
    if (srvMap !== undefined) {
      srvMap.delete(entry.key)
      if (srvMap.size === 0) serverSnapshotMaps.delete(entry.serverId)
    }
    const nextSrvBytes = (serverBytes.get(entry.serverId) ?? 0) - entry.byteLength
    if (nextSrvBytes <= 0) serverBytes.delete(entry.serverId)
    else serverBytes.set(entry.serverId, nextSrvBytes)
  }

  function removePage(entry: InternalPageEntry): void {
    if (!pages.delete(entry.key)) return
    pageBytesTotal -= entry.byteLength
  }

  function findEvictableSnapshot(
    map: Map<string, InternalSnapshotEntry>,
    tier: CacheTier,
    protectedKey?: string,
  ): InternalSnapshotEntry | undefined {
    for (const entry of map.values()) {
      if (entry.key !== protectedKey && entry.tier === tier) return entry
    }
    return undefined
  }

  function findEvictablePage(protectedKey?: string): InternalPageEntry | undefined {
    for (const entry of pages.values()) {
      if (entry.key !== protectedKey) return entry
    }
    return undefined
  }

  function evictOneFromServer(serverId: string, protectedKey?: string): boolean {
    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap === undefined) return false
    const victim =
      findEvictableSnapshot(srvMap, 'prewarmed', protectedKey) ??
      findEvictableSnapshot(srvMap, 'visited', protectedKey)
    if (victim === undefined) return false
    removeSnapshot(victim)
    return true
  }

  function enforceServerSnapshotQuotas(serverId: string, protectedKey?: string): void {
    while ((serverSnapshotMaps.get(serverId)?.size ?? 0) > maxSessionsPerServer) {
      if (!evictOneFromServer(serverId, protectedKey)) break
    }
    while ((serverBytes.get(serverId) ?? 0) > maxBytesPerServer) {
      if (!evictOneFromServer(serverId, protectedKey)) break
    }
  }

  function enforcePageSubBudget(protectedPageKey?: string): void {
    while (pages.size > maxPages || pageBytesTotal > maxPageBytes) {
      const victim = findEvictablePage(protectedPageKey)
      if (victim === undefined) break
      removePage(victim)
    }
  }

  function enforceGlobalQuota(protectedSnapshotKey?: string, protectedPageKey?: string): void {
    while (snapshotBytesTotal + pageBytesTotal > maxTotalBytes) {
      const prewarmVictim = findEvictableSnapshot(snapshots, 'prewarmed', protectedSnapshotKey)
      if (prewarmVictim !== undefined) {
        removeSnapshot(prewarmVictim)
        continue
      }
      const pageVictim = findEvictablePage(protectedPageKey)
      if (pageVictim !== undefined) {
        removePage(pageVictim)
        continue
      }
      const visitedVictim = findEvictableSnapshot(snapshots, 'visited', protectedSnapshotKey)
      if (visitedVictim !== undefined) {
        removeSnapshot(visitedVictim)
        continue
      }
      break
    }
  }

  function adjustSnapshotBytes(entry: InternalSnapshotEntry, deltaBytes: number): void {
    if (deltaBytes === 0) return
    entry.byteLength += deltaBytes
    snapshotBytesTotal += deltaBytes
    const nextSrvBytes = (serverBytes.get(entry.serverId) ?? 0) + deltaBytes
    if (nextSrvBytes <= 0) serverBytes.delete(entry.serverId)
    else serverBytes.set(entry.serverId, nextSrvBytes)
  }

  /**
   * Trim prefix records when `records.length > maxRecordsPerSession` along the
   * earliest `turn/start` that does not sever `sourceEventSeqs` references of
   * retained records; falls back to the earliest `sourceEventSeqs`-safe cut if
   * the whole window belongs to a single turn, or `minDrop` as last resort.
   */
  function trimEntryRecords(entry: InternalSnapshotEntry): void {
    const records = entry.snapshot.records
    const len = records.length
    if (len <= maxRecordsPerSession) return
    const minDrop = len - maxRecordsPerSession

    const prefixMaxSeq = new Array<number>(len)
    let runningMax = -Infinity
    for (let i = 0; i < len; i += 1) {
      const { maxOwn } = sourceSeqBoundsOf(records[i])
      if (maxOwn > runningMax) runningMax = maxOwn
      prefixMaxSeq[i] = runningMax
    }

    const suffixMinDep = new Array<number>(len)
    let runningMin = Infinity
    for (let i = len - 1; i >= 0; i -= 1) {
      const { minDep } = sourceSeqBoundsOf(records[i])
      if (minDep < runningMin) runningMin = minDep
      suffixMinDep[i] = runningMin
    }

    const isSafeCut = (cut: number): boolean => suffixMinDep[cut]! > prefixMaxSeq[cut - 1]!

    let chosenCut = -1
    for (let cut = minDrop; cut < len; cut += 1) {
      if (isTurnStartRecord(records[cut]) && isSafeCut(cut)) {
        chosenCut = cut
        break
      }
    }
    if (chosenCut === -1) {
      for (let cut = minDrop; cut < len; cut += 1) {
        if (isSafeCut(cut)) {
          chosenCut = cut
          break
        }
      }
    }
    if (chosenCut === -1) {
      chosenCut = minDrop
      entry.truncatedUnsafe = true
    }

    let removedBytes = 0
    for (let i = 0; i < chosenCut; i += 1) {
      removedBytes += entry.recordSizes[i] ?? 0
    }
    entry.snapshot.records = records.slice(chosenCut)
    entry.recordSizes = entry.recordSizes.slice(chosenCut)
    entry.snapshot.hasMore = true
    adjustSnapshotBytes(entry, -removedBytes)
  }

  function snapshotView(entry: InternalSnapshotEntry): CachedSnapshotEntry {
    return {
      serverId: entry.serverId,
      addressKey: entry.addressKey,
      sessionId: entry.sessionId,
      ...(entry.parentSessionId !== undefined ? { parentSessionId: entry.parentSessionId } : {}),
      tier: entry.tier,
      cursor: entry.cursor,
      stale: entry.stale,
      truncatedUnsafe: entry.truncatedUnsafe,
      byteLength: entry.byteLength,
      snapshot: {
        ...entry.snapshot,
        records: entry.snapshot.records.slice(),
      },
    }
  }

  function putSnapshot(
    serverId: string,
    address: SessionAddressInput,
    rawSnapshot: unknown,
    tier: CacheTier,
  ): boolean {
    if (typeof serverId !== 'string' || serverId === '' || !isRecord(rawSnapshot) || !isValidSnapshotShape(rawSnapshot)) {
      return false
    }
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false

    const sanitized = sanitizeSnapshotFrame(rawSnapshot)
    const overheadBytes = snapshotOverheadBytes(sanitized)
    const recordSizes = new Array<number>(sanitized.records.length)
    let recordsBytes = 0
    for (let i = 0; i < sanitized.records.length; i += 1) {
      const sz = estimateValueBytes(sanitized.records[i])
      recordSizes[i] = sz
      recordsBytes += sz
    }
    const byteLength = overheadBytes + recordsBytes

    const key = compositeKey(serverId, norm.addressKey)
    const existing = snapshots.get(key)
    if (byteLength > maxSnapshotBytes || byteLength > maxBytesPerServer || byteLength > maxTotalBytes) {
      if (existing !== undefined) removeSnapshot(existing)
      return false
    }

    let effectiveTier: CacheTier = tier
    if (existing !== undefined) {
      if (existing.tier === 'visited') effectiveTier = 'visited'
      removeSnapshot(existing)
    }

    const entry: InternalSnapshotEntry = {
      key,
      serverId,
      addressKey: norm.addressKey,
      sessionId: norm.sessionId,
      ...(norm.parentSessionId !== undefined ? { parentSessionId: norm.parentSessionId } : {}),
      tier: effectiveTier,
      cursor: sanitized.cursor,
      stale: false,
      truncatedUnsafe: false,
      overheadBytes,
      recordSizes,
      byteLength,
      snapshot: sanitized,
    }

    snapshots.set(key, entry)
    let srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap === undefined) {
      srvMap = new Map()
      serverSnapshotMaps.set(serverId, srvMap)
    }
    srvMap.set(key, entry)
    serverBytes.set(serverId, (serverBytes.get(serverId) ?? 0) + byteLength)
    snapshotBytesTotal += byteLength
    if (effectiveTier === 'prewarmed') prewarmedCount += 1
    else visitedCount += 1

    enforceServerSnapshotQuotas(serverId, key)
    enforceGlobalQuota(key, undefined)
    return true
  }

  function getSnapshot(
    serverId: string,
    address: SessionAddressInput,
    opts?: { promoteToVisited?: boolean },
  ): CachedSnapshotEntry | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined) return undefined
    if (opts?.promoteToVisited === true && entry.tier === 'prewarmed') {
      entry.tier = 'visited'
      prewarmedCount -= 1
      visitedCount += 1
    }
    touchSnapshotLru(entry)
    return snapshotView(entry)
  }

  function peekSnapshotMeta(
    serverId: string,
    address: SessionAddressInput,
  ): { cursor: number; stale: boolean; tier: CacheTier } | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined) return undefined
    return { cursor: entry.cursor, stale: entry.stale, tier: entry.tier }
  }

  function appendRecord(serverId: string, address: SessionAddressInput, event: unknown): boolean {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined || entry.stale) return false

    const normalized = normalizeWireRecord(event)
    const seq = normalized !== undefined ? seqOfRecord(normalized.wire) : undefined
    if (normalized === undefined || seq === undefined) {
      entry.stale = true
      return false
    }
    if (seq <= entry.cursor) {
      return true
    }
    if (seq > entry.cursor + 1) {
      entry.stale = true
      return false
    }

    const recSize = estimateValueBytes(normalized.wire)
    entry.snapshot.records.push(normalized.wire)
    entry.recordSizes.push(recSize)
    entry.cursor = seq
    entry.snapshot.cursor = seq
    adjustSnapshotBytes(entry, recSize)
    trimEntryRecords(entry)

    if (entry.byteLength > maxSnapshotBytes || entry.byteLength > maxBytesPerServer || entry.byteLength > maxTotalBytes) {
      removeSnapshot(entry)
      return false
    }
    enforceServerSnapshotQuotas(serverId, entry.key)
    enforceGlobalQuota(entry.key, undefined)
    return true
  }

  function applyDelta(
    serverId: string,
    address: SessionAddressInput,
    delta: SnapshotDeltaInput,
  ): CachedSnapshotFrame | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined || entry.stale) return undefined
    if (delta.baseCursor > entry.cursor) {
      entry.stale = true
      return undefined
    }

    for (const rec of delta.records) {
      const normalized = normalizeWireRecord(rec)
      const seq = normalized !== undefined ? seqOfRecord(normalized.wire) : undefined
      if (normalized === undefined || seq === undefined) {
        entry.stale = true
        return undefined
      }
      if (seq <= entry.cursor) continue
      if (seq > entry.cursor + 1) {
        entry.stale = true
        return undefined
      }
      const recSize = estimateValueBytes(normalized.wire)
      entry.snapshot.records.push(normalized.wire)
      entry.recordSizes.push(recSize)
      entry.cursor = seq
      entry.snapshot.cursor = seq
      adjustSnapshotBytes(entry, recSize)
    }

    if (delta.cursor > entry.cursor) {
      entry.cursor = delta.cursor
      entry.snapshot.cursor = delta.cursor
    }
    const firstSeqAfter = entry.snapshot.records.length > 0 ? seqOfRecord(entry.snapshot.records[0]) : undefined
    if (firstSeqAfter === 0) entry.snapshot.hasMore = false
    else if (delta.hasMore === true) entry.snapshot.hasMore = true
    else if (delta.hasMore === false && !entry.snapshot.hasMore) entry.snapshot.hasMore = false

    if (delta.projections !== undefined) {
      entry.snapshot.projections = delta.projections
    }
    if ('assistantStream' in delta && delta.assistantStream !== undefined) {
      entry.snapshot.assistantStream = { revision: 0 }
    }
    const nextOverhead = snapshotOverheadBytes(entry.snapshot)
    adjustSnapshotBytes(entry, nextOverhead - entry.overheadBytes)
    entry.overheadBytes = nextOverhead

    trimEntryRecords(entry)
    if (entry.byteLength > maxSnapshotBytes || entry.byteLength > maxBytesPerServer || entry.byteLength > maxTotalBytes) {
      removeSnapshot(entry)
      return undefined
    }
    touchSnapshotLru(entry)
    enforceServerSnapshotQuotas(serverId, entry.key)
    enforceGlobalQuota(entry.key, undefined)
    return snapshotView(entry).snapshot
  }

  function updateProjections(serverId: string, address: SessionAddressInput, projections: unknown): boolean {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined) return false
    entry.snapshot.projections = projections
    const nextOverhead = snapshotOverheadBytes(entry.snapshot)
    adjustSnapshotBytes(entry, nextOverhead - entry.overheadBytes)
    entry.overheadBytes = nextOverhead
    if (entry.byteLength > maxSnapshotBytes || entry.byteLength > maxBytesPerServer || entry.byteLength > maxTotalBytes) {
      removeSnapshot(entry)
      return false
    }
    enforceServerSnapshotQuotas(serverId, entry.key)
    enforceGlobalQuota(entry.key, undefined)
    return true
  }

  function markStale(serverId: string, address: SessionAddressInput): void {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry !== undefined) entry.stale = true
  }

  function getLegacyPage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams): unknown | undefined {
    if (typeof serverId !== 'string' || serverId === '') return undefined
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = pages.get(pageCompositeKey(serverId, norm.addressKey, params))
    if (entry === undefined || !entry.legacy) return undefined
    touchPageLru(entry)
    return entry.value
  }

  function getHistoryPage(
    namespaceInput: unknown,
    addressInput: unknown,
    paramsInput: unknown,
    options?: HistoryPageCacheLookupOptions,
  ): HistoryPageRecord | undefined {
    if (!isHistoryNamespace(namespaceInput)) return undefined
    const namespace: HistoryNamespace = {
      serverId: namespaceInput.serverId,
      pairingEpoch: namespaceInput.pairingEpoch,
    }
    if (
      options?.currentNamespace !== undefined &&
      matchHistoryNamespace(options.currentNamespace, namespace) === undefined
    ) {
      return undefined
    }
    const identity = normalizeHistoryAddressSelector(addressInput)
    if (identity === undefined) return undefined
    const params = canonicalizeHistoryPageParams(paramsInput === undefined ? {} : paramsInput)
    if (params === undefined) return undefined
    const entry = pages.get(historyPageLookupKey(namespace, identity, params))
    if (entry === undefined || entry.legacy || entry.record === undefined) return undefined
    if (
      options?.headerFingerprint !== undefined &&
      entry.headerFingerprint !== options.headerFingerprint
    ) {
      return undefined
    }
    touchPageLru(entry)
    return cloneJson(entry.record) ?? entry.record
  }

  function getPage(...args: unknown[]): unknown {
    const [first, second, third, fourth] = args
    if (typeof first === 'string') {
      return getLegacyPage(first, second as SessionAddressInput, (third ?? {}) as PageCacheKeyParams)
    }
    if (isRecord(first)) {
      return getHistoryPage(first, second, third, fourth as HistoryPageCacheLookupOptions | undefined)
    }
    return undefined
  }

  function putLegacyPage(
    serverId: string,
    address: SessionAddressInput,
    params: PageCacheKeyParams,
    value: unknown,
  ): boolean {
    if (typeof serverId !== 'string' || serverId === '') return false
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false

    const byteLength = estimateValueBytes(value)
    if (byteLength > maxSinglePageBytes || byteLength > maxPageBytes || byteLength > maxTotalBytes) {
      return false
    }

    const key = pageCompositeKey(serverId, norm.addressKey, params)
    const existing = pages.get(key)
    if (existing !== undefined) removePage(existing)

    const entry: InternalPageEntry = {
      key,
      legacy: true,
      serverId,
      addressKey: norm.addressKey,
      sessionId: norm.sessionId,
      ...(norm.parentSessionId !== undefined ? { parentSessionId: norm.parentSessionId } : {}),
      byteLength,
      value,
    }
    pages.set(key, entry)
    pageBytesTotal += byteLength

    enforcePageSubBudget(key)
    enforceGlobalQuota(undefined, key)
    return true
  }

  function compareHistoryPageFreshness(existing: InternalPageEntry, incoming: ValidatedHistoryPage): number {
    const existingLast = existing.lastSeq ?? -1
    const incomingLast = incoming.lastSeq ?? -1
    if (existingLast !== incomingLast) return incomingLast > existingLast ? 1 : -1
    const existingFirst = existing.firstSeq ?? Number.POSITIVE_INFINITY
    const incomingFirst = incoming.firstSeq ?? Number.POSITIVE_INFINITY
    if (existingFirst !== incomingFirst) {
      if (existingFirst === Number.POSITIVE_INFINITY) return 1
      if (incomingFirst === Number.POSITIVE_INFINITY) return -1
      return incomingFirst < existingFirst ? 1 : -1
    }
    const existingThrough = existing.range?.throughSeq
    const incomingThrough = incoming.range.throughSeq
    if (existingThrough !== undefined && incomingThrough !== undefined && existingThrough !== incomingThrough) {
      return incomingThrough > existingThrough ? 1 : -1
    }
    return 0
  }

  function putHistoryPage(validated: ValidatedHistoryPage): boolean {
    if (
      validated.byteLength > maxSinglePageBytes ||
      validated.byteLength > maxPageBytes ||
      validated.byteLength > maxTotalBytes
    ) {
      return false
    }
    const namespaceKey = historyNamespaceKey(validated.namespace)
    const key = historyPageLookupKey(validated.namespace, validated.identity, validated.params)

    const conflicts: InternalPageEntry[] = []
    for (const entry of pages.values()) {
      if (entry.legacy || entry.namespaceKey !== namespaceKey) continue
      if (
        entry.serverId !== validated.namespace.serverId ||
        entry.addressKey !== validated.identity.addressKey ||
        entry.sessionId !== validated.identity.originalSessionId
      ) {
        continue
      }
      let conflict = entry.headerFingerprint !== validated.headerFingerprint
      if (
        !conflict &&
        entry.record !== undefined &&
        entry.firstSeq !== undefined &&
        validated.firstSeq !== undefined &&
        rangesOverlap(entry.firstSeq, entry.lastSeq, validated.firstSeq, validated.lastSeq) &&
        !recordsAgreeOnOverlap(
          entry.record.records,
          entry.firstSeq,
          validated.record.records,
          validated.firstSeq,
        )
      ) {
        conflict = true
      }
      if (conflict) conflicts.push(entry)
    }
    if (conflicts.length > 0) {
      for (const entry of conflicts) removePage(entry)
      return false
    }

    const existing = pages.get(key)
    if (existing !== undefined) {
      if (existing.legacy || existing.record === undefined) {
        removePage(existing)
      } else {
        if (compareHistoryPageFreshness(existing, validated) < 0) {
          touchPageLru(existing)
          return false
        }
        removePage(existing)
      }
    }

    const entry: InternalPageEntry = {
      key,
      legacy: false,
      serverId: validated.namespace.serverId,
      pairingEpoch: validated.namespace.pairingEpoch,
      namespaceKey,
      addressKey: validated.identity.addressKey,
      sessionId: validated.identity.originalSessionId,
      ...(validated.identity.address.kind === 'subagent'
        ? { parentSessionId: validated.identity.address.parentSessionId }
        : {}),
      params: validated.params,
      range: validated.range,
      ...(validated.firstSeq !== undefined && validated.lastSeq !== undefined
        ? { firstSeq: validated.firstSeq, lastSeq: validated.lastSeq }
        : {}),
      hasMore: validated.hasMore,
      headerFingerprint: validated.headerFingerprint,
      byteLength: validated.byteLength,
      record: validated.record,
    }
    pages.set(key, entry)
    pageBytesTotal += validated.byteLength

    enforcePageSubBudget(key)
    enforceGlobalQuota(undefined, key)
    return true
  }

  function putPage(...args: unknown[]): boolean {
    const [first, second, third, fourth] = args
    if (typeof first === 'string') {
      return putLegacyPage(
        first,
        second as SessionAddressInput,
        (third ?? {}) as PageCacheKeyParams,
        fourth,
      )
    }
    if (!isRecord(first)) return false
    if (args.length === 1) {
      const raw = first as Record<string, unknown>
      const validated = validateHistoryPageInput(
        { serverId: raw.serverId, pairingEpoch: raw.pairingEpoch },
        raw.address,
        undefined,
        raw,
      )
      return validated !== undefined && putHistoryPage(validated)
    }
    if (
      fourth === undefined &&
      third === undefined &&
      isRecord(second) &&
      'records' in second &&
      'address' in second &&
      !('kind' in second)
    ) {
      const raw = second as Record<string, unknown>
      const validated = validateHistoryPageInput(first, raw.address, undefined, raw)
      return validated !== undefined && putHistoryPage(validated)
    }
    const validated = validateHistoryPageInput(first, second, third, fourth)
    return validated !== undefined && putHistoryPage(validated)
  }

  function deleteHistoryPage(
    namespaceInput: unknown,
    addressInput: unknown,
    paramsInput: unknown,
  ): boolean {
    if (!isHistoryNamespace(namespaceInput)) return false
    const identity = normalizeHistoryAddressSelector(addressInput)
    if (identity === undefined) return false
    const params = canonicalizeHistoryPageParams(paramsInput === undefined ? {} : paramsInput)
    if (params === undefined) return false
    const entry = pages.get(historyPageLookupKey(namespaceInput, identity, params))
    if (entry === undefined || entry.legacy) return false
    removePage(entry)
    return true
  }

  function deletePage(...args: unknown[]): boolean {
    const [first, second, third] = args
    if (typeof first === 'string') {
      if (first === '') return false
      const norm = normalizeSessionAddress(second)
      if (norm === undefined) return false
      const entry = pages.get(pageCompositeKey(first, norm.addressKey, (third ?? {}) as PageCacheKeyParams))
      if (entry === undefined || !entry.legacy) return false
      removePage(entry)
      return true
    }
    if (isRecord(first)) return deleteHistoryPage(first, second, third)
    return false
  }

  function clearOfflineTimer(serverId: string): void {
    const existing = offlineTimers.get(serverId)
    if (existing !== undefined) {
      clock.clearTimeout(existing)
      offlineTimers.delete(serverId)
    }
  }

  function markServerOffline(serverId: string): void {
    if (typeof serverId !== 'string' || serverId === '') return
    clearOfflineTimer(serverId)
    const timer = clock.setTimeout(() => {
      offlineTimers.delete(serverId)
      deleteServer(serverId)
    }, offlineTtlMs)
    unrefTimer(timer)
    offlineTimers.set(serverId, timer)
  }

  function markServerOnline(serverId: string): void {
    clearOfflineTimer(serverId)
  }

  function removeHandoffSlot(slot: InternalHandoffSlot, cleanup: boolean): void {
    if (!handoffs.delete(slot.key)) return
    clock.clearTimeout(slot.timer)
    if (cleanup) runHandoffCleanup(slot.payload)
  }

  function parkHandoff(serverId: string, address: SessionAddressInput, payload: HandoffPayload): void {
    const norm = normalizeSessionAddress(address)
    if (typeof serverId !== 'string' || serverId === '' || norm === undefined) {
      runHandoffCleanup(payload)
      return
    }
    const key = compositeKey(serverId, norm.addressKey)
    const existing = handoffs.get(key)
    if (existing !== undefined) removeHandoffSlot(existing, true)

    let slot!: InternalHandoffSlot
    const timer = clock.setTimeout(() => {
      if (handoffs.get(key) !== slot) return
      removeHandoffSlot(slot, true)
    }, handoffTtlMs)
    unrefTimer(timer)
    slot = {
      key,
      serverId,
      addressKey: norm.addressKey,
      sessionId: norm.sessionId,
      ...(norm.parentSessionId !== undefined ? { parentSessionId: norm.parentSessionId } : {}),
      payload,
      timer,
    }
    handoffs.set(key, slot)
  }

  function takeHandoff(serverId: string, address: SessionAddressInput): HandoffPayload | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const key = compositeKey(serverId, norm.addressKey)
    const slot = handoffs.get(key)
    if (slot === undefined) return undefined
    removeHandoffSlot(slot, false)
    return slot.payload
  }

  function deleteSessionFamily(
    serverIdInput: string | HistoryNamespace,
    rootOrChildId: string,
    childrenOf?: (id: string) => Iterable<string> | undefined,
  ): void {
    const serverId = typeof serverIdInput === 'string'
      ? serverIdInput
      : isHistoryNamespace(serverIdInput)
        ? serverIdInput.serverId
        : undefined
    if (serverId === undefined || serverId === '') return
    if (typeof rootOrChildId !== 'string' || rootOrChildId === '') return
    const familyIds = new Set<string>([rootOrChildId])
    if (childrenOf !== undefined) {
      const queue = [rootOrChildId]
      while (queue.length > 0) {
        const current = queue.shift()!
        const children = childrenOf(current)
        if (children === undefined) continue
        for (const child of children) {
          if (typeof child === 'string' && child !== '' && !familyIds.has(child)) {
            familyIds.add(child)
            queue.push(child)
          }
        }
      }
    }

    // Deep purge: cached descendants also carry their parent link, so expand
    // the family through them even when the caller supplied no childrenOf map.
    let expanded = true
    while (expanded) {
      expanded = false
      const collect = (item: { serverId: string; sessionId: string; parentSessionId?: string }): void => {
        if (
          item.serverId === serverId &&
          item.parentSessionId !== undefined &&
          familyIds.has(item.parentSessionId) &&
          !familyIds.has(item.sessionId)
        ) {
          familyIds.add(item.sessionId)
          expanded = true
        }
      }
      for (const entry of snapshots.values()) collect(entry)
      for (const page of pages.values()) collect(page)
      for (const slot of handoffs.values()) collect(slot)
    }

    const matchesFamily = (item: { serverId: string; sessionId: string; parentSessionId?: string }): boolean =>
      item.serverId === serverId &&
      (familyIds.has(item.sessionId) || (item.parentSessionId !== undefined && familyIds.has(item.parentSessionId)))

    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap !== undefined) {
      for (const entry of [...srvMap.values()]) {
        if (matchesFamily(entry)) removeSnapshot(entry)
      }
    }
    for (const page of [...pages.values()]) {
      if (matchesFamily(page)) removePage(page)
    }
    for (const slot of [...handoffs.values()]) {
      if (matchesFamily(slot)) removeHandoffSlot(slot, true)
    }
  }

  function deleteNamespace(namespaceInput: HistoryNamespace): void {
    if (!isHistoryNamespace(namespaceInput)) return
    const namespaceKey = historyNamespaceKey(namespaceInput)
    for (const page of [...pages.values()]) {
      if (!page.legacy && page.namespaceKey === namespaceKey) removePage(page)
    }
  }

  function deleteServer(serverId: string): void {
    clearOfflineTimer(serverId)
    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap !== undefined) {
      for (const entry of [...srvMap.values()]) {
        removeSnapshot(entry)
      }
    }
    for (const page of [...pages.values()]) {
      if (page.serverId === serverId) removePage(page)
    }
    for (const slot of [...handoffs.values()]) {
      if (slot.serverId === serverId) removeHandoffSlot(slot, true)
    }
  }

  function clearAll(): void {
    for (const serverId of [...offlineTimers.keys()]) {
      clearOfflineTimer(serverId)
    }
    for (const slot of [...handoffs.values()]) {
      removeHandoffSlot(slot, true)
    }
    snapshots.clear()
    serverSnapshotMaps.clear()
    serverBytes.clear()
    pages.clear()
    snapshotBytesTotal = 0
    pageBytesTotal = 0
    prewarmedCount = 0
    visitedCount = 0
  }

  function stats(): SessionHistoryCacheStats {
    return {
      totalBytes: snapshotBytesTotal + pageBytesTotal,
      snapshotBytes: snapshotBytesTotal,
      pageBytes: pageBytesTotal,
      snapshotCount: snapshots.size,
      pageCount: pages.size,
      handoffCount: handoffs.size,
      serverCount: serverSnapshotMaps.size,
      prewarmedCount,
      visitedCount,
    }
  }

  return {
    putSnapshot,
    getSnapshot,
    peekSnapshotMeta,
    appendRecord,
    applyDelta,
    updateProjections,
    markStale,
    getPage: getPage as SessionHistoryCache['getPage'],
    putPage: putPage as SessionHistoryCache['putPage'],
    deletePage: deletePage as SessionHistoryCache['deletePage'],
    markServerOffline,
    markServerOnline,
    deleteSessionFamily,
    deleteNamespace,
    deleteServer,
    clearAll,
    parkHandoff,
    takeHandoff,
    stats,
  }
}
