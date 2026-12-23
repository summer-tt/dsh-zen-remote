import { type DraftModelControls } from './model-controls.js';
export declare const MAGPIE_CONTROLS_PATH = "/api/magpie-session-controls";
export declare const MAGPIE_CONTROLS_MAX_REPLY_BYTES: number;
export declare const ADDRESS_KEYS: readonly ["sessionId", "provider", "model"];
interface MagpieControlsInput extends Record<string, unknown> {
    sessionId: string;
    provider: string;
    model: string;
}
export interface MagpieControlsRequest {
    method: 'GET' | 'POST';
    input: MagpieControlsInput;
}
export declare function magpieControlsFetchRequest(request: MagpieControlsRequest, signal: AbortSignal): Request;
export declare function readMagpieControlsResponse(response: Response, signal: AbortSignal): Promise<string>;
/** Read the live Session snapshot through the Host's in-process route, without sharing it. */
export declare function createSessionControlsReader(getConnection: () => unknown): (input: MagpieControlsInput, signal: AbortSignal) => Promise<DraftModelControls | undefined>;
export {};
//# sourceMappingURL=magpie.d.ts.map