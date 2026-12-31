/**
 * Both `dsh-session:` (snapshot) and `dsh-session-id:` (identity) use the
 * same routing and share checks at both ends (T41a-fix2):
 *
 * - the CODEC — the canonical reference addresses the host's own parser
 *   accepts (dsh-session-reference lib/index.js: a Markdown mention
 *   `@[label](URI)` or a bare URI; the payload is
 *   base64url(JSON.stringify(sessionId)) and the decode is CANONICAL —
 *   re-encoding must reproduce the URI byte for byte);
 * - the SCAN RULE — which texts of one relayed call DSH would inject
 *   through. `prepareDirectMessages` parses the text blocks of EVERY
 *   user-sourced message, including prompts, replacement content from a
 *   queue edit, and raw slash-command input that a handler steers as a new
 *   user message (`/plan <text>` in dsh-plan-mode). The rule reads:
 *
 *     `session/prompt` / `subagents/prompt` → the text blocks of
 *       `request.content`;
 *     `session/updateQueue` (`edit`) → the text blocks of `request.action.content`;
 *     `commands/execute` → EVERY string in the arguments, recursively —
 *       the injection surface is whatever the command's handler does with
 *       the line, so the scan does not depend on the argument field name.
 *
 *   Everything else contributes nothing. The relay server decodes every
 *   reference found in these texts and refuses the call when one names a
 *   session off its share table (relay-server.ts); the sub-client restores
 *   THIS server's virtual ids inside them and refuses references naming
 *   anything else (intercept.ts). One module serves both so the ends
 *   cannot drift — the previous two private copies are gone.
 *
 * Pure functions, no I/O; safe for both the host bundle and the tests.
 */
import { isPlainObject } from './plain-object.js';
/** The canonical reference shape, as {@link decodeSessionReferenceUri}
 * consumes it. Match group 1 is a mention's URI, group 2 a bare URI. */
export const SESSION_REFERENCE_URI = /@\[(?:\\.|[^\\\]])*\]\((dsh-session(?:-id)?:[^\s)]*)\)|(dsh-session(?:-id)?:[A-Za-z0-9_-]+)/gu;
function encodePayload(sessionId) {
    return Buffer.from(JSON.stringify(sessionId), 'utf8').toString('base64url');
}
export function encodeSessionReferenceUri(sessionId) {
    return `dsh-session:${encodePayload(sessionId)}`;
}
/**
 * Decode either Session URI the way the host does, or `undefined` when
 * it is not canonical. The host parser THROWS on non-canonical addresses —
 * those become gateway business errors — so an address this decoder rejects
 * can never inject anything and needs no guarding.
 */
