/** A point-in-time measurement of admitted streams, excluding the refused attempt. */
export interface StreamRefusal {
    serverId: string;
    deviceId: string;
    endpoint: string;
    reason: 'device-limit' | 'reserved-capacity';
    activeStreams: number;
    limit: number;
    reserved: number;
    streamsByEndpoint: Record<string, number>;
    oldestStreamAgeMs: number;
}
type Ticket = {
    ok: true;
    release(): void;
} | {
    ok: false;
    details: StreamRefusal;
};
/** One instance per serving relay. The caller authenticates the device and authorizes the method first. */
export declare class StreamAdmission {
    private readonly serverId;
    private readonly getLimit?;
    private readonly onRefusal?;
    private readonly now;
    private readonly devices;
    private readonly salt;
    constructor(serverId: string, getLimit?: (() => unknown) | undefined, onRefusal?: ((report: StreamRefusal) => void) | undefined, now?: () => number);
    deviceKey(device: string): string;
    acquire(device: string, endpoint: string): Ticket;
}
/** Only endpoint counts and bounded counters may cross from an untrusted response into diagnostics. */
export declare function readStreamRefusal(raw: unknown): Omit<StreamRefusal, 'serverId' | 'endpoint'> | undefined;
interface StreamContext {
    serverId?: string;
    endpoint: string;
    windowId?: string;
    shared?: boolean;
    subscriberCount?: number;
    retryDelayMs?: number;
}
type FailureInfo = Partial<Omit<StreamRefusal, 'reason' | 'endpoint'>> & Omit<StreamContext, 'endpoint'> & {
    reason?: StreamRefusal['reason'] | 'local-subscriber-limit' | 'unknown-limit';
};
/** Use local routing facts for attribution. Shared reads belong to the group, never the first window. */
export declare function streamFailureInfo(error: unknown, context: StreamContext): FailureInfo;
/** Jitter each stream's own exponential backoff. Keep the caller's cap and prioritize critical traffic. */
export declare function streamRetryDelay(error: unknown, endpoint: string, baseMs: number, random: () => number): number;
export {};
//# sourceMappingURL=stream-admission.d.ts.map