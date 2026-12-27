/**
 * Target-side implementation of the versioned local Host directory reads.
 *
 * The relay only exposes this handler for the closed
 * `zenSessionHostDirectory` namespace; every read resolves a fixed native
 * endpoint, confirms its strict Typert descriptor and live Service instance,
 * calls it through the local-only gateway with the authenticated owner peer,
 * and filters the native DTO before it travels. Missing definitions never
 * fall back to legacy aggregated endpoints.
 */
import type { DraftPermissionPolicy } from './new-conversation/draft-permissions.js';
import { type SessionHostDirectoryAgentPresetRoster, type SessionHostDirectoryDescribeResult, type SessionHostDirectoryErrorCode, type SessionHostDirectoryModelCatalog, type SessionHostDirectoryReadArgs, type SessionHostDirectoryReadResult, type SessionHostDirectoryWorkspaceBaseline } from './session-host-directory-wire.js';
type ReflectSource = () => {
    get(name: string): unknown;
} | undefined;
export declare class SessionHostDirectoryTargetError extends Error {
    readonly code: SessionHostDirectoryErrorCode;
    readonly status: number;
    constructor(code: SessionHostDirectoryErrorCode, message?: string);
}
export interface SessionHostDirectoryNativeGateway {
    invoke(call: {
        namespace: string;
        method: string;
        args: unknown;
        signal?: AbortSignal;
        peer?: unknown;
    }): Promise<unknown>;
    stream(call: {
        namespace: string;
        method: string;
        args: unknown;
        signal?: AbortSignal;
        peer?: unknown;
    }): Promise<AsyncIterable<unknown>>;
}
/** Host wiring supplied by `index.ts` (real reflection + existing draft policy). */
export interface SessionHostDirectoryTargetHostOptions {
    readonly reflect: ReflectSource;
    readonly describeDraftPermissions: DraftPermissionPolicy['catalog'];
    readonly hasWorkspace: (workspaceId: string) => boolean;
}
export interface SessionHostDirectoryTargetOptions extends SessionHostDirectoryTargetHostOptions {
    readonly gateway: SessionHostDirectoryNativeGateway;
    readonly getPeer?: () => unknown;
}
export interface SessionHostDirectoryTargetCall {
    /** Authenticated device marker for this request; peers are already verified by the relay gate. */
    readonly device: string;
    readonly signal: AbortSignal;
    /** Current share-table reachability for native Session ids. */
    readonly isAccessible: (sessionId: string) => boolean;
    /** Throws when the caller's transport authentication or Host authorization is no longer current. */
    readonly assertCurrent: () => void;
}
export interface SessionHostDirectoryTarget {
    describe(call: SessionHostDirectoryTargetCall): Promise<SessionHostDirectoryDescribeResult>;
    read(call: SessionHostDirectoryTargetCall, args: SessionHostDirectoryReadArgs): Promise<SessionHostDirectoryReadResult>;
}
/**
 * Re-filter an already projected local Workspace baseline with the caller's
 * LATEST share reachability. Exported for the relay route's final check after
 * its `await read` microtask boundary.
 */
export declare function refilterSessionHostDirectoryWorkspaces(value: unknown, isAccessible: (sessionId: string) => boolean): SessionHostDirectoryWorkspaceBaseline | undefined;
export declare function projectAgentPresetRoster(raw: unknown): SessionHostDirectoryAgentPresetRoster;
export declare function projectModelCatalog(raw: unknown): SessionHostDirectoryModelCatalog;
export declare function createSessionHostDirectoryTarget(options: SessionHostDirectoryTargetOptions): SessionHostDirectoryTarget;
export {};
//# sourceMappingURL=session-host-directory-target.d.ts.map