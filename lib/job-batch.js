import { isPlainObject } from './plain-object.js';
import { jobBatchIds } from './relay-access.js';
import { RelayError } from './relay-client.js';
import { fromVirtual, toVirtual, VIRTUAL_ID_PREFIX } from './virtual-id.js';
const endpoint = 'job/listMany';
/** Only the JobView metadata crosses the relay. The caller must request
 * job/follow separately to open an output stream. Filter in both directions
 * so an unexpected owner cannot acquire a virtual id from this subscription. */
export function filterJobBatchFrame(frame, owners, serverId) {
    if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs))
        return null;
    const jobs = [];
    for (const job of frame.jobs) {
        if (!isPlainObject(job) || typeof job.owner !== 'string' || !owners.has(job.owner))
            continue;
        if (typeof job.id !== 'string' || job.id === '')
            continue;
        const row = {
            id: job.id, owner: serverId === undefined ? job.owner : toVirtual(serverId, job.owner),
        };
        for (const field of ['kind', 'label', 'status', 'progress', 'detail']) {
            if (typeof job[field] === 'string')
                row[field] = job[field];
        }
        for (const field of ['outputLimitBytes', 'exitCode', 'startedAt', 'finishedAt']) {
            if (typeof job[field] === 'number')
                row[field] = job[field];
        }
        if (isPlainObject(job.output)) {
            const { total, earliest, spillPaths } = job.output;
            if (typeof total === 'number' && typeof earliest === 'number') {
                row.output = { total, earliest, ...(Array.isArray(spillPaths) && spillPaths.every(p => typeof p === 'string') ? { spillPaths } : {}) };
            }
        }
        jobs.push(row);
    }
    return { type: 'rows', jobs };
}
/** A local-only batch passes through to Core. Never split a mixed batch,
 * silently drop local ids, or send a virtual id to a second relay. */
export function interceptJobBatch(args, route) {
    const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : undefined;
    const ids = jobBatchIds(request?.sessionIds);
    if (!ids)
        return route.throwRecorded(endpoint, 'gateway/arguments-invalid', 'Invalid job session ids');
    if (ids.every(id => !id.startsWith(VIRTUAL_ID_PREFIX)))
        return undefined;
    const parts = [];
    for (const id of ids) {
        const part = fromVirtual(id);
        if (!part || !part.id.trim() || part.id.startsWith(VIRTUAL_ID_PREFIX) || (parts.length > 0 && part.serverId !== parts[0].serverId)) {
            return route.throwRecorded(endpoint, 'remote-mismatch', 'Expected job session ids from a single Host');
        }
        parts.push(part);
    }
    const verdict = route.validate(endpoint, parts);
    if (!verdict.ok)
        return route.throwRecorded(endpoint, verdict.code, verdict.message);
    const { client, serverId } = verdict;
    // A peer is addressed by its node id. Its serving relay has a separate id.
    const relayId = client.handshakeInfo?.serverId;
    const identity = client.authenticatedCredentialsIdentity;
    const sessionIds = parts.map(part => part.id);
    const owners = new Set(sessionIds);
    // Core owns retry and signals compatibility to the sidebar. Stop the old
    // subscription on a pairing change even if it is idle and the id is unchanged.
    return (async function* () {
        const stop = new AbortController();
        let invalidated;
        const check = () => {
            if (client.state === 'revoked' || client.state === 'unpaired')
                invalidated = client.state;
            else if (client.state !== 'online' || !route.current(serverId, client) || !identity || !relayId
                || client.authenticatedCredentialsIdentity !== identity || client.handshakeInfo?.serverId !== relayId) {
                invalidated ??= 'remote-offline';
            }
            if (invalidated)
                stop.abort();
        };
        const offPool = route.watchPool(check);
        const offClient = client.subscribe(check);
        const offInstall = route.watchUninstall(() => { invalidated = 'server-restart'; stop.abort(); });
        const signal = route.signal ? AbortSignal.any([route.signal, stop.signal]) : stop.signal;
        try {
            check();
            if (route.signal?.aborted)
                return;
            if (invalidated)
                throw new RelayError(invalidated);
            if (client.handshakeInfo?.supportsJobListMany !== true) {
                throw new RelayError('gateway/method-not-found');
            }
            for await (const frame of client.openStream('job', 'listMany', { request: { sessionIds } }, signal)) {
                check();
                if (signal.aborted)
                    break;
                const rows = filterJobBatchFrame(frame, owners, serverId);
                if (!rows)
                    throw new RelayError('bad-response');
                yield rows;
            }
            if (!route.signal?.aborted)
                throw new RelayError(invalidated ?? 'remote-offline');
        }
        catch (error) {
            if (route.signal?.aborted)
                return;
            let code = invalidated ?? (error instanceof RelayError ? error.code : 'internal');
            // Only the negotiated absence above or an explicit missing endpoint can
            // select the legacy UI. A 429 must keep its meaning even with a bad body.
            if (error instanceof RelayError && error.status === 429)
                code = 'too-many-streams';
            // remote-unsupported is a local legacy-interceptor verdict only.
            if (code === 'remote-unsupported')
                code = 'bad-response';
            if (code === 'gateway/method-not-found' && client.handshakeInfo?.supportsJobListMany === true &&
                (!(error instanceof RelayError) || error.status !== 404))
                code = 'bad-response';
            if (code === 'too-many-streams' && route.onFailure) {
                const quota = error instanceof RelayError && error.code === code ? error : new RelayError(code, undefined, 429);
                return route.onFailure(serverId, quota);
            }
            if (code === 'unshared' || code === 'not-shared' || code === 'revoked' || code === 'unpaired') {
                yield { type: 'rows', jobs: [] };
            }
            route.throwRecorded(endpoint, code, code);
        }
        finally {
            stop.abort();
            offPool();
            offClient();
            offInstall();
        }
    })();
}
//# sourceMappingURL=job-batch.js.map