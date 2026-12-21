declare const levels: {
    debug: number;
    info: number;
    warn: number;
    error: number;
    off: number;
};
type Level = Exclude<keyof typeof levels, 'off'>;
type Event = 'plugin.started' | 'plugin.stopped' | `${'gateway' | 'edge'}.${'handshake_timeout' | 'heartbeat_timeout'}` | `gateway.${'reconnect_requested' | 'opening' | 'error' | 'closed' | 'auth_timeout' | 'denied' | 'replaced' | 'retry' | 'recovered' | 'authorized' | 'pending' | 'paused' | 'mismatch'}` | `path.${'direct' | 'relay' | 'none'}` | `edge.${'send_ready' | 'receive_ready' | 'closed' | 'error' | 'timeout'}` | 'relay.history_handshake' | 'relay.events_ended' | 'relay.history_route';
declare const relayReasons: {
    readonly 'relay.history_handshake': readonly ["history-service-pending", "history-service-ready", "history-unsupported"];
    readonly 'relay.events_ended': readonly ["history-downgrade", "local-events-ended", "local-events-error"];
};
export type RelayReason<T extends keyof typeof relayReasons> = (typeof relayReasons)[T][number];
declare const historyRouteTriggerReasons: readonly ["history-ready", "history-unshared", "replay", "suspended-reannounce", "suspended-terminal", "cache-revoked", "leg-ended", "slot-retired", "client-wall", "state-change", "stream-closed", "stream-teardown"];
export type HistoryRouteTriggerReason = (typeof historyRouteTriggerReasons)[number];
declare const numericFields: readonly ["code", "attempt", "attempts", "delayMs", "timeoutMs", "durationMs", "lastAliveAgoMs"];
type Fields = Partial<Record<typeof numericFields[number], number>> & {
    reason?: RelayReason<keyof typeof relayReasons>;
    connectionId?: string;
    previousConnectionId?: string;
    operationId?: string;
    peerId?: string;
    serverId?: string;
    routeEpoch?: string;
    available?: boolean;
    suspended?: boolean;
    triggerReason?: HistoryRouteTriggerReason;
    transient?: boolean;
    clientState?: string;
    historyEvents?: boolean;
    slotControllerPresent?: boolean;
};
export type ConnectionDiagnostic = (event: Event, level: Level, fields?: Fields) => void;
export declare function diagnosticId(value: unknown): string | undefined;
export declare const reconnectContext: {
    readonly source: "dsh-zen-remote";
    readonly reason: "interceptor-installed";
};
/** One instance per plugin activation. Never pass wire messages, close reasons or errors to a sink. */
export declare function createConnectionDiagnostic(logger: Partial<Record<Level, (message: string) => void>> | undefined, runtime?: Pick<NodeJS.Process, 'env' | 'send' | 'stderr' | 'pid'>, liveLevel?: () => 'debug' | 'info' | 'warn'): ConnectionDiagnostic;
export {};
//# sourceMappingURL=connection-diagnostics.d.ts.map