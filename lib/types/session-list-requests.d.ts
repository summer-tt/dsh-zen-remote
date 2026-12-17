import { type RelayClient, type RelayClock } from './relay-client.js';
type Source = 'list' | 'summary' | 'status';
export interface SessionListDiagnostic {
    time: string;
    serverId: string;
    sources: Source[];
    elapsedMs: number;
    count?: number;
    bytes?: number;
    code: string;
}
export declare function listFailureCode(error: unknown): string;
/** One install owns the pending reads. A serving-period change cancels all readers of that client. */
export declare class SessionListRequests {
    private readonly clock;
    readonly pairingOf: (client: RelayClient, serverId: string) => object | undefined;
    private readonly received;
    private readonly failure;
    private readonly pending;
    private sequence;
    /** A new route may share reads begun after authorization, never a pre-authorization read. */
    get lastStarted(): number;
    readonly recent: SessionListDiagnostic[];
    constructor(clock: RelayClock, pairingOf: (client: RelayClient, serverId: string) => object | undefined, received: (serverId: string, value: unknown, fromList: boolean) => void, failure: (endpoint: string, code: string) => void);
    read(client: RelayClient, serverId: string, args: object, sources: Source[], signal?: AbortSignal, after?: number): Promise<unknown>;
    checkPairings(): void;
    unshare(serverId: string, sessionId: string): void;
    invalidate(serverId?: string): void;
    private cancel;
    private finish;
}
export {};
//# sourceMappingURL=session-list-requests.d.ts.map