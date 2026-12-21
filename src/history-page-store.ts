/**
 * Persistent store for immutable remote history pages.
 *
 * The store is deliberately independent of the relay interceptor and the
 * in-memory cache: callers hand it a verified `HistoryPageRecord` from
 * `history-types.ts` and get the same record back after a restart. Every page
 * is scoped by `HistoryNamespace` (`serverId` + `pairingEpoch`); the namespace
 * key is part of the physical directory, so a rotated pairing epoch can never
 * read a page written under an older epoch.
 *
 * On-disk layout below an explicitly injected profile data directory:
 *
 *   <profileDataDir>/zen-remote-history-pages/
 *     v1-<serverId>-<pairingEpoch>/
 *       index.json                    logical metadata + range index
 *       pages/<sha256(lookupKey)>.json one page file
 *       quarantine/                   corrupt, orphan, or unsupported files
 *
 * Cache files may contain private conversation history. Managed directories
 * are 0700 and files are 0600 (POSIX), writes go through a same-directory
 * temporary file with fsync and rename, and every path is checked to stay
 * inside the injected profile directory. The module never falls back to
 * `$HOME` or another implicit location.
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  HISTORY_PAGE_FORMAT_VERSION,
  canonicalizeHistoryPageParams,
  historyNamespaceKey,
  historyPageLookupKey,
  historyPageParamsKey,
  isHistoryNamespace,
  isHistoryServerId,
  isSupportedHistoryPageFormatVersion,
  matchHistoryNamespace,
  normalizeHistoryAddressSelector,
  normalizeHistoryPageRange,
  parseHistoryNamespaceKey,
  type HistoryAddressIdentity,
  type HistoryAddressSelector,
  type HistoryNamespace,
  type HistoryPageCanonicalParams,
  type HistoryPageRange,
  type HistoryPageRecord,
} from './history-types.js'
import { isPlainObject } from './plain-object.js'

export const HISTORY_PAGE_STORE_DIRECTORY = 'zen-remote-history-pages'

export const HISTORY_PAGE_STORE_SCHEMA_VERSION = 1 as const

export const HISTORY_PAGE_FILE_KIND = 'dsh-zen-remote.history-page'

export const HISTORY_PAGE_INDEX_FILE = 'index.json'

export const HISTORY_PAGE_FILES_DIRECTORY = 'pages'

export const HISTORY_PAGE_QUARANTINE_DIRECTORY = 'quarantine'

export const HISTORY_PAGE_INDEX_KIND = 'dsh-zen-remote.history-page-index'

export const DEFAULT_MAX_HISTORY_PAGE_BYTES = 16 * 1024 * 1024

const MAX_HISTORY_PAGE_INDEX_BYTES = 32 * 1024 * 1024

const PAGE_FILE_NAME_PATTERN = /^[0-9a-f]{64}\.json$/u

const HEX64_PATTERN = /^[0-9a-f]{64}$/u

const TMP_FILE_PREFIX = '.tmp-'

const IS_WINDOWS = process.platform === 'win32'

const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0

export type HistoryPageStoreErrorCode = 'invalid-profile-dir' | 'unsafe-path'

export class HistoryPageStoreError extends Error {
  readonly code: HistoryPageStoreErrorCode

  constructor(code: HistoryPageStoreErrorCode, message: string) {
    super(message)
    this.name = 'HistoryPageStoreError'
    this.code = code
  }
}

/** Metadata sufficient to evaluate a page without reading its records. */
export interface HistoryPageLogicalMetadata {
  readonly namespace: HistoryNamespace
  readonly lookupKey: string
  readonly file: string
  readonly originalSessionId: string
  readonly address: HistoryAddressSelector
  readonly addressKey: string
  readonly params: HistoryPageCanonicalParams
  readonly paramsKey: string
  readonly beforeSeq?: number
  readonly range: HistoryPageRange
  readonly hasMore: boolean
  readonly writtenAt: number
  readonly headerFingerprint: string
  readonly recordCount: number
  readonly byteLength: number
  readonly checksum: string
}

export interface HistoryPageFilter {
  readonly address?: HistoryAddressSelector | string
  readonly originalSessionId?: string
  readonly headerFingerprint?: string
  readonly range?: HistoryPageRange
}

export interface HistoryPageGetOptions {
  /** Fail closed unless the requested namespace matches this live namespace. */
  readonly currentNamespace?: HistoryNamespace
  /** Only return a page belonging to this exact session header version. */
  readonly headerFingerprint?: string
}

export interface HistoryPageStoreOptions {
  /** Injected profile data directory. Must be an absolute path. */
  readonly profileDataDir: string
  /** Injectable clock used only for quarantine file names. */
  readonly now?: () => number
  /** Upper bound for one page file, including its JSON envelope. */
  readonly maxPageBytes?: number
}

export interface HistoryPageMaintenanceReport {
  namespacesScanned: number
  pagesIndexed: number
  orphanPagesRecovered: number
  corruptPagesQuarantined: number
  unsupportedPagesQuarantined: number
  orphanFilesQuarantined: number
  missingPageEntriesRemoved: number
  indexEntriesRepaired: number
  corruptIndexesQuarantined: number
  unsupportedIndexesQuarantined: number
  indexesMigrated: number
  pagesMigrated: number
  tempFilesRemoved: number
  permissionsRepaired: number
}

export interface HistoryPageStore {
  readonly rootDir: string
  readonly profileDataDir: string
  putPage(record: unknown): boolean
  getPage(
    namespace: HistoryNamespace,
    address: HistoryAddressSelector | string,
    params?: HistoryPageCanonicalParams,
    options?: HistoryPageGetOptions,
  ): HistoryPageRecord | undefined
  getPageByLookupKey(
    namespace: HistoryNamespace,
    lookupKey: string,
    options?: HistoryPageGetOptions,
  ): HistoryPageRecord | undefined
  listPages(namespace: HistoryNamespace, filter?: HistoryPageFilter): HistoryPageLogicalMetadata[]
  queryPagesByRange(
    namespace: HistoryNamespace,
    address: HistoryAddressSelector | string,
    range: HistoryPageRange,
    options?: { readonly headerFingerprint?: string },
  ): HistoryPageLogicalMetadata[]
  deletePage(
    namespace: HistoryNamespace,
    address: HistoryAddressSelector | string,
    params?: HistoryPageCanonicalParams,
  ): boolean
  deleteSession(namespace: HistoryNamespace, sessionIds: string | readonly string[]): number
  purgeNamespace(namespace: HistoryNamespace): number
  deleteServer(serverId: string): number
  purgeAll(): number
  maintain(): HistoryPageMaintenanceReport
}

interface NamespacePaths {
  readonly dir: string
  readonly pagesDir: string
  readonly quarantineDir: string
  readonly indexFile: string
}

interface StoreContext {
  readonly rootDir: string
  readonly profileDataDir: string
  readonly maxPageBytes: number
  readonly now: () => number
}

interface HistoryPageFileV1 {
  readonly kind: typeof HISTORY_PAGE_FILE_KIND
  readonly schemaVersion: typeof HISTORY_PAGE_STORE_SCHEMA_VERSION
  readonly namespace: HistoryNamespace
  readonly lookupKey: string
  readonly page: HistoryPageRecord
  readonly checksum: string
}

