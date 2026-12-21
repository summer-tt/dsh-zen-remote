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
import { type HistoryAddressSelector, type HistoryNamespace, type HistoryPageCanonicalParams, type HistoryPageRange, type HistoryPageRecord } from './history-types.js';
export declare const HISTORY_PAGE_STORE_DIRECTORY = "zen-remote-history-pages";
export declare const HISTORY_PAGE_STORE_SCHEMA_VERSION: 1;
export declare const HISTORY_PAGE_FILE_KIND = "dsh-zen-remote.history-page";
export declare const HISTORY_PAGE_INDEX_FILE = "index.json";
export declare const HISTORY_PAGE_FILES_DIRECTORY = "pages";
export declare const HISTORY_PAGE_QUARANTINE_DIRECTORY = "quarantine";
export declare const HISTORY_PAGE_INDEX_KIND = "dsh-zen-remote.history-page-index";
export declare const DEFAULT_MAX_HISTORY_PAGE_BYTES: number;
export type HistoryPageStoreErrorCode = 'invalid-profile-dir' | 'unsafe-path';
export declare class HistoryPageStoreError extends Error {
    readonly code: HistoryPageStoreErrorCode;
    constructor(code: HistoryPageStoreErrorCode, message: string);
}
/** Metadata sufficient to evaluate a page without reading its records. */
export interface HistoryPageLogicalMetadata {
    readonly namespace: HistoryNamespace;
    readonly lookupKey: string;
    readonly file: string;
    readonly originalSessionId: string;
    readonly address: HistoryAddressSelector;
    readonly addressKey: string;
    readonly params: HistoryPageCanonicalParams;
    readonly paramsKey: string;
    readonly beforeSeq?: number;
    readonly range: HistoryPageRange;
    readonly hasMore: boolean;
    readonly writtenAt: number;
    readonly headerFingerprint: string;
    readonly recordCount: number;
    readonly byteLength: number;
    readonly checksum: string;
}
export interface HistoryPageFilter {
    readonly address?: HistoryAddressSelector | string;
    readonly originalSessionId?: string;
    readonly headerFingerprint?: string;
    readonly range?: HistoryPageRange;
}
export interface HistoryPageGetOptions {
    /** Fail closed unless the requested namespace matches this live namespace. */
    readonly currentNamespace?: HistoryNamespace;
    /** Only return a page belonging to this exact session header version. */
    readonly headerFingerprint?: string;
}
export interface HistoryPageStoreOptions {
    /** Injected profile data directory. Must be an absolute path. */
    readonly profileDataDir: string;
    /** Injectable clock used only for quarantine file names. */
    readonly now?: () => number;
    /** Upper bound for one page file, including its JSON envelope. */
    readonly maxPageBytes?: number;
}
export interface HistoryPageMaintenanceReport {
    namespacesScanned: number;
    pagesIndexed: number;
    orphanPagesRecovered: number;
    corruptPagesQuarantined: number;
    unsupportedPagesQuarantined: number;
    orphanFilesQuarantined: number;
    missingPageEntriesRemoved: number;
    indexEntriesRepaired: number;
    corruptIndexesQuarantined: number;
    unsupportedIndexesQuarantined: number;
    indexesMigrated: number;
    pagesMigrated: number;
    tempFilesRemoved: number;
    permissionsRepaired: number;
}
export interface HistoryPageStore {
    readonly rootDir: string;
    readonly profileDataDir: string;
    putPage(record: unknown): boolean;
    getPage(namespace: HistoryNamespace, address: HistoryAddressSelector | string, params?: HistoryPageCanonicalParams, options?: HistoryPageGetOptions): HistoryPageRecord | undefined;
    getPageByLookupKey(namespace: HistoryNamespace, lookupKey: string, options?: HistoryPageGetOptions): HistoryPageRecord | undefined;
    listPages(namespace: HistoryNamespace, filter?: HistoryPageFilter): HistoryPageLogicalMetadata[];
    queryPagesByRange(namespace: HistoryNamespace, address: HistoryAddressSelector | string, range: HistoryPageRange, options?: {
        readonly headerFingerprint?: string;
    }): HistoryPageLogicalMetadata[];
    deletePage(namespace: HistoryNamespace, address: HistoryAddressSelector | string, params?: HistoryPageCanonicalParams): boolean;
    deleteSession(namespace: HistoryNamespace, sessionIds: string | readonly string[]): number;
    purgeNamespace(namespace: HistoryNamespace): number;
    deleteServer(serverId: string): number;
    purgeAll(): number;
    maintain(): HistoryPageMaintenanceReport;
}
export declare function historyPageChecksum(record: HistoryPageRecord): string;
export declare function historyPageFileName(lookupKey: string): string;
export declare function resolveHistoryPageStoreDir(profileDataDir: string): string;
/**
 * Validate and canonicalize one logical page. Undefined means the record is
 * malformed and must never reach disk or answer a lookup.
 */
export declare function normalizeHistoryPageRecord(value: unknown): HistoryPageRecord | undefined;
export declare function createHistoryPageStore(options: HistoryPageStoreOptions): HistoryPageStore;
//# sourceMappingURL=history-page-store.d.ts.map