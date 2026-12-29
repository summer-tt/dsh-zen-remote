import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPlainObject } from './plain-object.js';
import { isRelayStreamEndpoint } from './relay-access.js';
import { readStreamRefusal } from './stream-admission.js';
import { diagnosticId } from './connection-diagnostics.js';
import { fromVirtual } from './virtual-id.js';
const MAX_LIVE = 256;
const MAX_CLOSED = 96;
const OWNER_GRACE_MS = 30_000;
const MAX_REFUSED = 128;
const MAX_BYTES = 256 * 1024;
const DAY = 86_400_000;
const scopes = new Set(['mainView', 'pendingHero', 'sidebarView', 'sidechat', 'recentViews', 'other']);
function readerKey(row) {
    if (row.side === 'reader' && row.windowKey && row.sessionKey && row.serverId) {
        return `${row.windowKey}:${row.serverId}:${row.sessionKey}`;
    }
    return undefined;
}
function owners(raw) {
    const counts = {};
    if (isPlainObject(raw))
        for (const [key, value] of Object.entries(raw)) {
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
                continue;
            const name = scopes.has(key) ? key : 'other';
            counts[name] = Math.min(MAX_LIVE, (counts[name] ?? 0) + value);
        }
    return counts;
}
const endpointOf = (name) => isRelayStreamEndpoint(name) ? name : 'other';
function host(value) {
    return typeof value === 'string' && /^[a-f0-9]{8}$/i.test(value) ? value : undefined;
}
// Reconstruct from an allowlist even for the local file. A malformed entry must
// never turn the debug report into a way to export arbitrary strings or keys.
function parseRefusal(row, now) {
    if (!isPlainObject(row) || typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at > now || row.at <= now - DAY ||
        (row.side !== 'serving' && row.side !== 'reader') || typeof row.endpoint !== 'string')
        return;
    const details = readStreamRefusal(row.details);
    if (!details)
        return;
    const counts = {};
    if (row.side === 'reader' && isPlainObject(row.readersBySource)) {
        for (const key of [...scopes, 'unknown']) {
            const n = row.readersBySource[key];
            if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= MAX_LIVE)
                counts[key] = n;
        }
    }
    return { at: row.at, side: row.side, endpoint: endpointOf(row.endpoint), serverId: host(row.serverId),
        ...(Object.keys(counts).length > 0 && { readersBySource: counts }),
        windowKey: typeof row.windowKey === 'string' && /^[a-f0-9]{20}$/.test(row.windowKey) ? row.windowKey : undefined, details };
}
/** Local debug data only. Reader rows count logical consumers, not upstream quota tickets. */
export class StreamDiagnostics {
    now;
    salt = randomBytes(32);
    live = new Set();
    samples = new Map();
    releaseListeners = new Set();
    closed = [];
    refused = [];
    path;
    next = 0;
    omitted = 0;
    timer;
    expiry;
    disposed = false;
    persistence = 'memory';
    constructor(directory, now = Date.now) {
        this.now = now;
        if (!directory)
            return;
        this.path = join(directory, 'zen-stream-refusals.json');
        this.persistence = 'enabled';
        let fd;
        try {
            fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > MAX_BYTES)
                throw new Error('invalid refusal journal');
            const data = Buffer.alloc(stat.size);
            const rows = JSON.parse(data.toString('utf8', 0, readSync(fd, data)));
            if (!Array.isArray(rows))
                throw new Error('invalid refusal journal');
            for (const row of rows.slice(-MAX_REFUSED)) {
                const safe = parseRefusal(row, now());
                if (safe)
                    this.refused.push(safe);
            }
            if (rows.length !== this.refused.length)
                this.schedule();
            this.expire();
        }
        catch (err) {
            if (err.code !== 'ENOENT')
                this.persistence = 'failed';
        }
        finally {
            if (fd !== undefined)
                try {
                    closeSync(fd);
                }
                catch {
                    this.persistence = 'failed';
                }
        }
    }
    key(value) {
        return typeof value === 'string' && value.length > 0 && value.length <= 4096
            ? createHmac('sha256', this.salt).update(value).digest('hex').slice(0, 20) : undefined;
    }
    // Local HTTP and the stream carrier can open in either order. Keep bounded,
    // pseudonymous samples briefly during startup or a same-connection reopen.
    sample(key, now) {
        const entry = this.samples.get(key);
        if (!entry || entry.expires > now)
            return entry;
        this.samples.delete(key);
        return undefined;
    }
    /** Observations for a single renderer, Host and Session never authorize or cancel requests. */
    retention(body) {
        const windowKey = this.key(diagnosticId(body.connectionId));
        if (!windowKey || !Array.isArray(body.rows) || body.rows.length > 32 || this.disposed)
            return false;
        const now = this.now();
        for (const input of body.rows) {
            if (!isPlainObject(input) || typeof input.id !== 'string' || input.id.length > 4096)
                continue;
            const target = fromVirtual(input.id);
            if (!target)
                continue;
            const key = readerKey({ side: 'reader', windowKey, serverId: target.serverId, sessionKey: this.key(target.id) });
            if (!key)
                continue;
            const readers = [...this.live].filter(row => readerKey(row) === key);
            if (input.removed === true) {
                this.samples.delete(key);
                for (const row of readers)
                    Object.assign(row, { visible: false, retainedBy: {}, connectedBy: {}, sampledAt: now });
                continue;
            }
            if (typeof input.visible !== 'boolean')
                continue;
            const previous = readers[0] ?? this.sample(key, now)?.value;
            const value = { retainedBy: owners(input.retainedBy), connectedBy: owners(input.connectedBy),
                visible: input.visible, sampledAt: now, lastForegroundAt: input.visible && !previous?.visible ? now : previous?.lastForegroundAt };
            this.samples.delete(key);
            if (this.samples.size >= MAX_LIVE)
                this.samples.delete(this.samples.keys().next().value);
            this.samples.set(key, { value, expires: now + OWNER_GRACE_MS });
            for (const row of readers)
                Object.assign(row, value);
        }
        return true;
    }
    trackPressure(row, pressure) {
        const wake = new AbortController();
        const recovery = { at: this.now(), releasedReaders: 0, retries: 0, remainingOwners: {}, result: 'waiting' };
        row.recovery = recovery;
        const baseline = new Set([...this.live].filter(reader => reader !== row && reader.side === 'reader' &&
            reader.serverId === row.serverId && reader.firstFrame !== undefined));
        const updateOwners = () => {
            const counts = {};
            for (const reader of baseline) {
                if (!this.live.has(reader))
                    continue;
                for (const source of Object.keys(reader.connectedBy ?? { unknown: 1 }))
                    counts[source] = (counts[source] ?? 0) + 1;
            }
            recovery.remainingOwners = counts;
        };
        const released = (reader) => {
            if (!baseline.delete(reader) || reader.outcome !== 'cancelled')
                return;
            recovery.releasedReaders++;
            recovery.lastReleaseAt = reader.released;
            wake.abort();
        };
        const finish = () => {
            if (!this.releaseListeners.delete(released))
                return;
            updateOwners();
            if (recovery.result === 'waiting')
                recovery.result = row.cancelled !== undefined ? 'cancelled'
                    : recovery.releasedReaders ? 'failed-after-release' : 'no-release-observed';
            baseline.clear();
            delete pressure.admitted;
            delete pressure.retry;
            delete pressure.releaseSignal;
        };
        updateOwners();
        this.releaseListeners.add(released);
        pressure.releaseSignal = wake.signal;
        pressure.admitted = () => { recovery.result = 'admitted'; finish(); };
        pressure.retry = () => { recovery.retries++; updateOwners(); };
        return finish;
    }
    start(side, endpoint, serverId, session, window, source, deviceId) {
        const row = { id: ++this.next, side, endpoint: endpointOf(endpoint), serverId: host(serverId),
            deviceId: deviceId && /^[a-f0-9]{24}$/.test(deviceId) ? deviceId : undefined,
            sessionKey: this.key(session), windowKey: this.key(window), started: this.now(),
            source: typeof source === 'string' && scopes.has(source) ? source : undefined };
        row.openedBy = row.source;
        const key = readerKey(row);
        if (key)
            Object.assign(row, this.sample(key, row.started)?.value);
        if (this.live.size < MAX_LIVE)
            this.live.add(row);
        else
            this.omitted++;
        return {
            pressure: (state) => this.live.has(row) && row.serverId ? this.trackPressure(row, state) : undefined,
            frame: () => {
                if (row.released !== undefined)
                    return;
                row.lastFrame = this.now();
                row.firstFrame ??= row.lastFrame;
            },
            cancel: () => { if (row.released === undefined)
                row.cancelled ??= this.now(); },
            release: (failed = false) => {
                if (row.released !== undefined)
                    return;
                row.released = this.now();
                const sample = key && this.samples.get(key);
                if (sample && row.sampledAt === sample.value.sampledAt)
                    sample.expires = row.released + OWNER_GRACE_MS;
                row.outcome = failed ? 'error' : row.cancelled !== undefined ? 'cancelled' : 'ended';
                if (!this.live.delete(row))
                    this.omitted--;
                for (const listener of this.releaseListeners)
                    listener(row);
                this.closed.push(row);
                if (this.closed.length > MAX_CLOSED)
                    this.closed.shift();
            },
        };
    }
    async *observe(frames, endpoint, server, session, window, source, signal, pressure) {
        const row = this.start('reader', endpoint, server, session, window, source);
        if (signal?.aborted)
            row.cancel();
        else
            signal?.addEventListener('abort', row.cancel, { once: true });
        let failed = false;
        let finish;
        try {
            for await (const frame of frames) {
                if (!isPlainObject(frame) || frame.type !== 'stream-pressure')
                    row.frame();
                else if (pressure)
                    finish ??= row.pressure(pressure);
                yield frame;
            }
        }
        catch (err) {
            failed = !signal?.aborted;
            throw err;
        }
        finally {
            signal?.removeEventListener('abort', row.cancel);
            finish?.();
            row.release(failed);
        }
    }
    refuse(side, endpoint, info) {
        if (this.disposed)
            return;
        const now = this.now();
        const row = parseRefusal({ at: now, side, endpoint, serverId: info.serverId, windowKey: this.key(info.windowId), details: info }, now);
        if (!row)
            return;
        if (side === 'reader' && row.serverId) {
            const counts = {};
            for (const active of this.live) {
                if (active.side !== side || active.serverId !== row.serverId || active.endpoint !== 'session/follow')
                    continue;
                const source = active.source ?? 'unknown';
                counts[source] = (counts[source] ?? 0) + 1;
            }
            row.readersBySource = counts;
        }
        this.refused.push(row);
        if (this.refused.length > MAX_REFUSED)
            this.refused.shift();
        this.schedule();
    }
    schedule() {
        if (this.path && !this.timer)
            this.timer = setTimeout(() => this.flush(), 250).unref();
    }
    expire() {
        clearTimeout(this.expiry);
        if (!this.disposed && this.path && this.refused.length) {
            const oldest = Math.min(...this.refused.map(row => row.at));
            this.expiry = setTimeout(() => this.schedule(), Math.max(1, oldest + DAY - this.now())).unref();
        }
    }
    dispose() {
        this.disposed = true;
        this.releaseListeners.clear();
        this.samples.clear();
        clearTimeout(this.expiry);
        this.flush();
    }
    // Batch writes outside admission. Atomic replacement also lets a subsequent
    // plugin instance read the last complete snapshot immediately after disposal.
    flush() {
        if (!this.path || !this.timer)
            return;
        clearTimeout(this.timer);
        this.timer = undefined;
        const temp = `${this.path}.${randomBytes(8).toString('hex')}`;
        let created = false;
        try {
            const recent = this.recent();
            this.refused.splice(0, this.refused.length, ...recent);
            const data = JSON.stringify(recent);
            if (Buffer.byteLength(data) > MAX_BYTES)
                throw new Error('refusal journal size');
            const fd = openSync(temp, 'wx', 0o600);
            created = true;
            try {
                writeFileSync(fd, data);
            }
            finally {
                closeSync(fd);
            }
            renameSync(temp, this.path);
            this.persistence = 'enabled';
            this.expire();
        }
        catch {
            this.persistence = 'failed';
            if (created)
                try {
                    unlinkSync(temp);
                }
                catch { /* No retry inside the serving request. */ }
        }
    }
    recent() {
        const now = this.now();
        return this.refused.filter(row => row.at > now - DAY && row.at <= now);
    }
    snapshot() {
        const byEndpoint = { reader: {}, serving: {} };
        for (const row of this.live) {
            const counts = byEndpoint[row.side];
            counts[row.endpoint] = (counts[row.endpoint] ?? 0) + 1;
        }
        return { active: structuredClone([...this.live]), omitted: this.omitted,
            byEndpoint, released: structuredClone(this.closed), refusals: structuredClone(this.recent()), persistence: this.persistence };
    }
}
//# sourceMappingURL=stream-diagnostics.js.map