export function decodeSessionReferenceUri(uri) {
    const payload = /^dsh-session(?:-id)?:([A-Za-z0-9_-]+)$/u.exec(uri)?.[1];
    if (!payload)
        return undefined;
    try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof parsed !== 'string')
            return undefined;
        if (encodePayload(parsed) !== payload)
            return undefined;
        return parsed;
    }
    catch {
        return undefined;
    }
}
/** Rewrite canonical reference IDs while preserving surrounding text and mention labels. */
export function mapSessionReferenceIds(text, mapId, edits) {
    return text.replace(SESSION_REFERENCE_URI, (match, mentionUri, bareUri, offset) => {
        const uri = mentionUri ?? bareUri;
        if (uri === undefined)
            return match;
        const id = decodeSessionReferenceUri(uri);
        if (id === undefined)
            return match;
        const mapped = mapId(id);
        if (mapped === undefined || mapped === id)
            return match;
        const next = uri.slice(0, uri.indexOf(':') + 1) + encodePayload(mapped);
        edits?.push({ end: offset + match.length, delta: next.length - uri.length });
        return mentionUri === undefined ? next : `${match.slice(0, -(mentionUri.length + 1))}${next})`;
    });
}
// Core emits these tags only in admitted direct user text.
function mapIdentityTags(text, virtualize, edits) {
    return text.replace(/<session-identity>([^<]*)<\/session-identity>/gu, (match, json, offset) => {
        let data;
        try {
            data = JSON.parse(json);
        }
        catch {
            return match;
        }
        if (!isPlainObject(data) || typeof data.label !== 'string' || typeof data.sessionId !== 'string' || !data.sessionId)
            return match;
        // Preserve Core's tag and URI escaping even when a title contains markup.
        const sessionId = virtualize(data.sessionId);
        if (sessionId === undefined)
            return match;
        const body = JSON.stringify({ ...data, sessionId })
            .replaceAll('<', '\\u003c').replace(/dsh-session(?:-id)?:/gu, scheme => `${scheme.slice(0, -1)}\\u003a`);
        const next = `<session-identity>${body}</session-identity>`;
        edits.push({ end: offset + match.length, delta: next.length - match.length });
        return next;
    });
}
/** Keep quote offsets aligned as route prefixes change reference lengths. */
export function mapReferenceBlock(block, mapId, admitted = false) {
    if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string')
        return block;
    if (!block.text.includes(admitted ? '<session-identity>' : 'dsh-session'))
        return block;
    const edits = [];
    const text = admitted ? mapIdentityTags(block.text, mapId, edits) : mapSessionReferenceIds(block.text, mapId, edits);
    if (!edits.length)
        return block;
    if (!Array.isArray(block.quoteRanges))
        return { ...block, text };
    let cursor = 0;
    let delta = 0;
    const shift = (pos) => {
        while (cursor < edits.length && edits[cursor].end <= pos)
            delta += edits[cursor++].delta;
        return pos + delta;
    };
    const quoteRanges = block.quoteRanges.map(range => isPlainObject(range) && typeof range.start === 'number' && typeof range.end === 'number'
        ? { ...range, start: shift(range.start), end: shift(range.end) } : range);
    return { ...block, text, quoteRanges };
}
/** Project native identity tags for the browser without mutating cached events. */
export function mapSessionIdentityRecords(frame, virtualize) {
    if (!isPlainObject(frame))
        return frame;
    const message = (data, admitted) => {
        if (!isPlainObject(data) || !isPlainObject(data.source) || data.source.kind !== 'user')
            return data;
        const { content } = data;
        if (!Array.isArray(content))
            return data;
        const next = content.map(block => mapReferenceBlock(block, virtualize, admitted));
        return next.every((block, index) => block === content[index]) ? data : { ...data, content: next };
    };
    const project = (record) => {
        if (!isPlainObject(record) || record.type !== 'event' || !isPlainObject(record.event))
            return record;
        const { event } = record;
        if (event.type === 'agent/inbox/spliced' && isPlainObject(event.data) && Array.isArray(event.data.inserted)) {
            const original = event.data.inserted;
            const inserted = original.map(item => message(item, false));
            if (inserted.every((item, index) => item === original[index]))
                return record;
            return { ...record, event: { ...event, data: { ...event.data, inserted } } };
        }
        if (event.type !== 'user/message')
            return record;
        const data = message(event.data, true);
        return data === event.data ? record : { ...record, event: { ...event, data } };
    };
    if (!Array.isArray(frame.records))
        return project(frame);
    const original = frame.records;
    const records = original.map(project);
    return records.every((record, index) => record === original[index]) ? frame : { ...frame, records };
}
/** Only structured Session mentions carry routing identities. Plain text is user data.
 * Offsets and lengths are UTF-16 code units, just like String.slice. The map
 * callback receives the 1-based ordinal of the Session row, allocated when the
 * row's first canonical URI is decoded and reused across its fields; rows in
 * offset order count once and non-Session or plain cross-Host target rows do
 * not count. */
