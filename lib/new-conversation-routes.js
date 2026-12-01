import { DRAFT_PERMISSION_CATALOG, parseDraftPermissionAddress, parseDraftPermissionOptions } from './new-conversation/draft-permissions.js';
import { ClientRouteError, requireSessionHostRelay } from './client-routes.js';
import { responseJson, sameOriginPost } from './http.js';
import { NewConversationError, parseNewConversationRequest } from './new-conversation/index.js';
import { DRAFT_FILE_CANDIDATES_METHOD, draftFileCandidateRows, draftFileCandidatesUnsupported, parseDraftFileCandidatesRequest, } from './new-conversation/draft-file-candidates.js';
import { DRAFT_SKILL_CANDIDATES_METHOD, draftSkillRows, draftSkillsUnsupported, parseDraftSkillRequest } from './new-conversation/draft-skill-candidates.js';
import { DRAFT_MODEL_CONTROLS_METHOD, parseDraftControlsAddress, parseDraftModelControls } from './new-conversation/model-controls.js';
import { RelayError } from './relay-client.js';
import { SESSION_REFERENCE_URI, decodeSessionReferenceUri, encodeSessionReferenceUri } from './session-reference.js';
import { fromVirtual, toVirtual } from './virtual-id.js';
import { MAX_DRAFT_REQUEST_BYTES } from './upload-limits.js';
export const NEW_CONVERSATION_ROUTE = '/_dsh/zen-remote/new-conversation';
async function bodyOf(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_DRAFT_REQUEST_BYTES)
            throw new NewConversationError(413, 'body-too-large', 'The draft is too large');
        chunks.push(bytes);
    }
    try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof data === 'object' && data !== null && !Array.isArray(data))
            return data;
    }
    catch { /* Report the same error for malformed JSON. */ }
    throw new NewConversationError(400, 'bad-request', 'Expected a JSON object');
}
function translatedPrompt(text, hostId) {
    for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
        const uri = match[1] ?? match[2];
        const id = decodeSessionReferenceUri(uri);
        if (id === undefined)
            continue;
        const virtual = fromVirtual(id);
        if (virtual === undefined && hostId === 'local')
            continue;
        if (virtual === undefined || virtual.serverId !== hostId)
            throw new NewConversationError(400, 'remote-mismatch', 'The draft references a different Host');
        text = text.replaceAll(uri, encodeSessionReferenceUri(virtual.id));
    }
    return text;
}
async function submitRemote(options, hostId, request) {
    const pool = options.getPool();
    const text = translatedPrompt(request.text, hostId);
    const hasReferences = text !== request.text;
    if ((request.permissionPreset !== undefined || request.modelControls !== undefined || hasReferences) && pool?.getByServerId(hostId)?.identityPending === true) {
        throw new ClientRouteError(503, 'remote-connecting', 'Waiting for the selected Host');
    }
    const relay = requireSessionHostRelay(pool, hostId);
    if (relay.handshakeInfo?.supportsCreateDraft !== true) {
        throw new NewConversationError(409, 'remote-unsupported', 'The selected Host does not support this new conversation flow');
    }
    if (request.permissionPreset !== undefined && relay.handshakeInfo.supportsDraftPermissions !== true) {
        throw new NewConversationError(409, 'draft-permissions-unsupported', 'The selected Host does not support explicit draft permissions');
    }
    if (request.images !== undefined && relay.handshakeInfo.supportsCreateDraftImages !== true) {
        throw new NewConversationError(409, 'draft-images-unsupported', 'The selected Host does not support images in a new conversation');
    }
    if (request.modelControls !== undefined && relay.handshakeInfo.supportsDraftModelControls !== true) {
        throw new NewConversationError(409, 'draft-model-controls-unsupported', 'The selected Host cannot apply draft model controls');
    }
    if (hasReferences && relay.handshakeInfo.supportsDraftSessionReferences !== true) {
        throw new NewConversationError(409, 'references-require-session', 'Send Session references after creating the remote conversation');
    }
    const result = await relay.invoke('session', 'createWithFirstMessage', {
        request: { ...request, text },
    });
    if (typeof result?.sessionId !== 'string' || !result.sessionId || fromVirtual(result.sessionId) !== undefined) {
        throw new NewConversationError(502, 'invalid-reply', 'The selected Host returned an invalid Session ID');
    }
    const sessionId = toVirtual(hostId, result.sessionId);
    options.onRemoteCreated(sessionId);
    return { sessionId };
}
async function lookupDraftCandidates(options, hostId, method, request, res, listLocal, filter, unsupported) {
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded)
        controller.abort(); };
    res.once('close', onClose);
    if (res.destroyed)
        onClose();
    const { signal } = controller;
    try {
        signal.throwIfAborted();
        let value;
        if (hostId === 'local') {
            value = await listLocal(signal);
        }
        else {
            const pool = options.getPool();
            if (pool?.getByServerId(hostId)?.identityPending === true) {
                throw new NewConversationError(503, 'remote-connecting', 'Waiting for the selected Host to confirm its identity');
            }
            const relay = requireSessionHostRelay(pool, hostId);
            const credentials = relay.lastHandshakeDigest;
            let interrupted = false;
            const unsubscribe = relay.subscribe(state => { if (state !== 'online')
                interrupted = true; });
            try {
                value = await relay.invoke('session', method, { request }, signal);
                const current = options.getPool()?.getByServerId(hostId);
                if (interrupted || current?.identityPending === true || current?.client !== relay ||
                    relay.state !== 'online' || relay.lastHandshakeDigest !== credentials) {
                    throw new NewConversationError(503, 'remote-binding-changed', 'The selected Host connection changed');
                }
            }
            catch (error) {
                // Older Hosts return the unregistered-method refusal for this dedicated invoke.
                if (error instanceof RelayError && (error.code === 'forbidden-method' || error.code === 'unsupported')) {
                    throw unsupported(error);
                }
                throw error;
            }
            finally {
                unsubscribe();
            }
        }
        if (!signal.aborted)
            responseJson(res, 200, { ok: true, value: filter(value) });
    }
    finally {
        res.off('close', onClose);
    }
}
async function describeDraftModelControls(options, hostId, input, res) {
    const address = parseDraftControlsAddress(input);
    if (address === undefined)
        throw new NewConversationError(400, 'bad-request', 'Invalid draft model address');
    const controller = new AbortController();
    const close = () => { if (!res.writableEnded)
        controller.abort(); };
    res.once('close', close);
    if (res.destroyed)
        close();
    try {
        controller.signal.throwIfAborted();
        let value = {};
        if (hostId === 'local')
            value = await options.describeLocalModelControls?.(address) ?? {};
        else {
            const pool = options.getPool();
            if (pool?.getByServerId(hostId)?.identityPending === true)
                throw new ClientRouteError(503, 'remote-connecting', 'Waiting for the selected Host');
            const relay = requireSessionHostRelay(pool, hostId);
            if (relay.handshakeInfo?.supportsDraftModelControls === true) {
                const credentials = relay.lastHandshakeDigest;
                let interrupted = false;
                const unsubscribe = relay.subscribe(state => { if (state !== 'online')
                    interrupted = true; });
                try {
                    value = await relay.invoke('session', DRAFT_MODEL_CONTROLS_METHOD, { request: address }, controller.signal);
                }
                finally {
                    unsubscribe();
                }
                const current = options.getPool()?.getByServerId(hostId);
                if (interrupted || current?.client !== relay || current.identityPending === true ||
                    relay.state !== 'online' || credentials !== relay.lastHandshakeDigest) {
                    throw new ClientRouteError(503, 'remote-binding-changed', 'The selected Host connection changed');
                }
            }
        }
        const result = parseDraftModelControls(value);
        if (result === undefined)
            throw new NewConversationError(502, 'invalid-reply', 'Invalid Host draft model controls');
        if (!controller.signal.aborted)
            responseJson(res, 200, { ok: true, value: result });
    }
    finally {
        res.off('close', close);
    }
}
export function createNewConversationRoute(options) {
    return async (req, res) => {
        const admission = options.admit(req);
        if ('rejection' in admission || req.headers['x-zen-remote-via'] !== undefined) {
            const status = 'rejection' in admission ? admission.rejection : 403;
            responseJson(res, status, { ok: false, error: { code: 'forbidden' } });
            return;
        }
        if (req.method === 'GET') {
            responseJson(res, 200, { ok: true, value: { lastHost: options.getRecentHost() } });
            return;
        }
        if (req.method !== 'POST' || !sameOriginPost(req)) {
            const status = req.method === 'POST' ? 403 : 405;
            responseJson(res, status, { ok: false, error: { code: status === 403 ? 'origin-rejected' : 'method-not-allowed' } });
            return;
        }
        try {
            const { hostId, request: incoming, fileCandidates, skillCandidates, modelControls, permissionCatalog, ...rest } = await bodyOf(req);
            if (typeof hostId !== 'string' || !/^(?:local|[a-f0-9]{8})$/u.test(hostId) || Object.keys(rest).length !== 0
                || [incoming, fileCandidates, skillCandidates, modelControls, permissionCatalog].filter(value => value !== undefined).length !== 1) {
                throw new NewConversationError(400, 'bad-request', 'Select the conversation Host and one draft operation');
            }
            if (permissionCatalog !== undefined) {
                const request = parseDraftPermissionAddress(permissionCatalog);
                await lookupDraftCandidates(options, hostId, DRAFT_PERMISSION_CATALOG, request, res, async () => ({ options: [] }), value => ({ options: parseDraftPermissionOptions(value) }), () => new NewConversationError(409, 'draft-permissions-unsupported', 'The selected Host does not support explicit draft permissions'));
                return;
            }
            if (fileCandidates !== undefined) {
                const request = parseDraftFileCandidatesRequest(fileCandidates);
                await lookupDraftCandidates(options, hostId, DRAFT_FILE_CANDIDATES_METHOD, request, res, signal => options.listLocalDraftFileCandidates(request, signal), value => draftFileCandidateRows(value, request.query), draftFileCandidatesUnsupported);
                return;
            }
            if (skillCandidates !== undefined) {
                const request = parseDraftSkillRequest(skillCandidates);
                await lookupDraftCandidates(options, hostId, DRAFT_SKILL_CANDIDATES_METHOD, request, res, signal => {
                    if (options.listLocalDraftSkillCandidates === undefined)
                        throw draftSkillsUnsupported();
                    return options.listLocalDraftSkillCandidates(request, signal);
                }, value => draftSkillRows(value, request), draftSkillsUnsupported);
                return;
            }
            if (modelControls !== undefined) {
                await describeDraftModelControls(options, hostId, modelControls, res);
                return;
            }
            const request = parseNewConversationRequest(incoming);
            const value = hostId === 'local'
                ? await options.submitLocal({ ...request, text: translatedPrompt(request.text, hostId) })
                : await submitRemote(options, hostId, request);
            let preferenceSaved = true;
            try {
                await options.saveRecentHost(hostId);
            }
            catch {
                preferenceSaved = false;
            }
            responseJson(res, 200, { ok: true, value: { ...value, preferenceSaved } });
        }
        catch (error) {
            if (res.destroyed)
                return;
            if (error instanceof NewConversationError || error instanceof ClientRouteError) {
                responseJson(res, error.status, { ok: false, error: { code: error.code } });
            }
            else if (error instanceof RelayError) {
                responseJson(res, error.status ?? 502, { ok: false, error: { code: error.code } });
            }
            else {
                responseJson(res, 500, { ok: false, error: { code: 'create-failed' } });
            }
        }
    };
}
//# sourceMappingURL=new-conversation-routes.js.map