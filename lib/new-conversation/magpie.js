import { createSharedApiFetchGetter } from '../owner-peer.js';
import { parseDraftModelControls } from './model-controls.js';
export const MAGPIE_CONTROLS_PATH = '/api/magpie-session-controls';
export const MAGPIE_CONTROLS_MAX_REPLY_BYTES = 32 * 1024;
export const ADDRESS_KEYS = ['sessionId', 'provider', 'model'];
export function magpieControlsFetchRequest(request, signal) {
    const url = new URL(MAGPIE_CONTROLS_PATH, 'http://relay.local');
    if (request.method === 'GET') {
        for (const key of ADDRESS_KEYS)
            url.searchParams.set(key, request.input[key]);
        return new Request(url, { signal });
    }
    return new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.input), signal });
}
export async function readMagpieControlsResponse(response, signal) {
    if (response.body === null)
        throw new Error('Missing Magpie controls response body');
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => { }); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        if (signal.aborted)
            cancel();
        const chunks = [];
        let bytes = 0;
        for (;;) {
            signal.throwIfAborted();
            const { value, done } = await reader.read();
            signal.throwIfAborted();
            if (done)
                break;
            bytes += value.byteLength;
            if (bytes > MAGPIE_CONTROLS_MAX_REPLY_BYTES) {
                cancel();
                throw new Error('Magpie controls response exceeds the size limit');
            }
            chunks.push(value);
        }
        const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
        JSON.parse(body);
        return body;
    }
    finally {
        signal.removeEventListener('abort', cancel);
        reader.releaseLock();
    }
}
/** Read the live Session snapshot through the Host's in-process route, without sharing it. */
export function createSessionControlsReader(getConnection) {
    const getApiFetch = createSharedApiFetchGetter(getConnection);
    return async (input, signal) => {
        signal.throwIfAborted();
        const dispatch = getApiFetch();
        if (dispatch === undefined)
            return undefined;
        const response = await dispatch(magpieControlsFetchRequest({ method: 'GET', input }, signal));
        if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'application/json') {
            await response.body?.cancel();
            return undefined;
        }
        const result = JSON.parse(await readMagpieControlsResponse(response, signal));
        if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true || !('value' in result))
            return undefined;
        return parseDraftModelControls(result.value);
    };
}
//# sourceMappingURL=magpie.js.map