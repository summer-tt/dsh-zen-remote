/**
 * Frozen history cache contract shared by the persistent page store, the
 * in-memory history cache, the retrieval coordinator and the relay
 * interceptor.
 *
 * The load-bearing piece is `pairingEpoch`: a random 128-bit generation minted
 * with the first pairing, preserved across restarts, and rotated on every
 * re-pair, credential change, same-server dedupe and server identity change.
 * Every history namespace and page record carries it. Pages written under an
 * old epoch are never readable under the current one — mismatch, malformed
 * input and a missing live epoch all fail closed as a miss.
 */

import { randomBytes } from 'node:crypto'

/** On-disk/on-wire schema version of one stored history page. */
export const HISTORY_PAGE_FORMAT_VERSION = 1 as const

export type HistoryPageFormatVersion = typeof HISTORY_PAGE_FORMAT_VERSION

/** 16 random bytes render as 32 lowercase hex chars. */
export const PAIRING_EPOCH_BYTES = 16

/** The persisted pairing epoch shape (`randomBytes(16).toString('hex')`). */
export const PAIRING_EPOCH_PATTERN = /^[a-f0-9]{32}$/u

/** The 8-hex server id shape (`randomBytes(4).toString('hex')`). */
export const HISTORY_SERVER_ID_PATTERN = /^[0-9a-f]{8}$/u

const HISTORY_NAMESPACE_KEY_PATTERN = /^v1-([0-9a-f]{8})-([0-9a-f]{32})$/u

export function isPairingEpoch(value: unknown): value is string {
  return typeof value === 'string' && PAIRING_EPOCH_PATTERN.test(value)
}

export function generatePairingEpoch(): string {
  return randomBytes(PAIRING_EPOCH_BYTES).toString('hex')
}

export function isHistoryServerId(value: unknown): value is string {
  return typeof value === 'string' && HISTORY_SERVER_ID_PATTERN.test(value)
}

/** The ONE pairing-scoped cache namespace: server + pairing generation. */
export interface HistoryNamespace {
  readonly serverId: string
  readonly pairingEpoch: string
}

/** Live verified-pairing identity (the pool's `historyPairing` marker). */
export type HistoryPairingIdentity = HistoryNamespace

export function isHistoryNamespace(value: unknown): value is HistoryNamespace {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as { serverId?: unknown; pairingEpoch?: unknown }
  return isHistoryServerId(candidate.serverId) && isPairingEpoch(candidate.pairingEpoch)
}

/**
 * Build a legal namespace from raw parts; malformed input answers `undefined`
 * instead of a half-valid namespace the store would have to re-check.
 */
export function historyNamespaceOf(serverId: unknown, pairingEpoch: unknown): HistoryNamespace | undefined {
  if (!isHistoryServerId(serverId) || !isPairingEpoch(pairingEpoch)) return undefined
  return { serverId, pairingEpoch }
}

/** Path-safe, injective, parseable cache key for one namespace. */
export function historyNamespaceKey(namespace: HistoryNamespace): string {
  return `v1-${namespace.serverId}-${namespace.pairingEpoch}`
}

export function parseHistoryNamespaceKey(key: unknown): HistoryNamespace | undefined {
  if (typeof key !== 'string') return undefined
  const match = HISTORY_NAMESPACE_KEY_PATTERN.exec(key)
  if (match === null) return undefined
  return { serverId: match[1] as string, pairingEpoch: match[2] as string }
}

/**
 * Resolve a candidate namespace against the LIVE one. Any difference in
 * `serverId` or `pairingEpoch`, malformed input or a missing live namespace
 * answers `undefined` — stale epochs fail closed as a cache miss.
 */
export function matchHistoryNamespace(
  current: HistoryNamespace | undefined,
  candidate: unknown,
): HistoryNamespace | undefined {
  if (!isHistoryNamespace(current) || !isHistoryNamespace(candidate)) return undefined
  return current.serverId === candidate.serverId && current.pairingEpoch === candidate.pairingEpoch
    ? { serverId: current.serverId, pairingEpoch: current.pairingEpoch }
    : undefined
}

