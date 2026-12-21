import { randomUUID } from 'node:crypto';
const levels = { debug: 0, info: 1, warn: 2, error: 3, off: 4 };
const MAX_PENDING_IPC = 64;
const relayReasons = {
    'relay.history_handshake': ['history-service-pending', 'history-service-ready', 'history-unsupported'],
    'relay.events_ended': ['history-downgrade', 'local-events-ended', 'local-events-error'],
};
const historyRouteTriggerReasons = [
    'history-ready', 'history-unshared', 'replay', 'suspended-reannounce', 'suspended-terminal',
    'cache-revoked', 'leg-ended', 'slot-retired', 'client-wall', 'state-change',
    'stream-closed', 'stream-teardown',
];
const historyRouteTriggerSet = new Set(historyRouteTriggerReasons);
const clientStates = new Set(['unpaired', 'connecting', 'online', 'offline', 'revoked', 'incompatible', 'unknown']);
const numericFields = ['code', 'attempt', 'attempts', 'delayMs', 'timeoutMs', 'durationMs', 'lastAliveAgoMs'];
export function diagnosticId(value) {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : undefined;
}
export const reconnectContext = { source: 'dsh-zen-remote', reason: 'interceptor-installed' };
/** One instance per plugin activation. Never pass wire messages, close reasons or errors to a sink. */
export function createConnectionDiagnostic(logger, runtime = process, liveLevel) {
    const instanceId = randomUUID();
    const setting = runtime.env.DSH_CONNECTION_LOG_LEVEL?.trim().toLowerCase() ?? 'info';
    const threshold = Object.hasOwn(levels, setting) ? levels[setting] : levels.info;
    let pending = 0;
    return (event, level, fields = {}) => {
        const effective = liveLevel && runtime.env.DSH_CONNECTION_LOG_LEVEL === undefined ? levels[liveLevel()] : threshold;
        if (levels[level] < effective)
            return;
        const record = {
            component: 'zen-remote', instanceId, event, level, ts: Date.now(), pid: runtime.pid,
            ...(event === 'gateway.reconnect_requested' ? reconnectContext : {}),
        };
        if (event === 'relay.history_route') {
            const serverId = typeof fields.serverId === 'string' && /^[0-9a-f]{8}$/u.test(fields.serverId) ? fields.serverId : undefined;
            const routeEpoch = diagnosticId(fields.routeEpoch);
            const clientState = typeof fields.clientState === 'string' && clientStates.has(fields.clientState) ? fields.clientState : undefined;
            if (serverId === undefined || routeEpoch === undefined || typeof fields.available !== 'boolean' ||
                typeof fields.suspended !== 'boolean' || fields.triggerReason === undefined ||
                !historyRouteTriggerSet.has(fields.triggerReason) || typeof fields.transient !== 'boolean' ||
                clientState === undefined || typeof fields.historyEvents !== 'boolean' ||
                typeof fields.slotControllerPresent !== 'boolean')
                return;
            Object.assign(record, {
                serverId, routeEpoch, available: fields.available, suspended: fields.suspended,
                triggerReason: fields.triggerReason, transient: fields.transient, clientState,
                historyEvents: fields.historyEvents, slotControllerPresent: fields.slotControllerPresent,
            });
        }
        else if (event === 'relay.history_handshake' || event === 'relay.events_ended') {
            const reasons = relayReasons[event];
            if (fields.reason === undefined || !reasons.includes(fields.reason))
                return;
            Object.assign(record, { reason: fields.reason });
            const connectionId = event === 'relay.events_ended' && diagnosticId(fields.connectionId);
            if (connectionId)
                Object.assign(record, { connectionId });
        }
        else {
            for (const key of ['connectionId', 'previousConnectionId', 'peerId', 'operationId']) {
                const id = diagnosticId(fields[key]);
                if (id !== undefined)
                    Object.assign(record, { [key]: id });
            }
            for (const key of numericFields) {
                const value = fields[key];
                if (value !== undefined && Number.isSafeInteger(value) && value >= 0)
                    Object.assign(record, { [key]: value });
            }
        }
        const line = JSON.stringify({ ...record, ts: new Date(record.ts).toISOString() });
        try {
            logger?.[level]?.(line);
        }
        catch { }
        try {
            if (runtime.env.DSH_DESKTOP_DIAGNOSTICS === '1' && typeof runtime.send === 'function') {
                if (pending >= MAX_PENDING_IPC)
                    return;
                pending++;
                try {
                    runtime.send({ type: 'connection-diagnostic', record }, () => { pending--; });
                }
                catch {
                    pending--;
                }
            }
            else if (!runtime.stderr.writableNeedDrain) {
                runtime.stderr.write(`${line}\n`, () => { });
            }
        }
        catch { }
    };
}
//# sourceMappingURL=connection-diagnostics.js.map