interface HistoryPageIndexFileV1 {
  readonly kind: typeof HISTORY_PAGE_INDEX_KIND
  readonly schemaVersion: typeof HISTORY_PAGE_STORE_SCHEMA_VERSION
  readonly namespace: HistoryNamespace
  readonly entries: readonly HistoryPageLogicalMetadata[]
}

interface BuiltPageFile {
  readonly envelope: HistoryPageFileV1
  readonly lookupKey: string
  readonly checksum: string
  readonly fileName: string
  readonly serialized: string
}

type ParsedPageFile =
  | {
      readonly status: 'ok'
      readonly record: HistoryPageRecord
      readonly lookupKey: string
      readonly checksum: string
      readonly migrated: boolean
    }
  | { readonly status: 'corrupt'; readonly reason: string }
  | { readonly status: 'unsupported'; readonly reason: string }

type IndexState =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly entries: readonly HistoryPageLogicalMetadata[] }
  | { readonly status: 'legacy' }
  | { readonly status: 'corrupt'; readonly reason: string }
  | { readonly status: 'unsupported'; readonly reason: string }

type ReadFileResult =
  | { readonly status: 'ok'; readonly text: string; readonly size: number }
  | { readonly status: 'missing' }
  | { readonly status: 'unsafe' }
  | { readonly status: 'too-large' }
  | { readonly status: 'error'; readonly error: unknown }

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Deterministic JSON used for checksums. Object keys are sorted so a file
 * rewritten by a different producer still hashes to the same value.
 */
