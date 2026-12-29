import { randomUUID } from 'node:crypto';
// Each operation inherits both the client field map and the server ACL of its native route.
const operations = ['allocateBlank', 'readDraft', 'writeDraft', 'listDrafts', 'draftBlob', 'draftStash', 'followDraft'];
const validName = (s) => typeof s === 'string' && /^[a-z0-9@][a-z0-9@._/-]{0,127}$/.test(s);
const validVersion = (v) => Number.isSafeInteger(v) && Number(v) > 0;
function isOperation(value) {
    return operations.some(op => op === value);
}
export function parseRelayOffers(value) {
    if (!Array.isArray(value) || !value.length || value.length > operations.length)
        return undefined;
    const offers = [];
    for (const item of value) {
        if (!item || !validName(item.plugin) || !validVersion(item.version) || !isOperation(item.operation) ||
            typeof item.generation !== 'string' || !/^[a-f0-9]{32}$/.test(item.generation) ||
            offers.some(o => o.operation === item.operation))
            return undefined;
        offers.push({ plugin: item.plugin, version: item.version, operation: item.operation, generation: item.generation });
    }
    return offers;
}
/** A negotiated method must resolve to its exact live registration, even after a reload. */
export class RelayExtensions {
    entries = new Map();
    disposers = new Set();
    closed = false;
    register(extension) {
        const { plugin, version, operations: requested, accept, codec } = extension;
        if (this.closed || !validName(plugin) || !validVersion(version) || typeof accept !== 'function' ||
            (codec !== undefined && (typeof codec?.encode !== 'function' || typeof codec?.decode !== 'function')) ||
            !Array.isArray(requested) || !requested.length || requested.length > operations.length) {
            throw new Error('Invalid or unavailable relay extension');
        }
        const keys = [...requested];
        if (new Set(keys).size !== keys.length || keys.some(key => !isOperation(key) || this.entries.has(key))) {
            throw new Error('Unknown or duplicate relay operation');
        }
        const lifetime = new AbortController();
        const validate = accept.bind(extension);
        const adapter = codec && { encode: codec.encode.bind(codec), decode: codec.decode.bind(codec) };
        for (const operation of keys) {
            const offer = Object.freeze({ plugin, version, operation, generation: randomUUID().replaceAll('-', '') });
            this.entries.set(operation, { offer, signal: lifetime.signal, accept: validate, codec: adapter });
        }
        const dispose = () => {
            if (!this.disposers.delete(dispose))
                return;
            for (const key of keys)
                this.entries.delete(key);
            lifetime.abort();
        };
        this.disposers.add(dispose);
        return dispose;
    }
    dispose() {
        this.closed = true;
        for (const dispose of this.disposers)
            dispose();
    }
    offers() {
        return this.entries.size ? Array.from(this.entries.values(), entry => entry.offer) : undefined;
    }
    source(namespace, method, args, offers) {
        if (namespace !== 'session' || !isOperation(method))
            return undefined;
        const entry = this.entries.get(method);
        const remote = offers?.find(o => o.operation === method);
        // One-sided installation keeps the existing, independently authorized native route.
        if (!entry || !remote)
            return undefined;
        if (entry.offer.plugin !== remote.plugin || entry.offer.version !== remote.version ||
            !this.allowed(entry, args, 'source'))
            return false;
        try {
            const wire = entry.codec ? entry.codec.encode(method, structuredClone(args)) : args;
            if (!isArgs(wire) || entry.signal.aborted)
                return false;
            return { method: `ext.${remote.generation}.${method}`, signal: entry.signal, args: wire };
        }
        catch {
            return false;
        }
    }
    target(namespace, method, args, stream) {
        if (method.length > 64 || !isArgs(args))
            return undefined;
        const [, generation, operation, ...extra] = method.split('.');
        if (namespace !== 'session' || !method.startsWith('ext.') || extra.length || !isOperation(operation) ||
            stream !== (operation === 'followDraft'))
            return undefined;
        const entry = this.entries.get(operation);
        if (!entry || entry.offer.generation !== generation)
            return undefined;
        try {
            const native = entry.codec ? structuredClone(entry.codec.decode(operation, args)) : args;
            if (!isArgs(native) || !this.allowed(entry, native, 'target'))
                return undefined;
            return { method: operation, signal: entry.signal, args: native };
        }
        catch {
            return undefined;
        }
    }
    allowed(entry, args, side) {
        try {
            return entry.accept(entry.offer.operation, structuredClone(args), side) === true && !entry.signal.aborted;
        }
        catch {
            return false;
        }
    }
}
function isArgs(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
//# sourceMappingURL=relay-extensions.js.map