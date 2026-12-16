import { type RelayClock } from './relay-client.js';
export type SyncTrigger = 'manual' | 'periodic' | 'visible' | 'online';
export type SyncReason = SyncTrigger | 'retry' | 'startup' | 'refresh' | 'summary' | 'reconnect' | 'negotiate';
export interface SessionSyncStatus {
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
    private readonly participants;
    private timer?;
    private generation;
    private status;
    constructor(clock: RelayClock);
    subscribe(reader: object, refresh: (reason: SyncReason) => void): () => void;
    snapshot(): SessionSyncStatus;
    request(reason: SyncTrigger | 'retry'): boolean;
    private cancel;
    pause(): void;
    /** Concurrent stream consumers of the same physical read settle it only once. */
    start(reason: SyncReason, reader: object): (error: unknown, count?: number, complete?: boolean) => void;
}
//# sourceMappingURL=session-sync.d.ts.map