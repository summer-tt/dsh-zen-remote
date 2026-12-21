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
import { type HistoryAddressIdentity, type HistoryAddressSelector, type HistoryNamespace, type HistoryPageCanonicalParams } from './history-types.js';
export declare const HISTORY_RETRIEVAL_KINDS: readonly ["page-fetch", "cold-safe-snapshot", "revalidation"];
export type HistoryRetrievalKind = (typeof HISTORY_RETRIEVAL_KINDS)[number];
export type HistoryRetrievalErrorCode = 'invalid-request' | 'fenced' | 'aborted' | 'disposed' | 'no-fetcher';
export interface HistoryRetrievalErrorOptions {
    readonly kind?: HistoryRetrievalKind;
    readonly key?: string;
    readonly cause?: unknown;
}
export declare class HistoryRetrievalError extends Error {
    readonly code: HistoryRetrievalErrorCode;
    readonly kind?: HistoryRetrievalKind;
    readonly key?: string;
    constructor(code: HistoryRetrievalErrorCode, message: string, options?: HistoryRetrievalErrorOptions);
}
export declare function isHistoryRetrievalError(value: unknown, code?: HistoryRetrievalErrorCode): value is HistoryRetrievalError;
export type HistoryRetrievalDiscardReason = 'aborted' | 'fenced' | 'disposed' | 'late-ownership' | 'namespace-changed';
export interface HistoryRetrievalDiscardEvent {
    readonly operationId: number;
    readonly key: string;
    readonly kind: HistoryRetrievalKind;
    readonly namespaceKey: string;
    readonly generation: number;
    readonly reason: HistoryRetrievalDiscardReason;
    readonly outcome: 'resolved' | 'rejected';
}
export interface HistoryRetrievalClock {
    now(): number;
}
export interface HistoryRetrievalSubscriberOptions {
    readonly signal?: AbortSignal;
}
export interface HistoryRetrievalContextFields {
    readonly key: string;
    readonly operationId: number;
    readonly namespace: HistoryNamespace;
    readonly namespaceKey: string;
    readonly generation: number;
    readonly startedAt: number;
    readonly address: HistoryAddressSelector;
    readonly identity: HistoryAddressIdentity;
}
export interface HistoryPageFetchContext extends HistoryRetrievalContextFields {
    readonly kind: 'page-fetch';
    readonly params: HistoryPageCanonicalParams;
    readonly throughSeq?: number;
    readonly headerFingerprint?: string;
    readonly variant?: string;
    readonly payload?: unknown;
}
export interface HistoryRetrievalTurnWindow {
    readonly minMessages?: number;
    readonly minTurns?: number;
}
export interface HistoryColdSafeSnapshotContext extends HistoryRetrievalContextFields {
    readonly kind: 'cold-safe-snapshot';
    readonly knownCursor?: number;
    readonly maxMessages?: number;
    readonly minMessages?: number;
    readonly minTurns?: number;
    readonly assistantStream?: boolean;
    readonly variant?: string;
    readonly payload?: unknown;
}
export type HistoryRevalidationTarget = 'page' | 'snapshot';
export interface HistoryRevalidationContext extends HistoryRetrievalContextFields {
    readonly kind: 'revalidation';
    readonly target: HistoryRevalidationTarget;
    readonly knownCursor?: number;
    readonly headerFingerprint?: string;
    readonly params?: HistoryPageCanonicalParams;
    readonly maxMessages?: number;
    readonly minMessages?: number;
    readonly minTurns?: number;
    readonly assistantStream?: boolean;
    readonly variant?: string;
    readonly payload?: unknown;
}
export interface HistoryPageFetchKeyOptions {
    readonly throughSeq?: number;
    readonly headerFingerprint?: string;
    readonly variant?: string;
}
export interface HistoryPageFetchRequest extends HistoryPageFetchKeyOptions {
    readonly namespace: HistoryNamespace;
    readonly address: HistoryAddressSelector | string;
    readonly params?: HistoryPageCanonicalParams | Readonly<Record<string, unknown>>;
    readonly payload?: unknown;
    readonly generation?: number;
}
export interface HistoryColdSafeSnapshotKeyOptions {
    readonly knownCursor?: number;
    readonly maxMessages?: number;
    readonly minMessages?: number;
    readonly minTurns?: number;
    readonly turnWindow?: HistoryRetrievalTurnWindow;
    readonly assistantStream?: boolean;
    readonly variant?: string;
}
export interface HistoryColdSafeSnapshotRequest extends HistoryColdSafeSnapshotKeyOptions {
    readonly namespace: HistoryNamespace;
    readonly address: HistoryAddressSelector | string;
    readonly payload?: unknown;
    readonly generation?: number;
}
export interface HistoryRevalidationKeyOptions {
    readonly target?: HistoryRevalidationTarget;
    readonly knownCursor?: number;
    readonly headerFingerprint?: string;
    readonly params?: HistoryPageCanonicalParams | Readonly<Record<string, unknown>>;
    readonly maxMessages?: number;
    readonly minMessages?: number;
    readonly minTurns?: number;
    readonly turnWindow?: HistoryRetrievalTurnWindow;
    readonly assistantStream?: boolean;
    readonly variant?: string;
}
export interface HistoryRevalidationRequest extends HistoryRevalidationKeyOptions {
    readonly namespace: HistoryNamespace;
    readonly address: HistoryAddressSelector | string;
    readonly payload?: unknown;
    readonly generation?: number;
}
export type HistoryRetrievalFetcher<TContext, TResult> = (context: TContext, signal: AbortSignal) => TResult | Promise<TResult>;
export interface HistoryRetrievalCoordinatorOptions<TPage = unknown, TSnapshot = unknown, TRevalidation = unknown> {
    /** Performs one page fetch. Receives the coordinator-owned AbortSignal. */
    readonly fetchPage?: HistoryRetrievalFetcher<HistoryPageFetchContext, TPage>;
    /**
     * Performs one cold-safe snapshot pull (for example `fetchSessionSnapshot`).
     * Must not open an `activate: true` foreground stream.
     */
    readonly fetchColdSafeSnapshot?: HistoryRetrievalFetcher<HistoryColdSafeSnapshotContext, TSnapshot>;
    /** Performs one background snapshot/page revalidation fetch. */
    readonly revalidate?: HistoryRetrievalFetcher<HistoryRevalidationContext, TRevalidation>;
    /** Optional live-namespace check; `false` (or a throw) fails closed as fenced. */
    readonly isNamespaceCurrent?: (namespace: HistoryNamespace) => boolean;
    /** Injectable clock used for operation `startedAt` timestamps. */
    readonly clock?: HistoryRetrievalClock;
    /** Observes late fetch settlements that were discarded instead of delivered. */
    readonly onDiscard?: (event: HistoryRetrievalDiscardEvent) => void;
}
export interface HistoryRetrievalInFlightInfo {
    readonly operationId: number;
    readonly key: string;
    readonly kind: HistoryRetrievalKind;
    readonly namespaceKey: string;
    readonly generation: number;
    readonly subscribers: number;
    readonly startedAt: number;
}
export interface HistoryRetrievalStats {
    readonly disposed: boolean;
    readonly inFlightCount: number;
    readonly subscriberCount: number;
    readonly namespaceCount: number;
    readonly discardedLateResponses: number;
    readonly inFlight: readonly HistoryRetrievalInFlightInfo[];
}
export interface HistoryRetrievalCoordinator<TPage = unknown, TSnapshot = unknown, TRevalidation = unknown> {
    fetchPage(request: HistoryPageFetchRequest, options?: HistoryRetrievalSubscriberOptions): Promise<TPage>;
    fetchColdSafeSnapshot(request: HistoryColdSafeSnapshotRequest, options?: HistoryRetrievalSubscriberOptions): Promise<TSnapshot>;
    revalidate(request: HistoryRevalidationRequest, options?: HistoryRetrievalSubscriberOptions): Promise<TRevalidation>;
    /** Advance a namespace generation and abort/discard its in-flight operations. */
    fenceNamespace(namespace: HistoryNamespace): number;
    /** Advance every known namespace generation for one server. */
    fenceServer(serverId: string): number;
    /** Advance every known namespace generation in the coordinator. */
    fenceAll(): number;
    /** Current generation for a namespace (starts at 1). */
    generation(namespace: HistoryNamespace): number;
    hasInFlight(key: string): boolean;
    stats(): HistoryRetrievalStats;
    dispose(): void;
}
/**
 * Dedup key for one remote `session/page` fetch. The kind marker keeps it
 * disjoint from cold-safe snapshot and revalidation keys even when namespace,
 * address and params are identical.
 */
export declare function historyPageFetchDedupKey(namespace: HistoryNamespace, address: HistoryAddressSelector | string, params?: HistoryPageCanonicalParams | Readonly<Record<string, unknown>>, options?: HistoryPageFetchKeyOptions): string | undefined;
/** Dedup key for one cold-safe snapshot pull (never a foreground stream). */
export declare function historyColdSafeSnapshotDedupKey(namespace: HistoryNamespace, address: HistoryAddressSelector | string, options?: HistoryColdSafeSnapshotKeyOptions): string | undefined;
/** Dedup key for one background revalidation fetch (snapshot or page target). */
export declare function historyRevalidationDedupKey(namespace: HistoryNamespace, address: HistoryAddressSelector | string, options?: HistoryRevalidationKeyOptions): string | undefined;
export declare function createHistoryRetrievalCoordinator<TPage = unknown, TSnapshot = unknown, TRevalidation = unknown>(options?: HistoryRetrievalCoordinatorOptions<TPage, TSnapshot, TRevalidation>): HistoryRetrievalCoordinator<TPage, TSnapshot, TRevalidation>;
//# sourceMappingURL=history-retrieval.d.ts.map