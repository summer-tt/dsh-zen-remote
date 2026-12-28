import { readStreamRefusal } from './stream-admission.js';
type Side = 'serving' | 'reader';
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
    start(side: Side, endpoint: string, serverId?: string, session?: string, window?: string, source?: unknown, deviceId?: string): {
        frame: () => void;
        cancel: () => void;
        release: (failed?: boolean) => void;
    };
    observe(frames: AsyncIterable<unknown>, endpoint: string, server: string, session?: string, window?: string, source?: unknown, signal?: AbortSignal): AsyncGenerator<unknown>;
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
        active: {
            id: number;
            side: Side;
            endpoint: string;
            serverId?: string;
            deviceId?: string;
            sessionKey?: string;
            windowKey?: string;
            source?: string;
            started: number;
            firstFrame?: number;
            lastFrame?: number;
            cancelled?: number;
            released?: number;
            outcome?: "cancelled" | "ended" | "error";
        }[];
        omitted: number;
        byEndpoint: Record<Side, Record<string, number>>;
        released: {
            id: number;
            side: Side;
            endpoint: string;
            serverId?: string;
            deviceId?: string;
            sessionKey?: string;
            windowKey?: string;
            source?: string;
            started: number;
            firstFrame?: number;
            lastFrame?: number;
            cancelled?: number;
            released?: number;
            outcome?: "cancelled" | "ended" | "error";
        }[];
        refusals: Refusal[];
        persistence: "memory" | "failed" | "enabled";
    };
}
export {};
//# sourceMappingURL=stream-diagnostics.d.ts.map