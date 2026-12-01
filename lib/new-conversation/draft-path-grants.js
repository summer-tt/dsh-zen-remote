import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, parse, resolve } from 'node:path';
export const DRAFT_PATH_GRANTS_FILE = 'zen-remote-draft-path-grants.json';
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_ROOTS_PER_WORKSPACE = 8;
/** Read the serving Host's JSON array of { device, workspaceId, root } grants.
 * Use the relay-authenticated device ID (including the `peer:` prefix for peers)
 * and a canonical directory path. A missing or invalid policy grants nothing.
 */
export async function readDraftPathGrants(file, device, workspaceId) {
    if (!device)
        return [];
    try {
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const status = await handle.stat();
            if (!status.isFile() || status.size > MAX_POLICY_BYTES)
                return [];
            const owner = process.getuid?.();
            if (owner !== undefined && (status.uid !== owner || (status.mode & 0o022) !== 0))
                return [];
            const bytes = Buffer.alloc(MAX_POLICY_BYTES + 1);
            const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
            if (bytesRead > MAX_POLICY_BYTES)
                return [];
            const policy = JSON.parse(bytes.toString('utf8', 0, bytesRead));
            if (!Array.isArray(policy) || policy.length > 256)
                return [];
            const roots = new Set();
            for (const row of policy) {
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
        finally {
            await handle.close();
        }
    }
    catch {
        return [];
    }
}
//# sourceMappingURL=draft-path-grants.js.map