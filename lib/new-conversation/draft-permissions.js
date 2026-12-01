import { readDraftGrantsFile } from './draft-grants-file.js';
import { NewConversationError } from './index.js';
export const DRAFT_PERMISSION_CATALOG = 'draftPermissionCatalog';
export const DRAFT_PERMISSION_GRANTS = 'zen-remote-draft-permission-grants.json';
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
        return [{ value: row.value, name: row.name, ...(description === undefined ? {} : { description }) }];
    });
}
/** Grants are independent of folder grants and never change the Host default. */
async function readGrants(file, device, workspaceId) {
    const rows = await readDraftGrantsFile(file);
    return new Set(rows.flatMap(row => {
        if (row === null || typeof row !== 'object' || !('device' in row) || row.device !== device
            || !('workspaceId' in row) || row.workspaceId !== workspaceId || !('presets' in row) || !Array.isArray(row.presets))
            return [];
        return row.presets.filter(isDraftPermissionName);
    }));
}
export function createDraftPermissionPolicy(file, getPresets, hasWorkspace) {
    const discover = async (device, workspaceId) => {
        if (!device || !hasWorkspace(workspaceId))
            return undefined;
        const granted = await readGrants(file, device, workspaceId);
        const service = getPresets();
        if (!hasWorkspace(workspaceId) || granted.size === 0 || typeof service?.catalog !== 'function'
            || typeof service.resolve !== 'function' || typeof service.current !== 'function' || typeof service.set !== 'function')
            return undefined;
        const options = parseDraftPermissionOptions(service.catalog()).filter(option => granted.has(option.value));
        return { service, options };
    };
    return {
        async catalog(device, workspaceId) {
            return { options: (await discover(device, workspaceId))?.options ?? [] };
        },
        async resolve(device, workspaceId, preset) {
            const result = await discover(device, workspaceId);
            if (!result?.options.some(option => option.value === preset))
                throw new NewConversationError(403, 'draft-permission-denied', 'The Host has not granted this permission preset for this device and workspace');
            const spec = result.service.resolve(preset);
            return {
                fullAccess: preset === 'danger-full-access' && spec.sandbox === 'danger-full-access' && spec.approval === 'never',
                apply(session) { result.service.set(session, preset); },
                matches(session) { return result.service.current(session) === preset; },
            };
        },
    };
}
//# sourceMappingURL=draft-permissions.js.map