function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null'
  if (type === 'undefined') return 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (type === 'object') {
    const object = value as Record<string, unknown>
    const keys = Object.keys(object).filter((key) => object[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`
  }
  return 'null'
}

export function historyPageChecksum(record: HistoryPageRecord): string {
  return sha256Hex(canonicalJson(record))
}

export function historyPageFileName(lookupKey: string): string {
  return `${sha256Hex(lookupKey)}.json`
}

export function resolveHistoryPageStoreDir(profileDataDir: string): string {
  if (typeof profileDataDir !== 'string' || profileDataDir === '' || profileDataDir.includes('\u0000')) {
    throw new HistoryPageStoreError('invalid-profile-dir', 'profileDataDir must be a non-empty path without NUL bytes')
  }
  if (!isAbsolute(profileDataDir)) {
    throw new HistoryPageStoreError('invalid-profile-dir', `profileDataDir must be absolute: ${profileDataDir}`)
  }
  return join(resolve(profileDataDir), HISTORY_PAGE_STORE_DIRECTORY)
}

function assertPathInside(root: string, target: string): string {
  const normalizedRoot = resolve(root)
  const normalizedTarget = resolve(target)
  const rel = relative(normalizedRoot, normalizedTarget)
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new HistoryPageStoreError('unsafe-path', `path escapes history page store root: ${target}`)
  }
  return normalizedTarget
}

function normalizeAddress(input: unknown): HistoryAddressIdentity | undefined {
  if (typeof input === 'string') {
    return normalizeHistoryAddressSelector({ kind: 'session', sessionId: input })
  }
  return normalizeHistoryAddressSelector(input)
}

function normalizeParams(input: unknown): HistoryPageCanonicalParams | undefined {
  if (input === undefined) return {}
  return canonicalizeHistoryPageParams(input)
}

function cloneJsonArray(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized !== 'string') return undefined
    const parsed: unknown = JSON.parse(serialized)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Validate and canonicalize one logical page. Undefined means the record is
 * malformed and must never reach disk or answer a lookup.
 */
export function normalizeHistoryPageRecord(value: unknown): HistoryPageRecord | undefined {
  if (!isPlainObject(value)) return undefined
  if (!isSupportedHistoryPageFormatVersion(value.formatVersion)) return undefined
  if (!isHistoryServerId(value.serverId) || typeof value.pairingEpoch !== 'string') return undefined
  if (!isHistoryNamespace({ serverId: value.serverId, pairingEpoch: value.pairingEpoch })) return undefined
  if (typeof value.originalSessionId !== 'string' || value.originalSessionId === '') return undefined
  const identity = normalizeHistoryAddressSelector(value.address)
  if (identity === undefined) return undefined
  if (value.addressKey !== identity.addressKey || value.originalSessionId !== identity.originalSessionId) return undefined
  const params = canonicalizeHistoryPageParams(value.params)
  if (params === undefined) return undefined
  if (value.beforeSeq !== undefined && !isNonNegativeSafeInteger(value.beforeSeq)) return undefined
  if ((value.beforeSeq ?? undefined) !== params.beforeSeq) return undefined
  const range = normalizeHistoryPageRange(value.range)
  if (range === undefined) return undefined
  const records = cloneJsonArray(value.records)
  if (records === undefined) return undefined
  if (typeof value.hasMore !== 'boolean') return undefined
  if (!isFiniteNonNegativeNumber(value.writtenAt)) return undefined
  if (typeof value.headerFingerprint !== 'string' || value.headerFingerprint === '') return undefined
  return {
    formatVersion: HISTORY_PAGE_FORMAT_VERSION,
    serverId: value.serverId,
    pairingEpoch: value.pairingEpoch,
    originalSessionId: value.originalSessionId,
    address: identity.address,
    addressKey: identity.addressKey,
    ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
    params,
    range,
    records,
    hasMore: value.hasMore,
    writtenAt: value.writtenAt,
    headerFingerprint: value.headerFingerprint,
  }
}

function metadataFromRecord(
  namespace: HistoryNamespace,
  record: HistoryPageRecord,
  lookupKey: string,
  fileName: string,
  byteLength: number,
  checksum: string,
): HistoryPageLogicalMetadata {
  return {
    namespace: { serverId: namespace.serverId, pairingEpoch: namespace.pairingEpoch },
    lookupKey,
    file: fileName,
    originalSessionId: record.originalSessionId,
    address: record.address,
    addressKey: record.addressKey,
    params: record.params,
    paramsKey: historyPageParamsKey(record.params),
    ...(record.beforeSeq !== undefined ? { beforeSeq: record.beforeSeq } : {}),
    range: record.range,
    hasMore: record.hasMore,
    writtenAt: record.writtenAt,
    headerFingerprint: record.headerFingerprint,
    recordCount: record.records.length,
    byteLength,
    checksum,
  }
}

function buildPageFile(record: HistoryPageRecord): BuiltPageFile {
  const namespace: HistoryNamespace = { serverId: record.serverId, pairingEpoch: record.pairingEpoch }
  const lookupKey = historyPageLookupKey(
    namespace,
    { originalSessionId: record.originalSessionId, addressKey: record.addressKey },
    record.params,
  )
  const checksum = historyPageChecksum(record)
  const envelope: HistoryPageFileV1 = {
    kind: HISTORY_PAGE_FILE_KIND,
    schemaVersion: HISTORY_PAGE_STORE_SCHEMA_VERSION,
    namespace,
    lookupKey,
    page: record,
    checksum,
  }
  return {
    envelope,
    lookupKey,
    checksum,
    fileName: historyPageFileName(lookupKey),
    serialized: JSON.stringify(envelope),
  }
}

function normalizeMetadata(
  value: unknown,
  expectedNamespace: HistoryNamespace,
): HistoryPageLogicalMetadata | undefined {
  if (!isPlainObject(value)) return undefined
  if (!isHistoryNamespace(value.namespace)) return undefined
  if (
    value.namespace.serverId !== expectedNamespace.serverId ||
    value.namespace.pairingEpoch !== expectedNamespace.pairingEpoch
  ) return undefined
  if (typeof value.originalSessionId !== 'string' || value.originalSessionId === '') return undefined
  const identity = normalizeHistoryAddressSelector(value.address)
  if (identity === undefined) return undefined
  if (value.originalSessionId !== identity.originalSessionId || value.addressKey !== identity.addressKey) return undefined
  const params = canonicalizeHistoryPageParams(value.params)
  if (params === undefined) return undefined
  if (canonicalJson(params) !== canonicalJson(value.params)) return undefined
  if (value.paramsKey !== historyPageParamsKey(params)) return undefined
  if (value.beforeSeq !== undefined && !isNonNegativeSafeInteger(value.beforeSeq)) return undefined
  if ((value.beforeSeq ?? undefined) !== params.beforeSeq) return undefined
  const range = normalizeHistoryPageRange(value.range)
  if (range === undefined) return undefined
  if (canonicalJson(range) !== canonicalJson(value.range)) return undefined
  if (typeof value.hasMore !== 'boolean') return undefined
  if (!isFiniteNonNegativeNumber(value.writtenAt)) return undefined
  if (typeof value.headerFingerprint !== 'string' || value.headerFingerprint === '') return undefined
  if (!isNonNegativeSafeInteger(value.recordCount)) return undefined
  if (!isNonNegativeSafeInteger(value.byteLength) || value.byteLength === 0) return undefined
  if (typeof value.checksum !== 'string' || !HEX64_PATTERN.test(value.checksum)) return undefined
  const lookupKey = historyPageLookupKey(expectedNamespace, identity, params)
  if (value.lookupKey !== lookupKey) return undefined
  const file = historyPageFileName(lookupKey)
  if (value.file !== file) return undefined
  return {
    namespace: { serverId: expectedNamespace.serverId, pairingEpoch: expectedNamespace.pairingEpoch },
    lookupKey,
    file,
    originalSessionId: identity.originalSessionId,
    address: identity.address,
    addressKey: identity.addressKey,
    params,
    paramsKey: historyPageParamsKey(params),
    ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
    range,
    hasMore: value.hasMore,
    writtenAt: value.writtenAt,
    headerFingerprint: value.headerFingerprint,
    recordCount: value.recordCount,
    byteLength: value.byteLength,
    checksum: value.checksum,
  }
}

function parsePageFileText(text: string, expectedFileName: string): ParsedPageFile {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { status: 'corrupt', reason: 'invalid-json' }
  }
  if (!isPlainObject(raw)) return { status: 'corrupt', reason: 'invalid-root' }

  const hasKind = Object.hasOwn(raw, 'kind')
  if (hasKind && raw.kind !== HISTORY_PAGE_FILE_KIND) {
    return typeof raw.schemaVersion === 'number' && raw.schemaVersion > HISTORY_PAGE_STORE_SCHEMA_VERSION
      ? { status: 'unsupported', reason: 'unknown-page-kind' }
      : { status: 'corrupt', reason: 'unknown-page-kind' }
  }

  if (hasKind) {
    if (raw.schemaVersion !== HISTORY_PAGE_STORE_SCHEMA_VERSION) {
      return typeof raw.schemaVersion === 'number' && raw.schemaVersion > HISTORY_PAGE_STORE_SCHEMA_VERSION
        ? { status: 'unsupported', reason: 'unknown-page-schema-version' }
        : { status: 'corrupt', reason: 'invalid-page-schema-version' }
    }
    if (!isHistoryNamespace(raw.namespace)) return { status: 'corrupt', reason: 'invalid-namespace' }
    if (typeof raw.lookupKey !== 'string' || raw.lookupKey === '') return { status: 'corrupt', reason: 'invalid-lookup-key' }
    if (typeof raw.checksum !== 'string' || !HEX64_PATTERN.test(raw.checksum)) {
      return { status: 'corrupt', reason: 'invalid-checksum' }
    }
    if (!isPlainObject(raw.page)) return { status: 'corrupt', reason: 'invalid-page' }
    if (typeof raw.page.formatVersion === 'number' && raw.page.formatVersion > HISTORY_PAGE_FORMAT_VERSION) {
      return { status: 'unsupported', reason: 'unknown-page-format-version' }
    }
    if (typeof raw.page.version === 'number' && raw.page.version > HISTORY_PAGE_FORMAT_VERSION) {
      return { status: 'unsupported', reason: 'unknown-page-version' }
    }
    const record = normalizeHistoryPageRecord(raw.page)
    if (record === undefined) return { status: 'corrupt', reason: 'invalid-page-record' }
    const namespace: HistoryNamespace = { serverId: raw.namespace.serverId, pairingEpoch: raw.namespace.pairingEpoch }
    if (record.serverId !== namespace.serverId || record.pairingEpoch !== namespace.pairingEpoch) {
      return { status: 'corrupt', reason: 'namespace-mismatch' }
    }
    const lookupKey = historyPageLookupKey(
      namespace,
      { originalSessionId: record.originalSessionId, addressKey: record.addressKey },
      record.params,
    )
    if (lookupKey !== raw.lookupKey) return { status: 'corrupt', reason: 'lookup-key-mismatch' }
    if (historyPageFileName(lookupKey) !== expectedFileName) return { status: 'corrupt', reason: 'file-name-mismatch' }
    const checksum = historyPageChecksum(record)
    if (checksum !== raw.checksum) return { status: 'corrupt', reason: 'checksum-mismatch' }
    return { status: 'ok', record, lookupKey, checksum, migrated: false }
  }

  // A legacy envelope carries `page` without the current kind marker.
  if (Object.hasOwn(raw, 'page')) {
    if (raw.schemaVersion !== undefined) {
      if (typeof raw.schemaVersion !== 'number') return { status: 'corrupt', reason: 'invalid-page-schema-version' }
      if (raw.schemaVersion > HISTORY_PAGE_STORE_SCHEMA_VERSION) {
        return { status: 'unsupported', reason: 'unknown-page-schema-version' }
      }
      if (raw.schemaVersion !== 0 && raw.schemaVersion !== HISTORY_PAGE_STORE_SCHEMA_VERSION) {
        return { status: 'corrupt', reason: 'invalid-page-schema-version' }
      }
    }
    if (!isPlainObject(raw.page)) return { status: 'corrupt', reason: 'invalid-page' }
    if (typeof raw.page.formatVersion === 'number' && raw.page.formatVersion > HISTORY_PAGE_FORMAT_VERSION) {
      return { status: 'unsupported', reason: 'unknown-page-format-version' }
    }
    if (typeof raw.page.version === 'number' && raw.page.version > HISTORY_PAGE_FORMAT_VERSION) {
      return { status: 'unsupported', reason: 'unknown-page-version' }
    }
    const record = normalizeHistoryPageRecord(raw.page)
    if (record === undefined) return { status: 'corrupt', reason: 'invalid-page-record' }
    const namespace: HistoryNamespace = { serverId: record.serverId, pairingEpoch: record.pairingEpoch }
    if (raw.namespace !== undefined) {
      if (!isHistoryNamespace(raw.namespace)) return { status: 'corrupt', reason: 'invalid-namespace' }
      if (raw.namespace.serverId !== namespace.serverId || raw.namespace.pairingEpoch !== namespace.pairingEpoch) {
        return { status: 'corrupt', reason: 'namespace-mismatch' }
      }
    }
    const lookupKey = historyPageLookupKey(
      namespace,
      { originalSessionId: record.originalSessionId, addressKey: record.addressKey },
      record.params,
    )
    if (historyPageFileName(lookupKey) !== expectedFileName) return { status: 'corrupt', reason: 'file-name-mismatch' }
    const checksum = historyPageChecksum(record)
    if (raw.checksum !== undefined && (typeof raw.checksum !== 'string' || raw.checksum !== checksum)) {
      return { status: 'corrupt', reason: 'checksum-mismatch' }
    }
    return { status: 'ok', record, lookupKey, checksum, migrated: true }
  }

  // A bare legacy record predates the envelope; normalize it as version 1.
  if (typeof raw.formatVersion === 'number' && raw.formatVersion > HISTORY_PAGE_FORMAT_VERSION) {
    return { status: 'unsupported', reason: 'unknown-page-format-version' }
  }
  if (typeof raw.formatVersion === 'number' && raw.formatVersion !== HISTORY_PAGE_FORMAT_VERSION) {
    return { status: 'corrupt', reason: 'invalid-page-format-version' }
  }
  if (typeof raw.version === 'number' && raw.version > HISTORY_PAGE_FORMAT_VERSION) {
    return { status: 'unsupported', reason: 'unknown-page-version' }
  }
  if (typeof raw.version === 'number' && raw.version !== HISTORY_PAGE_FORMAT_VERSION) {
    return { status: 'corrupt', reason: 'invalid-page-version' }
  }
  const patched = raw.formatVersion === HISTORY_PAGE_FORMAT_VERSION
    ? raw
    : { ...raw, formatVersion: HISTORY_PAGE_FORMAT_VERSION }
  const record = normalizeHistoryPageRecord(patched)
  if (record === undefined) return { status: 'corrupt', reason: 'invalid-page-record' }
  const namespace: HistoryNamespace = { serverId: record.serverId, pairingEpoch: record.pairingEpoch }
  const lookupKey = historyPageLookupKey(
    namespace,
    { originalSessionId: record.originalSessionId, addressKey: record.addressKey },
    record.params,
  )
  if (historyPageFileName(lookupKey) !== expectedFileName) return { status: 'corrupt', reason: 'file-name-mismatch' }
  return { status: 'ok', record, lookupKey, checksum: historyPageChecksum(record), migrated: true }
}

function parseIndexText(text: string, namespace: HistoryNamespace): IndexState {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { status: 'corrupt', reason: 'invalid-json' }
  }
  if (!isPlainObject(raw)) return { status: 'corrupt', reason: 'invalid-root' }
  if (Object.hasOwn(raw, 'kind')) {
    if (raw.kind !== HISTORY_PAGE_INDEX_KIND) {
      return typeof raw.schemaVersion === 'number' && raw.schemaVersion > HISTORY_PAGE_STORE_SCHEMA_VERSION
        ? { status: 'unsupported', reason: 'unknown-index-kind' }
        : { status: 'corrupt', reason: 'unknown-index-kind' }
    }
    if (raw.schemaVersion !== HISTORY_PAGE_STORE_SCHEMA_VERSION) {
      return typeof raw.schemaVersion === 'number' && raw.schemaVersion > HISTORY_PAGE_STORE_SCHEMA_VERSION
        ? { status: 'unsupported', reason: 'unknown-index-schema-version' }
        : { status: 'corrupt', reason: 'invalid-index-schema-version' }
    }
    if (!isHistoryNamespace(raw.namespace)) return { status: 'corrupt', reason: 'invalid-index-namespace' }
    if (
      raw.namespace.serverId !== namespace.serverId ||
      raw.namespace.pairingEpoch !== namespace.pairingEpoch
    ) return { status: 'corrupt', reason: 'index-namespace-mismatch' }
    if (!Array.isArray(raw.entries)) return { status: 'corrupt', reason: 'invalid-index-entries' }
    const entries: HistoryPageLogicalMetadata[] = []
    const seen = new Set<string>()
    for (const item of raw.entries) {
      const metadata = normalizeMetadata(item, namespace)
      if (metadata === undefined) return { status: 'corrupt', reason: 'invalid-index-entry' }
      if (seen.has(metadata.lookupKey)) return { status: 'corrupt', reason: 'duplicate-index-entry' }
      seen.add(metadata.lookupKey)
      entries.push(metadata)
    }
    return { status: 'ok', entries }
  }
  const version = typeof raw.schemaVersion === 'number'
    ? raw.schemaVersion
    : typeof raw.version === 'number'
      ? raw.version
      : undefined
  if (version !== undefined && version > HISTORY_PAGE_STORE_SCHEMA_VERSION) {
    return { status: 'unsupported', reason: 'unknown-index-version' }
  }
  if (Array.isArray(raw.entries) || Array.isArray(raw.pages)) {
    if (raw.namespace !== undefined) {
      if (!isHistoryNamespace(raw.namespace)) return { status: 'corrupt', reason: 'invalid-index-namespace' }
      if (
        raw.namespace.serverId !== namespace.serverId ||
        raw.namespace.pairingEpoch !== namespace.pairingEpoch
      ) return { status: 'corrupt', reason: 'index-namespace-mismatch' }
    }
    if (version !== undefined && version !== 0 && version !== HISTORY_PAGE_STORE_SCHEMA_VERSION) {
      return { status: 'corrupt', reason: 'invalid-index-version' }
    }
    return { status: 'legacy' }
  }
  return { status: 'corrupt', reason: 'invalid-index-shape' }
}

function namespacePaths(context: StoreContext, namespace: HistoryNamespace): NamespacePaths {
  const key = historyNamespaceKey(namespace)
  const dir = assertPathInside(context.rootDir, join(context.rootDir, key))
  const pagesDir = assertPathInside(context.rootDir, join(dir, HISTORY_PAGE_FILES_DIRECTORY))
  const quarantineDir = assertPathInside(context.rootDir, join(dir, HISTORY_PAGE_QUARANTINE_DIRECTORY))
  const indexFile = assertPathInside(context.rootDir, join(dir, HISTORY_PAGE_INDEX_FILE))
  return { dir, pagesDir, quarantineDir, indexFile }
}

function ensureSecureDir(context: StoreContext, dir: string): boolean {
  assertPathInside(context.rootDir, dir)
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if (errnoCode(error) !== 'EEXIST') throw error
  }
  const entry = lstatSync(dir)
  if (entry.isSymbolicLink()) throw new HistoryPageStoreError('unsafe-path', `managed directory is a symlink: ${dir}`)
  if (!entry.isDirectory()) throw new HistoryPageStoreError('unsafe-path', `managed path is not a directory: ${dir}`)
  if (!IS_WINDOWS) {
    const mode = entry.mode & 0o777
    if (mode !== 0o700) {
      chmodSync(dir, 0o700)
      return true
    }
  }
  return false
}

function existingSecureDir(context: StoreContext, dir: string): boolean {
  assertPathInside(context.rootDir, dir)
  let entry
  try {
    entry = lstatSync(dir)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return false
    throw error
  }
  if (entry.isSymbolicLink()) throw new HistoryPageStoreError('unsafe-path', `managed directory is a symlink: ${dir}`)
  if (!entry.isDirectory()) throw new HistoryPageStoreError('unsafe-path', `managed path is not a directory: ${dir}`)
  return true
}

function ensureProfileRoot(context: StoreContext, report?: HistoryPageMaintenanceReport): void {
  let profileStat
  try {
    profileStat = statSync(context.profileDataDir)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      throw new HistoryPageStoreError('invalid-profile-dir', `profile data directory does not exist: ${context.profileDataDir}`)
    }
    throw error
  }
  if (!profileStat.isDirectory()) {
    throw new HistoryPageStoreError('invalid-profile-dir', `profile data path is not a directory: ${context.profileDataDir}`)
  }
  if (ensureSecureDir(context, context.rootDir) && report !== undefined) report.permissionsRepaired += 1
}

function ensureNamespaceDirs(
  context: StoreContext,
  paths: NamespacePaths,
  options: { readonly quarantine?: boolean; readonly report?: HistoryPageMaintenanceReport } = {},
): void {
  if (ensureSecureDir(context, paths.dir) && options.report !== undefined) options.report.permissionsRepaired += 1
  if (ensureSecureDir(context, paths.pagesDir) && options.report !== undefined) options.report.permissionsRepaired += 1
  if (options.quarantine === true) {
    if (ensureSecureDir(context, paths.quarantineDir) && options.report !== undefined) options.report.permissionsRepaired += 1
  }
}

function existingNamespaceDirs(context: StoreContext, paths: NamespacePaths): boolean {
  if (!existingSecureDir(context, context.rootDir)) return false
  if (!existingSecureDir(context, paths.dir)) return false
  if (!existingSecureDir(context, paths.pagesDir)) return false
  return true
}

function fsyncDirectory(dir: string): void {
  if (IS_WINDOWS) return
  try {
    const fd = openSync(dir, constants.O_RDONLY)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
  }
}

function writeAtomicFile(context: StoreContext, target: string, text: string): void {
  assertPathInside(context.rootDir, target)
  const dir = dirname(target)
  const dirStat = lstatSync(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new HistoryPageStoreError('unsafe-path', `managed file parent is not a directory: ${dir}`)
  }
  const tmpPath = assertPathInside(
    context.rootDir,
    join(dir, `${TMP_FILE_PREFIX}${basename(target)}-${process.pid}-${context.now()}-${randomBytes(6).toString('hex')}`),
  )
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW
  const fd = openSync(tmpPath, flags, 0o600)
  try {
    try {
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (!IS_WINDOWS) chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, target)
    fsyncDirectory(dir)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
    }
    throw error
  }
}

function readRegularFileText(path: string, maxBytes: number): ReadFileResult {
  let entry
  try {
    entry = lstatSync(path)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { status: 'missing' }
    return { status: 'error', error }
  }
  if (entry.isSymbolicLink() || !entry.isFile()) return { status: 'unsafe' }
  const flags = constants.O_RDONLY | O_NOFOLLOW
  let fd: number
  try {
    fd = openSync(path, flags)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { status: 'missing' }
    if (errnoCode(error) === 'ELOOP') return { status: 'unsafe' }
    return { status: 'error', error }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { status: 'unsafe' }
    if (stat.size > maxBytes) return { status: 'too-large' }
    if (!IS_WINDOWS && (stat.mode & 0o077) !== 0) {
      try {
        chmodSync(path, 0o600)
      } catch {
      }
    }
    const text = readFileSync(fd, 'utf8')
    return { status: 'ok', text, size: stat.size }
  } catch (error) {
    return { status: 'error', error }
  } finally {
    closeSync(fd)
  }
}

function quarantineFile(
  context: StoreContext,
  paths: NamespacePaths,
  sourcePath: string,
  reason: 'corrupt' | 'orphan' | 'unsupported-version' | 'corrupt-index' | 'unsupported-index',
): string | undefined {
  let entry
  try {
    entry = lstatSync(sourcePath)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined
    throw error
  }
  ensureSecureDir(context, paths.quarantineDir)
  const safeBase = basename(sourcePath).replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 80) || 'entry'
  const destination = assertPathInside(
    context.rootDir,
    join(paths.quarantineDir, `${safeBase}.${reason}-${context.now()}-${randomBytes(4).toString('hex')}`),
  )
  renameSync(sourcePath, destination)
  if (!entry.isSymbolicLink() && entry.isFile() && !IS_WINDOWS) {
    try {
      chmodSync(destination, 0o600)
    } catch {
    }
  }
  return destination
}

function readIndexState(context: StoreContext, paths: NamespacePaths, namespace: HistoryNamespace): IndexState {
  const result = readRegularFileText(paths.indexFile, MAX_HISTORY_PAGE_INDEX_BYTES)
  if (result.status === 'missing') return { status: 'missing' }
  if (result.status === 'error') throw result.error
  if (result.status === 'unsafe') return { status: 'corrupt', reason: 'index-not-regular-file' }
  if (result.status === 'too-large') return { status: 'corrupt', reason: 'index-too-large' }
  return parseIndexText(result.text, namespace)
}

function writeNamespaceIndex(
  context: StoreContext,
  paths: NamespacePaths,
  namespace: HistoryNamespace,
  entries: readonly HistoryPageLogicalMetadata[],
): void {
  ensureSecureDir(context, paths.dir)
  const sorted = [...entries].sort((a, b) => (a.lookupKey < b.lookupKey ? -1 : a.lookupKey > b.lookupKey ? 1 : 0))
  const file: HistoryPageIndexFileV1 = {
    kind: HISTORY_PAGE_INDEX_KIND,
    schemaVersion: HISTORY_PAGE_STORE_SCHEMA_VERSION,
    namespace: { serverId: namespace.serverId, pairingEpoch: namespace.pairingEpoch },
    entries: sorted,
  }
  writeAtomicFile(context, paths.indexFile, JSON.stringify(file))
}

function removeTempEntries(
  context: StoreContext,
  dir: string,
  report?: HistoryPageMaintenanceReport,
): void {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return
    throw error
  }
  for (const name of names.sort()) {
    if (!name.startsWith(TMP_FILE_PREFIX)) continue
    const target = assertPathInside(context.rootDir, join(dir, name))
    let entry
    try {
      entry = lstatSync(target)
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') continue
      throw error
    }
    if (entry.isDirectory()) rmSync(target, { recursive: true, force: true })
    else unlinkSync(target)
    if (report !== undefined) report.tempFilesRemoved += 1
  }
}

function metadataMapsEqual(
  left: Map<string, HistoryPageLogicalMetadata>,
  right: Map<string, HistoryPageLogicalMetadata>,
): boolean {
  if (left.size !== right.size) return false
  for (const [key, value] of left) {
    const other = right.get(key)
    if (other === undefined || canonicalJson(value) !== canonicalJson(other)) return false
  }
  return true
}

function maintainNamespace(
  context: StoreContext,
  namespace: HistoryNamespace,
  report?: HistoryPageMaintenanceReport,
): Map<string, HistoryPageLogicalMetadata> {
  const paths = namespacePaths(context, namespace)
  ensureNamespaceDirs(context, paths, { report })
  removeTempEntries(context, paths.dir, report)
  removeTempEntries(context, paths.pagesDir, report)

  const indexState = readIndexState(context, paths, namespace)
  let indexNeedsWrite = false
  let validIndexEntries = new Map<string, HistoryPageLogicalMetadata>()
  if (indexState.status === 'ok') {
    validIndexEntries = new Map(indexState.entries.map((entry) => [entry.lookupKey, entry]))
  } else if (indexState.status === 'missing') {
    indexNeedsWrite = true
  } else if (indexState.status === 'legacy') {
    indexNeedsWrite = true
    if (report !== undefined) report.indexesMigrated += 1
  } else if (indexState.status === 'unsupported') {
    quarantineFile(context, paths, paths.indexFile, 'unsupported-index')
    if (report !== undefined) report.unsupportedIndexesQuarantined += 1
    indexNeedsWrite = true
  } else {
    quarantineFile(context, paths, paths.indexFile, 'corrupt-index')
    if (report !== undefined) report.corruptIndexesQuarantined += 1
    indexNeedsWrite = true
  }

  const indexWasValid = indexState.status === 'ok'
  const finalEntries = new Map<string, HistoryPageLogicalMetadata>()
  const names = readdirSync(paths.pagesDir).sort()
  for (const name of names) {
    if (name.startsWith(TMP_FILE_PREFIX)) continue
    const filePath = assertPathInside(context.rootDir, join(paths.pagesDir, name))
    if (!PAGE_FILE_NAME_PATTERN.test(name)) {
      quarantineFile(context, paths, filePath, 'orphan')
      if (report !== undefined) report.orphanFilesQuarantined += 1
      continue
    }
    const result = readRegularFileText(filePath, context.maxPageBytes)
    if (result.status === 'missing') continue
    if (result.status === 'error') throw result.error
    if (result.status === 'unsafe') {
      quarantineFile(context, paths, filePath, 'orphan')
      if (report !== undefined) report.orphanFilesQuarantined += 1
      continue
    }
    if (result.status === 'too-large') {
      quarantineFile(context, paths, filePath, 'corrupt')
      if (report !== undefined) report.corruptPagesQuarantined += 1
      continue
    }
    const parsed = parsePageFileText(result.text, name)
    if (parsed.status === 'corrupt') {
      quarantineFile(context, paths, filePath, 'corrupt')
      if (report !== undefined) report.corruptPagesQuarantined += 1
      continue
    }
    if (parsed.status === 'unsupported') {
      quarantineFile(context, paths, filePath, 'unsupported-version')
      if (report !== undefined) report.unsupportedPagesQuarantined += 1
      continue
    }
    let byteLength = result.size
    if (parsed.migrated) {
      const built = buildPageFile(parsed.record)
      writeAtomicFile(context, filePath, built.serialized)
      byteLength = Buffer.byteLength(built.serialized, 'utf8')
      if (report !== undefined) report.pagesMigrated += 1
    }
    const metadata = metadataFromRecord(
      namespace,
      parsed.record,
      parsed.lookupKey,
      name,
      byteLength,
      parsed.checksum,
    )
    if (finalEntries.has(parsed.lookupKey)) {
      quarantineFile(context, paths, filePath, 'corrupt')
      if (report !== undefined) report.corruptPagesQuarantined += 1
      continue
    }
    finalEntries.set(parsed.lookupKey, metadata)
    const indexed = validIndexEntries.get(parsed.lookupKey)
    if (indexed === undefined) {
      if (report !== undefined) report.orphanPagesRecovered += 1
    } else if (canonicalJson(indexed) !== canonicalJson(metadata)) {
      if (report !== undefined) report.indexEntriesRepaired += 1
    }
  }

  if (indexWasValid) {
    for (const key of validIndexEntries.keys()) {
      if (!finalEntries.has(key)) {
        indexNeedsWrite = true
        if (report !== undefined) report.missingPageEntriesRemoved += 1
      }
    }
    if (!metadataMapsEqual(validIndexEntries, finalEntries)) indexNeedsWrite = true
  } else if (finalEntries.size > 0) {
    indexNeedsWrite = true
  }
  if (indexNeedsWrite) {
    writeNamespaceIndex(context, paths, namespace, [...finalEntries.values()])
  }
  if (report !== undefined) report.pagesIndexed += finalEntries.size
  return finalEntries
}

function newMaintenanceReport(): HistoryPageMaintenanceReport {
  return {
    namespacesScanned: 0,
    pagesIndexed: 0,
    orphanPagesRecovered: 0,
    corruptPagesQuarantined: 0,
    unsupportedPagesQuarantined: 0,
    orphanFilesQuarantined: 0,
    missingPageEntriesRemoved: 0,
    indexEntriesRepaired: 0,
    corruptIndexesQuarantined: 0,
    unsupportedIndexesQuarantined: 0,
    indexesMigrated: 0,
    pagesMigrated: 0,
    tempFilesRemoved: 0,
    permissionsRepaired: 0,
  }
}

function listValidNamespaces(context: StoreContext): HistoryNamespace[] {
  if (!existingSecureDir(context, context.rootDir)) return []
  const namespaces: HistoryNamespace[] = []
  for (const entry of readdirSync(context.rootDir, { withFileTypes: true })) {
    const namespace = parseHistoryNamespaceKey(entry.name)
    if (namespace === undefined) continue
    const dir = assertPathInside(context.rootDir, join(context.rootDir, entry.name))
    const stat = lstatSync(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new HistoryPageStoreError('unsafe-path', `namespace entry is not a directory: ${dir}`)
    }
    namespaces.push(namespace)
  }
  return namespaces
}

function deleteIndexedPageFile(
  context: StoreContext,
  paths: NamespacePaths,
  fileName: string,
): boolean {
  const filePath = assertPathInside(context.rootDir, join(paths.pagesDir, fileName))
  let entry
  try {
    entry = lstatSync(filePath)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return false
    throw error
  }
  if (entry.isDirectory()) throw new HistoryPageStoreError('unsafe-path', `page path is a directory: ${filePath}`)
  unlinkSync(filePath)
  return true
}

function removeIndexEntry(
  context: StoreContext,
  paths: NamespacePaths,
  namespace: HistoryNamespace,
  lookupKey: string,
): void {
  try {
    if (!existingSecureDir(context, context.rootDir) || !existingSecureDir(context, paths.dir)) return
    const state = readIndexState(context, paths, namespace)
    if (state.status !== 'ok') return
    const next = state.entries.filter((entry) => entry.lookupKey !== lookupKey)
    if (next.length !== state.entries.length) writeNamespaceIndex(context, paths, namespace, next)
  } catch {
  }
}

function readPageFromFile(
  context: StoreContext,
  paths: NamespacePaths,
  namespace: HistoryNamespace,
  lookupKey: string,
): HistoryPageRecord | undefined {
  const fileName = historyPageFileName(lookupKey)
  const filePath = assertPathInside(context.rootDir, join(paths.pagesDir, fileName))
  const result = readRegularFileText(filePath, context.maxPageBytes)
  if (result.status === 'missing' || result.status === 'unsafe') return undefined
  if (result.status === 'error') throw result.error
  if (result.status === 'too-large') {
    quarantineFile(context, paths, filePath, 'corrupt')
    removeIndexEntry(context, paths, namespace, lookupKey)
    return undefined
  }
  const parsed = parsePageFileText(result.text, fileName)
  if (parsed.status === 'corrupt') {
    quarantineFile(context, paths, filePath, 'corrupt')
    removeIndexEntry(context, paths, namespace, lookupKey)
    return undefined
  }
  if (parsed.status === 'unsupported') {
    quarantineFile(context, paths, filePath, 'unsupported-version')
    removeIndexEntry(context, paths, namespace, lookupKey)
    return undefined
  }
  if (parsed.lookupKey !== lookupKey) {
    quarantineFile(context, paths, filePath, 'corrupt')
    removeIndexEntry(context, paths, namespace, lookupKey)
    return undefined
  }
  if (parsed.migrated) {
    try {
      const built = buildPageFile(parsed.record)
      writeAtomicFile(context, filePath, built.serialized)
    } catch {
    }
  }
  return parsed.record
}

function filterMetadata(
  entry: HistoryPageLogicalMetadata,
  filter: {
    readonly addressKey?: string
    readonly originalSessionId?: string
    readonly headerFingerprint?: string
    readonly range?: HistoryPageRange
  },
): boolean {
  if (filter.addressKey !== undefined && entry.addressKey !== filter.addressKey) return false
  if (filter.originalSessionId !== undefined && entry.originalSessionId !== filter.originalSessionId) return false
  if (filter.headerFingerprint !== undefined && entry.headerFingerprint !== filter.headerFingerprint) return false
  if (filter.range !== undefined) {
    if (filter.range.throughSeq !== undefined && entry.range.throughSeq !== filter.range.throughSeq) return false
    if (filter.range.startSeq !== undefined || filter.range.endSeq !== undefined) {
      if (entry.range.startSeq === undefined || entry.range.endSeq === undefined) return false
      const queryStart = filter.range.startSeq ?? 0
      const queryEnd = filter.range.endSeq ?? Number.POSITIVE_INFINITY
      if (entry.range.startSeq > queryEnd || entry.range.endSeq < queryStart) return false
    }
  }
  return true
}

function sortMetadata(entries: readonly HistoryPageLogicalMetadata[]): HistoryPageLogicalMetadata[] {
  return [...entries].sort((a, b) => {
    if (b.writtenAt !== a.writtenAt) return b.writtenAt - a.writtenAt
    return a.lookupKey < b.lookupKey ? -1 : a.lookupKey > b.lookupKey ? 1 : 0
  })
}

export function createHistoryPageStore(options: HistoryPageStoreOptions): HistoryPageStore {
  if (!isPlainObject(options)) {
    throw new HistoryPageStoreError('invalid-profile-dir', 'options must be an object with profileDataDir')
  }
  const profileDataDir = resolveHistoryPageStoreDir(options.profileDataDir)
  const maxPageBytes = options.maxPageBytes ?? DEFAULT_MAX_HISTORY_PAGE_BYTES
  if (!Number.isSafeInteger(maxPageBytes) || maxPageBytes <= 0) {
    throw new RangeError('maxPageBytes must be a positive safe integer')
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw new TypeError('now must be a function')
  }
  const context: StoreContext = {
    rootDir: profileDataDir,
    profileDataDir: resolve(options.profileDataDir),
    maxPageBytes,
    now: options.now ?? Date.now,
  }

  function namespaceOf(namespace: unknown): HistoryNamespace | undefined {
    return isHistoryNamespace(namespace)
      ? { serverId: namespace.serverId, pairingEpoch: namespace.pairingEpoch }
      : undefined
  }

  function currentMatches(namespace: HistoryNamespace, optionsValue?: HistoryPageGetOptions): boolean {
    if (optionsValue?.currentNamespace === undefined) return true
    return matchHistoryNamespace(optionsValue.currentNamespace, namespace) !== undefined
  }

  function entriesForRead(namespace: HistoryNamespace): HistoryPageLogicalMetadata[] {
    const paths = namespacePaths(context, namespace)
    if (!existingSecureDir(context, context.rootDir)) return []
    if (!existingSecureDir(context, paths.dir)) return []
    if (!existingSecureDir(context, paths.pagesDir)) {
      return [...maintainNamespace(context, namespace, undefined).values()]
    }
    const state = readIndexState(context, paths, namespace)
    if (state.status === 'ok') return [...state.entries]
    if (state.status === 'legacy' || state.status === 'corrupt' || state.status === 'unsupported') {
      return [...maintainNamespace(context, namespace, undefined).values()]
    }
    if (!existingSecureDir(context, paths.pagesDir)) return []
    return [...maintainNamespace(context, namespace, undefined).values()]
  }

  const store: HistoryPageStore = {
    rootDir: profileDataDir,
    profileDataDir: context.profileDataDir,

    putPage(input) {
      const record = normalizeHistoryPageRecord(input)
      if (record === undefined) return false
      const namespace: HistoryNamespace = { serverId: record.serverId, pairingEpoch: record.pairingEpoch }
      const built = buildPageFile(record)
      if (Buffer.byteLength(built.serialized, 'utf8') > context.maxPageBytes) return false
      ensureProfileRoot(context)
      const paths = namespacePaths(context, namespace)
      ensureNamespaceDirs(context, paths)
      const pagePath = assertPathInside(context.rootDir, join(paths.pagesDir, built.fileName))
      writeAtomicFile(context, pagePath, built.serialized)
      const state = readIndexState(context, paths, namespace)
      if (state.status === 'ok') {
        const metadata = metadataFromRecord(
          namespace,
          record,
          built.lookupKey,
          built.fileName,
          Buffer.byteLength(built.serialized, 'utf8'),
          built.checksum,
        )
        const entries = state.entries.filter((entry) => entry.lookupKey !== built.lookupKey)
        entries.push(metadata)
        writeNamespaceIndex(context, paths, namespace, entries)
      } else {
        maintainNamespace(context, namespace, undefined)
      }
      return true
    },

    getPage(namespaceInput, addressInput, paramsInput, optionsValue) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined || !currentMatches(namespace, optionsValue)) return undefined
      const identity = normalizeAddress(addressInput)
      const params = normalizeParams(paramsInput)
      if (identity === undefined || params === undefined) return undefined
      const paths = namespacePaths(context, namespace)
      if (!existingNamespaceDirs(context, paths)) return undefined
      const lookupKey = historyPageLookupKey(namespace, identity, params)
      const record = readPageFromFile(context, paths, namespace, lookupKey)
      if (record === undefined) return undefined
      if (optionsValue?.headerFingerprint !== undefined && record.headerFingerprint !== optionsValue.headerFingerprint) {
        return undefined
      }
      return record
    },

    getPageByLookupKey(namespaceInput, lookupKey, optionsValue) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined || !currentMatches(namespace, optionsValue)) return undefined
      if (typeof lookupKey !== 'string' || lookupKey === '') return undefined
      const paths = namespacePaths(context, namespace)
      if (!existingNamespaceDirs(context, paths)) return undefined
      const record = readPageFromFile(context, paths, namespace, lookupKey)
      if (record === undefined) return undefined
      if (optionsValue?.headerFingerprint !== undefined && record.headerFingerprint !== optionsValue.headerFingerprint) {
        return undefined
      }
      return record
    },

    listPages(namespaceInput, filter) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined) return []
      if (filter !== undefined && !isPlainObject(filter)) return []
      const safeFilter: HistoryPageFilter = filter === undefined ? {} : filter
      let addressKey: string | undefined
      if (safeFilter.address !== undefined) {
        const addressIdentity = normalizeAddress(safeFilter.address)
        if (addressIdentity === undefined) return []
        addressKey = addressIdentity.addressKey
      }
      let originalSessionId: string | undefined
      if (safeFilter.originalSessionId !== undefined) {
        if (typeof safeFilter.originalSessionId !== 'string' || safeFilter.originalSessionId === '') return []
        originalSessionId = safeFilter.originalSessionId
      }
      let headerFingerprint: string | undefined
      if (safeFilter.headerFingerprint !== undefined) {
        if (typeof safeFilter.headerFingerprint !== 'string' || safeFilter.headerFingerprint === '') return []
        headerFingerprint = safeFilter.headerFingerprint
      }
      let range: HistoryPageRange | undefined
      if (safeFilter.range !== undefined) {
        range = normalizeHistoryPageRange(safeFilter.range)
        if (range === undefined) return []
      }
      return sortMetadata(entriesForRead(namespace).filter((entry) => filterMetadata(entry, {
        ...(addressKey !== undefined ? { addressKey } : {}),
        ...(originalSessionId !== undefined ? { originalSessionId } : {}),
        ...(headerFingerprint !== undefined ? { headerFingerprint } : {}),
        ...(range !== undefined ? { range } : {}),
      })))
    },

    queryPagesByRange(namespaceInput, addressInput, rangeInput, optionsValue) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined) return []
      const identity = normalizeAddress(addressInput)
      if (identity === undefined) return []
      const range = normalizeHistoryPageRange(rangeInput)
      if (range === undefined) return []
      if (optionsValue?.headerFingerprint !== undefined &&
        (typeof optionsValue.headerFingerprint !== 'string' || optionsValue.headerFingerprint === '')) return []
      return store.listPages(namespace, {
        address: identity.address,
        range,
        ...(optionsValue?.headerFingerprint !== undefined ? { headerFingerprint: optionsValue.headerFingerprint } : {}),
      })
    },

    deletePage(namespaceInput, addressInput, paramsInput) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined) return false
      const identity = normalizeAddress(addressInput)
      const params = normalizeParams(paramsInput)
      if (identity === undefined || params === undefined) return false
      const paths = namespacePaths(context, namespace)
      if (!existingNamespaceDirs(context, paths)) return false
      const lookupKey = historyPageLookupKey(namespace, identity, params)
      const removedFile = deleteIndexedPageFile(context, paths, historyPageFileName(lookupKey))
      let removedEntry = false
      const state = readIndexState(context, paths, namespace)
      if (state.status === 'ok') {
        const next = state.entries.filter((entry) => entry.lookupKey !== lookupKey)
        if (next.length !== state.entries.length) {
          removedEntry = true
          writeNamespaceIndex(context, paths, namespace, next)
        }
      } else if (state.status === 'legacy' || state.status === 'corrupt' || state.status === 'unsupported') {
        maintainNamespace(context, namespace, undefined)
      }
      return removedFile || removedEntry
    },

    deleteSession(namespaceInput, sessionIds) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined) return 0
      const ids = typeof sessionIds === 'string'
        ? [sessionIds]
        : Array.isArray(sessionIds)
          ? [...sessionIds]
          : []
      if (ids.length === 0 || ids.some((id) => typeof id !== 'string' || id === '')) return 0
      const wanted = new Set(ids)
      const paths = namespacePaths(context, namespace)
      if (!existingNamespaceDirs(context, paths)) return 0
      const selected = entriesForRead(namespace).filter((entry) => wanted.has(entry.originalSessionId))
      if (selected.length === 0) return 0
      let removed = 0
      for (const entry of selected) {
        if (deleteIndexedPageFile(context, paths, entry.file)) removed += 1
      }
      const state = readIndexState(context, paths, namespace)
      const base = state.status === 'ok' ? state.entries : entriesForRead(namespace)
      const next = base.filter((entry) => !wanted.has(entry.originalSessionId))
      writeNamespaceIndex(context, paths, namespace, next)
      return selected.length;
    },

    purgeNamespace(namespaceInput) {
      const namespace = namespaceOf(namespaceInput)
      if (namespace === undefined) return 0
      if (!existingSecureDir(context, context.rootDir)) return 0
      const paths = namespacePaths(context, namespace)
      let entry
      try {
        entry = lstatSync(paths.dir)
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') return 0
        throw error
      }
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new HistoryPageStoreError('unsafe-path', `namespace entry is not a directory: ${paths.dir}`)
      }
      const count = entriesForRead(namespace).length
      rmSync(paths.dir, { recursive: true, force: true })
      return count
    },

    deleteServer(serverId) {
      if (!isHistoryServerId(serverId)) return 0
      let removed = 0
      for (const namespace of listValidNamespaces(context)) {
        if (namespace.serverId !== serverId) continue
        removed += store.purgeNamespace(namespace)
      }
      return removed
    },

    purgeAll() {
      let removed = 0
      for (const namespace of listValidNamespaces(context)) {
        removed += store.purgeNamespace(namespace)
      }
      return removed
    },

    maintain() {
      const report = newMaintenanceReport()
      ensureProfileRoot(context, report)
      removeTempEntries(context, context.rootDir, report)
      for (const entry of readdirSync(context.rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith(TMP_FILE_PREFIX)) continue
        const namespace = parseHistoryNamespaceKey(entry.name)
        if (namespace === undefined) continue
        const dir = assertPathInside(context.rootDir, join(context.rootDir, entry.name))
        const stat = lstatSync(dir)
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new HistoryPageStoreError('unsafe-path', `namespace entry is not a directory: ${dir}`)
        }
        maintainNamespace(context, namespace, report)
        report.namespacesScanned += 1
      }
      return report
    },
  }

  return store
}