export function isCurrentHistoryNamespace(
  candidate: unknown,
  current: HistoryNamespace | undefined,
): boolean {
  return matchHistoryNamespace(current, candidate) !== undefined
}

/** The original, non-virtual DSH address selector a history request names. */
export interface HistorySessionAddressSelector {
  readonly kind: 'session'
  readonly sessionId: string
}

export interface HistorySubagentAddressSelector {
  readonly kind: 'subagent'
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly mode?: string
}

export type HistoryAddressSelector = HistorySessionAddressSelector | HistorySubagentAddressSelector

/** Normalized address plus the real server-side session id it reads. */
export interface HistoryAddressIdentity {
  readonly address: HistoryAddressSelector
  /**
   * The server's own session id: `sessionId` for an ordinary session and
   * `childSessionId` for a subagent address. Never a `zr~<serverId>~` virtual
   * id — cache entries live in the original id space.
   */
  readonly originalSessionId: string
  /** Collision-free canonical selector key. */
  readonly addressKey: string
}

/**
 * Validate and normalize one address selector. The canonical key matches the
 * in-memory cache's existing `session:<id>` /
 * `subagent:<JSON tuple>` shapes so memory and persistent stores address the
 * same session family with the same key.
 */
export function normalizeHistoryAddressSelector(value: unknown): HistoryAddressIdentity | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  if (candidate.kind === 'session') {
    if (typeof candidate.sessionId !== 'string' || candidate.sessionId === '') return undefined
    const address: HistorySessionAddressSelector = { kind: 'session', sessionId: candidate.sessionId }
    return {
      address,
      originalSessionId: candidate.sessionId,
      addressKey: `session:${candidate.sessionId}`,
    }
  }
  if (candidate.kind === 'subagent') {
    if (
      typeof candidate.parentSessionId !== 'string' || candidate.parentSessionId === '' ||
      typeof candidate.childSessionId !== 'string' || candidate.childSessionId === ''
    ) return undefined
    if (candidate.mode !== undefined && typeof candidate.mode !== 'string') return undefined
    const mode = typeof candidate.mode === 'string' && candidate.mode !== '' ? candidate.mode : undefined
    const address: HistorySubagentAddressSelector = {
      kind: 'subagent',
      parentSessionId: candidate.parentSessionId,
      childSessionId: candidate.childSessionId,
      ...(mode !== undefined ? { mode } : {}),
    }
    return {
      address,
      originalSessionId: candidate.childSessionId,
      addressKey: `subagent:${JSON.stringify([candidate.parentSessionId, candidate.childSessionId, mode ?? ''])}`,
    }
  }
  return undefined
}

/** Canonical request parameters that select one logical page. */
export interface HistoryPageCanonicalParams {
  /** Exclusive upper bound of an older page; omitted for the latest window. */
  readonly beforeSeq?: number
  /** DSH message budget; omitted leaves the Host default in force. */
  readonly maxMessages?: number
  /** Turn-window stop rule (`turnWindow.minMessages`). */
  readonly minMessages?: number
  /** Turn-window stop rule (`turnWindow.minTurns`). */
  readonly minTurns?: number
}

