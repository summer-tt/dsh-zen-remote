import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AdminAdmission } from './admin-routes.js';
import type { RelayPool } from './relay-pool.js';
import { type MagpieControlsRequest } from './new-conversation/magpie.js';
export { MAGPIE_CONTROLS_PATH, MAGPIE_CONTROLS_MAX_REPLY_BYTES, magpieControlsFetchRequest, type MagpieControlsRequest } from './new-conversation/magpie.js';
export declare const MAGPIE_CONTROLS_METHOD = "magpieControls";
export declare const REMOTE_MODEL_CONTROLS_ROUTE = "/_dsh/zen-remote/model-controls";
export declare function parseMagpieControlsRequest(raw: unknown): MagpieControlsRequest | undefined;
export declare function createRemoteModelControlsRoute(options: {
    admit(req: IncomingMessage): AdminAdmission;
    getPool(): RelayPool | undefined;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
//# sourceMappingURL=magpie-controls.d.ts.map