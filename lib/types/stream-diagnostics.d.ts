import { readStreamRefusal } from './stream-admission.js';
type Owners = Record<string, number>;
interface Retention {
    retainedBy: Owners;
    connectedBy: Owners;
    visible: boolean;
    sampledAt: number;
    lastForegroundAt?: number;
}
interface Recovery {
    at: number;
    releasedReaders: number;
    lastReleaseAt?: number;
    retries: number;
    remainingOwners: Owners;
    result: 'waiting' | 'admitted' | 'cancelled' | 'no-release-observed' | 'failed-after-release';
}
export interface HistoryPressure {
    pending: boolean;
    releaseSignal?: AbortSignal;
    admitted?: () => void;
    retry?: () => void;
}
type Side = 'serving' | 'reader';
interface Entry extends Partial<Retention> {
    id: number;
    side: Side;
    endpoint: string;
    serverId?: string;
    deviceId?: string;
    sessionKey?: string;
    windowKey?: string;
    source?: string;
    openedBy?: string;
    recovery?: Recovery;
    started: number;
    firstFrame?: number;
    lastFrame?: number;
    cancelled?: number;
    released?: number;
    outcome?: 'cancelled' | 'ended' | 'error';
}
interface Refusal {
    at: number;
    side: Side;
    endpoint: string;
    serverId?: string;
    windowKey?: string;
    readersBySource?: Record<string, number>;
    details: NonNullable<ReturnType<typeof readStreamRefusal>>;
}
/** Local debug data only. Reader rows count logical consumers, not upstream quota tickets. */
export declare class StreamDiagnostics {
    private readonly now;
    private readonly salt;
    private readonly live;
    private readonly samples;
    private readonly releaseListeners;
    private readonly closed;
    private readonly refused;
    private readonly path?;
    private next;
    private omitted;
    private timer?;
    private expiry?;
    private disposed;
    private persistence;
    constructor(directory?: string, now?: () => number);
    private key;
    private sample;
    /** Observations for a single renderer, Host and Session never authorize or cancel requests. */
    retention(body: Record<string, unknown>): boolean;
    private trackPressure;
    start(side: Side, endpoint: string, serverId?: string, session?: string, window?: string, source?: unknown, deviceId?: string): {
        pressure: (state: HistoryPressure) => (() => void) | undefined;
        frame: () => void;
        cancel: () => void;
        release: (failed?: boolean) => void;
    };
    observe(frames: AsyncIterable<unknown>, endpoint: string, server: string, session?: string, window?: string, source?: unknown, signal?: AbortSignal, pressure?: HistoryPressure): AsyncGenerator<unknown>;
    refuse(side: Side, endpoint: string, info: {
        serverId?: string;
        windowId?: string;
    }): void;
    private schedule;
    private expire;
    dispose(): void;
    flush(): void;
    private recent;
    snapshot(): {
        active: Entry[];
        omitted: number;
        byEndpoint: Record<Side, Record<string, number>>;
        released: Entry[];
        refusals: Refusal[];
        persistence: "memory" | "failed" | "enabled";
    };
}
export {};
//# sourceMappingURL=stream-diagnostics.d.ts.map