export function mapDraftReferences(document, map) {
    if (!document.includes('dsh-session:') && !document.includes('dsh-session-id:') && !document.includes('\\'))
        return document;
    let value;
    try {
        value = JSON.parse(document);
    }
    catch {
        return document;
    }
    if (!isPlainObject(value) || !isPlainObject(value.draft))
        return document;
    const draft = value.draft;
    if (!Array.isArray(draft.references) || typeof draft.text !== 'string')
        return document;
    const text = draft.text;
    const rows = [...draft.references, ...(Array.isArray(draft.quotes) ? draft.quotes : [])]
        .filter(isPlainObject).sort((a, b) => Number(a.offset) - Number(b.offset));
    let output = '';
    let cursor = 0;
    let changed = false;
    let ordinal = 0;
    for (const row of rows) {
        const offset = row.offset;
        const length = row.length;
        if (typeof offset !== 'number' || typeof length !== 'number' || !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(length) || offset < cursor || length < 0 || offset + length > text.length) {
            throw new Error('Invalid shared draft reference range');
        }
        output += text.slice(cursor, offset);
        row.offset = output.length;
        const original = text.slice(offset, offset + length);
        let next = original;
        if (row.appearance === 'session') {
            let index;
            const mapRow = (id) => map(id, index ??= ++ordinal);
            for (const key of ['ref', 'clipboardText']) {
                const before = row[key];
                if (typeof before !== 'string')
                    continue;
                row[key] = mapSessionReferenceIds(before, mapRow);
                if (row[key] !== before)
                    changed = true;
            }
            next = mapSessionReferenceIds(original, mapRow);
            if (next !== original)
                changed = true;
            row.length = next.length;
        }
        output += next;
        cursor = offset + length;
    }
    if (!changed)
        return document;
    draft.text = output + text.slice(cursor);
    return JSON.stringify(value);
}
/** The text blocks of one content array, visited in order. */
function visitTextBlocks(content, visit) {
    if (!Array.isArray(content))
        return false;
    let changed = false;
    for (const block of content) {
        if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string')
            continue;
        const next = visit(block.text, block);
        if (next !== block.text) {
            block.text = next;
            changed = true;
        }
    }
    return changed;
}
function mapDeep(value, visit) {
    if (typeof value === 'string') {
        const next = visit(value);
        return next === value ? { value, changed: false } : { value: next, changed: true };
    }
    if (Array.isArray(value)) {
        let changed = false;
        const next = value.map((item) => {
            const mapped = mapDeep(item, visit);
            changed = changed || mapped.changed;
            return mapped.value;
        });
        return changed ? { value: next, changed: true } : { value, changed: false };
    }
    if (isPlainObject(value)) {
        let changed = false;
        const next = {};
        for (const [key, item] of Object.entries(value)) {
            const mapped = mapDeep(item, visit);
            changed = changed || mapped.changed;
            next[key] = mapped.value;
        }
        return changed ? { value: next, changed: true } : { value, changed: false };
    }
    return { value, changed: false };
}
/**
 * Apply `visit` to EVERY text of one call the host would inject through —
 * the scan rule above, in one place. The args are mutated IN PLACE where
 * the rule reaches (content blocks) and rebuilt clone-on-write where it
 * walks recursively (commands/execute); the returned args are what should
 * travel (identical to the input when `visit` was the identity on every
 * text). Both ends call THIS to decide what to scan — the server to check,
 * the client to rewrite — so the two cannot disagree on where references
 * hide.
 */
export function mapReferenceTexts(namespace, method, args, visit) {
    if (!isPlainObject(args))
        return args;
    const request = isPlainObject(args.request) ? args.request : undefined;
    if ((namespace === 'session' && method === 'prompt') || (namespace === 'subagents' && method === 'prompt')) {
        if (request !== undefined)
            visitTextBlocks(request.content, visit);
        return args;
    }
    if (namespace === 'session' && method === 'updateQueue') {
        const action = request?.action;
        if (isPlainObject(action) && action.kind === 'edit') {
            visitTextBlocks(action.content, visit);
        }
        return args;
    }
    if (namespace === 'commands' && method === 'execute') {
        const mapped = mapDeep(args, visit);
        return mapped.value;
    }
    return args;
}
export function collectReferenceTexts(namespace, method, args) {
    const texts = [];
    mapReferenceTexts(namespace, method, args, (text) => {
        texts.push(text);
        return text;
    });
    return texts;
}
//# sourceMappingURL=session-reference.js.map