import { type RelayClient } from './relay-client.js';
import { type VirtualIdParts } from './virtual-id.js';
/** Only the JobView metadata crosses the relay. The caller must request
 * job/follow separately to open an output stream. Filter in both directions
 * so an unexpected owner cannot acquire a virtual id from this subscription. */
export declare function filterJobBatchFrame(frame: unknown, owners: ReadonlySet<string>, serverId?: string): {
    type: string;
    jobs: Record<string, unknown>[];
} | null;
interface JobBatchRoute {
    signal?: AbortSignal;
    validate(endpoint: string, parts: VirtualIdParts[]): {
        ok: true;
        client: RelayClient;
        serverId: string;
    } | {
        ok: false;
        code: string;
        message: string;
    };
    current(serverId: string, client: RelayClient): boolean;
    watchPool(listener: () => void): () => void;
    watchUninstall(listener: () => void): () => void;
    /** Record quota details and throw the marked wire error exactly once. */
    onFailure?(serverId: string, error: unknown): never;
    throwRecorded(endpoint: string, code: string, message: string): never;
}
/** A local-only batch passes through to Core. Never split a mixed batch,
 * silently drop local ids, or send a virtual id to a second relay. */
export declare function interceptJobBatch(args: unknown, route: JobBatchRoute): AsyncIterable<unknown> | undefined;
export {};
//# sourceMappingURL=job-batch.d.ts.map