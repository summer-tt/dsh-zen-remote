import { DRAFT_PERMISSION_CATALOG, parseDraftPermissionAddress } from './new-conversation/draft-permissions.js';
import { SESSION_HOST_DIRECTORY_ERROR_CODES, SESSION_HOST_DIRECTORY_NAMESPACE, SESSION_HOST_DIRECTORY_VERSION, parseSessionHostDirectoryDescribeArgs, parseSessionHostDirectoryReadArgs, } from './session-host-directory-wire.js';
import { createSessionHostDirectoryTarget, refilterSessionHostDirectoryWorkspaces, SessionHostDirectoryTargetError, } from './session-host-directory-target.js';
/**
 * Server-side relay routes for the desktop client (T22a routes, T22b
 * streaming, T32 event forwarding, T41b plain-HTTP passthrough):
 * authentication, ping, handshake, the single invoke passthrough, the
 * `relay/v1/http` GET dispatch through the host's shared `/api` fetch
 * handler, the NDJSON stream subscription route with share-change
 * synchronization, and the forwarded-event half — the
 * `$zr/events` subscription over the gateway's `$events` wire stream plus
 * the `relay/v1/event-result` answer route. Activity stats remain a later
 * task.
 *
 * Why the secret: the desktop client is a Node process on another machine —
 * it has no DSH login cookie, so the gateway authenticates it with a Bearer
 * pairing token and marks the forwarded request with `x-zen-remote-*` headers.
 * But DSH only listens on 127.0.0.1, where any local process could bypass the
 * gateway and forge those headers. The plugin therefore mints a per-apply
 * secret, hands it to the gateway child through `LAN_GATE_RELAY_SECRET`, the
 * gateway stamps every device-authenticated forward with it, and these routes
 * re-verify it on every request with `timingSafeEqual`.
 *
 * Path dispatch never decodes the request path. The gateway only admits relay
 * paths whose raw and URL-normalized forms are byte-identical, which lets
 * `/_dsh/zen-remote/relay/..%2f..%2fapi` through — decoding it here before
 * matching would reopen the traversal the gateway just closed. Every route is
 * an exact comparison on `new URL(req.url).pathname` as-is; anything else is
 * a 404.
 */
import { withPeer } from './owner-peer.js';
import { ASYNC_COMPACT_NAMESPACE, CANCEL_COMPACT, COMPACT_STATUS, SUBMIT_COMPACT, createAsyncCompact, parseCompactRequest } from './async-compact.js';
import { CONVERSATION_SEARCH_NAMESPACE, callConversationSearch, checkConversationSearchResult, isConversationSearchService, parseConversationSearchRequest } from './conversation-search.js';
import { controlProjectionFrame } from './merge-streams.js';
import { DEFAULT_SERVER_ICON, parseHostIcon } from './host-icons.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { NewConversationError, isManagedConversation } from './new-conversation/index.js';
import { authenticatedRelaySession } from './peer/mux.js';
import { DRAFT_SKILL_CANDIDATES_METHOD, draftSkillRows, draftSkillsUnsupported, parseDraftSkillRequest } from './new-conversation/draft-skill-candidates.js';
import { DRAFT_FILE_CANDIDATES_METHOD, draftFileCandidateRows, draftFileCandidatesUnsupported, parseDraftFileCandidatesRequest, } from './new-conversation/draft-file-candidates.js';
import { MAGPIE_CONTROLS_METHOD, parseMagpieControlsRequest } from './magpie-controls.js';
import { magpieControlsFetchRequest, readMagpieControlsResponse } from './new-conversation/magpie.js';
import { DRAFT_MODEL_CONTROLS_METHOD, parseDraftControlsAddress } from './new-conversation/model-controls.js';
import { createDeferredRewindTracker, withDeferredFork } from './share-ops.js';
import { ensureServerIdMigrated, readStateFile, STATE_FILE_NAME, writeStateFile } from './state-store.js';
import { decideHttpRoute, decideInvoke, decideStream, decideUploadQuery, isRelayMethodEndpoint, parseEventResultBody, validPreferenceRequest } from './relay-access.js';
import { filterJobBatchFrame } from './job-batch.js';
import { ColdListTitles } from './cold-list-titles.js';
import { StreamAdmission } from './stream-admission.js';
import { isEndpointMissingError } from './catalog-compat.js';
import { createForgeStatesState, createWorkspaceFollowState, filterControlFrame, filterJobListFrame, filterDraftAgentPresets, filterModelCatalogResult, filterSessionListResult, filterSessionSearchResult, filterSessionStatusFrame, filterWorkspaceFrame, filterWorkspaceValueResult, } from './relay-filter.js';
import { SESSION_REFERENCE_URI, collectReferenceTexts, decodeSessionReferenceUri, mapDraftReferences } from './session-reference.js';
import { isT3FavoritesPath, routeMethodsOf, routeMaxBodyOf } from './plugin-bridge.js';
import { validatePluginCall } from './plugin-tunnel.js';
import { isLoopbackAuthError } from './plugin-loopback.js';
import { BINARY_ENVELOPE_ENCODING, BINARY_ENVELOPE_REQUEST_HEADER, INVOKE_BINARY_RESULT_METHODS, encodeBinaryEnvelope, markInvokeBinary, } from './invoke-binary.js';
import { IF_VERSION_HEADER } from './preview-cache.js';
import { MAX_INVOKE_BODY_BYTES, MAX_UPLOAD_BYTES } from './upload-limits.js';
import { matchAdapterRoute, adapterTailShapeViolation, locateAdapterIds, adapterOwnsRegistryEntry, AdapterMultiValueQueryError } from './plugin-adapter-core.js';
import { isPlainObject } from './plain-object.js';
/** Relay-only preset catalog for composing a new remote session. */
export const DRAFT_AGENT_PRESETS_METHOD = 'draftAgentPresets';
/**
 * The invoke endpoints this relay answers itself WITHOUT a
 * {@link decideInvoke} registry entry: the draft/new-conversation surfaces,
 * which run their own admission before the registry decision is even made.
 * A plugin session RPC declaration may not name any of them — they are as
 * reserved as the registered methods.
 */
export function isRelayOwnInvokeEndpoint(endpoint) {
    const slash = endpoint.indexOf('/');
    const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash);
    const method = slash === -1 ? '' : endpoint.slice(slash + 1);
    // The gateway's internal namespaces are not plugin surfaces at all.
    if (namespace === '$events' || namespace === '$zr')
        return true;
    // The negotiated extension wire methods (`ext.<generation>.<operation>`) are
    // the relay's own dialect on the `session` RPC; a declaration can never
    // answer them.
    if (method.startsWith('ext.'))
        return true;
    return endpoint === `session/createWithFirstMessage`
        || endpoint === `session/${DRAFT_PERMISSION_CATALOG}`
        || endpoint === `session/${DRAFT_FILE_CANDIDATES_METHOD}`
        || endpoint === `session/${DRAFT_SKILL_CANDIDATES_METHOD}`
        || endpoint === `session/${DRAFT_MODEL_CONTROLS_METHOD}`
        || endpoint === `session/${MAGPIE_CONTROLS_METHOD}`;
}
/**
 * Registration prefix on the host webServer. Deliberately WITHOUT the
 * trailing slash: the webserver matches a prefix route as `pathname === p ||
 * pathname.startsWith(p + '/')`, so a trailing slash here would match only
 * `…/relay//…` shapes and never `…/relay/ping`.
 */
export const RELAY_PREFIX = '/_dsh/zen-remote/relay';
const RELAY_PROTOCOL = 1;
const MAX_BODY_BYTES = 1024 * 1024;
export { MAX_UPLOAD_BYTES };
/** The `/api` route the upload channel dispatches into, verbatim from the
 * host's own registration (RT dsh-client-file-upload lib/index.js:73). */
export const UPLOAD_HTTP_PATH = '/api/session/uploadFileBinary';
/**
 * The duplex uplink's buffering ceiling (TA-1): how many bytes of
 * not-yet-consumed uplink frames one live stream may hold — the same budget
 * the host's own stream inbox applies (`DEFAULT_STREAM_INBOX_BYTES`), so a
 * stalled terminal consumer backs up at exactly the point the local session
 * would have. Past it the `/v1/stream-uplink` route answers 413
 * `uplink-overflow` and the stream is aborted.
 */
export const MAX_STREAM_UPLINK_BYTES = 262_144;
const MAX_MESSAGE_CHARS = 500;
const DSH_ERROR_CODE = /^[a-z][a-zA-Z-]*\/[a-zA-Z-]+$/;
const MAX_INVOKES_PER_DEVICE = 32;
const MAX_UPLOADS_PER_DEVICE = 8;
const MAX_PLUGIN_REQUESTS_PER_DEVICE = 8;
const MAX_SNAPSHOTS_PER_DEVICE = 2;
const MAX_SNAPSHOTS_GLOBAL = 3;
const EVENT_REGISTRY_LIMIT = 500;
const DEFAULT_HEARTBEAT_MS = 15_000;
// The relay's first three retries start after 1, 2 and 5 seconds plus jitter.
const PEER_CONTROLLER_GRACE_MS = 8_000;
const DEFAULT_END_DRAIN_TIMEOUT_MS = 5_000;
const DEFAULT_UPLOAD_CAP_BYTES = MAX_UPLOAD_BYTES;
function deviceNameHeaderOf(req) {
    const raw = headerValue(req, 'x-zen-remote-device-name');
    if (raw === undefined || raw === '')
        return undefined;
    try {
        const decoded = decodeURIComponent(raw);
        return decoded === '' ? undefined : decoded;
    }
    catch {
        return undefined;
    }
}
const JOB_CACHE_LIMIT = 1024;
const SERVER_ID_PATTERN = /^[0-9a-f]{8}$/;
const SERVER_ID_FILE = STATE_FILE_NAME;
/**
 * Read the persisted server id, creating (and persisting) one on first use.
 * A pre-multi-server `zen-remote-server.json` identity migrates in first
 * (and its file is deleted) — an upgraded host keeps its id, so paired
 * devices never see a stranger. A missing file is the normal first run; an
 * unreadable or damaged file must never take the host down, so every failure
 * degrades to a fresh per-process id that simply is not remembered across
 * restarts.
 */
export function loadServerId(home) {
    const file = join(home, SERVER_ID_FILE);
    ensureServerIdMigrated(file);
    try {
        const state = readStateFile(file);
        if (state.serverId !== undefined && SERVER_ID_PATTERN.test(state.serverId))
            return state.serverId;
    }
    catch {
    }
    const id = randomBytes(4).toString('hex');
    try {
        writeStateFile(file, (current) => ({ ...current, version: 1, serverId: id }));
    }
    catch {
    }
    return id;
}
/**
 * The DSH version reported in the handshake: `DSH_CLIENT_VERSION` when the
 * host sets it, else the version of the `@deepseek-ai/dsh` package resolved
 * from here (compositions without that package installed — tests, Electron —
 * report `'unknown'`). Never throws.
 */
export function resolveDshVersion() {
    const fromEnv = process.env.DSH_CLIENT_VERSION;
    if (typeof fromEnv === 'string' && fromEnv !== '')
        return fromEnv;
    const anchors = [];
    const entry = process.argv[1];
    if (typeof entry === 'string' && entry !== '') {
        try {
            anchors.push(pathToFileURL(realpathSync(resolve(entry))).href);
        }
        catch {
        }
    }
    anchors.push(import.meta.url);
    for (const anchor of anchors) {
        try {
            const require = createRequire(anchor);
            const pkg = require('@deepseek-ai/dsh/package.json');
            if (pkg !== null && typeof pkg === 'object' && typeof pkg.version === 'string')
                return pkg.version;
        }
        catch {
        }
    }
    return 'unknown';
}
const ZR_GZIP_MIN_BYTES = 1024;
const gzipAsync = promisify(gzip);
function responseJsonBytes(res, status, bytes) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.writeHead(status);
    res.end(bytes);
}
function responseJson(res, status, body) {
    responseJsonBytes(res, status, Buffer.from(JSON.stringify(body)));
}
function startStreamResponse(res) {
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.flushHeaders();
}
function unsharedBeforeOpen(sessionId) {
    return {
        type: 'error',
        error: { code: 'unshared', reason: 'manual', message: `shared session ${sessionId} is no longer shared` },
    };
}
/** Whether the client opted into negotiated `x-zr-content-encoding: gzip`. */
export function acceptsZrGzip(req) {
    const raw = req.headers['x-zr-accept-encoding'];
    const text = Array.isArray(raw) ? raw.join(',') : raw;
    if (typeof text !== 'string' || text === '')
        return false;
    return text.split(',').some((part) => {
        const [encoding, ...params] = part.split(';');
        if (encoding?.trim().toLowerCase() !== 'gzip')
            return false;
        return !params.some((p) => /^q=0(?:\.0+)?$/i.test(p.trim()));
    });
}
export async function responseCompressedJson(req, res, status, payload, authorize) {
    const canWrite = () => {
        if (res.writableEnded || res.destroyed || res.headersSent)
            return false;
        const code = authorize?.();
        if (code === undefined)
            return true;
        responseJson(res, 403, { ok: false, error: { code } });
        return false;
    };
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    if (status !== 200 || !acceptsZrGzip(req) || raw.byteLength < ZR_GZIP_MIN_BYTES) {
        if (canWrite())
            responseJsonBytes(res, status, raw);
        return;
    }
    let compressed;
    try {
        compressed = await gzipAsync(raw, { level: 1 });
    }
    catch {
        if (canWrite())
            responseJsonBytes(res, status, raw);
        return;
    }
    if (!canWrite())
        return;
    if (compressed.byteLength >= raw.byteLength) {
        responseJsonBytes(res, status, raw);
        return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(compressed.byteLength));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('x-zr-content-encoding', 'gzip');
    res.writeHead(status);
    res.end(compressed);
}
function isValidKnownCursor(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1;
}
function unwrapSnapshotRecordSeq(record) {
    if (!isPlainObject(record))
        return undefined;
    const ev = record.type === 'event' && isPlainObject(record.event) ? record.event : record;
    return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined;
}
/**
 * Shared pure evaluator for `knownCursor` incremental snapshot negotiation
 * across `/v1/session-snapshot` and `/v1/stream` (`session/follow`).
 */
