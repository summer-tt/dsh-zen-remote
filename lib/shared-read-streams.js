const MAX_SUBSCRIBERS = 16;
const MAX_QUEUED_FRAMES = 16;
/**
 * Coalesce overlapping openings on the same relay client. Each renderer takes
 * part before any frame arrives and receives the Host's original baseline.
 * A late subscriber opens its own stream: an earlier control baseline may
 * contain projections that the Host has since stopped sharing.
 */
export class SharedReadStreams {
    pending = new WeakMap();
    async *open(client, endpoint, signal) {
        if (signal.aborted)
            return;
        const [namespace, method] = endpoint.split('/');
        const identity = client.handshakeInfo?.serverId;
        const credentials = client.lastHandshakeDigest;
        let endpoints = this.pending.get(client);
        if (endpoints === undefined) {
            endpoints = new Map();
            this.pending.set(client, endpoints);
        }
        let opening = endpoints.get(endpoint);
        if (opening !== undefined && (opening.identity !== identity || opening.credentials !== credentials
            || opening.subscribers.size >= MAX_SUBSCRIBERS))
            opening = undefined;
        const leader = opening === undefined;
        if (opening === undefined) {
            opening = { identity, credentials, controller: new AbortController(), subscribers: new Set() };
            endpoints.set(endpoint, opening);
        }
        const group = opening;
        const current = () => client.handshakeInfo?.serverId === group.identity
            && client.lastHandshakeDigest === group.credentials
            && client.state !== 'revoked' && client.state !== 'unpaired';
        const forget = () => {
            if (endpoints.get(endpoint) === group)
                endpoints.delete(endpoint);
        };
        const queued = [];
        let resolveNext;
        let ended = false;
        let failure;
        const close = (reason) => {
            if (ended)
                return;
            ended = true;
            failure = reason;
            group.subscribers.delete(subscriber);
            if (group.subscribers.size === 0) {
                forget();
                group.controller.abort();
            }
            resolveNext?.();
        };
        const subscriber = {
            offer: frame => {
                if (queued.length >= MAX_QUEUED_FRAMES) {
                    queued.length = 0;
                    close({ error: new Error('shared relay stream consumer is too slow') });
                    return;
                }
                queued.push(frame);
                resolveNext?.();
            },
            close,
        };
        const abort = () => { queued.length = 0; close(); };
        group.subscribers.add(subscriber);
        signal.addEventListener('abort', abort, { once: true });
        const unsubscribe = client.subscribe(() => { if (!current())
            abort(); });
        if (leader) {
            void (async () => {
                let reason;
                try {
                    for await (const frame of client.openStream(namespace, method, {}, group.controller.signal)) {
                        forget();
                        if (group.controller.signal.aborted || !current())
                            break;
                        for (const member of group.subscribers)
                            member.offer(frame);
                    }
                }
                catch (error) {
                    reason = { error };
                }
                finally {
                    forget();
                    for (const member of group.subscribers)
                        member.close(reason);
                }
            })();
        }
        try {
            while (!signal.aborted && current()) {
                if (queued.length > 0) {
                    yield queued.shift();
                    continue;
                }
                if (failure !== undefined)
                    throw failure.error;
                if (ended)
                    return;
                await new Promise(resolve => { resolveNext = resolve; });
                resolveNext = undefined;
            }
        }
        finally {
            signal.removeEventListener('abort', abort);
            unsubscribe();
            abort();
        }
    }
}
//# sourceMappingURL=shared-read-streams.js.map