/** Inclusive log cut and/or the source-seq span materialized in a page. */
export interface HistoryPageRange {
  /** Inclusive Host cut (`throughSeq`); omitted when read at the observed end. */
  readonly throughSeq?: number
  /** Inclusive first source seq covered by the page's records. */
  readonly startSeq?: number
  /** Inclusive last source seq covered by the page's records. */
  readonly endSeq?: number
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Canonicalize flat page params (also accepting DSH's nested `turnWindow`
 * shape). Undefined inputs are dropped — never stored as explicit keys — and
 * malformed values answer `undefined` instead of being coerced.
 */
export function canonicalizeHistoryPageParams(input: unknown): HistoryPageCanonicalParams | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const raw = input as Record<string, unknown>
  const turnWindow = raw.turnWindow
  if (turnWindow !== undefined && (typeof turnWindow !== 'object' || turnWindow === null || Array.isArray(turnWindow))) {
    return undefined
  }
  const nested = turnWindow !== undefined ? turnWindow as Record<string, unknown> : undefined
  const minMessagesRaw = raw.minMessages !== undefined ? raw.minMessages : nested?.minMessages
  const minTurnsRaw = raw.minTurns !== undefined ? raw.minTurns : nested?.minTurns
  if (raw.beforeSeq !== undefined && !isNonNegativeSafeInteger(raw.beforeSeq)) return undefined
  if (raw.maxMessages !== undefined && !isPositiveSafeInteger(raw.maxMessages)) return undefined
  if (minMessagesRaw !== undefined && !isPositiveSafeInteger(minMessagesRaw)) return undefined
  if (minTurnsRaw !== undefined && !isPositiveSafeInteger(minTurnsRaw)) return undefined
  if (
    raw.maxMessages !== undefined && minMessagesRaw !== undefined &&
    (minMessagesRaw as number) > (raw.maxMessages as number)
  ) return undefined
  return {
    ...(raw.beforeSeq !== undefined ? { beforeSeq: raw.beforeSeq as number } : {}),
    ...(raw.maxMessages !== undefined ? { maxMessages: raw.maxMessages as number } : {}),
    ...(minMessagesRaw !== undefined ? { minMessages: minMessagesRaw as number } : {}),
    ...(minTurnsRaw !== undefined ? { minTurns: minTurnsRaw as number } : {}),
  }
}

/** Stable identity of one canonical parameter tuple (fixed field order). */
export function historyPageParamsKey(params: HistoryPageCanonicalParams): string {
  return JSON.stringify([
    params.beforeSeq ?? null,
    params.maxMessages ?? null,
    params.minMessages ?? null,
    params.minTurns ?? null,
  ])
}

/** Validate the request-side page range fields. */
export function normalizeHistoryPageRange(input: unknown): HistoryPageRange | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const raw = input as Record<string, unknown>
  if (
    raw.throughSeq !== undefined &&
    !(typeof raw.throughSeq === 'number' && Number.isSafeInteger(raw.throughSeq) && raw.throughSeq >= -1 && !Object.is(raw.throughSeq, -0))
  ) return undefined
  if (raw.startSeq !== undefined && !isNonNegativeSafeInteger(raw.startSeq)) return undefined
  if (raw.endSeq !== undefined && !isNonNegativeSafeInteger(raw.endSeq)) return undefined
  if (
    raw.startSeq !== undefined && raw.endSeq !== undefined &&
    (raw.startSeq as number) > (raw.endSeq as number)
  ) return undefined
  return {
    ...(raw.throughSeq !== undefined ? { throughSeq: raw.throughSeq as number } : {}),
    ...(raw.startSeq !== undefined ? { startSeq: raw.startSeq as number } : {}),
    ...(raw.endSeq !== undefined ? { endSeq: raw.endSeq as number } : {}),
  }
}

/** One logical history page as held in memory or persisted by the page store. */
export interface HistoryPageRecord {
  readonly formatVersion: HistoryPageFormatVersion
  readonly serverId: string
  readonly pairingEpoch: string
  readonly originalSessionId: string
  readonly address: HistoryAddressSelector
  readonly addressKey: string
  /** Mirrors `params.beforeSeq`; absent for the latest window. */
  readonly beforeSeq?: number
  readonly params: HistoryPageCanonicalParams
  readonly range: HistoryPageRange
  readonly records: readonly unknown[]
  readonly hasMore: boolean
  readonly writtenAt: number
  /** Opaque fingerprint of the session header/history version this page belongs to. */
  readonly headerFingerprint: string
}

export function isSupportedHistoryPageFormatVersion(value: unknown): value is HistoryPageFormatVersion {
  return value === HISTORY_PAGE_FORMAT_VERSION
}

/**
 * Lookup key for one logical page: namespace key + canonical address +
 * canonical params. The pairing epoch is part of the namespace KEY, so a
 * rotated epoch physically addresses a different entry and an old page can
 * never satisfy a new lookup.
 */
export function historyPageLookupKey(
  namespace: HistoryNamespace,
  identity: Pick<HistoryAddressIdentity, 'addressKey' | 'originalSessionId'>,
  params: HistoryPageCanonicalParams,
): string {
  return JSON.stringify([historyNamespaceKey(namespace), identity.originalSessionId, identity.addressKey, historyPageParamsKey(params)])
}