export function evaluateKnownCursor(frame, knownCursor) {
    if (!isPlainObject(frame) || frame.type !== 'snapshot') {
        return { mode: 'full', snapshot: isPlainObject(frame) ? frame : {} };
    }
    const cursor = frame.cursor;
    const records = frame.records;
    const hasActiveAttempt = isPlainObject(frame.assistantStream) && frame.assistantStream.activeAttempt !== undefined;
    if (!isValidKnownCursor(knownCursor) ||
        !isValidKnownCursor(cursor) ||
        !Array.isArray(records) ||
        hasActiveAttempt) {
        return { mode: 'full', snapshot: frame };
    }
    if (cursor === knownCursor) {
        return {
            mode: 'unchanged',
            cursor,
            ...(frame.header !== undefined ? { header: frame.header } : {}),
            hasMore: Boolean(frame.hasMore),
            ...(frame.projections !== undefined ? { projections: frame.projections } : {}),
            ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
        };
    }
    if (cursor > knownCursor) {
        let expectedSeq = knownCursor + 1;
        const deltaRecords = [];
        let contiguous = true;
        for (const rec of records) {
            const seq = unwrapSnapshotRecordSeq(rec);
            if (seq === undefined) {
                contiguous = false;
                break;
            }
            if (seq <= knownCursor)
                continue;
            if (seq === expectedSeq && seq <= cursor) {
                deltaRecords.push(rec);
                expectedSeq += 1;
            }
            else {
                contiguous = false;
                break;
            }
        }
        if (contiguous && expectedSeq === cursor + 1) {
            return {
                mode: 'delta',
                baseCursor: knownCursor,
                cursor,
                ...(frame.header !== undefined ? { header: frame.header } : {}),
                records: deltaRecords,
                hasMore: Boolean(frame.hasMore),
                ...(frame.projections !== undefined ? { projections: frame.projections } : {}),
                ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
            };
        }
    }
    return { mode: 'full', snapshot: frame };
}
function relayPluginError(res, status, code) {
    res.setHeader('x-zen-remote-error', code);
    responseJson(res, status, { ok: false, error: { code } });
}
function headerValue(req, name) {
    const raw = req.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' ? value : undefined;
}
const PLUGIN_STREAM_CHUNK_BYTES = 65_536;
async function streamPluginResponse(upstream, res, isClientGone, endDrainTimeoutMs) {
    await new Promise((resolve, reject) => {
        let writing = false;
        let upstreamEnded = false;
        let settled = false;
        let cleanupWait;
        const finish = (err) => {
            if (settled)
                return;
            settled = true;
            cleanupWait?.();
            res.off('close', onResClose);
            upstream.off('data', onData);
            upstream.off('end', onEnd);
            upstream.off('error', onError);
            if (err !== undefined)
                reject(err);
            else
                resolve();
        };
        const onResClose = () => {
            upstream.destroy();
            finish();
        };
        const writeSliceLoop = (buf, offset) => {
            while (offset < buf.length) {
                if (settled || isClientGone() || res.destroyed || res.writableEnded) {
                    upstream.destroy();
                    finish();
                    return;
                }
                const end = Math.min(offset + PLUGIN_STREAM_CHUNK_BYTES, buf.length);
                const slice = offset === 0 && end === buf.length ? buf : buf.subarray(offset, end);
                offset = end;
                if (!res.write(slice)) {
                    upstream.pause();
                    const onDrain = () => {
                        cleanupWait?.();
                        cleanupWait = undefined;
                        writeSliceLoop(buf, offset);
                    };
                    cleanupWait = () => res.off('drain', onDrain);
                    res.once('drain', onDrain);
                    return;
                }
            }
            writing = false;
            if (upstreamEnded) {
                finish();
            }
            else if (!settled) {
                upstream.resume();
            }
        };
        const onData = (chunk) => {
            if (settled || isClientGone() || res.destroyed || res.writableEnded) {
                upstream.destroy();
                finish();
                return;
            }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buf.length > PLUGIN_STREAM_CHUNK_BYTES) {
                writing = true;
                upstream.pause();
            }
            writeSliceLoop(buf, 0);
        };
        const onEnd = () => {
            upstreamEnded = true;
            if (!writing)
                finish();
        };
        const onError = (err) => {
            finish(err);
        };
        res.once('close', onResClose);
        upstream.on('data', onData);
        upstream.on('end', onEnd);
        upstream.on('error', onError);
    });
    await new Promise((resolve) => {
        if (res.writableEnded || res.destroyed) {
            resolve();
            return;
        }
        const hardCapMs = endDrainTimeoutMs >= 1000 ? Math.max(endDrainTimeoutMs * 12, 120_000) : endDrainTimeoutMs * 12;
        const deadlineAt = Date.now() + hardCapMs;
        const socket = res.socket;
        let watchdog;
        const destroyRes = () => {
            try {
                res.destroy();
            }
            catch {
            }
        };
        const armWatchdog = () => {
            if (watchdog !== undefined)
                clearTimeout(watchdog);
            const remaining = deadlineAt - Date.now();
            if (remaining <= 0) {
                destroyRes();
                return;
            }
            watchdog = setTimeout(destroyRes, Math.min(endDrainTimeoutMs, remaining));
            if (typeof watchdog.unref === 'function')
                watchdog.unref();
        };
        const onDrain = () => {
            if (!res.destroyed)
                armWatchdog();
        };
        const settled = () => {
            if (watchdog !== undefined)
                clearTimeout(watchdog);
            res.off('drain', onDrain);
            if (socket && socket !== res)
                socket.off('drain', onDrain);
            res.off('finish', settled);
            res.off('close', settled);
            resolve();
        };
        res.on('drain', onDrain);
        if (socket && socket !== res)
            socket.on('drain', onDrain);
        res.once('finish', settled);
        res.once('close', settled);
        armWatchdog();
        res.end();
    });
}
function pumpUploadBody(req, res, cap, hangUp) {
    let received = 0;
    let tooLarge = false;
    let ended = false;
    const onClientGone = () => {
        if (!res.writableEnded)
            hangUp.abort();
    };
    res.on('close', onClientGone);
    const body = new ReadableStream({
        start: (controller) => {
            req.pause();
            req.on('data', (chunk) => {
                if (tooLarge)
                    return;
                received += chunk.byteLength;
                if (received > cap) {
                    tooLarge = true;
                    req.pause();
                    hangUp.abort();
                    try {
                        controller.error(new Error('payload-too-large'));
                    }
                    catch {
                    }
                    return;
                }
                try {
                    controller.enqueue(new Uint8Array(chunk));
                }
                catch {
                    req.destroy();
                    return;
                }
                if (controller.desiredSize !== null && controller.desiredSize <= 0)
                    req.pause();
            });
            req.on('end', () => {
                ended = true;
                if (tooLarge)
                    return;
                try {
                    controller.close();
                }
                catch {
                }
            });
            req.on('error', () => {
                if (tooLarge)
                    return;
                try {
                    controller.error(new Error('upload stream failed'));
                }
                catch {
                }
            });
            req.on('close', () => {
                if (tooLarge || ended)
                    return;
                if (!req.complete) {
                    try {
                        controller.error(new Error('upload stream closed prematurely'));
                    }
                    catch {
                    }
                    return;
                }
                try {
                    controller.close();
                }
                catch {
                }
            });
        },
        pull: () => {
            req.resume();
        },
        cancel: () => {
            req.pause();
        },
    }, new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }));
    return {
        body,
        received: () => received,
        tooLarge: () => tooLarge,
        detach: () => {
            res.off('close', onClientGone);
        },
    };
}
function isEventId(value) {
    return typeof value === 'string' && value !== '';
}
function parseForwardableSessionEmit(frame) {
    if (Reflect.ownKeys(frame).length !== 3 ||
        !['type', 'event', 'args'].every((key) => Object.hasOwn(frame, key)) ||
        !Array.isArray(frame.args)) {
        return null;
    }
    const event = frame.event;
    const args = frame.args;
    if (event === 'goal/activation-changed') {
        if (args.length !== 1 || !isPlainObject(args[0]))
            return null;
        const payload = args[0];
        const sessionId = payload.sessionId;
        if (!isEventId(sessionId))
            return null;
        const keys = Reflect.ownKeys(payload);
        const hasGoal = Object.hasOwn(payload, 'goal');
        if (keys.length !== (hasGoal ? 2 : 1))
            return null;
        if (hasGoal && !isPlainObject(payload.goal))
            return null;
        const goal = hasGoal ? { ...payload.goal } : undefined;
        return {
            sessionId,
            buildFrame: () => ({
                type: 'emit',
                event,
                args: [hasGoal ? { sessionId, goal } : { sessionId }],
            }),
        };
    }
    if (args.length !== 2 || !isEventId(args[0]))
        return null;
    const sessionId = args[0];
    const value = args[1];
    const valid = event === 'api-session/status'
        ? typeof value === 'boolean'
        : event === 'api-session/activity'
            ? typeof value === 'number' && Number.isFinite(value)
            : event === 'api-session/error'
                ? typeof value === 'string'
                : event === 'agent-preset/selected'
                    ? isEventId(value)
                    : false;
    if (!valid || typeof event !== 'string')
        return null;
    return {
        sessionId,
        buildFrame: () => ({ type: 'emit', event, args: [sessionId, value] }),
    };
}
function isForwardableWaterfall(frame) {
    return (Reflect.ownKeys(frame).length === 5 &&
        ['type', 'event', 'eventId', 'agentId', 'request'].every((key) => Object.hasOwn(frame, key)) &&
        isEventId(frame.event) &&
        isEventId(frame.eventId) &&
        isEventId(frame.agentId) &&
        isPlainObject(frame.request) &&
        !Object.hasOwn(frame.request, 'agent') &&
        !Object.hasOwn(frame.request, 'signal'));
}
function isForwardableCancel(frame) {
    return (Reflect.ownKeys(frame).length === 2 &&
        Object.hasOwn(frame, 'type') &&
        Object.hasOwn(frame, 'eventId') &&
        isEventId(frame.eventId));
}
function secretsMatch(provided, secret) {
    if (secret === '' || provided === undefined)
        return false;
    const left = Buffer.from(provided, 'utf8');
    const right = Buffer.from(secret, 'utf8');
    if (left.length !== right.length)
        return false;
    return timingSafeEqual(left, right);
}
const PAYLOAD_TOO_LARGE = Object.freeze({ ok: false, error: { code: 'payload-too-large', details: {} } });
async function readBodyOrRespond(req, res, cap = MAX_BODY_BYTES) {
    const read = await readJsonObject(req, cap);
    if (read.kind === 'too-large') {
        responseJson(res, 413, PAYLOAD_TOO_LARGE);
        return undefined;
    }
    if (read.kind === 'invalid') {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
        return undefined;
    }
    return read.body;
}
async function readJsonObject(req, cap = MAX_BODY_BYTES) {
    return new Promise((resolve) => {
        const chunks = [];
        let tooLarge = Number(req.headers['content-length']) > cap;
        let size = 0;
        let done = false;
        const finish = (value) => {
            if (!done) {
                done = true;
                resolve(value);
            }
        };
        req.on('data', (chunk) => {
            if (done || tooLarge)
                return;
            size += chunk.length;
            if (size > cap) {
                tooLarge = true;
                chunks.length = 0;
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (done)
                return;
            if (tooLarge) {
                finish({ kind: 'too-large' });
                return;
            }
            if (size === 0) {
                finish({ kind: 'ok', body: {} });
                return;
            }
            let parsed;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            }
            catch {
                finish({ kind: 'invalid' });
                return;
            }
            finish(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
                ? { kind: 'ok', body: parsed }
                : { kind: 'invalid' });
        });
        req.on('error', () => finish({ kind: 'invalid' }));
    });
}
const DRAIN_SLACK_BYTES = 8 * 1024 * 1024;
const DRAIN_DEADLINE_MS = 10_000;
function drainUpload(req, fromBytes, deadlineMs, slackBytes = DRAIN_SLACK_BYTES) {
    return new Promise((resolve) => {
        let size = fromBytes;
        let settled = false;
        const timer = setTimeout(() => {
            req.destroy();
            finish();
        }, deadlineMs);
        if (typeof timer.unref === 'function')
            timer.unref();
        const onData = (chunk) => {
            size += chunk.byteLength;
            if (size - fromBytes > slackBytes) {
                req.destroy();
                finish();
            }
        };
        const finish = () => {
            if (settled)
                return;
            settled = true;
            req.off('data', onData);
            req.off('end', finish);
            req.off('error', finish);
            req.off('close', finish);
            clearTimeout(timer);
            resolve();
        };
        req.on('data', onData);
        req.once('end', finish);
        req.once('error', finish);
        req.once('close', finish);
        req.resume();
    });
}
function errorEnvelopeOf(error) {
    const { code, message, details } = errorOf(error);
    const inner = message === undefined ? { code } : { code, message };
    if (details !== undefined)
        inner.details = details;
    return { ok: false, error: inner };
}
function errorOf(error) {
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string'
        ? error.code
        : '';
    if (!DSH_ERROR_CODE.test(code))
        return { code: 'internal' };
    if (code.endsWith('/internal'))
        return { code };
    const text = error instanceof Error ? error.message : String(error);
    const raw = error.details;
    const details = {};
    if (isPlainObject(raw)) {
        for (const [key, value] of Object.entries(raw).slice(0, 16)) {
            if (typeof value === 'string')
                details[key] = value.slice(0, MAX_MESSAGE_CHARS);
            else if (typeof value === 'number' || typeof value === 'boolean' || value === null)
                details[key] = value;
        }
    }
    const out = { code, message: text.slice(0, MAX_MESSAGE_CHARS) };
    if (Object.keys(details).length > 0)
        out.details = details;
    return out;
}
class RelayUplinkQueue {
    maxBytes;
    onFail;
    items = [];
    bufferedBytes = 0;
    ended = false;
    closed = false;
    failure;
    waiter;
    constructor(maxBytes, onFail) {
        this.maxBytes = maxBytes;
        this.onFail = onFail;
    }
    push(value, frameBytes) {
        if (this.closed || this.failure !== undefined)
            return 'ok';
        if (this.ended) {
            this.failure = new Error('uplink frame arrived after end');
            this.wake();
            this.onFail();
            return 'after-end';
        }
        if (this.bufferedBytes + frameBytes > this.maxBytes) {
            this.failure = new Error('uplink buffer overflow');
            this.wake();
            this.onFail();
            return 'overflow';
        }
        this.items.push({ value, bytes: frameBytes });
        this.bufferedBytes += frameBytes;
        this.wake();
        return 'ok';
    }
    end() {
        if (this.ended)
            return;
        this.ended = true;
        this.wake();
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.items.length = 0;
        this.bufferedBytes = 0;
        this.wake();
    }
    wake() {
        const wake = this.waiter;
        this.waiter = undefined;
        wake?.();
    }
    [Symbol.asyncIterator]() {
        return {
            next: () => this.next(),
            return: () => {
                this.close();
                return Promise.resolve({ value: undefined, done: true });
            },
        };
    }
    async next() {
        while (true) {
            if (this.closed)
                return { value: undefined, done: true };
            const entry = this.items.shift();
            if (entry !== undefined) {
                this.bufferedBytes -= entry.bytes;
                return { value: entry.value, done: false };
            }
            if (this.failure !== undefined)
                throw this.failure;
            if (this.ended)
                return { value: undefined, done: true };
            await new Promise((resolve) => {
                this.waiter = resolve;
            });
        }
    }
}
/**
 * One live `$zr/events` subscription's forwarding bookkeeping (T32). The
 * answer route (`relay/v1/event-result`) proves an `eventId` was forwarded
 * through HERE before it composes the gateway payload, so the registry is
 * the whole ownership story: event → the agent (session) it belongs to,
 * judged accessible AT ANSWER TIME, and the subscription's own `clientId`
 * — the server is ONE client of the host's `$events` stream, and DSH
 * matches every result against THAT id (`parseRemoteEventResult`), never
 * the sub-client's local one.
 *
 * T32-fix: the events handed to the sub-client are rewritten to
 * `<token>.<eventId>` so an answer names the subscription it belongs to —
 * answers are matched against THAT sub only, on THAT sub's device, never
 * across devices. The registry survives the event's own `cancel` frame
 * NO LONGER: cancel closes the entry (the client already closed its
 * prompt; a later answer refuses `unknown-event`, which the client turns
 * into the same silent ok DSH gives a stale result).
 */
function supportsAttestedHistory(service) {
    return service !== undefined && 'readRelayHistoryPage' in service && typeof service.readRelayHistoryPage === 'function'
        && 'isCurrentRelayHistoryVersion' in service && typeof service.isCurrentRelayHistoryVersion === 'function';
}
/**
 * Build the relay route handler mounted under {@link RELAY_PREFIX}. Exported
 * as a factory so the route tests can drive it against a plain node:http
 * server with a fake gateway and a real share store — no harness required.
 *
 * Every request passes the same gate first: gateway secret, then the two
 * marking headers. Failures answer a uniform 401 that does not say WHICH
 * check failed — the difference would only help someone probing the wall.
 * After the gate, `x-zen-remote-device` is the caller's device id (the
 * per-device stream budget hangs off it).
 *
 * @param options - secret, share store, gateway service and server facts.
 * @returns the handler owning the full response lifecycle of one request,
 *   with `viewerCount` alongside for the "who is looking" surface.
 */
