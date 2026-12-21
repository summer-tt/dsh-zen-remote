/**
 * Frozen history cache contract shared by the persistent page store, the
 * in-memory history cache, the retrieval coordinator and the relay
 * interceptor.
 *
 * The load-bearing piece is `pairingEpoch`: a random 128-bit generation minted
 * with the first pairing, preserved across restarts, and rotated on every
 * re-pair, credential change, same-server dedupe and server identity change.
 * Every history namespace and page record carries it. Pages written under an
 * old epoch are never readable under the current one — mismatch, malformed
 * input and a missing live epoch all fail closed as a miss.
 */
import { randomBytes } from 'node:crypto';
/** On-disk/on-wire schema version of one stored history page. */
export const HISTORY_PAGE_FORMAT_VERSION = 1;
/** 16 random bytes render as 32 lowercase hex chars. */
export const PAIRING_EPOCH_BYTES = 16;
/** The persisted pairing epoch shape (`randomBytes(16).toString('hex')`). */
export const PAIRING_EPOCH_PATTERN = /^[a-f0-9]{32}$/u;
/** The 8-hex server id shape (`randomBytes(4).toString('hex')`). */
export const HISTORY_SERVER_ID_PATTERN = /^[0-9a-f]{8}$/u;
const HISTORY_NAMESPACE_KEY_PATTERN = /^v1-([0-9a-f]{8})-([0-9a-f]{32})$/u;
export function isPairingEpoch(value) {
    return typeof value === 'string' && PAIRING_EPOCH_PATTERN.test(value);
}
export function generatePairingEpoch() {
    return randomBytes(PAIRING_EPOCH_BYTES).toString('hex');
}
export function isHistoryServerId(value) {
    return typeof value === 'string' && HISTORY_SERVER_ID_PATTERN.test(value);
}
export function isHistoryNamespace(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const candidate = value;
    return isHistoryServerId(candidate.serverId) && isPairingEpoch(candidate.pairingEpoch);
}
/**
 * Build a legal namespace from raw parts; malformed input answers `undefined`
 * instead of a half-valid namespace the store would have to re-check.
 */
export function historyNamespaceOf(serverId, pairingEpoch) {
    if (!isHistoryServerId(serverId) || !isPairingEpoch(pairingEpoch))
        return undefined;
    return { serverId, pairingEpoch };
}
/** Path-safe, injective, parseable cache key for one namespace. */
export function historyNamespaceKey(namespace) {
    return `v1-${namespace.serverId}-${namespace.pairingEpoch}`;
}
export function parseHistoryNamespaceKey(key) {
    if (typeof key !== 'string')
        return undefined;
    const match = HISTORY_NAMESPACE_KEY_PATTERN.exec(key);
    if (match === null)
        return undefined;
    return { serverId: match[1], pairingEpoch: match[2] };
}
/**
 * Resolve a candidate namespace against the LIVE one. Any difference in
 * `serverId` or `pairingEpoch`, malformed input or a missing live namespace
 * answers `undefined` — stale epochs fail closed as a cache miss.
 */
export function matchHistoryNamespace(current, candidate) {
    if (!isHistoryNamespace(current) || !isHistoryNamespace(candidate))
        return undefined;
    return current.serverId === candidate.serverId && current.pairingEpoch === candidate.pairingEpoch
        ? { serverId: current.serverId, pairingEpoch: current.pairingEpoch }
        : undefined;
}
export function isCurrentHistoryNamespace(candidate, current) {
    return matchHistoryNamespace(current, candidate) !== undefined;
}
/**
 * Validate and normalize one address selector. The canonical key matches the
 * in-memory cache's existing `session:<id>` /
 * `subagent:<JSON tuple>` shapes so memory and persistent stores address the
 * same session family with the same key.
 */
