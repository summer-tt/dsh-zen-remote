import { type ClientConfigProbe } from './remote-share-register.ts';
declare const forbidden: "forbidden";
declare const states: readonly ["pending", "syncing", "ready", "stale", "retrying", "failed"];
export interface SyncServer {
    serverId: string;
    displayName: string;
    state: typeof states[number];
    transport?: 'online' | 'offline';
    readState?: typeof states[number];
    windows?: readonly {
        authorization: string;
        application: string;
    }[];
    lastSuccessAt?: number;
    lastError?: string;
    failedSince?: number;
    nextRetryAt?: number;
    count?: number;
}
type Reason = 'manual' | 'periodic' | 'visible' | 'online';
export declare function isStale(server: SyncServer, now: number): boolean;
export declare function readSessionSync(signal: AbortSignal): Promise<SyncServer[] | null>;
export declare function requestSessionSync(signal: AbortSignal, reason: Reason, serverId?: string): Promise<number | null | typeof forbidden>;
interface SessionCatalog {
    refresh(): Promise<void>;
}
/** The Host filters lightweight checks by freshness. Only gateway pages need a local cutoff. */
export declare function startSessionSync(sessions: SessionCatalog, probeRole?: ClientConfigProbe): () => void;
export {};
//# sourceMappingURL=session-sync.d.ts.map