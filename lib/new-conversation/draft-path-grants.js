import { readDraftGrantsFile } from './draft-grants-file.js';
import { isAbsolute, parse, resolve } from 'node:path';
export const DRAFT_PATH_GRANTS_FILE = 'zen-remote-draft-path-grants.json';
const MAX_ROOTS_PER_WORKSPACE = 8;
/** Read the serving Host's JSON array of { device, workspaceId, root } grants.
 * Use the relay-authenticated device ID (including the `peer:` prefix for peers)
 * and a canonical directory path. A missing or invalid policy grants nothing.
 */
export async function readDraftPathGrants(file, device, workspaceId) {
    if (!device)
        return [];
    const roots = new Set();
    for (const row of await readDraftGrantsFile(file)) {
        if (row === null || typeof row !== 'object' || !('device' in row) || !('workspaceId' in row) || !('root' in row))
            continue;
        if (row.device !== device || row.workspaceId !== workspaceId || typeof row.root !== 'string')
            continue;
        const root = row.root;
        if (isAbsolute(root) && root === resolve(root) && root !== parse(root).root && !root.includes('\0'))
            roots.add(root);
    }
    return [...roots].slice(0, MAX_ROOTS_PER_WORKSPACE);
}
//# sourceMappingURL=draft-path-grants.js.map