export function normalizeHistoryAddressSelector(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    const candidate = value;
    if (candidate.kind === 'session') {
        if (typeof candidate.sessionId !== 'string' || candidate.sessionId === '')
            return undefined;
        const address = { kind: 'session', sessionId: candidate.sessionId };
        return {
            address,
            originalSessionId: candidate.sessionId,
            addressKey: `session:${candidate.sessionId}`,
        };
    }
    if (candidate.kind === 'subagent') {
        if (typeof candidate.parentSessionId !== 'string' || candidate.parentSessionId === '' ||
            typeof candidate.childSessionId !== 'string' || candidate.childSessionId === '')
            return undefined;
        if (candidate.mode !== undefined && typeof candidate.mode !== 'string')
            return undefined;
        const mode = typeof candidate.mode === 'string' && candidate.mode !== '' ? candidate.mode : undefined;
        const address = {
            kind: 'subagent',
            parentSessionId: candidate.parentSessionId,
            childSessionId: candidate.childSessionId,
            ...(mode !== undefined ? { mode } : {}),
        };
        return {
            address,
            originalSessionId: candidate.childSessionId,
            addressKey: `subagent:${JSON.stringify([candidate.parentSessionId, candidate.childSessionId, mode ?? ''])}`,
        };
    }
    return undefined;
}
function isNonNegativeSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}
function isPositiveSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
/**
 * Canonicalize flat page params (also accepting DSH's nested `turnWindow`
 * shape). Undefined inputs are dropped — never stored as explicit keys — and
 * malformed values answer `undefined` instead of being coerced.
 */
export function canonicalizeHistoryPageParams(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input))
        return undefined;
    const raw = input;
    const turnWindow = raw.turnWindow;
    if (turnWindow !== undefined && (typeof turnWindow !== 'object' || turnWindow === null || Array.isArray(turnWindow))) {
        return undefined;
    }
    const nested = turnWindow !== undefined ? turnWindow : undefined;
    const minMessagesRaw = raw.minMessages !== undefined ? raw.minMessages : nested?.minMessages;
    const minTurnsRaw = raw.minTurns !== undefined ? raw.minTurns : nested?.minTurns;
    if (raw.beforeSeq !== undefined && !isNonNegativeSafeInteger(raw.beforeSeq))
        return undefined;
    if (raw.maxMessages !== undefined && !isPositiveSafeInteger(raw.maxMessages))
        return undefined;
    if (minMessagesRaw !== undefined && !isPositiveSafeInteger(minMessagesRaw))
        return undefined;
    if (minTurnsRaw !== undefined && !isPositiveSafeInteger(minTurnsRaw))
        return undefined;
    if (raw.maxMessages !== undefined && minMessagesRaw !== undefined &&
        minMessagesRaw > raw.maxMessages)
        return undefined;
    return {
        ...(raw.beforeSeq !== undefined ? { beforeSeq: raw.beforeSeq } : {}),
        ...(raw.maxMessages !== undefined ? { maxMessages: raw.maxMessages } : {}),
        ...(minMessagesRaw !== undefined ? { minMessages: minMessagesRaw } : {}),
        ...(minTurnsRaw !== undefined ? { minTurns: minTurnsRaw } : {}),
    };
}
/** Stable identity of one canonical parameter tuple (fixed field order). */
export function historyPageParamsKey(params) {
    return JSON.stringify([
        params.beforeSeq ?? null,
        params.maxMessages ?? null,
        params.minMessages ?? null,
        params.minTurns ?? null,
    ]);
}
/** Validate the request-side page range fields. */
export function normalizeHistoryPageRange(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input))
        return undefined;
    const raw = input;
    if (raw.throughSeq !== undefined &&
        !(typeof raw.throughSeq === 'number' && Number.isSafeInteger(raw.throughSeq) && raw.throughSeq >= -1 && !Object.is(raw.throughSeq, -0)))
        return undefined;
    if (raw.startSeq !== undefined && !isNonNegativeSafeInteger(raw.startSeq))
        return undefined;
    if (raw.endSeq !== undefined && !isNonNegativeSafeInteger(raw.endSeq))
        return undefined;
    if (raw.startSeq !== undefined && raw.endSeq !== undefined &&
        raw.startSeq > raw.endSeq)
        return undefined;
    return {
        ...(raw.throughSeq !== undefined ? { throughSeq: raw.throughSeq } : {}),
        ...(raw.startSeq !== undefined ? { startSeq: raw.startSeq } : {}),
        ...(raw.endSeq !== undefined ? { endSeq: raw.endSeq } : {}),
    };
}
export function isSupportedHistoryPageFormatVersion(value) {
    return value === HISTORY_PAGE_FORMAT_VERSION;
}
/**
 * Lookup key for one logical page: namespace key + canonical address +
 * canonical params. The pairing epoch is part of the namespace KEY, so a
 * rotated epoch physically addresses a different entry and an old page can
 * never satisfy a new lookup.
 */
export function historyPageLookupKey(namespace, identity, params) {
    return JSON.stringify([historyNamespaceKey(namespace), identity.originalSessionId, identity.addressKey, historyPageParamsKey(params)]);
}
//# sourceMappingURL=history-types.js.map