import { MAX_AGENT_SESSIONS_RPC_BYTES } from './upload-limits.js';
// This path is dispatched only by PeerMux, after the authenticated frame ingress.
export const AGENT_SESSIONS_RPC_PATH = '/_dsh/zen-remote/relay/v1/agent-sessions';
const RPC_TIMEOUT_MS = 30_000;
const MAX_INBOUND_REQUESTS = 16;
const transportErrors = {
    'bad-request': 'Invalid agent session request',
    'payload-too-large': 'Agent session RPC exceeds the size limit',
    'peer-offline': 'Peer is offline',
    'peer-unavailable': 'Peer has no agent session RPC service',
    'peer-busy': 'Peer agent session RPC is at capacity',
    'peer-response-invalid': 'Invalid agent session RPC response',
    'peer-handler-error': 'Peer agent session handler failed',
    'peer-transport-error': 'Agent session RPC transport failed',
    'peer-timeout': 'Agent session RPC timed out',
    'aborted': 'Agent session RPC was aborted',
};
class TransportError extends Error {
    code;
    constructor(code) {
        super(transportErrors[code]);
        this.code = code;
    }
}
function isOperation(value) {
    return value === 'create' || value === 'createWithModel' || value === 'send' || value === 'delivery' || value === 'list';
}
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function send(res, status, body) {
    if (res.destroyed || res.writableEnded)
        return;
    res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
    res.end(body);
}
async function readRequest(req) {
    const chunks = [];
    let size = 0;
    // An early 413 lets PeerMux reset the remaining upload after the response.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.byteLength;
        if (size > MAX_AGENT_SESSIONS_RPC_BYTES)
            return undefined;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
}
async function readResponse(response) {
    const reader = response.body?.getReader();
    if (reader === undefined)
        throw new TransportError('peer-response-invalid');
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > MAX_AGENT_SESSIONS_RPC_BYTES) {
                await reader.cancel();
                throw new TransportError('payload-too-large');
            }
            chunks.push(Buffer.from(value));
        }
    }
    finally {
        reader.releaseLock();
    }
    let body;
    try {
        body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    }
    catch {
        throw new TransportError('peer-response-invalid');
    }
    if (!isObject(body))
        throw new TransportError('peer-response-invalid');
    return body;
}
// The Host owns the budget even when two plugin rows overlap during reload.
const capacityKey = Symbol.for('dsh-zen-remote.agentSessions.capacity.v1');
function capacityFor(ctx) {
    const capacity = { used: 0, stalled: 0 };
    if (!ctx)
        return capacity;
    // Use the Host's Context.root symbol without loading a second Cordis copy.
    const key = ctx.constructor?.root;
    const root = Reflect.get(ctx, typeof key === 'symbol' ? key : 'root');
    if (!root || typeof root !== 'object')
        return capacity;
    const existing = Object.getOwnPropertyDescriptor(root, capacityKey);
    if (existing)
        return existing.value;
    Object.defineProperty(root, capacityKey, { value: capacity });
    return capacity;
}
export function createAgentSessionsRpc(transport, ctx, warn = console.warn) {
    let registration;
    const capacity = capacityFor(ctx);
    const lifetime = new AbortController();
    const busy = new Set();
    let finishDispose;
    const disposed = new Promise(resolve => { finishDispose = resolve; });
    // Cordis unloads injected consumers before their provider and logs rejected
    // disposers as errors before continuing. Both effects must wait for the same
    // work. A timeout reports the stall but cannot safely end that wait.
    function drain(owner) {
        if (owner.drained)
            return owner.drained;
        if (!owner.active.size)
            return Promise.resolve();
        let stalled = false;
        const timer = setTimeout(() => {
            stalled = true;
            capacity.stalled++;
            warn(`dsh-zen-remote: agent session RPC drain timed out after ${RPC_TIMEOUT_MS} ms, ${owner.active.size} pending, reload blocked until completion`);
        }, RPC_TIMEOUT_MS);
        owner.drained = new Promise(resolve => {
            owner.finish = () => {
                clearTimeout(timer);
                if (stalled)
                    capacity.stalled--;
                resolve();
            };
        });
        for (const cancel of owner.active)
            cancel();
        return owner.drained;
    }
    const service = {
        supportsCreateWithModel: true,
        register(handler) {
            if (lifetime.signal.aborted)
                throw new Error('Agent session RPC service was disposed');
            if (typeof handler !== 'function')
                throw new TypeError('Agent session RPC handler must be a function');
            const current = { handler, active: new Set() };
            registration = current;
            return () => {
                if (registration === current)
                    registration = undefined;
                return drain(current);
            };
        },
        async invoke(peerNodeId, operation, payload, signal) {
            if (signal?.aborted)
                throw new TransportError('aborted');
            if (!isOperation(operation) || payload === undefined)
                throw new TransportError('bad-request');
            const fetchPeer = lifetime.signal.aborted ? undefined : transport()?.agentSessionFetch(peerNodeId);
            if (fetchPeer === undefined)
                throw new TransportError('peer-offline');
            let body;
            try {
                body = JSON.stringify({ operation, payload });
            }
            catch {
                throw new TransportError('bad-request');
            }
            if (Buffer.byteLength(body) > MAX_AGENT_SESSIONS_RPC_BYTES)
                throw new TransportError('payload-too-large');
            const timeout = AbortSignal.timeout(RPC_TIMEOUT_MS);
            const requestSignal = AbortSignal.any(signal ? [timeout, lifetime.signal, signal] : [timeout, lifetime.signal]);
            try {
                const response = await fetchPeer(`http://peer${AGENT_SESSIONS_RPC_PATH}`, {
                    method: 'POST', body, signal: requestSignal,
                });
                if (response.status === 200)
                    return await readResponse(response);
                await response.body?.cancel();
                if (response.status === 400)
                    throw new TransportError('bad-request');
                if (response.status === 413)
                    throw new TransportError('payload-too-large');
                if (response.status === 429)
                    throw new TransportError('peer-busy');
                if (response.status === 504)
                    throw new TransportError('peer-timeout');
                if (response.status === 500)
                    throw new TransportError('peer-handler-error');
                if ([404, 501, 503].includes(response.status))
                    throw new TransportError('peer-unavailable');
                throw new TransportError('peer-transport-error');
            }
            catch (error) {
                if (signal?.aborted || lifetime.signal.aborted)
                    throw new TransportError('aborted');
                if (timeout.aborted)
                    throw new TransportError('peer-timeout');
                if (error instanceof TransportError)
                    throw error;
                throw new TransportError('peer-transport-error');
            }
        },
        peers: () => lifetime.signal.aborted ? [] : (transport()?.agentSessionPeers() ?? []),
        identity: () => lifetime.signal.aborted ? null : (transport()?.agentSessionIdentity() ?? null),
    };
    const handlePeerRequest = async (peer, req, res) => {
        if (req.method !== 'POST')
            return send(res, 405);
        const current = registration;
        if (current === undefined)
            return send(res, 503);
        if (capacity.stalled || capacity.used >= MAX_INBOUND_REQUESTS)
            return send(res, 429);
        if (res.destroyed)
            return;
        const controller = new AbortController();
        const { signal } = controller;
        // One deadline covers both upload and business work. A normal mux request
        // closes its readable side at EOF, so watch the response for disconnects.
        const cancel = (status) => {
            if (signal.aborted)
                return;
            clearTimeout(timer);
            controller.abort();
            if (status !== undefined)
                send(res, status);
            if (!req.readableEnded)
                req.destroy();
        };
        const onClose = () => cancel();
        const onDispose = () => cancel(503);
        const timer = setTimeout(() => cancel(504), RPC_TIMEOUT_MS);
        timer.unref();
        capacity.used++;
        busy.add(current);
        current.active.add(onDispose);
        res.once('close', onClose);
        try {
            const bytes = await readRequest(req);
            if (signal.aborted || res.destroyed)
                return;
            if (bytes === undefined)
                return send(res, 413);
            let body;
            try {
                body = JSON.parse(bytes.toString('utf8'));
            }
            catch {
                return send(res, 400);
            }
            if (!isObject(body) || !isOperation(body.operation) || !Object.hasOwn(body, 'payload'))
                return send(res, 400);
            if (registration !== current)
                return send(res, 503);
            // Legacy handlers may spread the entire request into a response.
            const request = { ...peer, operation: body.operation, payload: body.payload };
            Object.defineProperty(request, 'signal', { value: signal });
            const result = await current.handler(request);
            if (signal.aborted || res.destroyed)
                return;
            if (!isObject(result))
                return send(res, 500);
            const encoded = JSON.stringify(result);
            if (Buffer.byteLength(encoded) > MAX_AGENT_SESSIONS_RPC_BYTES)
                return send(res, 413);
            send(res, 200, encoded);
        }
        catch {
            if (!signal.aborted)
                send(res, 500);
        }
        finally {
            clearTimeout(timer);
            res.off('close', onClose);
            // Keep charging legacy handlers until they settle, even after abort.
            capacity.used--;
            current.active.delete(onDispose);
            if (!current.active.size) {
                busy.delete(current);
                current.finish?.();
                if (lifetime.signal.aborted && !busy.size)
                    finishDispose();
            }
        }
    };
    return {
        service, handlePeerRequest,
        dispose() {
            if (lifetime.signal.aborted)
                return disposed;
            registration = undefined;
            lifetime.abort();
            for (const owner of busy)
                drain(owner);
            if (!busy.size)
                finishDispose();
            return disposed;
        },
    };
}
//# sourceMappingURL=agent-sessions-rpc.js.map