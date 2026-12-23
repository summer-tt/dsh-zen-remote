import { NewConversationError } from './index.js';
export const DRAFT_PERMISSION_CATALOG = 'draftPermissionCatalog';
export function isDraftPermissionName(value) {
    return typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(value);
}
export function parseDraftPermissionAddress(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1
        || !('workspaceId' in value) || typeof value.workspaceId !== 'string'
        || value.workspaceId.length > 256 || value.workspaceId.trim() === '') {
        throw new NewConversationError(400, 'bad-request', 'Invalid draft permission catalog address');
    }
    return { workspaceId: value.workspaceId };
}
export function parseDraftPermissionOptions(value) {
    if (value === null || typeof value !== 'object' || !('options' in value) || !Array.isArray(value.options))
        return [];
    return value.options.slice(0, 64).flatMap((row) => {
        if (row === null || typeof row !== 'object' || !('value' in row) || !isDraftPermissionName(row.value)
            || !('name' in row) || typeof row.name !== 'string' || row.name.length > 256)
            return [];
        const description = 'description' in row && typeof row.description === 'string' ? row.description.slice(0, 1000) : undefined;
        return [{ value: row.value, name: row.name, ...(description === undefined ? {} : { description }),
                ...('fullAccess' in row && row.fullAccess === true ? { fullAccess: true } : {}) }];
    });
}
export function parseDraftPermissionCatalog(value) {
    const options = parseDraftPermissionOptions(value);
    const defaultPreset = value !== null && typeof value === 'object' && 'defaultPreset' in value && options.some(option => option.value === value.defaultPreset)
        ? value.defaultPreset : undefined;
    return { options, ...(defaultPreset === undefined ? {} : { defaultPreset }) };
}
/** On a blank Session only the missing selection or the single default pinned by
 * agent/created may be initialized. A later edit, even back to the default, wins. */
async function preparePermission(session, service, preset, defaultPreset) {
    const log = session;
    const end = log.seq;
    const events = await log.readEvents();
    const changes = events.filter(event => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type));
    const pinned = defaultPreset !== undefined && changes.length === 3 && changes[0].type === 'permission/preset'
        && changes[0].data.preset === defaultPreset && changes[1].type === 'sandbox/mode' && changes[2].type === 'approval/policy';
    return (phase) => {
        if (changes.length !== 0 && service.current(session) === preset)
            return;
        const fresh = phase === 'publish' && changes.length === 0;
        if (log.seq !== end || (!fresh && !(pinned && service.current(session) === defaultPreset))) {
            throw new NewConversationError(409, 'draft-permission-changed', 'The reserved session permission changed before the first message');
        }
        service.set(session, preset);
        if (service.current(session) !== preset) {
            throw new NewConversationError(409, 'draft-permission-changed', 'The Host did not apply the requested permission');
        }
    };
}
function isFullAccess(spec) {
    return spec.sandbox === 'danger-full-access' && spec.approval === 'never';
}
export function createDraftPermissionPolicy(getPresets, hasWorkspace) {
    const discover = (device, workspaceId) => {
        if (!device)
            throw new NewConversationError(403, 'forbidden', 'An authenticated device is required');
        if (!hasWorkspace(workspaceId))
            throw new NewConversationError(404, 'workspace-not-found', 'The selected workspace does not exist');
        const service = getPresets();
        if (typeof service?.catalog !== 'function' || typeof service.resolve !== 'function'
            || typeof service.current !== 'function' || typeof service.set !== 'function') {
            throw new NewConversationError(409, 'draft-permissions-unsupported', 'The selected Host does not support explicit draft permissions');
        }
        return { service, ...parseDraftPermissionCatalog(service.catalog()) };
    };
    return {
        async catalog(device, workspaceId) {
            const { service, options, defaultPreset } = discover(device, workspaceId);
            return { ...(defaultPreset === undefined ? {} : { defaultPreset }), options: options.map(option => option.value !== 'danger-full-access' && isFullAccess(service.resolve(option.value))
                    ? { ...option, fullAccess: true } : option) };
        },
        async resolve(device, workspaceId, preset) {
            const result = discover(device, workspaceId);
            if (!result.options.some(option => option.value === preset))
                throw new NewConversationError(403, 'draft-permission-denied', 'This permission preset is not available on the selected Host');
            const spec = result.service.resolve(preset);
            return {
                fullAccess: isFullAccess(spec),
                prepare(session) { return preparePermission(session, result.service, preset, result.defaultPreset); },
                matches(session) { return result.service.current(session) === preset; },
            };
        },
    };
}
//# sourceMappingURL=draft-permissions.js.map