/**
 * Shared wire vocabulary for the versioned per-Host directory endpoints.
 *
 * Pure module: no Node imports, safe for both the Host and Client
 * compilation faces. Every parser is strict about key sets, the declared
 * version, and the exact value shapes so neither side can smuggle extra
 * fields through a route that means to expose one read-only operation.
 */
export declare const SESSION_HOST_DIRECTORY_VERSION: 1;
export declare const SESSION_HOST_DIRECTORY_NAMESPACE = "zenSessionHostDirectory";
/** Absolute browser pathname of the Host-local directory route. */
export declare const SESSION_HOST_DIRECTORY_ROUTE = "/_dsh/zen-remote/client/session-host-directory";
export declare const SESSION_HOST_DIRECTORY_METHODS: readonly ["describe", "read"];
export type SessionHostDirectoryMethod = (typeof SESSION_HOST_DIRECTORY_METHODS)[number];
export declare const SESSION_HOST_DIRECTORY_OPERATIONS: readonly ["describe", "workspaces", "agentPresets", "models", "permissions"];
export type SessionHostDirectoryOperation = (typeof SESSION_HOST_DIRECTORY_OPERATIONS)[number];
export declare const SESSION_HOST_DIRECTORY_READ_OPERATIONS: readonly ["workspaces", "agentPresets", "models", "permissions"];
export type SessionHostDirectoryReadOperation = (typeof SESSION_HOST_DIRECTORY_READ_OPERATIONS)[number];
export declare const SESSION_HOST_DIRECTORY_PHASES: readonly ["connecting", "ready", "offline", "unavailable"];
export type SessionHostDirectoryPhase = (typeof SESSION_HOST_DIRECTORY_PHASES)[number];
export declare const SESSION_HOST_DIRECTORY_ERROR_CODES: {
    readonly badRequest: "bad-request";
    readonly forbidden: "forbidden";
    readonly unsupported: "remote-unsupported";
    readonly workspaceNotFound: "workspace-not-found";
    readonly failed: "directory-failed";
    readonly revoked: "directory-revoked";
    readonly permissionDefaultUnavailable: "permission-default-unavailable";
};
export type SessionHostDirectoryErrorCode = (typeof SESSION_HOST_DIRECTORY_ERROR_CODES)[keyof typeof SESSION_HOST_DIRECTORY_ERROR_CODES];
export interface SessionHostDirectoryHost {
    readonly hostId: string;
    readonly label: string;
    readonly phase: SessionHostDirectoryPhase;
    readonly observation: string;
    readonly serverId?: string;
    readonly workspaceEpoch?: number;
    readonly draftScope?: string;
    readonly nativeCreate?: true;
    readonly connectBlank?: true;
}
export interface SessionHostDirectorySnapshot {
    readonly version: 1;
    readonly hosts: readonly SessionHostDirectoryHost[];
}
export interface SessionHostDirectoryCapabilities {
    readonly workspaces: boolean;
    readonly agentPresets: boolean;
    readonly models: boolean;
    readonly permissions: boolean;
    /** Managed blank creation is not part of stage 2. */
    readonly connectBlank: false;
}
export interface SessionHostDirectoryDescribeArgs {
    readonly version: 1;
}
export interface SessionHostDirectoryReadArgsNonPermissions {
    readonly version: 1;
    readonly operation: 'workspaces' | 'agentPresets' | 'models';
}
export interface SessionHostDirectoryReadArgsPermissions {
    readonly version: 1;
    readonly operation: 'permissions';
    readonly workspaceId: string;
}
export type SessionHostDirectoryReadArgs = SessionHostDirectoryReadArgsNonPermissions | SessionHostDirectoryReadArgsPermissions;
export type SessionHostDirectoryPostRequest = {
    readonly version: 1;
    readonly hostId: string;
    readonly observation: string;
    readonly operation: 'describe' | 'workspaces' | 'agentPresets' | 'models';
} | {
    readonly version: 1;
    readonly hostId: string;
    readonly observation: string;
    readonly operation: 'permissions';
    readonly workspaceId: string;
};
export interface SessionHostDirectoryDescribeResult {
    readonly version: 1;
    readonly capabilities: SessionHostDirectoryCapabilities;
}
export interface SessionHostDirectoryReadResult<T = unknown> {
    readonly version: 1;
    readonly value: T;
}
export interface SessionHostDirectoryError {
    readonly code: SessionHostDirectoryErrorCode;
    readonly message?: string;
}
export interface SessionHostDirectoryErrorEnvelope {
    readonly ok: false;
    readonly error: SessionHostDirectoryError;
}
/** One durable Workspace projected for directory consumers. */
export interface SessionHostDirectoryWorkspaceView {
    readonly workspaceId: string;
    readonly path: string;
    readonly title: string;
    readonly originalTitle?: string;
    readonly statusLabel?: string;
    readonly sessionIds: readonly string[];
    readonly createdAt: string;
    readonly updatedAt: string;
}
/** Local Workspace baseline with every Session list already visibility-filtered. */
export interface SessionHostDirectoryWorkspaceBaseline {
    readonly items: readonly SessionHostDirectoryWorkspaceView[];
    readonly archivedSessionIds: readonly string[];
    readonly pinnedSessionIds: readonly string[];
}
/** One selectable preset row; unrelated configuration and failures stay out. */
export interface SessionHostDirectoryAgentPreset {
    readonly id: string;
    readonly isDefault: boolean;
    readonly name?: string;
    readonly description?: string;
}
export interface SessionHostDirectoryAgentPresetRoster {
    readonly presets: readonly SessionHostDirectoryAgentPreset[];
}
export interface SessionHostDirectoryModelReasoningEffort {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
}
export interface SessionHostDirectoryModelReasoning {
    readonly efforts: readonly SessionHostDirectoryModelReasoningEffort[];
    readonly defaultEffort?: string;
}
export interface SessionHostDirectoryModelCatalogModel {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly reasoning?: SessionHostDirectoryModelReasoning;
    readonly badge?: unknown;
}
export interface SessionHostDirectoryModelProviderGroup {
    readonly id: string;
    readonly name: string;
    readonly models: readonly SessionHostDirectoryModelCatalogModel[];
}
export interface SessionHostDirectoryModelCatalogFailure {
    readonly id: string;
    readonly name: string;
    readonly message: string;
}
export interface SessionHostDirectoryModelCatalogSelection {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
export interface SessionHostDirectoryModelCatalog {
    readonly default: SessionHostDirectoryModelCatalogSelection;
    readonly routableProviders: readonly string[];
    readonly groups: readonly SessionHostDirectoryModelProviderGroup[];
    /** Always empty: native provider failure texts never cross this directory. */
    readonly failures: readonly SessionHostDirectoryModelCatalogFailure[];
}
export interface SessionHostDirectoryPresetOption {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
    readonly fullAccess?: true;
}
export interface SessionHostDirectoryPermissionCatalog {
    readonly options: readonly SessionHostDirectoryPresetOption[];
    readonly defaultOptions: readonly SessionHostDirectoryPresetOption[];
    readonly defaultPreset: string;
}
export interface SessionHostDirectoryReadValueMap {
    readonly workspaces: SessionHostDirectoryWorkspaceBaseline;
    readonly agentPresets: SessionHostDirectoryAgentPresetRoster;
    readonly models: SessionHostDirectoryModelCatalog;
    readonly permissions: SessionHostDirectoryPermissionCatalog;
}
export declare function sessionHostDirectoryEndpoint(method: SessionHostDirectoryMethod): string;
export declare function isSessionHostDirectoryEndpoint(namespace: string, method: string): boolean;
export declare function parseSessionHostDirectoryDescribeArgs(value: unknown): SessionHostDirectoryDescribeArgs | undefined;
export declare function parseSessionHostDirectoryReadArgs(value: unknown): SessionHostDirectoryReadArgs | undefined;
export declare function parseSessionHostDirectoryPostRequest(value: unknown): SessionHostDirectoryPostRequest | undefined;
export declare function parseSessionHostDirectorySnapshot(value: unknown): SessionHostDirectorySnapshot | undefined;
export declare function parseSessionHostDirectoryCapabilities(value: unknown): SessionHostDirectoryCapabilities | undefined;
export declare function parseSessionHostDirectoryDescribeResult(value: unknown): SessionHostDirectoryDescribeResult | undefined;
export declare function parseSessionHostDirectoryReadResult<O extends SessionHostDirectoryReadOperation>(operation: O, raw: unknown): SessionHostDirectoryReadResult<SessionHostDirectoryReadValueMap[O]> | undefined;
//# sourceMappingURL=session-host-directory-wire.d.ts.map