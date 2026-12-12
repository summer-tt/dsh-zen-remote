import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
const MAX_POLICY_BYTES = 64 * 1024;
/** Read at most one bounded, owner-controlled grant snapshot. */
export async function readDraftGrantsFile(file) {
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
            return Array.isArray(policy) && policy.length <= 256 ? policy : [];
        }
        finally {
            await handle.close();
        }
    }
    catch {
        return [];
    }
}
//# sourceMappingURL=draft-grants-file.js.map