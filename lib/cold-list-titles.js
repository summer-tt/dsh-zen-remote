import { isPlainObject } from './plain-object.js';
import { VIRTUAL_ID_PREFIX } from './virtual-id.js';
const PER_LIST = 8;
const PER_DEVICE = 2;
const PER_HOST = 4;
const BUDGET_MS = 1200;
function missingTitle(row) {
    if (!isPlainObject(row) || typeof row.sessionId !== 'string' || !row.sessionId.trim() ||
        row.sessionId.startsWith(VIRTUAL_ID_PREFIX) || row.formatStatus !== 'current' ||
        row.running !== false || row.agentAvailable !== false || row.origin === 'subagent' ||
        row.titleSnapshot !== undefined || row.title !== undefined)
        return false;
    if (isPlainObject(row.projectionValues) && Object.hasOwn(row.projectionValues, 'title'))
        return false;
    return row.projections === undefined || (isPlainObject(row.projections) && isPlainObject(row.projections.values) &&
        !Object.hasOwn(row.projections.values, 'title'));
}
function verifiedTitle(result) {
    if (!isPlainObject(result) || result.kind !== 'sequenced' || !isPlainObject(result.values))
        return;
    const { asOfSeq } = result;
    const { title } = result.values;
    if (typeof asOfSeq !== 'number' || !Number.isSafeInteger(asOfSeq) || asOfSeq < -1 || Object.is(asOfSeq, -0))
        return;
    if (title !== null && (typeof title !== 'string' || !title.length))
        return;
    return { title, asOfSeq };
}
/** One limiter per serving relay. Never share titles, readers or queued work across devices. */
export class ColdListTitles {
    active = 0;
    devices = new Map();
    async fill(list, device, lifetime, allowed, read) {
        if (lifetime.aborted || !isPlainObject(list) || !Array.isArray(list.items))
            return list;
        const ids = new Set();
        for (const row of list.items) {
            if (missingTitle(row) && allowed(row.sessionId))
                ids.add(row.sessionId);
            if (ids.size === PER_LIST)
                break;
        }
        if (!ids.size)
            return list;
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(BUDGET_MS)]);
        const pending = ids.values();
        const titles = new Map();
        const worker = async () => {
            while (!signal.aborted && this.active < PER_HOST && (this.devices.get(device) ?? 0) < PER_DEVICE) {
                const id = pending.next().value;
                if (id === undefined || !allowed(id))
                    return;
                this.active++;
                this.devices.set(device, (this.devices.get(device) ?? 0) + 1);
                try {
                    const title = verifiedTitle(await read(id, signal));
                    if (!signal.aborted && title && allowed(id))
                        titles.set(id, title);
                }
                catch {
                    // A failed projection leaves just this row unknown, never explicitly untitled.
                }
                finally {
                    this.active--;
                    const remaining = this.devices.get(device) - 1;
                    if (remaining)
                        this.devices.set(device, remaining);
                    else
                        this.devices.delete(device);
                }
            }
        };
        // Return the successful rows on deadline even if a provider ignores cancellation.
        // Such a provider retains its slot until its invocation actually settles.
        const stopped = new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        await Promise.race([Promise.all(Array.from({ length: Math.min(ids.size, PER_DEVICE) }, worker)), stopped]);
        if (lifetime.aborted || !titles.size)
            return list;
        return { ...list, items: list.items.map(row => {
                const titleSnapshot = missingTitle(row) && titles.get(row.sessionId);
                return titleSnapshot ? { ...row, titleSnapshot } : row;
            }) };
    }
}
//# sourceMappingURL=cold-list-titles.js.map