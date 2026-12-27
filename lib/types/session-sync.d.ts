import { type RelayClock } from './relay-client.js';
declare const results: readonly ["applied", "suspended", "stale", "invalid", "incomplete", "unauthorized"];
type Outcome = typeof results[number];
interface Receipt {
    serverId: string;
    revision: number;
    routeEpoch?: string;
    result: Outcome;
    relayReuseVersion?: 1;
}
export interface SyncRequest {
    clientId: string;
    serverId?: string;
    receipt?: Receipt;
}
/** Accept only the negotiated local protocol. A receipt cannot also request a read. */
export declare function syncRequest(input: unknown): SyncRequest | undefined;
export interface WindowStatus {
    windowId: string;
    authorization: 'waiting' | 'ready' | 'legacy' | 'revoked';
    application: 'pending' | 'delivered' | 'applied' | 'failed';
    revision?: number;
    reason?: Outcome | 'timeout' | 'read-failed' | 'events-unavailable';
}
interface RowIndex {
    revision: number;
    rows: Map<string, {
        index: number;
        json: string;
    }>;
}
/** A delivery is tied to one event leg, even when several windows share a physical RPC. */
export declare class WindowSessionSync {
    private readonly clock;
    private readonly retry;
    private readonly failure;
    private readonly record;
    private rows?;
    private reuse?;
    private timer?;
    private retries;
    private delivery?;
    private state;
    constructor(windowId: string, clock: RelayClock, retry: () => void, failure: () => void, record: (status: WindowStatus) => void);
    snapshot(): WindowStatus;
    cancel(): void;
    /** Only the exact window that applied this complete list can resolve its ordinals. */
    takeBase(): RowIndex | undefined;
    /** Compare the complete, authorized wire values. Retain at most one bounded index per window and Host. */
    encode(items: Record<string, unknown>[], base?: RowIndex): {
        items: Record<string, unknown>[];
    } | {
        reuseRevision?: number | undefined;
        items: (number | Record<string, unknown>)[];
        relayReuseVersion: number;
    };
    forgetRows(): void;
    pending(authorization: WindowStatus['authorization'], reset?: boolean): void;
    delivered(revision: number, routeEpoch: string | undefined, current: () => boolean, complete: boolean): void;
    receive(receipt: Receipt): void;
    fail(reason: WindowStatus['reason'], retry?: boolean): void;
}
export type SyncTrigger = 'manual' | 'periodic' | 'visible' | 'online';
export type SyncReason = SyncTrigger | 'retry' | 'startup' | 'refresh' | 'summary' | 'reconnect' | 'negotiate';
export interface SessionSyncStatus {
    transport?: 'online' | 'offline';
    readState?: SessionSyncStatus['state'];
    windows?: WindowStatus[];
    state: 'pending' | 'syncing' | 'ready' | 'stale' | 'retrying' | 'failed';
    reason?: SyncReason;
    lastSuccessAt?: number;
    lastError?: string;
    failedSince?: number;
    nextRetryAt?: number;
    count?: number;
    retryAttempt: number;
}
/** One retry timer per authorized Host, even with several open windows. */
export declare class HostSessionSync {
    private readonly clock;
    private readonly readers;
    private readonly windows;
    private readonly participants;
    private timer?;
    private generation;
    private status;
    constructor(clock: RelayClock);
    subscribe(reader: object, refresh: (reason: SyncReason) => void): () => void;
    track(reader: object, window: WindowSessionSync): void;
    snapshot(): SessionSyncStatus;
    request(reason: SyncTrigger | 'retry'): boolean;
    private cancel;
    pause(): void;
    /** Concurrent stream consumers of the same physical read settle it only once. */
    start(reason: SyncReason, reader: object): (error: unknown, count?: number, complete?: boolean) => void;
}
export {};
//# sourceMappingURL=session-sync.d.ts.map