export function createRelayHandler(options) {
    const { secret, store, gateway, serverInfo } = options;
    function stashService() {
        const service = options.getDraftStashService?.();
        return typeof service?.draftStashAuthorized === 'function' ? service : undefined;
    }
    const sessionHostDirectory = options.sessionHostDirectory === undefined
        ? undefined
        : createSessionHostDirectoryTarget({
            reflect: options.sessionHostDirectory.reflect,
            describeDraftPermissions: options.sessionHostDirectory.describeDraftPermissions,
            hasWorkspace: options.sessionHostDirectory.hasWorkspace,
            gateway,
            ...(options.getPeer === undefined ? {} : { getPeer: options.getPeer }),
        });
    let controllerMissingSince;
    let lastHandshakeReason;
    // PeerMux can authenticate before Cordis registers sessionController. A successful
    // handshake without the flag would revoke every verified route on the next scan.
    // Keep one deadline per Host, so new requests never extend it for other peers.
    const canCompletePeerHandshake = (verified) => {
        let reason = verified ? 'history-service-ready' : 'history-unsupported';
        if (!verified && options.isSessionControllerMissing?.() === true) {
            const now = options.clock?.now() ?? performance.now();
            controllerMissingSince ??= now;
            if (now - controllerMissingSince < PEER_CONTROLLER_GRACE_MS)
                reason = 'history-service-pending';
        }
        else {
            controllerMissingSince = undefined;
        }
        if (reason !== lastHandshakeReason) {
            lastHandshakeReason = reason;
            try {
                options.diagnostic?.('relay.history_handshake', 'info', { reason });
            }
            catch { }
        }
        return reason !== 'history-service-pending';
    };
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const endDrainTimeoutMs = options.endDrainTimeoutMs ?? DEFAULT_END_DRAIN_TIMEOUT_MS;
    const uploadCapBytes = options.uploadCapBytes ?? DEFAULT_UPLOAD_CAP_BYTES;
    const drainDeadlineMs = options.drainDeadlineMs ?? DRAIN_DEADLINE_MS;
    const drainSlackBytes = options.drainSlackBytes ?? DRAIN_SLACK_BYTES;
    const parentOf = options.parentOf ?? (() => undefined);
    const deferredRewinds = options.deferredRewinds ?? createDeferredRewindTracker();
    const compressFrame = options.compressFrame ?? ((input) => gzipAsync(input, { level: 1 }));
    const isAccessible = (sessionId) => store.isAccessible(sessionId, parentOf);
    const asyncCompact = createAsyncCompact((agentId, signal) => gateway.invoke(withPeer({
        namespace: 'commands', method: 'execute', args: { agentId, line: '/compact', submittedAttachments: [] }, signal,
    }, options.getPeer)));
    /** Heartbeats share a cached Host identity. The handshake reads it fresh. */
    const readServerIdentity = () => ({
        serverName: serverInfo.serverName(),
        serverIcon: parseHostIcon(serverInfo.serverIcon?.()) ?? DEFAULT_SERVER_ICON,
    });
    let cachedServerIdentity;
    let cachedServerIdentityAt = 0;
    const currentServerIdentity = () => {
        const now = Date.now();
        if (cachedServerIdentity === undefined || now - cachedServerIdentityAt >= 1_000) {
            cachedServerIdentity = readServerIdentity();
            cachedServerIdentityAt = now;
        }
        return cachedServerIdentity;
    };
    const viewers = new Map();
    // Plugin-only bridges may serve requests without a relay handshake identity.
    const admission = new StreamAdmission(serverInfo?.serverId ?? '', options.maxStreamsPerDevice, options.onStreamRefused);
    const invokesByDevice = new Map();
    const uploadsByDevice = new Map();
    const pluginsByDevice = new Map();
    const snapshotsByDevice = new Map();
    let activeSnapshotsTotal = 0;
    const deviceNames = new Map();
    const liveEventSubscriptions = new Set();
    const liveUplinkStreams = new Map();
    const recentJobs = new Map();
    const tableUnsubscribers = new Set();
    /**
     * The share store preserves its epoch across restarts of the same table
     * and rotates it atomically with every committed revocation, with or without
     * any open stream. It rides each `history-ready` frame; the sub-client
     * includes it in its suspend/resume match so an unshare (or unshare +
     * re-share) that happened while its `$zr/events` leg was detached — when
     * the `history-unshared` frame had no subscriber to reach — can never let
     * a suspended route resume onto stale authorization. A Host that omits the
     * field is legacy: the client treats that as a hard terminal for
     * continuity (never suspend/resume).
     */
    const currentShareEpoch = () => store.historyEpoch?.() ?? randomBytes(16).toString('hex');
    let shareEpoch = currentShareEpoch();
    const coldTitles = new ColdListTitles();
    let titleLifetime = new AbortController();
    const pendingHistoryPages = new Map();
    // This listener is installed at handler creation,
    // before any per-stream subscriber, and share-store `emit` is synchronous
    // over a Set snapshot — so on any `unshared` the epoch has already turned
    // by the time the per-stream `history-unshared` writers read it. All legs
    // live on one unshare therefore publish the SAME epoch the next
    // `history-ready` carries.
    tableUnsubscribers.add(store.subscribe((event) => {
        if (event.type === 'unshared') {
            // The revoked session may be the ancestor authorizing a child's jobs.
            for (const id of recentJobs.keys())
                if (!isAccessible(id))
                    recentJobs.delete(id);
            const next = currentShareEpoch();
            shareEpoch = next === shareEpoch ? randomBytes(16).toString('hex') : next;
            titleLifetime.abort();
            titleLifetime = new AbortController();
            asyncCompact.cancelUnshared(isAccessible);
        }
    }));
    const openStreamKills = new Set();
    let serverClosedReason = null;
    const rememberJobs = (sessionId, frame) => {
        if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs))
            return;
        const jobs = new Map();
        for (const job of frame.jobs) {
            if (jobs.size >= JOB_CACHE_LIMIT)
                break;
            if (isPlainObject(job) && typeof job.id === 'string' && job.id !== '') {
                jobs.set(job.id, typeof job.owner === 'string' ? job.owner : undefined);
            }
        }
        recentJobs.set(sessionId, jobs);
    };
    const ownsJob = async (sessionId, jobId, signal) => {
        const cached = recentJobs.get(sessionId);
        if (cached !== undefined && cached.has(jobId))
            return cached.get(jobId) === sessionId;
        const epoch = shareEpoch;
        try {
            const iterable = await gateway.stream(withPeer({
                namespace: 'job',
                method: 'list',
                args: { request: { sessionId } },
                signal,
            }, options.getPeer));
            for await (const frame of iterable) {
                if (signal.aborted || epoch !== shareEpoch || !isAccessible(sessionId))
                    return false;
                rememberJobs(sessionId, frame);
                const jobs = recentJobs.get(sessionId);
                return jobs !== undefined && jobs.has(jobId) && jobs.get(jobId) === sessionId;
            }
            return false;
        }
        catch {
            return false;
        }
    };
    const hasWorkspace = async (matches, signal) => {
        try {
            const iterable = await gateway.stream(withPeer({ namespace: 'workspace', method: 'follow', args: {}, signal }, options.getPeer));
            for await (const frame of iterable) {
                if (!isPlainObject(frame) || frame.type !== 'baseline')
                    return false;
                const value = isPlainObject(frame.value) ? frame.value : undefined;
                const items = value !== undefined && Array.isArray(value.items) ? value.items : [];
                return items.some((item) => isPlainObject(item) && matches(item));
            }
            return false;
        }
        catch {
            return false;
        }
    };
    const workspaceExists = (workspaceId, signal) => hasWorkspace(item => item.workspaceId === workspaceId, signal);
    const handleSessionHostDirectoryInvoke = async (req, res, input) => {
        if (Object.keys(input.body).some(key => key !== 'namespace' && key !== 'method' && key !== 'args')) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
            return;
        }
        if (input.method !== 'describe' && input.method !== 'read') {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
            return;
        }
        if (input.device === '') {
            responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
            return;
        }
        const peerIdentity = authenticatedRelaySession(req);
        if (input.device.startsWith('peer:') && peerIdentity === undefined) {
            responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
            return;
        }
        let describeArgs;
        let readArgs;
        if (input.method === 'describe') {
            describeArgs = parseSessionHostDirectoryDescribeArgs(input.args);
            if (describeArgs === undefined) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
        }
        else {
            readArgs = parseSessionHostDirectoryReadArgs(input.args);
            if (readArgs === undefined) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
        }
        const call = {
            device: input.device,
            signal: input.hangUp.signal,
            isAccessible,
            assertCurrent: () => {
                if (serverClosedReason !== null)
                    throw new SessionHostDirectoryTargetError('directory-failed');
                if (input.device.startsWith('peer:') && authenticatedRelaySession(req) !== peerIdentity) {
                    throw new SessionHostDirectoryTargetError('directory-revoked');
                }
            },
        };
        const startedShareEpoch = shareEpoch;
        try {
            let value;
            if (describeArgs !== undefined) {
                value = sessionHostDirectory === undefined
                    ? {
                        version: SESSION_HOST_DIRECTORY_VERSION,
                        capabilities: {
                            workspaces: false,
                            agentPresets: false,
                            models: false,
                            permissions: false,
                            connectBlank: false,
                        },
                    }
                    : await sessionHostDirectory.describe(call);
            }
            else {
                if (readArgs === undefined)
                    throw new SessionHostDirectoryTargetError('bad-request');
                if (sessionHostDirectory === undefined) {
                    if (!input.hangUp.signal.aborted && !res.destroyed && !res.writableEnded) {
                        responseJson(res, 501, { ok: false, error: { code: SESSION_HOST_DIRECTORY_ERROR_CODES.unsupported } });
                    }
                    return;
                }
                value = await sessionHostDirectory.read(call, readArgs);
                // The target already filtered once, but an unshare may land in the
                // microtask boundary between its return and this continuation. The
                // epoch rotates synchronously on every unshare, so any change since
                // request start forces one final projection over the latest table.
                if (readArgs.operation === 'workspaces' && shareEpoch !== startedShareEpoch) {
                    const current = isPlainObject(value) ? value.value : undefined;
                    const filtered = refilterSessionHostDirectoryWorkspaces(current, isAccessible);
                    if (filtered === undefined)
                        throw new SessionHostDirectoryTargetError('directory-failed');
                    value = { version: SESSION_HOST_DIRECTORY_VERSION, value: filtered };
                }
            }
            if (input.hangUp.signal.aborted || res.destroyed || res.writableEnded)
                return;
            call.assertCurrent();
            responseJson(res, 200, { ok: true, value });
        }
        catch (error) {
            if (input.hangUp.signal.aborted || res.destroyed || res.writableEnded)
                return;
            if (error instanceof SessionHostDirectoryTargetError) {
                responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
                return;
            }
            responseJson(res, 502, {
                ok: false,
                error: { code: SESSION_HOST_DIRECTORY_ERROR_CODES.failed, message: 'The local directory read failed' },
            });
        }
    };
    const openEventsStream = async (signal) => {
        const open = gateway.wireStream?.open;
        if (typeof open !== 'function') {
            throw Object.assign(new Error('forwarded Remote event source is unavailable'), {
                code: 'gateway/service-unavailable',
            });
        }
        const opened = (await open.call(gateway.wireStream, '$events', { args: {} }, undefined, options.getPeer?.(), signal));
        if (opened === null ||
            typeof opened !== 'object' ||
            typeof opened[Symbol.asyncIterator] !== 'function') {
            throw Object.assign(new Error('forwarded Remote event stream did not open'), {
                code: 'gateway/service-unavailable',
            });
        }
        return opened;
    };
    const rememberEvent = (sub, eventId, agentId) => {
        if (sub.events.size >= EVENT_REGISTRY_LIMIT) {
            const oldest = sub.events.keys().next().value;
            if (oldest !== undefined)
                sub.events.delete(oldest);
        }
        sub.events.set(eventId, agentId);
    };
    /**
     * The `$zr/events` frame discipline (T32, reworked in T32-fix2), one
     * function for the pump:
     *
     * - READY is recorded (the subscription's clientId, for the answer route)
     *   and forwarded SCRUBBED — the client learns "ready", never the host
     *   facts (`clientId`, `home`) that would let it speak to the gateway
     *   around this relay.
     * - WATERFALL frames whose `agentId` is not reachable right now are
     *   dropped — NOT answered on the sub-client's behalf (see DROPPED
     *   DELIVERIES below). Forwarded ones are registered and rewritten to
     *   `<token>.<eventId>`: the answer route resolves the subscription (and
     *   its device) from the token, so ids never cross subscriptions.
     *   Rewriting to virtual ids for the UI stays the CLIENT's job — it
     *   prefixes the whole thing with `zr~<serverId>~`.
     * - CANCEL frames are forwarded only for events this subscription
     *   forwarded (an unshared session's activity timeline must not leak
     *   through cancels), and the entry goes with the forward.
     * - EMIT frames are dropped, with ONE exception (T75): a
     *   `api-session/status` emit whose `args[0]` names an accessible session
     *   crosses as a fresh `{type, event, args:[id, running]}` — it is the
     *   only share-SCOPED emit the host produces (one session's running flip,
     *   judged per frame by `isAccessible` like a waterfall's `agentId`).
     *   Every other emit is server-wide state (`api-session/added` summaries
     *   and titles, account expirations, cordis chatter) that is not
     *   share-scoped: forwarding it would leak unshared sessions and feed the
     *   sub-client ids it would treat as local. Everything else a sub-client
     *   needs about a session's state travels the workspace/control streams,
     *   which ARE share-filtered.
     * - Anything not shaped exactly like a forwardable waterfall, cancel, or
     *   status emit (T32-fix2, mirroring the client face's
     *   `parseRemoteEventFrame` exact-keys validation) is dropped too: a frame
     *   that slipped through would fail the sub-client's whole `$events`
     *   generation and leave it failing and reconnecting in a loop.
     *
     * DROPPED DELIVERIES STAY PENDING (T32-fix2): a dropped waterfall used to
     * be abstained `next` on behalf. That is gone on purpose. DSH's `next`
     * only retracts the answering client's OWN delivery, and the event
     * settles `next` — falling through to the host's fallback, where
     * `approval/request` resolves `unavailable` (which dsh-user-approval
     * treats as a rejection) and `user-questions/request` throws NO_PROVIDER
     * — only when NO delivery remains (RT dsh-api-gateway
     * `receiveRemoteEventResult`). With the desktop window closed and the
     * phone asleep, the relay IS the only delivery: one abstention would fail
     * every pending approval of the dropped session at once and break the
     * push → wake → approve flow. The price: a waterfall dropped here keeps
     * the relay's delivery pending, so an event the server UI answered `next`
     * waits until the next `$events` client connects — the gateway
     * re-delivers still-pending events to a fresh subscription
     * (`openRemoteEvents`). A wait, never a rejection.
     *
     * KNOWN LIMITATION: an event that arrives while its session is still
     * unshared is dropped; sharing the session later does NOT resurrect it
     * for the sub-client — it only sees such events from the next reconnect
     * onward, when the gateway re-delivers still-pending events to the fresh
     * subscription.
     */
    // Bind a peer leg to its exact live mux session. Neither the device header
    // nor a new session for the same node can stand in for that session.
    const currentHistoryLeg = (req, device, leg) => {
        if (device === '' || typeof leg !== 'string')
            return undefined;
        const identity = authenticatedRelaySession(req);
        if (device.startsWith('peer:') && identity === undefined)
            return undefined;
        for (const sub of liveEventSubscriptions) {
            if (sub.device !== device || sub.muxIdentity !== identity || sub.historyLeg !== leg || sub.historyActive?.() !== true)
                continue;
            if (sub.historyService === options.getHistoryWindowService?.())
                return sub;
            sub.closeHistoryLeg?.();
        }
        return undefined;
    };
    const filterEventsFrame = (sub, frame) => {
        if (!isPlainObject(frame))
            return null;
        if (frame.type === 'ready') {
            if (typeof frame.clientId === 'string' && frame.clientId !== '')
                sub.clientId = frame.clientId;
            return { type: 'ready' };
        }
        if (frame.type === 'waterfall') {
            if (!isForwardableWaterfall(frame))
                return null;
            if (!isAccessible(frame.agentId)) {
                if (isManagedConversation(frame.agentId)) {
                    sub.pendingShares.set(frame.eventId, frame);
                    if (sub.pendingShares.size > EVENT_REGISTRY_LIMIT) {
                        const oldest = sub.pendingShares.keys().next().value;
                        if (oldest !== undefined)
                            sub.pendingShares.delete(oldest);
                    }
                }
                return null;
            }
            rememberEvent(sub, frame.eventId, frame.agentId);
            return { ...frame, eventId: `${sub.token}.${frame.eventId}` };
        }
        if (frame.type === 'cancel') {
            if (!isForwardableCancel(frame))
                return null;
            sub.pendingShares.delete(frame.eventId);
            if (!sub.events.delete(frame.eventId))
                return null;
            return { ...frame, eventId: `${sub.token}.${frame.eventId}` };
        }
        if (frame.type === 'emit') {
            const parsed = parseForwardableSessionEmit(frame);
            if (parsed === null || !isAccessible(parsed.sessionId))
                return null;
            return parsed.buildFrame();
        }
        return null;
    };
    const handle = async function handleRelay(req, res) {
        if (!secretsMatch(headerValue(req, 'x-zen-remote-secret'), secret) ||
            headerValue(req, 'x-zen-remote-via') !== 'gateway' ||
            headerValue(req, 'x-zen-remote-role') !== 'desktop-client') {
            responseJson(res, 401, { ok: false, error: { code: 'relay-unauthorized' } });
            return;
        }
        const deviceNameHeader = deviceNameHeaderOf(req);
        const gateDeviceId = headerValue(req, 'x-zen-remote-device');
        if (gateDeviceId !== undefined && gateDeviceId !== '' && deviceNameHeader !== undefined) {
            deviceNames.set(gateDeviceId, deviceNameHeader);
        }
        let pathname = '';
        try {
            pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
        }
        catch {
            responseJson(res, 404, { ok: false, error: { code: 'not-found' } });
            return;
        }
        if (req.method === 'GET' && pathname === `${RELAY_PREFIX}/ping`) {
            responseJson(res, 200, { ok: true });
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/handshake`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            let fingerprints = {};
            try {
                fingerprints = (await serverInfo.fingerprints?.()) ?? {};
            }
            catch {
                fingerprints = {};
            }
            const deviceHeader = headerValue(req, 'x-zen-remote-device') ?? '';
            const authenticatedPeer = authenticatedRelaySession(req) !== undefined;
            const ordinaryDevice = deviceHeader !== '' && !deviceHeader.startsWith('peer:') && !authenticatedPeer;
            const verifiedHistory = (ordinaryDevice || authenticatedPeer)
                && options.getHistoryWindowService?.() !== undefined;
            if (authenticatedPeer && !canCompletePeerHandshake(verifiedHistory)) {
                // Older clients already map a 503 without an RPC error code to retryable offline.
                responseJson(res, 503, { ok: false, reason: 'history-service-pending' });
                return;
            }
            let plugins = {};
            try {
                plugins = serverInfo.plugins?.(deviceHeader) ?? {};
            }
            catch {
                plugins = {};
            }
            responseJson(res, 200, {
                ok: true,
                relayProtocol: RELAY_PROTOCOL,
                serverId: serverInfo.serverId,
                relayExtensions: options.relayExtensions?.offers(),
                ...readServerIdentity(),
                dshVersion: serverInfo.dshVersion,
                ...(options.createWithFirstMessage === undefined ? {} : { supportsCreateDraft: true, supportsCreateDraftImages: true, supportsDraftSessionReferences: true }),
                ...(options.describeDraftPermissions === undefined ? {} : { supportsDraftPermissions: true }),
                ...(options.describeDraftModelControls === undefined ? {} : { supportsDraftModelControls: true }),
                ...(options.supportsWorkspaceAdd?.() === true ? { supportsWorkspaceAdd: true } : {}),
                ...(options.supportsJobListMany?.() === true ? { supportsJobListMany: true } : {}),
                ...(options.supportsSharedDrafts?.() === true ? { sharedDraftsVersion: 1 } : {}),
                ...(stashService() ? { draftStashVersion: 1 } : {}),
                ...(verifiedHistory ? { supportsVerifiedHistoryWindow: true } : {}),
                // Ordinary paired devices keep their existing capability gate. An
                // authenticated peer needs verified history because its staged
                // prompts are fenced to a live history leg at submission time.
                ...((ordinaryDevice || (authenticatedPeer && verifiedHistory))
                    && options.supportsExpectedPromptTurn?.() === true
                    ? { supportsExpectedPromptTurn: true } : {}),
                ...(ordinaryDevice && verifiedHistory && options.supportsQueueActions?.() === true ? { queueActionsVersion: 2 } : {}),
                // Async compact is gated on ANY authenticated device, peers included:
                // the admission below keeps the share check, so `peer:<nodeId>` gets
                // the same capability a paired desktop does (see supportsAsyncCompact).
                ...(deviceHeader !== '' && options.supportsAsyncCompact?.() === true ? { supportsAsyncCompact: true } : {}),
                // T42: the server's own interface fingerprints (empty when the wiring
                // had nothing to compute — the client judges group by group).
                fingerprints,
                plugins,
                // Advertise supported relay capabilities so upgraded clients can target
                // `models/catalog` directly while older relays stay on `session/modelCatalog`.
                capabilities: ['models/catalog'],
                ...(deviceNameHeaderOf(req) !== undefined ? { deviceName: deviceNameHeaderOf(req) } : {}),
            });
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/unshare`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            const sessionId = body.sessionId;
            if (typeof sessionId !== 'string' || sessionId === '') {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            if (!store.isShared(sessionId)) {
                responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                return;
            }
            if (!store.unshare(sessionId, 'client') && store.isShared(sessionId)) {
                responseJson(res, 503, { ok: false, error: { code: 'share-write-failed' } });
                return;
            }
            responseJson(res, 200, { ok: true });
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/event-result`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            const parsed = parseEventResultBody(body);
            if (parsed === undefined) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const separator = parsed.eventId.indexOf('.');
            const token = separator === -1 ? '' : parsed.eventId.slice(0, separator);
            const originalEventId = separator === -1 ? '' : parsed.eventId.slice(separator + 1);
            let owner;
            if (token !== '' && originalEventId !== '') {
                const device = headerValue(req, 'x-zen-remote-device') ?? '';
                for (const sub of liveEventSubscriptions) {
                    if (sub.token !== token)
                        continue;
                    if (sub.device !== device)
                        break;
                    const agentId = sub.events.get(originalEventId);
                    if (agentId !== undefined && sub.clientId !== undefined) {
                        owner = { clientId: sub.clientId, agentId };
                    }
                    break;
                }
            }
            if (owner === undefined) {
                responseJson(res, 403, { ok: false, error: { code: 'unknown-event' } });
                return;
            }
            if (!isAccessible(owner.agentId)) {
                responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                return;
            }
            const dispatch = gateway.dispatchRpc;
            if (typeof dispatch !== 'function') {
                responseJson(res, 200, {
                    ok: false,
                    error: { code: 'gateway/service-unavailable', message: 'forwarded Remote event source is unavailable' },
                });
                return;
            }
            const hangUp = new AbortController();
            const onClientGone = () => {
                if (!res.writableEnded)
                    hangUp.abort();
            };
            res.on('close', onClientGone);
            try {
                const envelope = (await dispatch.call(gateway, '$events/result', { args: { clientId: owner.clientId, eventId: originalEventId, outcome: parsed.result } }, hangUp.signal, options.getPeer?.()));
                responseJson(res, 200, isPlainObject(envelope) ? envelope : { ok: false, error: { code: 'internal' } });
            }
            catch (error) {
                responseJson(res, 200, errorEnvelopeOf(error));
            }
            finally {
                res.off('close', onClientGone);
            }
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/invoke`) {
            const body = await readBodyOrRespond(req, res, MAX_INVOKE_BODY_BYTES);
            if (body === undefined)
                return;
            const namespace = body.namespace;
            const wireMethod = body.method;
            const extension = typeof wireMethod === 'string' && wireMethod.startsWith('ext.') && typeof namespace === 'string'
                ? options.relayExtensions?.target(namespace, wireMethod, body.args, false) : undefined;
            if (typeof wireMethod === 'string' && wireMethod.startsWith('ext.') && !extension) {
                responseJson(res, 403, { ok: false, error: { code: 'remote-unsupported' } });
                return;
            }
            const method = extension?.method ?? wireMethod;
            const args = extension?.args ?? body.args;
            if (typeof namespace !== 'string' ||
                namespace === '' ||
                typeof method !== 'string' ||
                method === '' ||
                args === null ||
                typeof args !== 'object' ||
                Array.isArray(args)) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const isConversationSearch = namespace === CONVERSATION_SEARCH_NAMESPACE &&
                (method === 'search' || method === 'sessionHits' || method === 'message');
            const conversationSearch = isConversationSearch ? parseConversationSearchRequest(method, args) : undefined;
            if (isConversationSearch && (conversationSearch === undefined ||
                Object.keys(body).some(key => key !== 'namespace' && key !== 'method' && key !== 'args'))) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const queueEditDelivery = namespace === 'session' && method === 'promptQueueEdit';
            const isPrompt = queueEditDelivery || (namespace === 'session' && method === 'prompt');
            const promptRequest = isPrompt && isPlainObject(args) && isPlainObject(args.request) ? args.request : undefined;
            if (promptRequest?.expectedRouteEpoch !== undefined) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            if (queueEditDelivery
                ? promptRequest?.queueEditDelivery !== 'send' && promptRequest?.queueEditDelivery !== 'check'
                : promptRequest !== undefined && 'queueEditDelivery' in promptRequest) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const stagedPrompt = isPrompt && (promptRequest?.expectedTurn !== undefined || (!queueEditDelivery && body.historyEventLeg !== undefined));
            const advancedQueue = namespace === 'session' && method === 'updateQueueCompatible';
            const hostMethod = queueEditDelivery ? 'prompt' : advancedQueue ? 'updateQueueAdvanced' : method;
            if (advancedQueue) {
                const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : undefined;
                const action = request?.action;
                if (request === undefined || 'queueRouteEpoch' in request || !isPlainObject(action) ||
                    (action.kind !== 'move' && action.kind !== 'transferEdit')) {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                    return;
                }
            }
            const isDraftSubmission = namespace === 'session' && method === 'createWithFirstMessage';
            const isDraftPermissions = namespace === 'session' && method === DRAFT_PERMISSION_CATALOG;
            const isDraftFileCandidates = namespace === 'session' && method === DRAFT_FILE_CANDIDATES_METHOD;
            const isDraftSkillCandidates = namespace === 'session' && method === DRAFT_SKILL_CANDIDATES_METHOD;
            const isMagpieControls = namespace === 'session' && method === MAGPIE_CONTROLS_METHOD;
            const isDraftModelControls = namespace === 'session' && method === DRAFT_MODEL_CONTROLS_METHOD;
            const sessionRpcLookup = options.sessionRpcLookup;
            const endpoint = `${namespace}/${method}`;
            // The relay's own out-of-table invoke surfaces. They answer BEFORE the
            // registry decision below and never reach a plugin declaration, so an
            // endpoint named here is as reserved as a registered one.
            const isRelayOwnInvoke = isDraftSubmission || isDraftPermissions || isDraftFileCandidates ||
                isDraftSkillCandidates || isDraftModelControls || isMagpieControls;
            // The declaration this request is ADMITTED under, captured once: a
            // registration is one object for its whole lifetime and a re-registration
            // is a different object, so the response-time check below can tell
            // "still the same declaration" from "replaced or withdrawn" by identity.
            const declaredRule = isRelayMethodEndpoint(endpoint) || isRelayOwnInvoke
                ? undefined
                : sessionRpcLookup?.(endpoint);
            const admissionLookup = declaredRule === undefined
                ? undefined
                : () => declaredRule;
            const decision = isRelayOwnInvoke
                ? { allow: true, filter: undefined }
                : decideInvoke(namespace, method, args, isAccessible, admissionLookup);
            if (!decision.allow) {
                responseJson(res, 403, { ok: false, error: { code: decision.reason } });
                return;
            }
            const device = headerValue(req, 'x-zen-remote-device') ?? '';
            let authorizeHistoryPage;
            let readAttestedPage;
            let browserPage = false;
            let historyPageIds = [];
            let historyPageInvalidated = false;
            // A plugin-declared shared-session read discloses history membership.
            // Recheck the share AND the declaration at response time, even if a device
            // revoked and re-shared the same ID — or the plugin withdrew and
            // re-declared the method — during the Host read. An endpoint the relay
            // serves itself never takes this branch: its authorization is the
            // registry entry (or its own route) above.
            if (declaredRule?.kind === 'session') {
                const epoch = shareEpoch;
                authorizeHistoryPage = () => {
                    if (epoch !== shareEpoch)
                        return 'not-shared';
                    // A withdrawn, replaced or expired registration answers nothing: the
                    // live lookup no longer hands back the very object this call was
                    // admitted under.
                    if (sessionRpcLookup?.(endpoint) !== declaredRule)
                        return 'forbidden-method';
                    const recheck = decideInvoke(namespace, method, args, isAccessible, admissionLookup);
                    if (recheck.allow)
                        return undefined;
                    // A withdrawn or replaced declaration answers nothing; a lost share is
                    // the revocation the paired device already understands.
                    return recheck.reason === 'forbidden-method' ? 'forbidden-method' : 'not-shared';
                };
            }
            if (namespace === 'session' && method === 'page') {
                const pageShareEpoch = shareEpoch;
                const eventLeg = body.historyEventLeg;
                const leg = eventLeg === undefined ? undefined : currentHistoryLeg(req, device, eventLeg);
                if (eventLeg !== undefined && leg === undefined) {
                    responseJson(res, 403, { ok: false, error: { code: 'history-route-changed' } });
                    return;
                }
                const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : undefined;
                const address = request?.address;
                const service = leg?.historyService;
                // Ordinary Web pages retain their requested window. Opt into a version
                // only on a live peer leg with explicit support on both sides. A share
                // change rotates that leg; Desktop must also provide its cached epoch.
                browserPage = body.historyPageVersion === undefined && body.historyShareEpoch === undefined
                    && request?.browserHistoryVersion === true && isPlainObject(address) && address.kind === 'session'
                    && leg?.muxIdentity !== undefined && leg.historyPageVersion === 4
                    && supportsAttestedHistory(service) && 'supportsBrowserHistoryVersion' in service && service.supportsBrowserHistoryVersion === true;
                if (request !== undefined)
                    delete request.browserHistoryVersion;
                if (body.historyPageVersion === 4 || browserPage) {
                    if (leg === undefined || (!browserPage && body.historyShareEpoch !== pageShareEpoch)) {
                        responseJson(res, 403, { ok: false, error: { code: 'history-route-changed' } });
                        return;
                    }
                    if (leg.historyPageVersion !== 4 || !supportsAttestedHistory(service)) {
                        responseJson(res, 501, { ok: false, error: { code: 'history-version-unsupported' } });
                        return;
                    }
                    if (!isPlainObject(address) || address.kind !== 'session' || typeof address.sessionId !== 'string') {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    const id = address.sessionId;
                    const read = service.readRelayHistoryPage.bind(service);
                    const isCurrent = service.isCurrentRelayHistoryVersion.bind(service);
                    const pageRequest = { ...request, remoteHistoryPageVersion: 4, ...(browserPage ? { browserHistoryVersion: true } : {}) };
                    readAttestedPage = async (signal) => {
                        const page = await read(pageRequest, signal, () => authorizeHistoryPage?.() === undefined);
                        const version = isPlainObject(page) ? page.historyVersion : undefined;
                        if (typeof version !== 'string')
                            return undefined;
                        const authorize = authorizeHistoryPage;
                        authorizeHistoryPage = () => authorize?.() ?? (isCurrent(id, version) === true ? undefined : 'history-version-changed');
                        return page;
                    };
                }
                const ids = new Set();
                decideInvoke(namespace, method, args, (id) => { ids.add(id); return true; });
                historyPageIds = [...ids];
                authorizeHistoryPage = () => {
                    if (!decideInvoke(namespace, method, args, isAccessible).allow)
                        return 'not-shared';
                    if (historyPageInvalidated)
                        return 'history-version-changed';
                    if (shareEpoch !== pageShareEpoch || (leg !== undefined && currentHistoryLeg(req, device, eventLeg) !== leg)) {
                        return 'history-route-changed';
                    }
                    return undefined;
                };
            }
            if ((invokesByDevice.get(device) ?? 0) >= MAX_INVOKES_PER_DEVICE) {
                responseJson(res, 429, { ok: false, error: { code: 'too-many-invokes' } });
                return;
            }
            invokesByDevice.set(device, (invokesByDevice.get(device) ?? 0) + 1);
            const invalidatePage = () => { historyPageInvalidated = true; };
            for (const id of historyPageIds) {
                const pending = pendingHistoryPages.get(id);
                if (pending === undefined)
                    pendingHistoryPages.set(id, new Set([invalidatePage]));
                else
                    pending.add(invalidatePage);
            }
            // A client hanging up must not leave the host running the call to
            // completion behind a dead socket: the connection's close (arriving
            // before the response ends) cancels the AbortController whose signal
            // rides into gateway.invoke. 'close' also fires AFTER a normal end,
            // so only an unfinished response counts as a hang-up.
            const hangUp = new AbortController();
            const onClientGone = () => {
                if (!res.writableEnded)
                    hangUp.abort();
            };
            res.on('close', onClientGone);
            if (res.destroyed)
                onClientGone();
            const retireExtension = () => {
                hangUp.abort();
                res.destroy();
            };
            extension?.signal.addEventListener('abort', retireExtension, { once: true });
            const isFork = (namespace === 'session' || namespace === 'sidechat') && method === 'fork';
            const isRewind = namespace === 'rewind' && method === 'rewind';
            let unsharedDuringCreation;
            const allocate = namespace === 'session' && method === 'allocateBlank';
            const draftList = decision.filter === 'draft-list';
            const stash = namespace === 'session' && method === 'draftStash';
            let invokeStash;
            const draftPrompt = isPrompt && promptRequest?.draftVersion !== undefined;
            const draftOperation = stash || allocate || draftList || draftPrompt || (namespace === 'session' &&
                (method === 'readDraft' || method === 'writeDraft' || method === 'draftBlob'));
            let stopDraftWatch;
            let authorizeDraft;
            let draftSession;
            const draftReferences = new Set();
            let preferencesAuthorized;
            try {
                if (extension?.signal.aborted)
                    return retireExtension();
                if (namespace === 'session' && (method === 'modelPreferences' || method === 'resetModelPreferences')) {
                    if (!isPlainObject(args) || Object.keys(args).length !== 1 || !isPlainObject(args.request) ||
                        !validPreferenceRequest(method, args.request) || typeof args.request.sessionId !== 'string') {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    const sessionId = args.request.sessionId;
                    const mux = authenticatedRelaySession(req);
                    const epoch = shareEpoch;
                    // Paired devices may create in any listed workspace. Require a direct share
                    // and a current member of such a workspace before accessing its preferences.
                    preferencesAuthorized = () => !!device && (!device.startsWith('peer:') || mux !== undefined) &&
                        authenticatedRelaySession(req) === mux && !hangUp.signal.aborted && serverClosedReason === null &&
                        shareEpoch === epoch && store.isShared(sessionId);
                    if (!preferencesAuthorized() || !await hasWorkspace(item => typeof item.workspaceId === 'string' && item.workspaceId !== '' &&
                        Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId), hangUp.signal) || !preferencesAuthorized()) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                }
                if (draftOperation) {
                    const mux = authenticatedRelaySession(req);
                    if (!device || (device.startsWith('peer:') && mux === undefined)) {
                        responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
                        return;
                    }
                    if (options.supportsSharedDrafts?.() !== true) {
                        responseJson(res, 501, { ok: false, error: { code: 'remote-unsupported' } });
                        return;
                    }
                    const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : undefined;
                    if (!request || Object.keys(args).some(key => key !== 'request') || (draftPrompt && queueEditDelivery)) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    const initialEpoch = shareEpoch;
                    const lost = new Set();
                    if (draftPrompt)
                        for (const id of referencedSessionIds(namespace, hostMethod, args))
                            draftReferences.add(id);
                    if ((method === 'writeDraft' || stash) && typeof request.document === 'string') {
                        mapDraftReferences(request.document, id => { draftReferences.add(id); return id; });
                        if ([...draftReferences].some(id => !isAccessible(id))) {
                            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                            return;
                        }
                    }
                    if (typeof request.sessionId === 'string')
                        draftSession = request.sessionId;
                    stopDraftWatch = store.subscribe(event => {
                        if (event.type !== 'unshared')
                            return;
                        if (allocate)
                            lost.add(event.sessionId);
                        if (stash || (draftSession && !isAccessible(draftSession)) || [...draftReferences].some(id => !isAccessible(id)))
                            hangUp.abort();
                    });
                    authorizeDraft = () => {
                        if (serverClosedReason !== null || authenticatedRelaySession(req) !== mux)
                            return 'server-restart';
                        if (hangUp.signal.aborted || ((draftList || stash) && initialEpoch !== shareEpoch) || [...draftReferences].some(id => !isAccessible(id)) ||
                            (draftSession && (lost.has(draftSession) || !isAccessible(draftSession))))
                            return 'not-shared';
                        return undefined;
                    };
                    if (stash) {
                        const service = stashService();
                        if (!service) {
                            responseJson(res, 501, { ok: false, error: { code: 'remote-unsupported' } });
                            return;
                        }
                        const { action, workspaceId, sessionId, requestId, preset } = request;
                        const target = action === 'stash' || action === 'restore' || action === 'check' || action === 'upload';
                        if (typeof action !== 'string' || (!target && !['list', 'read', 'blob', 'claim', 'finish', 'release', 'delete', 'rename'].includes(action)) ||
                            (target ? typeof sessionId !== 'string' || sessionId.startsWith('zr~') : sessionId !== undefined) ||
                            typeof workspaceId !== 'string' || /^(zr~|#\d+~)/u.test(workspaceId) ||
                            (preset !== undefined && (typeof preset !== 'string' || preset.startsWith('zr~'))) ||
                            (requestId !== undefined && (typeof requestId !== 'string' || !requestId || requestId.length > 128))) {
                            responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                            return;
                        }
                        if (requestId !== undefined)
                            request.requestId = 'zen-' + createHash('sha256').update(JSON.stringify([device, requestId])).digest('hex');
                        const authorized = authorizeDraft;
                        const allows = (id) => !authorized() && store.isShared(id);
                        if (!await hasWorkspace(item => item.workspaceId === workspaceId && (sessionId === undefined ||
                            (Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))), hangUp.signal) ||
                            authorized() || (typeof sessionId === 'string' && !allows(sessionId)) || service !== stashService()) {
                            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                            return;
                        }
                        invokeStash = () => service.draftStashAuthorized(request, hangUp.signal, allows);
                    }
                    else if (allocate || draftList) {
                        const { workspaceId, openRequestId, agentPreset } = request;
                        const allowed = allocate ? ['workspaceId', 'openRequestId', 'agentPreset'] : ['workspaceId'];
                        if (Object.keys(request).some(key => !allowed.includes(key)) || typeof workspaceId !== 'string' ||
                            (agentPreset !== undefined && (typeof agentPreset !== 'string' || !agentPreset.trim() || agentPreset.startsWith('zr~')))) {
                            responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                            return;
                        }
                        if (allocate) {
                            if (typeof openRequestId !== 'string' || !openRequestId || openRequestId.length > 256 ||
                                openRequestId.trim() !== openRequestId || /\p{Cc}/u.test(openRequestId)) {
                                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                                return;
                            }
                            // Preserve the same identity across reconnects, but never let a different device replay it.
                            request.openRequestId = 'zen-' + createHash('sha256').update(JSON.stringify([device, openRequestId])).digest('hex');
                        }
                        if (!await workspaceExists(workspaceId, hangUp.signal)) {
                            responseJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } });
                            return;
                        }
                        const failure = authorizeDraft();
                        if (failure) {
                            responseJson(res, 403, { ok: false, error: { code: failure } });
                            return;
                        }
                    }
                    if (allocate)
                        unsharedDuringCreation = lost;
                }
                if (namespace === SESSION_HOST_DIRECTORY_NAMESPACE) {
                    await handleSessionHostDirectoryInvoke(req, res, {
                        method,
                        args,
                        device,
                        body: isPlainObject(body) ? body : {},
                        hangUp,
                    });
                    return;
                }
                if (conversationSearch !== undefined) {
                    if (hangUp.signal.aborted)
                        return;
                    if (device === '') {
                        responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
                        return;
                    }
                    const service = options.getConversationSearch?.();
                    if (!isConversationSearchService(service)) {
                        responseJson(res, 501, { ok: false, error: { code: 'remote-unsupported' } });
                        return;
                    }
                    const startedShareEpoch = shareEpoch;
                    const allowed = new Set();
                    if (conversationSearch.operation !== 'search')
                        allowed.add(conversationSearch.sessionId);
                    const searchDeadline = AbortSignal.timeout(30_000);
                    const onTimeout = () => {
                        if (!res.destroyed && !res.writableEnded)
                            responseJson(res, 504, { ok: false, error: { code: 'request-timeout' } });
                    };
                    const authorizationFailure = () => {
                        if (serverClosedReason !== null)
                            return 'server-restart';
                        if (startedShareEpoch !== shareEpoch)
                            return 'not-shared';
                        for (const id of allowed)
                            if (!isAccessible(id))
                                return 'not-shared';
                        return undefined;
                    };
                    const canSearch = (id) => {
                        if (hangUp.signal.aborted || searchDeadline.aborted || serverClosedReason !== null ||
                            startedShareEpoch !== shareEpoch || !isAccessible(id))
                            return false;
                        allowed.add(id);
                        return true;
                    };
                    const denyIfChanged = () => {
                        const code = authorizationFailure();
                        if (code === undefined)
                            return false;
                        responseJson(res, 403, { ok: false, error: { code } });
                        return true;
                    };
                    if (denyIfChanged())
                        return;
                    searchDeadline.addEventListener('abort', onTimeout, { once: true });
                    try {
                        const value = await callConversationSearch(service, conversationSearch, canSearch);
                        if (hangUp.signal.aborted || searchDeadline.aborted || denyIfChanged())
                            return;
                        const code = checkConversationSearchResult(conversationSearch, value, id => allowed.has(id));
                        if (code !== undefined) {
                            responseJson(res, code === 'not-shared' ? 403 : 502, { ok: false, error: { code } });
                            return;
                        }
                        await responseCompressedJson(req, res, 200, { ok: true, value }, authorizationFailure);
                    }
                    catch (error) {
                        if (hangUp.signal.aborted || searchDeadline.aborted || denyIfChanged())
                            return;
                        const code = isPlainObject(error) ? error.code : undefined;
                        switch (code) {
                            case 'bad-request':
                            case 'empty-query':
                            case 'bad-kinds':
                                responseJson(res, 400, { ok: false, error: { code } });
                                break;
                            case 'unknown-session':
                                responseJson(res, 404, { ok: false, error: { code } });
                                break;
                            case 'indexing':
                                responseJson(res, 503, { ok: false, error: { code } });
                                break;
                            default:
                                responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                        }
                    }
                    finally {
                        // The worker API cannot cancel. Keep the invoke slot until the actual work settles.
                        searchDeadline.removeEventListener('abort', onTimeout);
                    }
                    return;
                }
                if (namespace === ASYNC_COMPACT_NAMESPACE && (method === SUBMIT_COMPACT || method === COMPACT_STATUS || method === CANCEL_COMPACT)) {
                    if (hangUp.signal.aborted)
                        return;
                    const request = parseCompactRequest(args);
                    // Admission is deliberately device-shaped, not role-shaped: a
                    // gateway-paired desktop (`<id>`) and an E2EE peer (`peer:<nodeId>`,
                    // whose mux stamps the same marking headers after cryptographic
                    // authentication) both count. What keeps that safe is upstream of
                    // here — `decideInvoke` on the `agentId` field already refused
                    // anything outside the share table, so a peer reaching this line
                    // can already read and prompt the same session over the relay.
                    // Excluding peers here would only invent a capability gap.
                    if (device === '' || request === undefined || options.supportsAsyncCompact?.() !== true) {
                        const status = device === '' ? 403 : request === undefined ? 400 : 501;
                        const code = status === 403 ? 'forbidden' : status === 400 ? 'bad-request' : 'async-compact-unsupported';
                        responseJson(res, status, { ok: false, error: { code } });
                        return;
                    }
                    const result = asyncCompact.invoke(method, request, device);
                    if (result.ok)
                        responseJson(res, 200, result);
                    else
                        responseJson(res, result.status, { ok: false, error: { code: result.code } });
                    return;
                }
                if (isMagpieControls) {
                    if (device === '') {
                        responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
                        return;
                    }
                    const request = isPlainObject(args) && Object.keys(args).length === 1
                        ? parseMagpieControlsRequest(args.request)
                        : undefined;
                    if (request === undefined) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    if (!isAccessible(request.input.sessionId)) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                    const dispatch = options.getApiFetch?.();
                    if (dispatch === undefined) {
                        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                        return;
                    }
                    hangUp.signal.throwIfAborted();
                    const upstream = await dispatch(magpieControlsFetchRequest(request, hangUp.signal));
                    const mediaType = upstream.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
                    if (mediaType !== 'application/json') {
                        void upstream.body?.cancel().catch(() => { });
                        if (upstream.status !== 404)
                            throw new Error('Expected a JSON Magpie controls response');
                        // DSH's shared Fetch handler answers with a plain-text 404 when
                        // there is no matching route. Magpie's JSON 404 is a business result.
                        if (!hangUp.signal.aborted)
                            responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                        return;
                    }
                    const body = await readMagpieControlsResponse(upstream, hangUp.signal);
                    if (!hangUp.signal.aborted)
                        responseJson(res, 200, { ok: true, value: { status: upstream.status, body } });
                    return;
                }
                if (isDraftSkillCandidates) {
                    // Match the existing remote preset catalog disclosure boundary.
                    if (device === '' || store.list().length === 0)
                        throw new NewConversationError(403, 'forbidden', 'Draft skill discovery requires a paired device and a shared session');
                    if (options.listDraftSkillCandidates === undefined)
                        throw draftSkillsUnsupported();
                    if (!isPlainObject(args) || Object.keys(args).some(key => key !== 'request')) {
                        throw new NewConversationError(400, 'bad-request', 'Invalid draft skill candidates invocation');
                    }
                    const request = parseDraftSkillRequest(args.request);
                    hangUp.signal.throwIfAborted();
                    const value = await options.listDraftSkillCandidates(request, hangUp.signal);
                    if (hangUp.signal.aborted)
                        return;
                    if (store.list().length === 0)
                        throw new NewConversationError(403, 'forbidden', 'Draft skill discovery is no longer shared');
                    responseJson(res, 200, { ok: true, value: draftSkillRows(value, request) });
                    return;
                }
                if (namespace === 'session' && method === DRAFT_AGENT_PRESETS_METHOD) {
                    if (device === '' || options.createWithFirstMessage === undefined) {
                        responseJson(res, 403, { ok: false, error: { code: 'unsupported' } });
                        return;
                    }
                    if (!isPlainObject(args) || Object.keys(args).length !== 0) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    const value = await gateway.invoke(withPeer({
                        namespace: 'agentPresets', method: 'list', args: {}, signal: hangUp.signal,
                    }, options.getPeer));
                    if (!hangUp.signal.aborted)
                        responseJson(res, 200, { ok: true, value: filterDraftAgentPresets(value) });
                    return;
                }
                if (isDraftPermissions) {
                    if (!device)
                        throw new NewConversationError(403, 'forbidden', 'An authenticated device is required');
                    const request = isPlainObject(args) && Object.keys(args).length === 1 ? args.request : undefined;
                    const { workspaceId } = parseDraftPermissionAddress(request);
                    if (options.describeDraftPermissions === undefined)
                        throw new NewConversationError(409, 'draft-permissions-unsupported', 'Draft permissions are unavailable');
                    const value = await options.describeDraftPermissions(device, workspaceId);
                    if (!hangUp.signal.aborted)
                        responseJson(res, 200, { ok: true, value });
                    return;
                }
                if (isDraftFileCandidates) {
                    // Paired devices can already create a Session in any registered
                    // Workspace. The selected preset determines whether lookup may extend
                    // beyond it, using the same Workspace IDs and resolver as submission.
                    if (device === '')
                        throw new NewConversationError(403, 'forbidden', 'An authenticated device is required');
                    if (options.listDraftFileCandidates === undefined)
                        throw draftFileCandidatesUnsupported();
                    if (!isPlainObject(args) || Object.keys(args).some(key => key !== 'request')) {
                        throw new NewConversationError(400, 'bad-request', 'Invalid draft file candidates invocation');
                    }
                    const request = parseDraftFileCandidatesRequest(args.request);
                    hangUp.signal.throwIfAborted();
                    const value = await options.listDraftFileCandidates(request, hangUp.signal, device);
                    if (!hangUp.signal.aborted)
                        responseJson(res, 200, { ok: true, value: draftFileCandidateRows(value, request.query) });
                    return;
                }
                if (isDraftModelControls) {
                    if (device === '')
                        throw new NewConversationError(403, 'forbidden', 'An authenticated device is required');
                    if (options.describeDraftModelControls === undefined)
                        throw new NewConversationError(501, 'unsupported', 'Draft model controls are unavailable');
                    const address = isPlainObject(args) && Object.keys(args).length === 1 ? parseDraftControlsAddress(args.request) : undefined;
                    if (address === undefined)
                        throw new NewConversationError(400, 'bad-request', 'Invalid draft model address');
                    hangUp.signal.throwIfAborted();
                    const value = await options.describeDraftModelControls(address);
                    if (!hangUp.signal.aborted)
                        responseJson(res, 200, { ok: true, value });
                    return;
                }
                if (isDraftSubmission) {
                    if (device === '' || options.createWithFirstMessage === undefined) {
                        responseJson(res, 403, { ok: false, error: { code: 'unsupported' } });
                        return;
                    }
                    const request = args.request;
                    const references = isPlainObject(request) && typeof request.text === 'string'
                        ? referencedSessionIds('session', 'prompt', { request: { content: [{ type: 'text', text: request.text }] } })
                        : [];
                    const authorize = (phase) => {
                        if (hangUp.signal.aborted || serverClosedReason !== null) {
                            throw new NewConversationError(409, 'submission-interrupted', 'The requesting connection or relay closed');
                        }
                        if (references.some(id => !isAccessible(id))) {
                            throw new NewConversationError(403, phase === 'admission' ? 'draft-reference-not-shared' : 'not-shared', 'A referenced Session is no longer shared');
                        }
                    };
                    authorize('admission');
                    const value = await options.createWithFirstMessage(device, request, authorize);
                    responseJson(res, 200, { ok: true, value });
                    return;
                }
                // `job/kill` additionally proves the target job belongs to the
                // claimed session (4b): DSH opens ownerless jobs to everyone, so the
                // share-table check alone would let one shared session kill
                // server-wide background jobs.
                if (namespace === 'job' && method === 'kill') {
                    const request = isPlainObject(args) ? args.request : undefined;
                    const jobId = isPlainObject(request) && typeof request.jobId === 'string' && request.jobId !== ''
                        ? request.jobId
                        : undefined;
                    const sessionId = isPlainObject(request) && typeof request.sessionId === 'string' ? request.sessionId : '';
                    const owned = jobId !== undefined && sessionId !== '' && await ownsJob(sessionId, jobId, hangUp.signal);
                    if (!isAccessible(sessionId)) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                    if (!owned) {
                        responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
                        return;
                    }
                }
                if (namespace === 'agentPresets' && (method === 'list' || method === 'read')) {
                    if (store.list().length === 0) {
                        if (method === 'list') {
                            responseJson(res, 200, { ok: true, value: { presets: [] } });
                        }
                        else {
                            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        }
                        return;
                    }
                }
                if (namespace === 'environmentOption' || namespace === 'execHostOption') {
                    if (options.getAllowRemoteEnvironments?.() !== true) {
                        responseJson(res, 403, { ok: false, error: { code: 'forbidden-method' } });
                        return;
                    }
                    if (method === 'listDirectories' && store.list().length === 0) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                }
                if (namespace === 'workspace' && method === 'insertSessionBefore') {
                    const request = isPlainObject(args) ? args.request : undefined;
                    const workspaceId = isPlainObject(request) && typeof request.workspaceId === 'string' && request.workspaceId !== ''
                        ? request.workspaceId
                        : undefined;
                    if (workspaceId === undefined || !(await workspaceExists(workspaceId, hangUp.signal))) {
                        responseJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } });
                        return;
                    }
                    if (!decideInvoke(namespace, method, args, isAccessible).allow) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                }
                if (namespace === 'session' && method === 'create') {
                    const request = isPlainObject(args) ? args.request : undefined;
                    const workspaceId = isPlainObject(request) && typeof request.workspaceId === 'string' && request.workspaceId !== ''
                        ? request.workspaceId
                        : undefined;
                    if (workspaceId === undefined || !(await workspaceExists(workspaceId, hangUp.signal))) {
                        responseJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } });
                        return;
                    }
                    ;
                    args.request = {
                        workspaceId,
                        ...(isPlainObject(request) && typeof request.agentPreset === 'string'
                            ? { agentPreset: request.agentPreset }
                            : {}),
                        ...(isPlainObject(request) && request.useModelPreferences === true ? { useModelPreferences: true } : {}),
                    };
                }
                if (advancedQueue || queueEditDelivery) {
                    hangUp.signal.throwIfAborted();
                    if (device === '' || device.startsWith('peer:') || currentHistoryLeg(req, device, body.historyEventLeg) === undefined) {
                        responseJson(res, 403, { ok: false, error: { code: 'queue-route-mismatch' } });
                        return;
                    }
                    if (options.supportsQueueActions?.() !== true) {
                        responseJson(res, 409, { ok: false, error: { code: 'queue-actions-unsupported' } });
                        return;
                    }
                }
                // T41a-fix: a canonical `dsh-session:` address in an injectable text
                // makes DSH inject the referenced session's content with no access
                // check of its own (dsh-session-reference prepareDirectMessages →
                // readSurface). Enforce sharing for references in prompts, queue edit
                // content, and slash-command input. The sub-client rewrites
                // the same fields using the shared rule in session-reference.ts.
                if (referencedSessionIds(namespace, hostMethod, args).some((id) => !isAccessible(id))) {
                    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                    return;
                }
                // Session-scoped catalog calls reach this point only after the share
                // check. DSH's catalog itself takes no session argument.
                const catalogForSession = namespace === 'session' && method === 'modelCatalogForSession';
                const invocation = withPeer({
                    namespace,
                    method: catalogForSession ? 'modelCatalog' : hostMethod,
                    args: catalogForSession ? {} : args,
                    signal: hangUp.signal,
                }, options.getPeer);
                const listEpoch = shareEpoch;
                const listMux = decision.filter === 'session-list' ? authenticatedRelaySession(req) : undefined;
                if (stagedPrompt) {
                    // Fence admission to the live Host capability and the current event
                    // leg. currentHistoryLeg proves the active mux, device, subscription
                    // and service; decideInvoke proves the share. After invoke starts,
                    // preserve its acknowledgement or failure.
                    hangUp.signal.throwIfAborted();
                    if (options.supportsExpectedPromptTurn?.() !== true) {
                        responseJson(res, 409, { ok: false, error: { code: 'expected-turn-unsupported' } });
                        return;
                    }
                    if (currentHistoryLeg(req, device, body.historyEventLeg) === undefined) {
                        responseJson(res, 403, { ok: false, error: { code: 'prompt-route-mismatch' } });
                        return;
                    }
                    if (!decideInvoke(namespace, method, args, isAccessible).allow) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                }
                let value;
                if (stash) {
                    // Never route this method through an unfiltered gateway invocation, even on an older Core.
                    if (!invokeStash)
                        throw new Error('Missing Stash authorization');
                    value = await invokeStash();
                }
                else if ((namespace === 'models' && method === 'catalog') || (namespace === 'session' && invocation.method === 'modelCatalog')) {
                    const alt = namespace === 'models' ? { namespace: 'session', method: 'modelCatalog' } : { namespace: 'models', method: 'catalog' };
                    try {
                        value = await gateway.invoke(invocation);
                    }
                    catch (error) {
                        if (!isEndpointMissingError(error))
                            throw error;
                        value = await gateway.invoke({ ...invocation, ...alt });
                    }
                }
                else if (isFork || isRewind) {
                    if (isRewind && options.hasRewind?.() === false) {
                        responseJson(res, 200, { ok: false, error: { code: 'gateway/invocation-unavailable' } });
                        return;
                    }
                    const sourceId = isPlainObject(args) && isPlainObject(args.request) && typeof args.request.sessionId === 'string'
                        ? args.request.sessionId
                        : '';
                    const releaseRewind = isRewind ? deferredRewinds.acquire(sourceId) : undefined;
                    const unshared = new Set();
                    unsharedDuringCreation = unshared;
                    const unsubscribe = store.subscribe((ev) => {
                        if (ev.type === 'unshared')
                            unshared.add(ev.sessionId);
                        else if (ev.type === 'shared')
                            unshared.delete(ev.sessionId);
                    });
                    try {
                        value = isFork
                            ? await withDeferredFork(store, sourceId, () => gateway.invoke(invocation))
                            : await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer));
                    }
                    finally {
                        unsubscribe();
                        releaseRewind?.();
                    }
                }
                else {
                    value = await (readAttestedPage === undefined ? gateway.invoke(invocation) : readAttestedPage(hangUp.signal));
                    // A cold Session has no live version. Keep the same pending read and
                    // publication checks across the fallback, including rewind invalidation.
                    if (browserPage && value === undefined && authorizeHistoryPage?.() === undefined) {
                        hangUp.signal.throwIfAborted();
                        value = await gateway.invoke(invocation);
                    }
                }
                if (preferencesAuthorized && !preferencesAuthorized()) {
                    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                    return;
                }
                if (readAttestedPage !== undefined && value === undefined) {
                    const code = authorizeHistoryPage?.() ?? 'history-version-unavailable';
                    responseJson(res, code === 'history-version-unavailable' ? 409 : 403, { ok: false, error: { code } });
                    return;
                }
                if (allocate) {
                    if (!isPlainObject(value) || typeof value.sessionId !== 'string' || !value.sessionId ||
                        value.sessionId.startsWith('zr~') || typeof value.replayed !== 'boolean') {
                        responseJson(res, 502, { ok: false, error: { code: 'bad-response' } });
                        return;
                    }
                    const id = value.sessionId;
                    if (authorizeDraft?.() !== undefined || res.destroyed || unsharedDuringCreation?.has(id) ||
                        !(value.replayed ? store.confirmConversationShare(id) : store.shareNewConversation(id)) || !isAccessible(id)) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                    draftSession = id;
                }
                else if (stash) {
                    if (!isPlainObject(value) || (value.draft !== undefined && (!draftSession || !isPlainObject(value.draft) ||
                        value.draft.sessionId !== draftSession || typeof value.draft.document !== 'string'))) {
                        responseJson(res, 502, { ok: false, error: { code: 'bad-response' } });
                        return;
                    }
                    for (const document of [value.document, isPlainObject(value.draft) ? value.draft.document : undefined]) {
                        if (typeof document === 'string')
                            mapDraftReferences(document, id => { draftReferences.add(id); return id; });
                    }
                }
                else if (draftList) {
                    const items = isPlainObject(value) && Array.isArray(value.items) ? value.items : [];
                    value = { items: items.filter(row => isPlainObject(row) && typeof row.sessionId === 'string' && isAccessible(row.sessionId)) };
                }
                else if (draftOperation && (method === 'readDraft' || method === 'writeDraft')) {
                    if (!isPlainObject(value) || value.sessionId !== draftSession || typeof value.document !== 'string') {
                        responseJson(res, 502, { ok: false, error: { code: 'bad-response' } });
                        return;
                    }
                    mapDraftReferences(value.document, id => { draftReferences.add(id); return id; });
                }
                else if (namespace === 'session' && method === 'create') {
                    if (isPlainObject(value) && typeof value.sessionId === 'string')
                        store.share(value.sessionId);
                }
                else if (isFork || isRewind) {
                    if (!decideInvoke(namespace, method, args, isAccessible).allow) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                    const id = isPlainObject(value) ? value[isFork ? 'sessionId' : 'newSessionId'] : undefined;
                    const created = typeof id === 'string' && id !== '' ? id : undefined;
                    if (created === undefined) {
                        await responseCompressedJson(req, res, 200, { ok: false, error: { code: 'gateway/internal' } });
                        return;
                    }
                    if (unsharedDuringCreation?.has(created)) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                    store.share(created);
                    if (!isAccessible(created)) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                }
                if (decision.filter === 'session-list') {
                    const filtered = filterSessionListResult(value, isAccessible);
                    const authorizationFailure = () => {
                        if (serverClosedReason !== null)
                            return 'server-restart';
                        if (listEpoch !== shareEpoch)
                            return 'not-shared';
                        if (listMux !== authenticatedRelaySession(req))
                            return 'history-route-changed';
                        return undefined;
                    };
                    const allowed = (id) => authorizationFailure() === undefined && isAccessible(id);
                    const identified = device !== '' && (!device.startsWith('peer:') || listMux !== undefined);
                    const result = !identified ? filtered : await coldTitles.fill(filtered, device, AbortSignal.any([hangUp.signal, titleLifetime.signal]), allowed, (sessionId, signal) => gateway.invoke({ ...invocation, method: 'projections', args: { request: { sessionId } }, signal }));
                    if (hangUp.signal.aborted)
                        return;
                    // The share table or an inherited grant may change during a cold read or gzip.
                    await responseCompressedJson(req, res, 200, { ok: true, value: result }, () => {
                        const failure = authorizationFailure();
                        if (failure !== undefined)
                            return failure;
                        if (isPlainObject(result) && Array.isArray(result.items) && result.items.some(row => !isAccessible(row.sessionId) || (typeof row.parentSessionId === 'string' && !isAccessible(row.parentSessionId))))
                            return 'not-shared';
                        return undefined;
                    });
                    return;
                }
                const travels = decision.filter === 'session-reference-candidates'
                    ? filterAccessibleCandidateRows(value, isAccessible)
                    : decision.filter === 'model-catalog'
                        ? filterModelCatalogResult(value)
                        : decision.filter === 'workspace-value'
                            ? filterWorkspaceValueResult(value, isAccessible)
                            : decision.filter === 'session-search'
                                ? filterSessionSearchResult(value, isAccessible)
                                : value;
                const isBinaryMethod = INVOKE_BINARY_RESULT_METHODS.has(`${namespace}/${method}`);
                if (isBinaryMethod) {
                    const ifVersion = headerValue(req, IF_VERSION_HEADER)?.trim();
                    if (ifVersion !== undefined &&
                        ifVersion !== '' &&
                        isPlainObject(travels) &&
                        typeof travels.version === 'string' &&
                        travels.version !== '' &&
                        travels.version === ifVersion) {
                        responseJson(res, 200, { ok: true, notModified: true, version: travels.version });
                        return;
                    }
                }
                if (isBinaryMethod && headerValue(req, BINARY_ENVELOPE_REQUEST_HEADER) === '1') {
                    let envelope = null;
                    try {
                        envelope = encodeBinaryEnvelope(travels);
                    }
                    catch {
                        envelope = null;
                    }
                    if (envelope !== null) {
                        res.setHeader('Content-Type', 'application/octet-stream');
                        res.setHeader('Content-Length', String(envelope.byteLength));
                        res.setHeader('Cache-Control', 'no-store');
                        res.setHeader('X-Content-Type-Options', 'nosniff');
                        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
                        res.setHeader('x-zr-content-encoding', BINARY_ENVELOPE_ENCODING);
                        res.writeHead(200);
                        res.end(envelope);
                        return;
                    }
                }
                const wire = isBinaryMethod ? markInvokeBinary(travels) : travels;
                await responseCompressedJson(req, res, 200, { ok: true, value: wire }, authorizeDraft ?? authorizeHistoryPage);
            }
            catch (error) {
                if (draftOperation) {
                    // Do not disclose partial allocations, summaries or document data in gateway errors.
                    const { code } = errorEnvelopeOf(error).error;
                    await responseCompressedJson(req, res, 200, { ok: false, error: { code } }, authorizeDraft);
                    return;
                }
                if (isFork || isRewind) {
                    if (!decideInvoke(namespace, method, args, isAccessible).allow) {
                        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                        return;
                    }
                    const env = errorEnvelopeOf(error);
                    if (env.error.code === 'session/workspace-attach-failed') {
                        const partialChild = isPlainObject(env.error.details) &&
                            typeof env.error.details.sessionId === 'string' &&
                            env.error.details.sessionId !== ''
                            ? env.error.details.sessionId
                            : undefined;
                        if (partialChild !== undefined && unsharedDuringCreation?.has(partialChild)) {
                            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                            return;
                        }
                        if (partialChild === undefined ? isRewind : !isAccessible(partialChild)) {
                            await responseCompressedJson(req, res, 200, { ok: false, error: { code: 'gateway/internal' } });
                            return;
                        }
                    }
                    await responseCompressedJson(req, res, 200, env);
                    return;
                }
                // The gateway's own failures (unknown namespace, absent service) are
                // business answers, not transport errors: they ride a 200 envelope
                // like every other result, with the gateway's string code preserved.
                if (isMagpieControls) {
                    if (!res.destroyed && !hangUp.signal.aborted)
                        responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                }
                else if (isDraftSkillCandidates && !(error instanceof NewConversationError)) {
                    if (!res.destroyed)
                        responseJson(res, 503, { ok: false, error: { code: 'draft-skills-unavailable' } });
                }
                else if (isDraftFileCandidates && !(error instanceof NewConversationError)) {
                    if (!res.destroyed)
                        responseJson(res, 500, { ok: false, error: { code: 'draft-file-candidates-failed' } });
                }
                else if ((isDraftSubmission || isDraftPermissions || isDraftFileCandidates || isDraftSkillCandidates || isDraftModelControls) && error instanceof NewConversationError) {
                    if (!res.destroyed)
                        responseJson(res, error.status, { ok: false, error: { code: error.code } });
                }
                else {
                    await responseCompressedJson(req, res, 200, errorEnvelopeOf(error), authorizeHistoryPage);
                }
            }
            finally {
                stopDraftWatch?.();
                extension?.signal.removeEventListener('abort', retireExtension);
                res.off('close', onClientGone);
                for (const id of historyPageIds) {
                    const pending = pendingHistoryPages.get(id);
                    pending?.delete(invalidatePage);
                    if (pending?.size === 0)
                        pendingHistoryPages.delete(id);
                }
                // The invoke is over — answered, refused mid-flight, or its client
                // gone: the budget slot goes back.
                const remaining = (invokesByDevice.get(device) ?? 1) - 1;
                if (remaining <= 0)
                    invokesByDevice.delete(device);
                else
                    invokesByDevice.set(device, remaining);
            }
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/http`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            if (body.body !== undefined) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const route = body.route;
            const query = body.query;
            if (typeof route !== 'string' || typeof query !== 'string') {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const decision = decideHttpRoute(route, query, isAccessible);
            if (!decision.allow) {
                const status = decision.reason === 'unknown-route'
                    ? 404
                    : decision.reason === 'not-shared'
                        ? 403
                        : 400;
                responseJson(res, status, { ok: false, error: { code: decision.reason } });
                return;
            }
            const dispatch = options.getApiFetch?.();
            if (dispatch === undefined) {
                responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                return;
            }
            let request;
            try {
                request = new Request(`http://relay.local/api/${route}?${decision.query}`, {
                    method: 'GET',
                    signal: hangUpOf(res),
                });
            }
            catch {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            try {
                const upstream = await dispatch(request);
                const bodyText = await upstream.text();
                const contentType = upstream.headers.get('content-type') ?? undefined;
                responseJson(res, 200, {
                    ok: true,
                    value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
                });
            }
            catch {
                responseJson(res, 502, { ok: false, error: { code: 'internal' } });
            }
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin`) {
            const bridge = options.pluginBridge;
            if (bridge === undefined) {
                responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                return;
            }
            const pluginMethod = headerValue(req, 'x-zr-method') ?? 'GET';
            const bodylessMethod = pluginMethod === 'GET' || pluginMethod === 'HEAD';
            let bodyBytes = 0;
            if (bodylessMethod) {
                for await (const chunk of req) {
                    bodyBytes += chunk.length;
                    break;
                }
                if (bodyBytes > 0) {
                    relayPluginError(res, 400, 'bad-request');
                    await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                    return;
                }
            }
            const pluginName = headerValue(req, 'x-zr-plugin');
            const pluginVersion = headerValue(req, 'x-zr-plugin-version');
            const pluginDigest = headerValue(req, 'x-zr-plugin-digest');
            const routePath = headerValue(req, 'x-zr-path');
            const rawQuery = headerValue(req, 'x-zr-query') ?? '';
            if (pluginName === undefined || pluginName === '' ||
                pluginVersion === undefined || pluginVersion === '' ||
                pluginDigest === undefined || pluginDigest === '' ||
                routePath === undefined || !routePath.startsWith('/')) {
                relayPluginError(res, 400, 'bad-request');
                return;
            }
            // ---- PB-11: the adapter routes claim the request BEFORE the
            // cooperative chain. An adapter route matches by equality or one
            // segment deeper (not the cooperative exact equality), its ids live
            // wherever ITS locator says (query, path segment, JSON body), and the
            // loopback receives the coordinates VERBATIM — the sub-client has
            // already rewritten every virtual id to its real half, so what gets
            // validated here is exactly what the local plugin will see. A YIELDED
            // adapter (the plugin registered its own declaration) falls through to
            // the cooperative chain below, which validates the live declaration.
            const adapterHit = isT3FavoritesPath(routePath) ? undefined : matchAdapterRoute(options.pluginBridge?.adapters, routePath);
            if (adapterHit !== undefined) {
                const { adapter, route: adapterRoute } = adapterHit;
                if (adapterOwnsRegistryEntry(adapter, bridge.registry.get(adapter.plugin))) {
                    if (pluginName !== adapter.plugin) {
                        relayPluginError(res, 409, 'plugin-mismatch');
                        return;
                    }
                    if (adapterTailShapeViolation(adapterRoute, routePath)) {
                        relayPluginError(res, 400, 'bad-request');
                        return;
                    }
                    // Raw HTTP adapters retain the server-scope consent wall. The
                    // session-scoped connection-fetch routes still check each ID below.
                    if (adapterRoute.transport !== 'connection-fetch') {
                        let adapterConsent = {};
                        try {
                            adapterConsent = bridge.getConsent(headerValue(req, 'x-zen-remote-device') ?? '');
                        }
                        catch {
                            adapterConsent = {};
                        }
                        if (adapterConsent[adapter.plugin] !== true) {
                            relayPluginError(res, 403, 'consent-off');
                            return;
                        }
                    }
                    if (!adapterRoute.methods.includes(pluginMethod)) {
                        relayPluginError(res, 405, 'method-undeclared');
                        return;
                    }
                    const adapterDevice = headerValue(req, 'x-zen-remote-device') ?? '';
                    if ((pluginsByDevice.get(adapterDevice) ?? 0) >= MAX_PLUGIN_REQUESTS_PER_DEVICE) {
                        relayPluginError(res, 429, 'busy');
                        return;
                    }
                    pluginsByDevice.set(adapterDevice, (pluginsByDevice.get(adapterDevice) ?? 0) + 1);
                    let adapterGone = false;
                    let multiValueRefusal = false;
                    let adapterQueryOverride;
                    let dispatchRefusal;
                    const dispatchDenied = new Error('Plugin dispatch refused');
                    const adapterHangUp = new AbortController();
                    const onAdapterGone = () => {
                        adapterGone = true;
                        if (!res.writableEnded)
                            adapterHangUp.abort();
                    };
                    res.on('close', onAdapterGone);
                    res.on('error', onAdapterGone);
                    try {
                        const adapterSearch = new URLSearchParams(rawQuery);
                        let parsedBody;
                        let bodyGiven = false;
                        let bufferedBody;
                        if (!bodylessMethod && adapterRoute.locator.in === 'json-body') {
                            const chunks = [];
                            let size = 0;
                            let over = false;
                            for await (const chunk of req) {
                                size += chunk.length;
                                if (size > adapterRoute.maxBody) {
                                    over = true;
                                    break;
                                }
                                chunks.push(Buffer.from(chunk));
                            }
                            if (over) {
                                relayPluginError(res, 413, 'body-too-large');
                                void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                                return;
                            }
                            bufferedBody = Buffer.concat(chunks);
                            if (bufferedBody.length > 0) {
                                try {
                                    parsedBody = JSON.parse(bufferedBody.toString('utf8'));
                                    bodyGiven = true;
                                }
                                catch {
                                    relayPluginError(res, 400, 'bad-request');
                                    return;
                                }
                            }
                        }
                        const hits = (() => {
                            try {
                                return locateAdapterIds(adapterRoute, routePath, adapterSearch, bodyGiven ? parsedBody : undefined);
                            }
                            catch (error) {
                                if (error instanceof AdapterMultiValueQueryError) {
                                    multiValueRefusal = true;
                                    return [];
                                }
                                throw error;
                            }
                        })();
                        if (multiValueRefusal) {
                            relayPluginError(res, 400, 'bad-query');
                            return;
                        }
                        if (hits.length === 0) {
                            relayPluginError(res, 400, 'bad-request');
                            return;
                        }
                        for (const hit of hits) {
                            if (!isAccessible(hit.value)) {
                                relayPluginError(res, 403, 'not-shared');
                                return;
                            }
                        }
                        let loopbackBody;
                        if (bodyGiven)
                            loopbackBody = Buffer.from(JSON.stringify(parsedBody), 'utf8');
                        const serverHook = adapter.hooks.server?.request;
                        if (serverHook !== undefined) {
                            let verdict;
                            try {
                                verdict = serverHook({ method: pluginMethod, pathname: routePath, route: adapterRoute, query: adapterSearch, body: bodyGiven ? parsedBody : undefined });
                            }
                            catch {
                                relayPluginError(res, 403, 'internal');
                                return;
                            }
                            if (!verdict.allow) {
                                relayPluginError(res, 403, verdict.reason);
                                return;
                            }
                            if (bodyGiven && verdict.body !== undefined) {
                                loopbackBody = Buffer.from(JSON.stringify(verdict.body), 'utf8');
                            }
                            adapterQueryOverride = verdict.query !== undefined ? verdict.query.toString() : undefined;
                        }
                        const adapterAccept = headerValue(req, 'accept');
                        const adapterRange = headerValue(req, 'range');
                        const adapterContentType = headerValue(req, 'content-type');
                        let adapterBodyStream = null;
                        let adapterBodyGateError;
                        if (!bodylessMethod && adapterRoute.locator.in === 'json-body') {
                            adapterBodyStream = Readable.from(loopbackBody ?? Buffer.alloc(0));
                        }
                        else if (!bodylessMethod) {
                            let pumped = 0;
                            const gate = new Transform({
                                transform(chunk, _encoding, callback) {
                                    pumped += chunk.length;
                                    if (pumped > adapterRoute.maxBody) {
                                        callback(new Error('body-too-large'));
                                        return;
                                    }
                                    callback(null, chunk);
                                },
                            });
                            gate.on('error', (error) => {
                                adapterBodyGateError = error;
                                adapterHangUp.abort();
                            });
                            req.pipe(gate);
                            adapterBodyStream = gate;
                        }
                        const outbound = await bridge.loopback.request(pluginMethod, routePath, adapterQueryOverride ?? rawQuery, {
                            ...(adapterAccept !== undefined ? { accept: adapterAccept } : {}),
                            ...(adapterRange !== undefined ? { range: adapterRange } : {}),
                            ...(adapterContentType !== undefined ? { contentType: adapterContentType } : {}),
                        }, adapterBodyStream, adapterHangUp.signal, adapterRoute.transport === 'connection-fetch' ? () => {
                            if (!adapterOwnsRegistryEntry(adapter, bridge.registry.get(adapter.plugin))) {
                                dispatchRefusal = 'plugin-mismatch';
                            }
                            else if (hits.some((hit) => !isAccessible(hit.value))) {
                                dispatchRefusal = 'not-shared';
                            }
                            if (dispatchRefusal !== undefined)
                                throw dispatchDenied;
                        } : undefined);
                        if (adapterBodyGateError !== undefined && !res.headersSent) {
                            relayPluginError(res, 413, 'body-too-large');
                            void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                            return;
                        }
                        res.writeHead(outbound.status, {
                            ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
                            ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
                            ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
                            ...outbound.extraHeaders,
                        });
                        await streamPluginResponse(outbound.stream, res, () => adapterGone, endDrainTimeoutMs);
                    }
                    catch (error) {
                        if (adapterHangUp.signal.aborted) {
                            try {
                                res.destroy();
                            }
                            catch {
                            }
                        }
                        else if (error === dispatchDenied && dispatchRefusal !== undefined) {
                            relayPluginError(res, dispatchRefusal === 'not-shared' ? 403 : 409, dispatchRefusal);
                        }
                        else if (isLoopbackAuthError(error)) {
                            relayPluginError(res, 502, 'loopback-auth');
                        }
                        else if (!res.headersSent) {
                            relayPluginError(res, 502, 'internal');
                        }
                        else {
                            try {
                                res.destroy();
                            }
                            catch {
                            }
                        }
                    }
                    finally {
                        res.off('close', onAdapterGone);
                        res.off('error', onAdapterGone);
                        const remaining = (pluginsByDevice.get(adapterDevice) ?? 1) - 1;
                        if (remaining <= 0)
                            pluginsByDevice.delete(adapterDevice);
                        else
                            pluginsByDevice.set(adapterDevice, remaining);
                    }
                    return;
                }
            }
            // ---- the validation chain, in order, first failure answers --------
            // Steps 1/2/3 and 4-6 (registry, version+digest, the declared-route
            // match — exact, or a prefix route's deeper RAW paths — the parse-once
            // query, the share table, the consent wall) are SHARED with the tunnel
            // open route — see validatePluginCall. This route's own extras are the
            // method check (3b) and the body gate (3c) below. PB-24: a json-body
            // route's body is consumed BY validating (the share wall reads the
            // located id), bounded by the route's maxBody — the loopback then
            // sends exactly that share-checked buffer, never a re-read.
            if (bridge.registry.get(pluginName)?.routes.some((route) => route.transport === 'connection-fetch' && route.path === routePath)) {
                relayPluginError(res, 404, 'route-undeclared');
                return;
            }
            const validation = await validatePluginCall(bridge, { pluginName, pluginVersion, pluginDigest, routePath, rawQuery }, isAccessible, async (maxBody) => {
                const chunks = [];
                let size = 0;
                try {
                    for await (const chunk of req) {
                        size += chunk.length;
                        if (size > maxBody)
                            return { kind: 'over' };
                        chunks.push(Buffer.from(chunk));
                    }
                }
                catch {
                    return { kind: 'corrupt' };
                }
                const buffered = Buffer.concat(chunks);
                if (buffered.length === 0)
                    return { kind: 'body', buffered };
                try {
                    return { kind: 'body', buffered, parsed: JSON.parse(buffered.toString('utf8')) };
                }
                catch {
                    return { kind: 'corrupt' };
                }
            }, gateDeviceId, pluginMethod);
            if (!validation.ok) {
                relayPluginError(res, validation.status, validation.code);
                if (validation.code === 'body-too-large')
                    void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                return;
            }
            const route = validation.route;
            if (!routeMethodsOf(route).includes(pluginMethod)) {
                relayPluginError(res, 405, 'method-undeclared');
                return;
            }
            const maxBody = routeMaxBodyOf(route);
            const declaredLength = Number(headerValue(req, 'content-length'));
            if (!bodylessMethod && validation.bufferedBody === undefined && Number.isFinite(declaredLength) && declaredLength > maxBody) {
                relayPluginError(res, 413, 'body-too-large');
                await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                return;
            }
            const params = validation.params;
            const normalizedQuery = validation.normalizedQuery;
            const device = headerValue(req, 'x-zen-remote-device') ?? '';
            if ((pluginsByDevice.get(device) ?? 0) >= MAX_PLUGIN_REQUESTS_PER_DEVICE) {
                relayPluginError(res, 429, 'busy');
                return;
            }
            pluginsByDevice.set(device, (pluginsByDevice.get(device) ?? 0) + 1);
            let clientGone = false;
            let bodyGateError;
            const hangUp = new AbortController();
            const onClientGone = () => {
                clientGone = true;
                if (!res.writableEnded)
                    hangUp.abort();
            };
            res.on('close', onClientGone);
            res.on('error', onClientGone);
            try {
                const accept = headerValue(req, 'accept');
                const range = headerValue(req, 'range');
                const contentType = headerValue(req, 'content-type');
                let bodyStream = null;
                const bodyAbort = new AbortController();
                const bodySignal = AbortSignal.any([hangUp.signal, bodyAbort.signal]);
                if (validation.bufferedBody !== undefined) {
                    bodyStream = Readable.from(validation.bufferedBody);
                }
                else if (!bodylessMethod) {
                    let pumped = 0;
                    const gate = new Transform({
                        transform(chunk, _encoding, callback) {
                            pumped += chunk.length;
                            if (pumped > maxBody) {
                                req.pause();
                                callback(new Error('body-too-large'));
                                return;
                            }
                            callback(null, chunk);
                        },
                    });
                    gate.on('error', (error) => {
                        if (bodyGateError === undefined)
                            bodyGateError = error;
                        bodyAbort.abort();
                    });
                    req.on('error', (error) => {
                        if (bodyGateError === undefined)
                            bodyGateError = error;
                        gate.destroy(error);
                    });
                    gate.on('close', () => { if (!res.writableEnded)
                        req.pause(); });
                    bodyStream = gate;
                    req.pipe(gate);
                }
                const outbound = await bridge.loopback.request(pluginMethod, routePath, normalizedQuery, {
                    ...(accept !== undefined ? { accept } : {}),
                    ...(range !== undefined ? { range } : {}),
                    ...(contentType !== undefined ? { contentType } : {}),
                }, bodyStream, bodySignal);
                res.writeHead(outbound.status, {
                    ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
                    ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
                    ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
                });
                await streamPluginResponse(outbound.stream, res, () => clientGone, endDrainTimeoutMs);
            }
            catch (error) {
                if (!res.headersSent && bodyGateError !== undefined && bodyGateError.message === 'body-too-large') {
                    relayPluginError(res, 413, 'body-too-large');
                    void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                }
                else if (hangUp.signal.aborted) {
                    try {
                        res.destroy();
                    }
                    catch {
                    }
                }
                else if (isLoopbackAuthError(error)) {
                    relayPluginError(res, 502, 'loopback-auth');
                }
                else if (!res.headersSent) {
                    relayPluginError(res, 502, 'internal');
                }
                else {
                    try {
                        res.destroy();
                    }
                    catch {
                    }
                }
            }
            finally {
                res.off('close', onClientGone);
                res.off('error', onClientGone);
                const remaining = (pluginsByDevice.get(device) ?? 1) - 1;
                if (remaining <= 0)
                    pluginsByDevice.delete(device);
                else
                    pluginsByDevice.set(device, remaining);
            }
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin-tunnel/open`) {
            const tunnel = options.pluginBridge?.tunnel;
            if (tunnel === undefined) {
                responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                return;
            }
            await tunnel.open(req, res);
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin-tunnel/send`) {
            const tunnel = options.pluginBridge?.tunnel;
            if (tunnel === undefined) {
                responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                return;
            }
            await tunnel.send(req, res);
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin-tunnel/close`) {
            const tunnel = options.pluginBridge?.tunnel;
            if (tunnel === undefined) {
                responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                return;
            }
            await tunnel.close(req, res);
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/upload`) {
            if (Number(req.headers['content-length']) > uploadCapBytes) {
                res.setHeader('Connection', 'close');
                responseJson(res, 413, PAYLOAD_TOO_LARGE);
                await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                return;
            }
            const decision = decideUploadQuery(new URL(req.url ?? '/', 'http://dsh.internal').search, isAccessible);
            if (!decision.allow) {
                await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                responseJson(res, decision.reason === 'not-shared' ? 403 : 400, { ok: false, error: { code: decision.reason } });
                return;
            }
            const dispatch = options.getApiFetch?.();
            if (dispatch === undefined) {
                await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                responseJson(res, 501, { ok: false, error: { code: 'unsupported' } });
                return;
            }
            const device = headerValue(req, 'x-zen-remote-device') ?? '';
            if ((uploadsByDevice.get(device) ?? 0) >= MAX_UPLOADS_PER_DEVICE) {
                await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes);
                responseJson(res, 429, { ok: false, error: { code: 'too-many-uploads' } });
                return;
            }
            const hangUp = new AbortController();
            const pump = pumpUploadBody(req, res, uploadCapBytes, hangUp);
            let request;
            try {
                const init = {
                    method: 'POST',
                    headers: { 'content-type': 'application/octet-stream' },
                    body: pump.body,
                    signal: hangUp.signal,
                };
                init.duplex = 'half';
                request = new Request(`http://relay.local${UPLOAD_HTTP_PATH}?${decision.query}`, init);
            }
            catch {
                responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                return;
            }
            uploadsByDevice.set(device, (uploadsByDevice.get(device) ?? 0) + 1);
            try {
                const upstream = await dispatch(request);
                const bodyText = await upstream.text();
                if (pump.tooLarge()) {
                    res.setHeader('Connection', 'close');
                    responseJson(res, 413, PAYLOAD_TOO_LARGE);
                    await drainUpload(req, pump.received(), drainDeadlineMs, drainSlackBytes);
                    return;
                }
                const contentType = upstream.headers.get('content-type') ?? undefined;
                responseJson(res, 200, {
                    ok: true,
                    value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
                });
            }
            catch {
                if (pump.tooLarge()) {
                    res.setHeader('Connection', 'close');
                    responseJson(res, 413, PAYLOAD_TOO_LARGE);
                    await drainUpload(req, pump.received(), drainDeadlineMs, drainSlackBytes);
                    return;
                }
                responseJson(res, 502, { ok: false, error: { code: 'internal' } });
            }
            finally {
                pump.detach();
                const remaining = (uploadsByDevice.get(device) ?? 1) - 1;
                if (remaining <= 0)
                    uploadsByDevice.delete(device);
                else
                    uploadsByDevice.set(device, remaining);
            }
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/stream-uplink`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            const streamId = body.streamId;
            const seq = body.seq;
            const items = body.items;
            const end = body.end;
            if (typeof streamId !== 'string' ||
                streamId === '' ||
                typeof seq !== 'number' ||
                !Number.isSafeInteger(seq) ||
                seq < 1 ||
                (items !== undefined && !Array.isArray(items)) ||
                (end !== undefined && typeof end !== 'boolean') ||
                !((Array.isArray(items) && items.length > 0) || end === true)) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            const device = headerValue(req, 'x-zen-remote-device') ?? '';
            const entry = liveUplinkStreams.get(streamId);
            if (entry === undefined || entry.device !== device) {
                responseJson(res, 404, { ok: false, error: { code: 'unknown-stream' } });
                return;
            }
            if (!entry.sessionIds.every((id) => isAccessible(id))) {
                responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                return;
            }
            if (seq !== entry.nextSeq) {
                responseJson(res, 409, { ok: false, error: { code: 'out-of-order' } });
                return;
            }
            entry.nextSeq += 1;
            if (Array.isArray(items)) {
                for (const item of items) {
                    const itemBytes = Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8');
                    const status = entry.queue.push(item, itemBytes);
                    if (status === 'after-end') {
                        responseJson(res, 400, { ok: false, error: { code: 'uplink-after-end' } });
                        return;
                    }
                    if (status === 'overflow') {
                        responseJson(res, 413, { ok: false, error: { code: 'uplink-overflow' } });
                        return;
                    }
                }
            }
            if (end === true)
                entry.queue.end();
            responseJson(res, 200, { ok: true });
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/session-snapshot`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            const reqObj = isPlainObject(body.request) ? body.request : body;
            let knownCursor;
            if (body.knownCursor !== undefined) {
                if (!isValidKnownCursor(body.knownCursor)) {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                    return;
                }
                knownCursor = body.knownCursor;
            }
            const cleanRequest = {
                address: reqObj.address,
            };
            if (reqObj.maxMessages !== undefined) {
                if (typeof reqObj.maxMessages !== 'number' || !Number.isSafeInteger(reqObj.maxMessages) || reqObj.maxMessages < 1) {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                    return;
                }
                cleanRequest.maxMessages = reqObj.maxMessages;
            }
            if (reqObj.turnWindow !== undefined) {
                if (!isPlainObject(reqObj.turnWindow)) {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                    return;
                }
                const tw = {};
                if (reqObj.turnWindow.minMessages !== undefined) {
                    if (typeof reqObj.turnWindow.minMessages !== 'number' ||
                        !Number.isSafeInteger(reqObj.turnWindow.minMessages) ||
                        reqObj.turnWindow.minMessages < 0) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    tw.minMessages = reqObj.turnWindow.minMessages;
                }
                if (reqObj.turnWindow.minTurns !== undefined) {
                    if (typeof reqObj.turnWindow.minTurns !== 'number' ||
                        !Number.isSafeInteger(reqObj.turnWindow.minTurns) ||
                        reqObj.turnWindow.minTurns < 0) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                        return;
                    }
                    tw.minTurns = reqObj.turnWindow.minTurns;
                }
                cleanRequest.turnWindow = tw;
            }
            if (reqObj.assistantStream !== undefined) {
                if (typeof reqObj.assistantStream !== 'boolean') {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                    return;
                }
                cleanRequest.assistantStream = reqObj.assistantStream;
            }
            else {
                cleanRequest.assistantStream = true;
            }
            const decision = decideStream('session', 'follow', { request: cleanRequest }, isAccessible);
            if (!decision.allow) {
                if (decision.reason === 'not-shared') {
                    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                }
                else {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                }
                return;
            }
            const device = headerValue(req, 'x-zen-remote-device') ?? '';
            if ((snapshotsByDevice.get(device) ?? 0) >= MAX_SNAPSHOTS_PER_DEVICE || activeSnapshotsTotal >= MAX_SNAPSHOTS_GLOBAL) {
                responseJson(res, 429, { ok: false, error: { code: 'too-many-snapshots' } });
                return;
            }
            snapshotsByDevice.set(device, (snapshotsByDevice.get(device) ?? 0) + 1);
            activeSnapshotsTotal += 1;
            const hangUp = new AbortController();
            const onClientGone = () => {
                if (!res.writableEnded)
                    hangUp.abort();
            };
            res.on('close', onClientGone);
            res.on('error', onClientGone);
            const killSnapshot = () => {
                hangUp.abort();
            };
            openStreamKills.add(killSnapshot);
            let iterator;
            try {
                if (serverClosedReason !== null) {
                    responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                    return;
                }
                const iterable = await gateway.stream(withPeer({
                    namespace: 'session',
                    method: 'follow',
                    args: { request: cleanRequest },
                    signal: hangUp.signal,
                }, options.getPeer));
                iterator = iterable[Symbol.asyncIterator]();
                const first = await iterator.next();
                await Promise.resolve(iterator.return?.()).catch(() => { });
                iterator = undefined;
                if (hangUp.signal.aborted || res.writableEnded || res.destroyed)
                    return;
                if (serverClosedReason !== null) {
                    responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                    return;
                }
                if (!decision.sessionIds.every((id) => isAccessible(id))) {
                    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } });
                    return;
                }
                if (first.done || !isPlainObject(first.value) || first.value.type !== 'snapshot') {
                    responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                    return;
                }
                const evaluated = evaluateKnownCursor(first.value, knownCursor);
                const value = evaluated.mode === 'full' ? { mode: 'full', snapshot: evaluated.snapshot } : evaluated;
                await responseCompressedJson(req, res, 200, { ok: true, value });
            }
            catch {
                if (!hangUp.signal.aborted && !res.writableEnded && !res.destroyed && !res.headersSent) {
                    responseJson(res, 502, { ok: false, error: { code: 'internal' } });
                }
            }
            finally {
                if (iterator !== undefined) {
                    await Promise.resolve(iterator.return?.()).catch(() => { });
                }
                openStreamKills.delete(killSnapshot);
                res.off('close', onClientGone);
                res.off('error', onClientGone);
                const remaining = (snapshotsByDevice.get(device) ?? 1) - 1;
                if (remaining <= 0)
                    snapshotsByDevice.delete(device);
                else
                    snapshotsByDevice.set(device, remaining);
                activeSnapshotsTotal = Math.max(0, activeSnapshotsTotal - 1);
            }
            return;
        }
        if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/stream`) {
            const body = await readBodyOrRespond(req, res);
            if (body === undefined)
                return;
            const namespace = body.namespace;
            const wireMethod = body.method;
            const extension = typeof wireMethod === 'string' && wireMethod.startsWith('ext.') && typeof namespace === 'string'
                ? options.relayExtensions?.target(namespace, wireMethod, body.args, true) : undefined;
            if (typeof wireMethod === 'string' && wireMethod.startsWith('ext.') && !extension) {
                responseJson(res, 403, { ok: false, error: { code: 'remote-unsupported' } });
                return;
            }
            const method = extension?.method ?? wireMethod;
            const args = extension?.args ?? body.args;
            if (typeof namespace !== 'string' ||
                namespace === '' ||
                typeof method !== 'string' ||
                method === '' ||
                args === null ||
                typeof args !== 'object' ||
                Array.isArray(args)) {
                responseJson(res, 400, { ok: false, error: { code: 'bad-request' } });
                return;
            }
            if (namespace === SESSION_HOST_DIRECTORY_NAMESPACE) {
                // Directory reads are closed unary invokes; this namespace never reaches
                // the generic stream gateway path even if its ACL shape changes later.
                responseJson(res, 403, { ok: false, error: { code: 'forbidden-method' } });
                return;
            }
            const decision = decideStream(namespace, method, args, isAccessible);
            const verifiedFollow = namespace === 'session' && method === 'follow' && body.historyEventLeg !== undefined;
            const streamKnownCursor = !verifiedFollow && namespace === 'session' && method === 'follow' && isValidKnownCursor(body.knownCursor)
                ? body.knownCursor
                : undefined;
            if (!decision.allow) {
                responseJson(res, 403, { ok: false, error: { code: decision.reason } });
                return;
            }
            let uplinkWindow;
            if (isPlainObject(body.uplinkWindow)) {
                const candidate = body.uplinkWindow;
                if (typeof candidate.maxBytes === 'number' &&
                    Number.isSafeInteger(candidate.maxBytes) &&
                    candidate.maxBytes > 0 &&
                    typeof candidate.frameOverheadBytes === 'number' &&
                    Number.isSafeInteger(candidate.frameOverheadBytes) &&
                    candidate.frameOverheadBytes >= 0) {
                    uplinkWindow = { maxBytes: candidate.maxBytes, frameOverheadBytes: candidate.frameOverheadBytes };
                }
            }
            const device = headerValue(req, 'x-zen-remote-device') ?? '';
            const draftFollow = namespace === 'session' && method === 'followDraft';
            const draftMux = draftFollow ? authenticatedRelaySession(req) : undefined;
            const followedReferences = new Set();
            if (draftFollow && (!device || (device.startsWith('peer:') && draftMux === undefined) || options.supportsSharedDrafts?.() !== true)) {
                responseJson(res, 403, { ok: false, error: { code: 'remote-unsupported' } });
                return;
            }
            const historyLeg = verifiedFollow ? currentHistoryLeg(req, device, body.historyEventLeg) : undefined;
            if (verifiedFollow && historyLeg === undefined) {
                responseJson(res, 403, { ok: false, error: { code: 'history-route-changed' } });
                return;
            }
            const batchOwners = namespace === 'job' && method === 'listMany' ? new Set(decision.sessionIds) : undefined;
            if (batchOwners && options.supportsJobListMany?.() !== true) {
                responseJson(res, 404, { ok: false, error: { code: 'gateway/method-not-found' } });
                return;
            }
            if (namespace === 'job' && method === 'follow') {
                const request = isPlainObject(args) ? args.request : undefined;
                const jobId = isPlainObject(request) ? request.jobId : undefined;
                const sessionId = decision.sessionIds[0];
                const owned = typeof jobId === 'string' && jobId !== '' && await ownsJob(sessionId, jobId, hangUpOf(res));
                if (res.destroyed || res.writableEnded)
                    return;
                if (!isAccessible(sessionId)) {
                    // Keep the existing NDJSON revocation signal even when the share
                    // changed during the ownership probe, before acquiring a ticket.
                    startStreamResponse(res);
                    res.end(`${JSON.stringify(unsharedBeforeOpen(sessionId))}\n`);
                    return;
                }
                if (!owned) {
                    responseJson(res, 403, { ok: false, error: { code: 'forbidden' } });
                    return;
                }
            }
            if (res.destroyed || res.writableEnded)
                return;
            const ticket = admission.acquire(device, `${namespace}/${method}`);
            if (!ticket.ok) {
                responseJson(res, 429, { ok: false, error: { code: 'too-many-streams', details: ticket.details } });
                return;
            }
            let trace;
            let failed = false;
            try {
                trace = options.streamDiagnostics?.start('serving', `${namespace}/${method}`, serverInfo?.serverId, decision.sessionIds.length === 1 ? decision.sessionIds[0] : undefined, undefined, undefined, admission.deviceKey(device));
                startStreamResponse(res);
                let clientGone = false;
                let finished = false;
                const hangUp = new AbortController();
                const onClientGone = () => {
                    if (!res.writableEnded) {
                        clientGone = true;
                        trace?.cancel();
                        hangUp.abort();
                    }
                };
                res.on('close', onClientGone);
                res.on('error', onClientGone);
                const heartbeat = setInterval(() => {
                    if (!finished && !clientGone) {
                        // A controller hot replacement does not restart the Core event
                        // carrier, so retire its history leg even with no pending reads.
                        if (eventsSub?.closeHistoryLeg !== undefined && eventsSub.historyService !== options.getHistoryWindowService?.()) {
                            eventsSub.closeHistoryLeg();
                            return;
                        }
                        // Send the live Host identity and the device name learned from
                        // the gateway. Older clients can ignore the optional icon.
                        const deviceName = deviceNames.get(device);
                        const line = JSON.stringify({
                            type: 'ping',
                            ...currentServerIdentity(),
                            ...(deviceName !== undefined ? { deviceName } : {}),
                        });
                        res.write(Buffer.from(`${line}\n`, 'utf8'));
                    }
                }, heartbeatMs);
                if (typeof heartbeat.unref === 'function')
                    heartbeat.unref();
                const clientAcceptsGzip = acceptsZrGzip(req);
                let writeChain = Promise.resolve();
                const writeLine = (value, tail = false, prepare) => {
                    const run = writeChain.then(async () => {
                        if ((!tail && finished) || clientGone || res.destroyed || res.writableEnded)
                            return;
                        let current = value;
                        if (prepare !== undefined) {
                            const prepared = prepare(current);
                            if (prepared === null)
                                return;
                            current = prepared;
                        }
                        const lineText = JSON.stringify(current);
                        let outBytes = Buffer.from(`${lineText}\n`, 'utf8');
                        let gzBuf;
                        let didAsyncWork = false;
                        if (clientAcceptsGzip &&
                            !tail &&
                            outBytes.byteLength - 1 >= ZR_GZIP_MIN_BYTES &&
                            isPlainObject(current) &&
                            current.type === 'frame') {
                            didAsyncWork = true;
                            try {
                                gzBuf = await compressFrame(outBytes.subarray(0, outBytes.byteLength - 1));
                            }
                            catch {
                                gzBuf = undefined;
                            }
                        }
                        if ((!tail && finished) || clientGone || res.destroyed || res.writableEnded)
                            return;
                        if (didAsyncWork && prepare !== undefined) {
                            const rechecked = prepare(current);
                            if (rechecked === null)
                                return;
                            if (rechecked !== current) {
                                gzBuf = undefined;
                                outBytes = Buffer.from(`${JSON.stringify(rechecked)}\n`, 'utf8');
                            }
                        }
                        if (gzBuf !== undefined) {
                            const wrapped = `${JSON.stringify({ type: 'gz', b64: gzBuf.toString('base64') })}\n`;
                            if (wrapped.length < outBytes.byteLength) {
                                outBytes = Buffer.from(wrapped, 'utf8');
                            }
                        }
                        if ((!tail && finished) || clientGone || res.destroyed || res.writableEnded)
                            return;
                        return new Promise((resolve) => {
                            const writable = res.write(outBytes);
                            if (!tail && isPlainObject(current) && current.type === 'frame')
                                trace?.frame();
                            if (writable) {
                                resolve();
                                return;
                            }
                            let settle = () => { };
                            const onDrain = () => settle();
                            const onClose = () => settle();
                            settle = () => {
                                res.off('drain', onDrain);
                                res.off('close', onClose);
                                resolve();
                            };
                            res.on('drain', onDrain);
                            res.on('close', onClose);
                        });
                    });
                    writeChain = run.then(() => undefined, () => undefined);
                    return run;
                };
                const closeWith = (line) => {
                    if (finished)
                        return;
                    if (line?.type === 'error')
                        failed = true;
                    finished = true;
                    clearInterval(heartbeat);
                    let watchdog;
                    const stopWatchdog = () => {
                        res.off('finish', onSettled);
                        res.off('close', onSettled);
                        if (watchdog !== undefined) {
                            clearTimeout(watchdog);
                            watchdog = undefined;
                        }
                    };
                    const onSettled = () => {
                        stopWatchdog();
                    };
                    if (!clientGone && !res.destroyed && !res.writableEnded) {
                        res.once('finish', onSettled);
                        res.once('close', onSettled);
                        watchdog = setTimeout(() => {
                            watchdog = undefined;
                            res.off('finish', onSettled);
                            res.off('close', onSettled);
                            try {
                                res.destroy();
                            }
                            catch {
                            }
                        }, endDrainTimeoutMs);
                        if (typeof watchdog.unref === 'function')
                            watchdog.unref();
                    }
                    const tailLine = line === null ? Promise.resolve() : writeLine(line, true);
                    void tailLine.then(() => {
                        if (!clientGone && !res.destroyed && !res.writableEnded)
                            res.end();
                    });
                };
                let uplinkStreamId;
                let uplinkQueue;
                if (decision.uplink === true && body.uplink === true) {
                    uplinkStreamId = randomBytes(16).toString('hex');
                    uplinkQueue = new RelayUplinkQueue(MAX_STREAM_UPLINK_BYTES, () => hangUp.abort());
                    liveUplinkStreams.set(uplinkStreamId, {
                        streamId: uplinkStreamId,
                        device,
                        sessionIds: decision.sessionIds,
                        nextSeq: 1,
                        queue: uplinkQueue,
                        abort: () => hangUp.abort(),
                    });
                    void writeLine({ type: 'uplink', streamId: uplinkStreamId });
                }
                const eventsSub = decision.events === true
                    ? { device, token: randomBytes(8).toString('hex'), clientId: undefined, events: new Map(), pendingShares: new Map() }
                    : undefined;
                if (eventsSub !== undefined) {
                    const muxIdentity = authenticatedRelaySession(req);
                    if (body.historyEvents === true && device !== '' && (!device.startsWith('peer:') || muxIdentity !== undefined)) {
                        if (muxIdentity !== undefined)
                            eventsSub.muxIdentity = muxIdentity;
                        eventsSub.historyService = options.getHistoryWindowService?.();
                        if (supportsAttestedHistory(eventsSub.historyService))
                            eventsSub.historyPageVersion = 4;
                        eventsSub.historySignal = hangUp.signal;
                        eventsSub.historyActive = () => !finished && !clientGone && !hangUp.signal.aborted && !res.destroyed;
                        eventsSub.publishHistoryRewind = (sessionId) => {
                            const leg = eventsSub.historyLeg;
                            const epoch = shareEpoch;
                            if (leg === undefined || !isAccessible(sessionId) || currentHistoryLeg(req, device, leg) !== eventsSub)
                                return;
                            void writeLine({ type: 'frame', frame: { type: 'history-rewound', sessionId, leg, shareEpoch: epoch } }, false, frame => shareEpoch === epoch && currentHistoryLeg(req, device, leg) === eventsSub && isAccessible(sessionId) ? frame : null);
                        };
                        eventsSub.closeHistoryLeg = () => {
                            closeWith({ type: 'error', error: { code: 'history-route-changed' } });
                            hangUp.abort();
                        };
                    }
                    liveEventSubscriptions.add(eventsSub);
                }
                const historyRouteChanged = () => {
                    closeWith({ type: 'error', error: { code: 'history-route-changed' } });
                    hangUp.abort();
                };
                historyLeg?.historySignal?.addEventListener('abort', historyRouteChanged, { once: true });
                const followRequest = isPlainObject(args) && isPlainObject(args.request) ? args.request : undefined;
                const followAddress = followRequest?.address;
                const followService = historyLeg?.historyService;
                const followId = isPlainObject(followAddress) && followAddress.kind === 'session' && typeof followAddress.sessionId === 'string'
                    ? followAddress.sessionId : undefined;
                // A verified Web follow on a v4 peer leg also needs the Host's
                // historyVersion, even without a Desktop page request or cache claim.
                const attestedFollow = historyLeg?.historyPageVersion === 4
                    && (historyLeg.muxIdentity !== undefined || followRequest?.remoteHistoryPageVersion === 4)
                    && followId !== undefined && supportsAttestedHistory(followService)
                    && 'followRelayHistory' in followService && typeof followService.followRelayHistory === 'function'
                    ? followService.followRelayHistory.bind(followService) : undefined;
                const followShareEpoch = shareEpoch;
                const followAuthorized = () => followId !== undefined && isAccessible(followId)
                    && followShareEpoch === shareEpoch && currentHistoryLeg(req, device, body.historyEventLeg) === historyLeg;
                const prepareVerifiedFrame = historyLeg === undefined ? undefined : (frame) => {
                    const snapshot = isPlainObject(frame) && isPlainObject(frame.frame) && frame.frame.type === 'snapshot' ? frame.frame : undefined;
                    if (currentHistoryLeg(req, device, body.historyEventLeg) !== historyLeg
                        || (attestedFollow !== undefined && snapshot !== undefined && !followAuthorized())) {
                        historyRouteChanged();
                        return null;
                    }
                    if (attestedFollow !== undefined && followId !== undefined && typeof snapshot?.historyVersion === 'string'
                        && supportsAttestedHistory(followService) && !followService.isCurrentRelayHistoryVersion(followId, snapshot.historyVersion)) {
                        closeWith({ type: 'error', error: { code: 'history-version-changed' } });
                        hangUp.abort();
                        return null;
                    }
                    return frame;
                };
                let unsubscribe = () => { };
                let applyToState;
                let forgeState;
                let sessionStatusFilter;
                let sessionStatusPrepare;
                let companionAbort;
                if (decision.filter === 'workspace') {
                    const state = createWorkspaceFollowState();
                    applyToState = (frame) => state.apply(frame);
                    unsubscribe = store.subscribe((event) => {
                        if (event.type !== 'shared' && event.type !== 'unshared')
                            return;
                        if (finished || clientGone)
                            return;
                        for (const frame of state.onShareChange(event.sessionId, isAccessible)) {
                            void writeLine({ type: 'frame', frame });
                        }
                    });
                }
                else if (decision.filter === 'control') {
                    const batchInitial = headerValue(req, 'x-zr-control-changes') === '1';
                    const syncProjections = async (sessionId) => {
                        let result;
                        try {
                            result = await gateway.invoke(withPeer({
                                namespace: 'session',
                                method: 'projections',
                                args: { request: { sessionId } },
                                signal: hangUp.signal,
                            }, options.getPeer));
                        }
                        catch {
                            return;
                        }
                        if (!isPlainObject(result) || finished || clientGone || !isAccessible(sessionId))
                            return;
                        if (typeof result.asOfSeq !== 'number' || !Number.isSafeInteger(result.asOfSeq) || result.asOfSeq < 0)
                            return;
                        const values = isPlainObject(result.values) ? result.values : {};
                        const seq = result.asOfSeq;
                        const keys = Object.keys(values);
                        const authorized = (line) => isAccessible(sessionId) ? line : null;
                        // One snapshot has a single sequence. Keep live updates separate and
                        // retain per-key delivery for older peers and large snapshots.
                        if (batchInitial && keys.length > 1) {
                            const changes = keys.map(key => ({ key, val: values[key] }));
                            const line = { type: 'frame', frame: { type: 'projection', sessionId, seq, changes } };
                            if (Buffer.byteLength(JSON.stringify(line)) <= 64 * 1024) {
                                void writeLine(line, false, authorized);
                                return;
                            }
                        }
                        for (const key of keys) {
                            void writeLine({ type: 'frame', frame: controlProjectionFrame(sessionId, key, values[key], seq) }, false, authorized);
                        }
                    };
                    unsubscribe = store.subscribe((event) => {
                        if (event.type !== 'shared' || finished || clientGone)
                            return;
                        void syncProjections(event.sessionId);
                    });
                }
                else if (decision.filter === 'forge-states') {
                    const state = createForgeStatesState();
                    forgeState = state;
                    unsubscribe = store.subscribe((event) => {
                        if (event.type !== 'shared' && event.type !== 'unshared')
                            return;
                        if (finished || clientGone)
                            return;
                        for (const frame of state.onShareChange(isAccessible)) {
                            void writeLine({ type: 'frame', frame });
                        }
                    });
                }
                else if (decision.filter === 'session-status') {
                    const cache = new Map();
                    const exposed = new Set();
                    sessionStatusPrepare = (current) => {
                        if (!isPlainObject(current) || current.type !== 'frame' || !isPlainObject(current.frame))
                            return current;
                        const frame = current.frame;
                        if (frame.type === 'changed') {
                            if (isPlainObject(frame.state) &&
                                typeof frame.state.sessionId === 'string' &&
                                !isAccessible(frame.state.sessionId)) {
                                exposed.delete(frame.state.sessionId);
                                return null;
                            }
                            return current;
                        }
                        if (frame.type === 'baseline' && Array.isArray(frame.items)) {
                            const allAccessible = frame.items.every((item) => isPlainObject(item) && typeof item.sessionId === 'string' && isAccessible(item.sessionId));
                            if (allAccessible)
                                return current;
                            const nextItems = frame.items.filter((item) => isPlainObject(item) && typeof item.sessionId === 'string' && isAccessible(item.sessionId));
                            for (const item of frame.items) {
                                if (isPlainObject(item) && typeof item.sessionId === 'string' && !isAccessible(item.sessionId)) {
                                    exposed.delete(item.sessionId);
                                }
                            }
                            return { ...current, frame: { type: 'baseline', items: nextItems } };
                        }
                        return current;
                    };
                    sessionStatusFilter = (frame) => {
                        const out = filterSessionStatusFrame(frame, isAccessible, cache);
                        if (out === undefined)
                            return null;
                        if (out.type === 'baseline' && Array.isArray(out.items)) {
                            exposed.clear();
                            for (const item of out.items) {
                                if (isPlainObject(item) && typeof item.sessionId === 'string')
                                    exposed.add(item.sessionId);
                            }
                        }
                        else if (out.type === 'changed' && isPlainObject(out.state) && typeof out.state.sessionId === 'string') {
                            exposed.add(out.state.sessionId);
                        }
                        return out;
                    };
                    unsubscribe = store.subscribe((event) => {
                        if (event.type !== 'shared' && event.type !== 'unshared')
                            return;
                        if (finished || clientGone)
                            return;
                        for (const id of exposed) {
                            if (!isAccessible(id)) {
                                exposed.clear();
                                const items = [];
                                for (const state of cache.values()) {
                                    if (!isAccessible(state.sessionId))
                                        continue;
                                    exposed.add(state.sessionId);
                                    items.push(state);
                                }
                                void writeLine({ type: 'frame', frame: { type: 'baseline', items } }, false, sessionStatusPrepare);
                                return;
                            }
                        }
                        for (const [id, state] of cache) {
                            if (!isAccessible(id) || exposed.has(id))
                                continue;
                            exposed.add(id);
                            void writeLine({ type: 'frame', frame: { type: 'changed', state } }, false, sessionStatusPrepare);
                        }
                    });
                }
                else if (eventsSub !== undefined) {
                    // `$zr/events` (T32-fix): the share table closing a session must
                    // also close the prompts this subscription is showing for it —
                    // synthesize the same cancel frame the gateway would have sent
                    // and drop the registry entry, so the sub-client closes the
                    // prompt and a late answer refuses unknown-event (which the
                    // client turns into the same silent ok DSH gives a stale
                    // result). The relay's OWN delivery is deliberately NOT abstained
                    // away (T32-fix2, see filterEventsFrame's DROPPED DELIVERIES): it
                    // stays pending at the gateway, still answerable by the server
                    // UI or a future subscriber. Events of still-reachable sessions
                    // are untouched. Flush the newly published conversation’s queued events.
                    unsubscribe = store.subscribe((event) => {
                        if (finished || clientGone)
                            return;
                        if (event.type === 'shared') {
                            for (const [id, pending] of eventsSub.pendingShares) {
                                if (pending.agentId !== event.sessionId || !isAccessible(pending.agentId))
                                    continue;
                                eventsSub.pendingShares.delete(id);
                                rememberEvent(eventsSub, id, pending.agentId);
                                void writeLine({ type: 'frame', frame: { ...pending, eventId: `${eventsSub.token}.${id}` } });
                            }
                            return;
                        }
                        if (event.type !== 'unshared')
                            return;
                        if (eventsSub.historyLeg !== undefined) {
                            // An address exposes only its immediate parent. Rotate the leg
                            // on every unshare to cover deeper inherited authorization.
                            eventsSub.historyLeg = randomBytes(16).toString('hex');
                            // Publish the ALREADY-rotated share epoch (the install-level
                            // table listener runs first — share-store listeners are
                            // Set-ordered and it was installed first — so by the time this
                            // per-stream subscriber sees the event the epoch has turned).
                            // Never rotate here: several legs may be live on one unshare,
                            // and each must name the SAME epoch the next `history-ready`
                            // carries. The sub-client opens its post-unshare route from
                            // THIS frame, so the field must not read as legacy.
                            void writeLine({ type: 'frame', frame: {
                                    type: 'history-unshared', sessionId: event.sessionId, leg: eventsSub.historyLeg,
                                    shareEpoch, historyPageVersion: eventsSub.historyPageVersion,
                                } });
                        }
                        for (const [eventId, agentId] of [...eventsSub.events]) {
                            if (isAccessible(agentId))
                                continue;
                            eventsSub.events.delete(eventId);
                            void writeLine({
                                type: 'frame',
                                frame: { type: 'cancel', eventId: `${eventsSub.token}.${eventId}` },
                            });
                        }
                    });
                }
                else {
                    for (const id of decision.sessionIds)
                        viewers.set(id, (viewers.get(id) ?? 0) + 1);
                    unsubscribe = store.subscribe((event) => {
                        if (event.type !== 'unshared' || finished || clientGone)
                            return;
                        if (decision.sessionIds.every(isAccessible) && [...followedReferences].every(isAccessible))
                            return;
                        closeWith({
                            type: 'error',
                            error: {
                                code: 'unshared',
                                message: `shared session ${event.sessionId} was unshared (${event.reason})`,
                                reason: event.reason,
                            },
                        });
                        hangUp.abort();
                    });
                }
                const filterFrame = eventsSub !== undefined
                    ? (frame) => filterEventsFrame(eventsSub, frame)
                    : decision.filter === 'workspace'
                        ? (frame) => filterWorkspaceFrame(frame, isAccessible)
                        : decision.filter === 'control'
                            ? (frame) => filterControlFrame(frame, isAccessible)
                            : decision.filter === 'forge-states'
                                ? (frame) => forgeState.filterUpstreamFrame(frame, isAccessible)
                                : decision.filter === 'session-status'
                                    ? (frame) => sessionStatusFilter(frame)
                                    : batchOwners !== undefined
                                        ? (frame) => filterJobBatchFrame(frame, batchOwners)
                                        : namespace === 'job' && method === 'list'
                                            ? (frame) => filterJobListFrame(frame, ownerSessionIdOf(args))
                                            : (frame) => frame;
                // Recheck inherited access at publication, including after async gzip.
                // An unshare event also terminates the stream immediately while idle.
                const prepareBatch = !batchOwners && !draftFollow ? undefined : (current) => {
                    if (decision.sessionIds.every(isAccessible) && (!draftFollow || (authenticatedRelaySession(req) === draftMux &&
                        isPlainObject(current) && isPlainObject(current.frame) && current.frame.sessionId === decision.sessionIds[0] &&
                        [...followedReferences].every(isAccessible))))
                        return current;
                    closeWith({ type: 'error', error: { code: 'unshared' } });
                    hangUp.abort();
                    return null;
                };
                const killThisStream = () => {
                    hangUp.abort();
                    const reason = serverClosedReason;
                    closeWith(reason === null || reason === ''
                        ? { type: 'error', error: { code: 'server-restart' } }
                        : { type: 'error', error: { code: 'server-restart', message: reason } });
                };
                openStreamKills.add(killThisStream);
                extension?.signal.addEventListener('abort', killThisStream, { once: true });
                tableUnsubscribers.add(unsubscribe);
                const firstInaccessible = decision.sessionIds.find((id) => !isAccessible(id));
                const restartReason = serverClosedReason;
                try {
                    if (restartReason !== null || extension?.signal.aborted) {
                        killThisStream();
                    }
                    else if (firstInaccessible !== undefined) {
                        hangUp.abort();
                        closeWith(unsharedBeforeOpen(firstInaccessible));
                    }
                    else {
                        if (forgeState !== undefined) {
                            companionAbort = new AbortController();
                            if (hangUp.signal.aborted)
                                companionAbort.abort();
                            else
                                hangUp.signal.addEventListener('abort', () => companionAbort?.abort(), { once: true });
                            try {
                                const listValue = await gateway.invoke(withPeer({
                                    namespace: 'session',
                                    method: 'list',
                                    args: { _request: {} },
                                    signal: companionAbort.signal,
                                }, options.getPeer));
                                forgeState.seedFromSessionList(listValue);
                            }
                            catch {
                            }
                            void (async () => {
                                try {
                                    const ctrl = await gateway.stream(withPeer({
                                        namespace: 'session',
                                        method: 'control',
                                        args: {},
                                        signal: companionAbort.signal,
                                    }, options.getPeer));
                                    for await (const cf of ctrl) {
                                        if (finished || clientGone || companionAbort.signal.aborted)
                                            break;
                                        for (const out of forgeState.applyControlFrame(cf, isAccessible)) {
                                            void writeLine({ type: 'frame', frame: out });
                                        }
                                    }
                                }
                                catch {
                                }
                            })();
                        }
                        const iterable = eventsSub !== undefined
                            ? await openEventsStream(hangUp.signal)
                            : attestedFollow !== undefined
                                ? attestedFollow(followRequest, hangUp.signal, followAuthorized)
                                : await gateway.stream(withPeer({
                                    namespace,
                                    method,
                                    args: batchOwners ? { request: { sessionIds: decision.sessionIds } } : args,
                                    signal: hangUp.signal,
                                    ...(uplinkQueue !== undefined ? { uplink: uplinkQueue } : {}),
                                    ...(uplinkWindow !== undefined ? { uplinkWindow } : {}),
                                }, options.getPeer));
                        let isFirstFrame = true;
                        for await (const frame of iterable) {
                            if (finished || clientGone)
                                break;
                            if (namespace === 'job' && method === 'list')
                                rememberJobs(ownerSessionIdOf(args), frame);
                            applyToState?.(frame);
                            const filtered = filterFrame(frame);
                            if (filtered === null)
                                continue;
                            if (draftFollow && isPlainObject(filtered) && typeof filtered.document === 'string') {
                                followedReferences.clear();
                                mapDraftReferences(filtered.document, id => { followedReferences.add(id); return id; });
                            }
                            if (eventsSub?.historyService !== undefined && eventsSub.historyLeg === undefined &&
                                isPlainObject(filtered) && filtered.type === 'ready' && eventsSub.clientId !== undefined &&
                                options.getHistoryWindowService?.() === eventsSub.historyService) {
                                eventsSub.historyLeg = randomBytes(16).toString('hex');
                                await writeLine({ type: 'frame', frame: { type: 'history-ready', leg: eventsSub.historyLeg, shareEpoch,
                                        historyPageVersion: eventsSub.historyPageVersion } });
                            }
                            let outFrame = filtered;
                            if (isFirstFrame) {
                                isFirstFrame = false;
                                if (streamKnownCursor !== undefined) {
                                    const evaluated = evaluateKnownCursor(filtered, streamKnownCursor);
                                    if (evaluated.mode !== 'full') {
                                        outFrame = { type: 'snapshot-sync', ...evaluated };
                                    }
                                }
                            }
                            await writeLine({ type: 'frame', frame: outFrame }, false, prepareVerifiedFrame ?? sessionStatusPrepare ?? prepareBatch);
                        }
                        if (historyLeg !== undefined && currentHistoryLeg(req, device, body.historyEventLeg) !== historyLeg)
                            historyRouteChanged();
                        else
                            closeWith({ type: 'end' });
                    }
                }
                catch (error) {
                    if (historyLeg !== undefined && currentHistoryLeg(req, device, body.historyEventLeg) !== historyLeg) {
                        historyRouteChanged();
                    }
                    else if (hangUp.signal.aborted || clientGone) {
                        // The abort a hang-up (or an unshare kill) sends into the
                        // iterator surfaces as gateway/cancelled — that is the stream's
                        // DOCUMENTED normal end, swallowed whole.
                        closeWith(null);
                    }
                    else {
                        closeWith({ type: 'error', error: errorEnvelopeOf(error).error });
                    }
                }
                finally {
                    historyLeg?.historySignal?.removeEventListener('abort', historyRouteChanged);
                    if (eventsSub?.historyService !== undefined)
                        hangUp.abort();
                    companionAbort?.abort();
                    openStreamKills.delete(killThisStream);
                    extension?.signal.removeEventListener('abort', killThisStream);
                    clearInterval(heartbeat);
                    unsubscribe();
                    tableUnsubscribers.delete(unsubscribe);
                    if (uplinkStreamId !== undefined)
                        liveUplinkStreams.delete(uplinkStreamId);
                    uplinkQueue?.close();
                    if (eventsSub !== undefined) {
                        liveEventSubscriptions.delete(eventsSub);
                        eventsSub.events.clear();
                    }
                    res.off('close', onClientGone);
                    res.off('error', onClientGone);
                    if (decision.filter === undefined) {
                        for (const id of decision.sessionIds) {
                            const remaining = (viewers.get(id) ?? 1) - 1;
                            if (remaining <= 0)
                                viewers.delete(id);
                            else
                                viewers.set(id, remaining);
                        }
                    }
                }
            }
            catch (error) {
                failed = true;
                throw error;
            }
            finally {
                ticket.release();
                trace?.release(failed);
            }
            return;
        }
        responseJson(res, 404, { ok: false, error: { code: 'not-found' } });
    };
    handle.viewerCount = (sessionId) => viewers.get(sessionId) ?? 0;
    handle.invalidateHistoryPages = (sessionId) => {
        for (const invalidate of pendingHistoryPages.get(sessionId) ?? [])
            invalidate();
        for (const subscription of liveEventSubscriptions)
            subscription.publishHistoryRewind?.(sessionId);
    };
    handle.closeAll = (reason) => {
        titleLifetime.abort();
        for (const pending of pendingHistoryPages.values())
            for (const invalidate of pending)
                invalidate();
        pendingHistoryPages.clear();
        asyncCompact.close();
        // Detach EVERY share-table listener first (T43-B): after this point the
        // dead handler must not be reached by any share/unshare — not even by a
        // stream whose pump is parked on a full socket buffer and whose own
        // teardown still awaits the 'close' the kills below cause. Calling an
        // unsubscribe twice is a no-op, so the pumps' finallys stay honest.
        for (const detach of [...tableUnsubscribers])
            detach();
        tableUnsubscribers.clear();
        for (const sub of liveEventSubscriptions) {
            sub.clientId = undefined;
            sub.events.clear();
        }
        liveEventSubscriptions.clear();
        for (const entry of liveUplinkStreams.values())
            entry.queue.close();
        liveUplinkStreams.clear();
        serverClosedReason = typeof reason === 'string' ? reason : '';
        for (const kill of [...openStreamKills])
            kill();
        openStreamKills.clear();
    };
    return handle;
}
function ownerSessionIdOf(args) {
    const request = isPlainObject(args) ? args.request : undefined;
    return isPlainObject(request) && typeof request.sessionId === 'string' ? request.sessionId : '';
}
export { SESSION_REFERENCE_URI, collectReferenceTexts, decodeSessionReferenceUri, encodeSessionReferenceUri, mapReferenceTexts, } from './session-reference.js';
function referencedSessionIds(namespace, method, args) {
    const ids = [];
    for (const text of collectReferenceTexts(namespace, method, args)) {
        for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
            const id = decodeSessionReferenceUri(match[1] ?? match[2]);
            if (id !== undefined)
                ids.push(id);
        }
    }
    return ids;
}
function filterAccessibleCandidateRows(value, isAccessible) {
    if (!Array.isArray(value))
        return [];
    return value.filter((row) => isPlainObject(row) && typeof row.sessionId === 'string' && isAccessible(row.sessionId));
}
function hangUpOf(res) {
    const controller = new AbortController();
    res.once('close', () => {
        if (!res.writableEnded)
            controller.abort();
    });
    return controller.signal;
}
//# sourceMappingURL=relay-server.js.map