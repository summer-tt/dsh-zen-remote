import { RelayError } from './relay-client.js';
import { listFailureCode } from './session-list-requests.js';
const RETRY_MS = [1000, 3000, 10_000, 30_000, 60_000, 300_000];
const retryable = new Set(['request-timeout', 'server-restart', 'offline', 'gateway/service-unavailable', 'gateway/invocation-unavailable']);
/** One retry timer per authorized Host, even with several open windows. */
export class HostSessionSync {
    clock;
    readers = new Map();
    participants = new Set();
    timer;
    generation = 0;
    status = { state: 'pending', retryAttempt: 0 };
    constructor(clock) {
        this.clock = clock;
    }
    subscribe(reader, refresh) {
        this.readers.set(reader, refresh);
        return () => {
            if (!this.readers.delete(reader))
                return;
            // A targeted refresh may belong to just one of several open windows.
            const participated = this.participants.delete(reader);
            if (!this.readers.size || (participated && !this.participants.size))
                this.pause();
        };
    }
    snapshot() { return { ...this.status }; }
    request(reason) {
        if (!this.readers.size || this.status.state === 'syncing')
            return false;
        if (reason === 'periodic' || reason === 'visible') {
            if (this.timer !== undefined || this.status.state === 'failed')
                return false;
            const age = this.clock.now() - (this.status.lastSuccessAt ?? -Infinity);
            if (age >= 0 && age < (reason === 'periodic' ? 300_000 : 60_000))
                return false;
        }
        for (const refresh of [...this.readers.values()])
            refresh(reason);
        return true;
    }
    cancel() {
        if (this.timer !== undefined)
            this.clock.clearTimeout(this.timer);
        this.timer = undefined;
        delete this.status.nextRetryAt;
    }
    pause() {
        this.participants.clear();
        this.generation++;
        this.cancel();
        this.status.state = 'stale';
    }
    /** Concurrent stream consumers of the same physical read settle it only once. */
    start(reason, reader) {
        this.participants.add(reader);
        if (this.status.state !== 'syncing') {
            this.cancel();
            this.generation++;
            this.status.state = 'syncing';
            this.status.reason = reason;
        }
        const generation = this.generation;
        return (error, count, complete = true) => {
            if (generation !== this.generation || this.status.state !== 'syncing' || !this.participants.has(reader))
                return;
            this.participants.clear();
            if (error === undefined) {
                if (complete)
                    this.status = { state: 'ready', reason, lastSuccessAt: this.clock.now(), count, retryAttempt: 0 };
                else
                    this.status.state = 'stale';
                return;
            }
            const code = listFailureCode(error);
            if (code === 'aborted') {
                this.pause();
                return;
            }
            this.status.lastError = code;
            this.status.failedSince ??= this.clock.now();
            if (!retryable.has(code) && !(error instanceof RelayError && [502, 503, 504].includes(error.status ?? 0) && code === 'relay-error')) {
                this.status.state = 'failed';
                return;
            }
            const attempt = this.status.retryAttempt++;
            const base = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
            const delay = Math.round(base * (0.8 + this.clock.random() * 0.4));
            this.status.state = 'retrying';
            this.status.nextRetryAt = this.clock.now() + delay;
            this.timer = this.clock.setTimeout(() => {
                if (generation !== this.generation)
                    return;
                this.timer = undefined;
                delete this.status.nextRetryAt;
                this.request('retry');
            }, delay);
        };
    }
}
//# sourceMappingURL=session-sync.js.map