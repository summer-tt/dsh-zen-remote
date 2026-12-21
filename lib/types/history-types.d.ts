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
/** On-disk/on-wire schema version of one stored history page. */
export declare const HISTORY_PAGE_FORMAT_VERSION: 1;
export type HistoryPageFormatVersion = typeof HISTORY_PAGE_FORMAT_VERSION;
/** 16 random bytes render as 32 lowercase hex chars. */
export declare const PAIRING_EPOCH_BYTES = 16;
/** The persisted pairing epoch shape (`randomBytes(16).toString('hex')`). */
export declare const PAIRING_EPOCH_PATTERN: RegExp;
/** The 8-hex server id shape (`randomBytes(4).toString('hex')`). */
export declare const HISTORY_SERVER_ID_PATTERN: RegExp;
export declare function isPairingEpoch(value: unknown): value is string;
export declare function generatePairingEpoch(): string;
export declare function isHistoryServerId(value: unknown): value is string;
/** The ONE pairing-scoped cache namespace: server + pairing generation. */
export interface HistoryNamespace {
    readonly serverId: string;
    readonly pairingEpoch: string;
}
/** Live verified-pairing identity (the pool's `historyPairing` marker). */
export type HistoryPairingIdentity = HistoryNamespace;
export declare function isHistoryNamespace(value: unknown): value is HistoryNamespace;
/**
 * Build a legal namespace from raw parts; malformed input answers `undefined`
 * instead of a half-valid namespace the store would have to re-check.
 */
export declare function historyNamespaceOf(serverId: unknown, pairingEpoch: unknown): HistoryNamespace | undefined;
/** Path-safe, injective, parseable cache key for one namespace. */
export declare function historyNamespaceKey(namespace: HistoryNamespace): string;
export declare function parseHistoryNamespaceKey(key: unknown): HistoryNamespace | undefined;
/**
 * Resolve a candidate namespace against the LIVE one. Any difference in
 * `serverId` or `pairingEpoch`, malformed input or a missing live namespace
 * answers `undefined` — stale epochs fail closed as a cache miss.
 */
export declare function matchHistoryNamespace(current: HistoryNamespace | undefined, candidate: unknown): HistoryNamespace | undefined;
export declare function isCurrentHistoryNamespace(candidate: unknown, current: HistoryNamespace | undefined): boolean;
/** The original, non-virtual DSH address selector a history request names. */
export interface HistorySessionAddressSelector {
    readonly kind: 'session';
    readonly sessionId: string;
}
export interface HistorySubagentAddressSelector {
    readonly kind: 'subagent';
    readonly parentSessionId: string;
    readonly childSessionId: string;
    readonly mode?: string;
}
export type HistoryAddressSelector = HistorySessionAddressSelector | HistorySubagentAddressSelector;
/** Normalized address plus the real server-side session id it reads. */
export interface HistoryAddressIdentity {
    readonly address: HistoryAddressSelector;
    /**
     * The server's own session id: `sessionId` for an ordinary session and
     * `childSessionId` for a subagent address. Never a `zr~<serverId>~` virtual
     * id — cache entries live in the original id space.
     */
    readonly originalSessionId: string;
    /** Collision-free canonical selector key. */
    readonly addressKey: string;
}
/**
 * Validate and normalize one address selector. The canonical key matches the
 * in-memory cache's existing `session:<id>` /
 * `subagent:<JSON tuple>` shapes so memory and persistent stores address the
 * same session family with the same key.
 */
export declare function normalizeHistoryAddressSelector(value: unknown): HistoryAddressIdentity | undefined;
/** Canonical request parameters that select one logical page. */
export interface HistoryPageCanonicalParams {
    /** Exclusive upper bound of an older page; omitted for the latest window. */
    readonly beforeSeq?: number;
    /** DSH message budget; omitted leaves the Host default in force. */
    readonly maxMessages?: number;
    /** Turn-window stop rule (`turnWindow.minMessages`). */
    readonly minMessages?: number;
    /** Turn-window stop rule (`turnWindow.minTurns`). */
    readonly minTurns?: number;
}
/** Inclusive log cut and/or the source-seq span materialized in a page. */
export interface HistoryPageRange {
    /** Inclusive Host cut (`throughSeq`); omitted when read at the observed end. */
    readonly throughSeq?: number;
    /** Inclusive first source seq covered by the page's records. */
    readonly startSeq?: number;
    /** Inclusive last source seq covered by the page's records. */
    readonly endSeq?: number;
}
/**
 * Canonicalize flat page params (also accepting DSH's nested `turnWindow`
 * shape). Undefined inputs are dropped — never stored as explicit keys — and
 * malformed values answer `undefined` instead of being coerced.
 */
export declare function canonicalizeHistoryPageParams(input: unknown): HistoryPageCanonicalParams | undefined;
/** Stable identity of one canonical parameter tuple (fixed field order). */
export declare function historyPageParamsKey(params: HistoryPageCanonicalParams): string;
/** Validate the request-side page range fields. */
export declare function normalizeHistoryPageRange(input: unknown): HistoryPageRange | undefined;
/** One logical history page as held in memory or persisted by the page store. */
export interface HistoryPageRecord {
    readonly formatVersion: HistoryPageFormatVersion;
    readonly serverId: string;
    readonly pairingEpoch: string;
    readonly originalSessionId: string;
    readonly address: HistoryAddressSelector;
    readonly addressKey: string;
    /** Mirrors `params.beforeSeq`; absent for the latest window. */
    readonly beforeSeq?: number;
    readonly params: HistoryPageCanonicalParams;
    readonly range: HistoryPageRange;
    readonly records: readonly unknown[];
    readonly hasMore: boolean;
    readonly writtenAt: number;
    /** Opaque fingerprint of the session header/history version this page belongs to. */
    readonly headerFingerprint: string;
}
export declare function isSupportedHistoryPageFormatVersion(value: unknown): value is HistoryPageFormatVersion;
/**
 * Lookup key for one logical page: namespace key + canonical address +
 * canonical params. The pairing epoch is part of the namespace KEY, so a
 * rotated epoch physically addresses a different entry and an old page can
 * never satisfy a new lookup.
 */
export declare function historyPageLookupKey(namespace: HistoryNamespace, identity: Pick<HistoryAddressIdentity, 'addressKey' | 'originalSessionId'>, params: HistoryPageCanonicalParams): string;
//# sourceMappingURL=history-types.d.ts.map