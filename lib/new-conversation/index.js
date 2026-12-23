import { isDraftPermissionName } from './draft-permissions.js';
import { ConversationJournal, digest, isManagedConversation } from './journal.js';
import { createSessionControlsReader } from './magpie.js';
import { parseDraftControlSelection, parseDraftModelControls } from './model-controls.js';
import { MAX_DRAFT_IMAGE_BYTES } from '../upload-limits.js';
import { DRAFT_IMAGE_LIMIT, DRAFT_IMAGE_NAME_LIMIT, isDraftImageMediaType } from '../client-data/draft-images.js';
export { isManagedConversation } from './journal.js';
export { saveRecentConversationHost } from './preferences.js';
export class NewConversationError extends Error {
    status;
    code;
    constructor(status, code, message, options) {
        super(message, options);
        this.name = 'NewConversationError';
        this.status = status;
        this.code = code;
    }
}
function record(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function validString(value, limit) {
    return typeof value === 'string' && value.length <= limit && value.trim().length > 0;
}
function hasOnly(value, fields) {
    return Object.keys(value).every(key => fields.includes(key));
}
function parseDraftImages(input, fail) {
    if (input === undefined)
        return [];
    if (!Array.isArray(input) || input.length > DRAFT_IMAGE_LIMIT)
        return fail();
    let totalBytes = 0;
    return input.map((image) => {
        if (!record(image) || !hasOnly(image, ['type', 'mediaType', 'data', 'name']))
            return fail();
        const { type, mediaType, data, name } = image;
        if (type !== 'image' || !isDraftImageMediaType(mediaType) || typeof data !== 'string'
            || data.length === 0 || data.length > 4 * Math.ceil((MAX_DRAFT_IMAGE_BYTES - totalBytes) / 3)
            || (name !== undefined && !validString(name, DRAFT_IMAGE_NAME_LIMIT)))
            return fail();
        const bytes = Buffer.from(data, 'base64');
        totalBytes += bytes.length;
        if (bytes.length === 0 || totalBytes > MAX_DRAFT_IMAGE_BYTES || bytes.toString('base64') !== data)
            return fail();
        return { type, mediaType, data, ...(name === undefined ? {} : { name }) };
    });
}
/** Parse the complete request before invoking any Host operations. */
export function parseNewConversationRequest(input) {
    const fail = () => {
        throw new NewConversationError(400, 'bad-request', 'Invalid new conversation request');
    };
    if (!record(input) || !hasOnly(input, ['workspaceId', 'creationRequestId', 'requestId', 'model', 'modelControls', 'text', 'images', 'agentPreset', 'permissionPreset', 'clientTimeZone']))
        return fail();
    const { workspaceId, creationRequestId, requestId, model, text, agentPreset, permissionPreset, clientTimeZone } = input;
    const modelControls = parseDraftControlSelection(input.modelControls);
    if (input.modelControls !== undefined && modelControls === undefined)
        return fail();
    if (!validString(workspaceId, 256) || !validString(creationRequestId, 128) || !validString(requestId, 128)
        || typeof text !== 'string' || text.length > 256 * 1024 || Buffer.byteLength(text, 'utf8') > 256 * 1024
        || (permissionPreset !== undefined && !isDraftPermissionName(permissionPreset))
        || (agentPreset !== undefined && !validString(agentPreset, 256))
        || (clientTimeZone !== undefined && !validString(clientTimeZone, 128))
        || !record(model) || !hasOnly(model, ['provider', 'model', 'reasoningEffort'])
        || !validString(model.provider, 256) || !validString(model.model, 256)
        || (model.reasoningEffort !== undefined && !validString(model.reasoningEffort, 256)))
        return fail();
    if (clientTimeZone !== undefined) {
        try {
            if (clientTimeZone !== 'UTC' && !clientTimeZone.includes('/'))
                return fail();
            new Intl.DateTimeFormat('en', { timeZone: clientTimeZone });
        }
        catch {
            return fail();
        }
    }
    const images = parseDraftImages(input.images, fail);
    if (text.trim() === '' && images.length === 0)
        return fail();
    return {
        workspaceId, creationRequestId, requestId, text,
        ...(images.length === 0 ? {} : { images }),
        ...(modelControls === undefined ? {} : { modelControls }),
        model: { provider: model.provider, model: model.model, ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }) },
        ...(agentPreset === undefined ? {} : { agentPreset }),
        ...(permissionPreset === undefined ? {} : { permissionPreset }),
        ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
    };
}
/** Own new-conversation submission until DSH has durably accepted its first prompt. */
export class NewConversationHost {
    submissions = new Map();
    lifetime = new AbortController();
    readSessionControls;
    services;
    constructor(services) {
        this.services = services;
        this.readSessionControls = createSessionControlsReader(() => services.get('connection'));
    }
    /** Revoke this generation's admission and sharing hooks. Core owns accepted prompts. */
    dispose() {
        this.lifetime.abort();
    }
    assertActive() {
        if (this.lifetime.signal.aborted || this.services.isActive?.() === false) {
            throw new NewConversationError(503, 'host-unavailable', 'The new conversation service has stopped');
        }
    }
    isManaged(sessionId) {
        return isManagedConversation(sessionId);
    }
    async describeModelControls(address) {
        const controls = this.draftModelControls();
        if (controls === undefined)
            return {};
        if (address.workspaceId !== undefined)
            this.workspace(address.workspaceId);
        await this.resolvePreset(address.agentPreset);
        const model = { provider: address.provider, model: address.model };
        const value = parseDraftModelControls(controls.describe(model));
        if (value === undefined)
            throw new NewConversationError(502, 'invalid-reply', 'The Host returned invalid draft model controls');
        return value;
    }
    /** `scope` is supplied by the authenticated server call site, independently of the wire request. */
    async submit(scope, input, options = {}) {
        this.assertActive();
        const request = parseNewConversationRequest(input);
        if (scope.length === 0)
            throw new NewConversationError(403, 'forbidden', 'New conversation caller is unavailable');
        const key = digest([scope, request.creationRequestId]);
        const prior = this.submissions.get(key) ?? Promise.resolve();
        const operation = prior.then(() => this.process(key, request, options));
        const settled = operation.then(() => undefined, () => undefined);
        this.submissions.set(key, settled);
        try {
            return await operation;
        }
        finally {
            if (this.submissions.get(key) === settled)
                this.submissions.delete(key);
        }
    }
    async process(key, request, options) {
        const { permissionPreset } = request;
        const resolvePermission = permissionPreset === undefined ? undefined : async () => {
            if (options.resolvePermission === undefined)
                throw new NewConversationError(403, 'draft-permission-denied', 'Explicit draft permission is unavailable');
            return options.resolvePermission(request.workspaceId, permissionPreset);
        };
        const authorize = (phase = 'admission') => {
            this.assertActive();
            return options.authorize?.(phase);
        };
        await authorize();
        await resolvePermission?.();
        this.assertActive();
        this.workspace(request.workspaceId);
        const journal = new ConversationJournal(this.services.journalDirectory, key);
        // Preserve the fingerprint of text-only reservations made by earlier versions.
        const fingerprint = digest([request.workspaceId, request.requestId, request.model.provider, request.model.model,
            request.model.reasoningEffort, request.text, request.agentPreset, request.clientTimeZone,
            ...(request.images === undefined ? [] : [request.images]),
            ...(request.modelControls === undefined ? [] : [{ modelControls: request.modelControls }]),
            ...(request.permissionPreset === undefined ? [] : [{ permissionPreset: request.permissionPreset }])]);
        let reservation = await journal.reservation();
        if (reservation === undefined) {
            this.controller();
            await this.validateModel(request.model, request.images !== undefined);
            const preset = await this.resolvePreset(request.agentPreset);
            await authorize();
            this.assertActive();
            if (request.modelControls !== undefined)
                this.applyDraftModelControls(request.model, request.modelControls);
            reservation = await journal.reserve(fingerprint, preset?.id);
        }
        if (reservation.fingerprint !== fingerprint) {
            throw new NewConversationError(409, 'creation-conflict', 'The creation request ID already belongs to different input');
        }
        const { sessionId } = reservation;
        if (await journal.has('prompt')) {
            const saved = await this.service('sessionPersistence', ['stat']).stat(sessionId);
            const workspace = this.workspace(request.workspaceId);
            if (saved === undefined || !workspace.sessionIds.includes(sessionId)) {
                throw new NewConversationError(409, 'session-unavailable', 'The accepted session is unavailable in this workspace');
            }
            await this.validateSession(saved.header, workspace, reservation);
        }
        else {
            await authorize();
            this.assertActive();
            await this.admit(request, reservation, authorize, resolvePermission);
            // The Core receipt includes the persistence acknowledgement, even on replay.
            await journal.mark('prompt');
        }
        if (options.confirmShare !== undefined) {
            this.assertActive();
            const shareState = await journal.has('shared') ? 'confirmed'
                : await journal.mark('sharing') ? 'initial' : 'recovering';
            const pending = authorize('share');
            if (pending !== undefined)
                await pending;
            this.assertActive();
            await options.confirmShare(sessionId, shareState);
            if (shareState !== 'confirmed')
                await journal.mark('shared');
        }
        return { sessionId };
    }
    controller() {
        const controller = this.services.get('sessionController');
        if (typeof controller?.admitFirstPrompt !== 'function') {
            throw new NewConversationError(503, 'first-prompt-unsupported', 'Upgrade the selected Host to a DSH Core with sessionController.admitFirstPrompt');
        }
        return controller;
    }
    async admit(request, reservation, authorize, resolvePermission) {
        const { sessionId, agentPreset } = reservation;
        const { workspaceId, requestId, model, modelControls, clientTimeZone } = request;
        const content = [];
        if (request.text.trim() !== '')
            content.push({ type: 'text', text: request.text });
        content.push(...(request.images ?? []));
        let initialized = false;
        let checkPermission;
        const checkAdmission = () => {
            this.assertActive();
            checkPermission?.();
        };
        try {
            const receipt = await this.controller().admitFirstPrompt({
                sessionId, workspaceId, ...(agentPreset === undefined ? {} : { agentPreset }),
                initialModelSelection: model,
                prompt: { requestId, content, ...(clientTimeZone === undefined ? {} : { clientTimeZone }) },
            }, {
                authorize() {
                    // Keep the relay's final revocation check in the same call stack as enqueue.
                    const pending = authorize();
                    if (pending !== undefined)
                        return Promise.resolve(pending).then(checkAdmission);
                    checkAdmission();
                },
                beforePublish: async (session) => {
                    const permission = await resolvePermission?.();
                    const apply = await permission?.prepare(session);
                    await authorize();
                    this.assertActive();
                    apply?.('publish');
                    if (modelControls !== undefined)
                        this.applyDraftModelControls(model, modelControls, sessionId);
                    initialized = true;
                },
                beforePrompt: async (session) => {
                    const permission = await resolvePermission?.();
                    await authorize();
                    this.assertActive();
                    if (permission !== undefined) {
                        // Publication may pin a default even when the requested preset initially matched.
                        if (!permission.matches(session)) {
                            const apply = await permission.prepare(session);
                            await authorize();
                            this.assertActive();
                            apply('prompt');
                        }
                        checkPermission = () => {
                            if (!permission.matches(session)) {
                                throw new NewConversationError(409, 'draft-permission-changed', 'The reserved session permission changed before the first message');
                            }
                        };
                        checkPermission();
                    }
                    if (modelControls !== undefined) {
                        if (!initialized)
                            this.applyDraftModelControls(model, modelControls, sessionId);
                        await this.verifyDraftModelControls(model, modelControls, sessionId);
                    }
                },
            });
            if (receipt?.accepted !== true || receipt.sessionId !== sessionId || typeof receipt.replayed !== 'boolean') {
                throw new NewConversationError(502, 'prompt-unconfirmed', 'The Host did not confirm prompt acceptance');
            }
        }
        catch (cause) {
            if (!record(cause) || cause.isDSHRemoteError !== true)
                throw cause;
            switch (cause.code) {
                case 'session/attachment-invalid': {
                    if (request.images === undefined)
                        throw cause;
                    const code = record(cause.details) && cause.details.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES'
                        ? 'draft-model-no-images' : 'draft-image-invalid';
                    throw new NewConversationError(422, code, 'DSH rejected the draft image input', { cause });
                }
                case 'session/model-unavailable':
                    throw new NewConversationError(409, 'model-unavailable', 'The selected model or reasoning effort is unavailable on this Host', { cause });
                case 'workspace/not-found':
                    throw new NewConversationError(404, 'workspace-not-found', 'The selected workspace does not exist', { cause });
                case 'session/not-found':
                    throw new NewConversationError(409, 'session-unavailable', 'The reserved session is unavailable', { cause });
                case 'session/agent-busy':
                case 'session/writer-held':
                    throw new NewConversationError(409, 'session-in-use', 'The reserved session is in use', { cause });
                case 'session/prompt-receipt-not-found':
                    throw new NewConversationError(502, 'prompt-unconfirmed', 'The Host did not confirm prompt acceptance', { cause });
                case 'agent-preset/invalid':
                case 'agent-preset/no-default':
                case 'agent-preset/not-found':
                    throw new NewConversationError(409, 'preset-unavailable', 'The selected Agent preset is unavailable', { cause });
                case 'session/conflict':
                case 'agent-preset/conflict':
                case 'session/reuse-conflict':
                    throw new NewConversationError(409, 'session-conflict', 'The reserved session cannot be reused', { cause });
                case 'session/workspace-attach-failed':
                case 'session/prompt-persistence-uncertain':
                    throw new NewConversationError(503, 'persistence-unavailable', 'The Host did not confirm session persistence', { cause });
                default: throw cause;
            }
        }
    }
    async validateSession(header, workspace, reservation) {
        let cwd = workspace.path;
        if (header.cwd !== cwd && this.services.get('fs') !== undefined) {
            const fs = this.service('fs', ['resolve', 'processPath']);
            cwd = fs.processPath(await fs.resolve(cwd));
        }
        if (header.id !== reservation.sessionId || header.cwd !== cwd || header.agentPreset !== reservation.agentPreset
            || header.origin !== undefined || header.parentSession !== undefined || header.isSeeded === true) {
            throw new NewConversationError(409, 'session-conflict', 'The reserved session does not match the workspace and preset');
        }
        if (this.service('workspaceRegistry', ['get']).archivedSessionIds.includes(header.id)) {
            throw new NewConversationError(409, 'session-unavailable', 'The reserved session has been archived');
        }
    }
    workspace(workspaceId) {
        const workspace = this.service('workspaceRegistry', ['get']).get(workspaceId);
        if (workspace === undefined)
            throw new NewConversationError(404, 'workspace-not-found', 'The selected workspace does not exist');
        return workspace;
    }
    async validateModel(model, hasImages) {
        const llm = this.service('llm', ['listModels', 'resolveCallConfig']);
        let modalities;
        try {
            if (!(await llm.listModels(model.provider)).some(candidate => candidate.id === model.model)) {
                throw new Error('Model is absent from the provider catalog');
            }
            await llm.resolveCallConfig(model);
            if (hasImages)
                modalities = (await llm.resolveModelInfo?.(model.provider, model.model))?.inputModalities;
        }
        catch (cause) {
            throw new NewConversationError(409, 'model-unavailable', 'The selected model or reasoning effort is unavailable on this Host', { cause });
        }
        if (modalities !== undefined && !modalities.includes('image')) {
            throw new NewConversationError(422, 'draft-model-no-images', 'The selected model does not support image input');
        }
    }
    draftModelControls() {
        if (this.services.get('magpieDraftModelControls') === undefined)
            return undefined;
        return this.service('magpieDraftModelControls', ['describe', 'validate', 'initialize']);
    }
    async verifyDraftModelControls(model, controls, sessionId) {
        const current = await this.readSessionControls({ sessionId, provider: model.provider, model: model.model }, this.lifetime.signal)
            .catch(cause => {
            this.assertActive();
            throw new NewConversationError(503, 'draft-model-controls-unavailable', 'Could not read the session model controls', { cause });
        });
        if (current === undefined)
            throw new NewConversationError(503, 'draft-model-controls-unavailable', 'The Host did not confirm the session model controls');
        if ((controls.speed !== undefined && current.speed?.value !== controls.speed)
            || (controls.contextWindow !== undefined && current.contextWindow?.value !== controls.contextWindow)) {
            throw new NewConversationError(409, 'draft-model-controls-invalid', 'The session model controls changed before the first message');
        }
    }
    applyDraftModelControls(model, controls, sessionId) {
        const service = this.draftModelControls();
        if (service === undefined)
            throw new NewConversationError(409, sessionId === undefined ? 'draft-model-controls-unsupported' : 'draft-model-controls-unavailable', 'The Host has no draft model controls service');
        try {
            const input = { provider: model.provider, model: model.model, controls };
            if (sessionId === undefined)
                service.validate(input);
            else
                service.initialize({ ...input, sessionId });
        }
        catch (cause) {
            if (record(cause) && cause.code === 'draft-model-controls-invalid') {
                throw new NewConversationError(409, sessionId === undefined ? 'draft-model-controls-rejected' : 'draft-model-controls-invalid', 'The selected draft controls are no longer available on the Host', { cause });
            }
            throw cause;
        }
    }
    async resolvePreset(id) {
        const presets = this.presets();
        if (presets === undefined && id === undefined)
            return undefined;
        try {
            const preset = await presets?.resolve(id);
            if (preset !== undefined && preset.broken === undefined)
                return preset;
        }
        catch (cause) {
            throw new NewConversationError(409, 'preset-unavailable', 'The selected Agent preset is unavailable', { cause });
        }
        throw new NewConversationError(409, 'preset-unavailable', 'The selected Agent preset is unavailable');
    }
    presets() {
        if (this.services.get('agentPresets') === undefined)
            return undefined;
        return this.service('agentPresets', ['resolve']);
    }
    service(name, methods) {
        const service = this.services.get(name);
        if (!record(service) || methods.some(method => typeof service[String(method)] !== 'function')) {
            throw new NewConversationError(503, 'host-unavailable', `New conversations require the Host ${name} service`);
        }
        return service;
    }
}
//# sourceMappingURL=index.js.map