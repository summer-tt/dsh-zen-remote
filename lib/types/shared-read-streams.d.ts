import type { RelayClient, RelayClock } from './relay-client.js';
import { streamFailureInfo } from './stream-admission.js';
export type SharedReadEndpoint = 'workspace/follow' | 'session/control';
export interface SharedReadFrame {
    readonly frame: unknown;
    /** Check immediately before applying the frame to a consumer's merger. */
    readonly current: () => boolean;
    /** Already-applied workspace updates remain ordered across a same-pairing rollover. */
    readonly authorized: () => boolean;
}
/** One remote read per endpoint and live pairing, with a fresh opening for every late join. */
export declare class SharedReadStreams {
    private readonly clock;
    private readonly recordFailure;
    private readonly clients;
    constructor(clock: RelayClock, recordFailure: (endpoint: SharedReadEndpoint, code: string, info?: ReturnType<typeof streamFailureInfo>) => void);
    open(client: RelayClient, endpoint: SharedReadEndpoint, signal: AbortSignal, onRetry?: () => void): AsyncGenerator<SharedReadFrame>;
}
//# sourceMappingURL=shared-read-streams.d.ts.map