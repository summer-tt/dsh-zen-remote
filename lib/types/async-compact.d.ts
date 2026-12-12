export declare const ASYNC_COMPACT_NAMESPACE = "zenRemote";
export declare const SUBMIT_COMPACT = "submitCompact";
export declare const COMPACT_STATUS = "compactStatus";
export declare const CANCEL_COMPACT = "cancelCompact";
export interface CompactRequest {
    agentId: string;
    requestId: string;
}
export declare function parseCompactRequest(value: unknown): CompactRequest | undefined;
export interface CompactStatus {
    operationId: string;
    status: 'running' | 'succeeded' | 'failed' | 'cancelled';
    commandId?: string;
    code?: string;
}
type CompactResponse = {
    ok: true;
    value: {
        accepted: true;
        operationId: string;
    } | CompactStatus;
} | {
    ok: false;
    status: number;
    code: string;
};
/** One relay handler owns admitted requests independently of the HTTP response. */
export declare function createAsyncCompact(execute: (agentId: string, signal: AbortSignal) => Promise<unknown>, now?: () => number): {
    invoke(method: string, request: CompactRequest, device: string): CompactResponse;
    cancelUnshared(isAccessible: (agentId: string) => boolean): void;
    close(): void;
};
export {};
//# sourceMappingURL=async-compact.d.ts.map