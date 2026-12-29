/**
 * Browser-side Zen Session Host Provider.
 *
 * Registers an optional Cordis child fiber that exposes Zen Relay Hosts to
 * Core's `sessionHosts` Registry only when that service exists. The provider
 * polls the local directory snapshot endpoint, publishes one generation and
 * Adapter per Host observation, and proxies the four native DTO reads through
 * the versioned POST operation. Only negotiated, authenticated routes can
 * bind virtual identities or allocate through the native Session service.
 *
 * Browser-import-free so Node tests drive it directly with a fake fetch.
 */
import { type SessionHostDirectoryAgentPresetRoster, type SessionHostDirectoryModelCatalog, type SessionHostDirectoryPermissionCatalog, type SessionHostDirectoryPhase, type SessionHostDirectoryReadOperation, type SessionHostDirectoryReadValueMap, type SessionHostDirectoryWorkspaceBaseline } from '../session-host-directory-wire.ts';
/** Provider id registered with Core's SessionHosts Registry. */
export declare const ZEN_SESSION_HOST_PROVIDER_ID = "zen-remote";
export interface SessionHostRef {
    readonly providerId: string;
    readonly hostId: string;
}
export interface SessionHostCapabilities {
    readonly connectBlank: boolean;
}
export interface SessionHostInfo {
    readonly ref: SessionHostRef;
    readonly icon?: import('react').ReactNode;
    readonly label: string;
    readonly phase: SessionHostDirectoryPhase;
    readonly generation: number;
    readonly capabilities: SessionHostCapabilities;
}
export type SessionHostDiscoveryPhase = 'loading' | 'ready' | 'error';
export interface SessionHostDiscovery {
    readonly phase: SessionHostDiscoveryPhase;
    readonly hosts?: readonly SessionHostInfo[];
    readonly error?: string;
}
export interface ObservableSnapshot<T> {
    getSnapshot(): T;
    subscribe(listener: () => void): () => void;
}
export interface SessionHostConnectBlankRequest {
    readonly openRequestId: string;
    readonly workspaceId: string;
    readonly resumeSessionId?: string;
    readonly agentPreset?: string;
}
export interface SessionHostConnectBlankResult {
    readonly sessionId: string;
}
export interface WorkspaceAdderProps {
    renderTarget(open?: () => void): import('react').ReactNode;
    renderFactorySlot?: import('./new-conversation/register.ts').RenderNativeDirectoryBrowser | undefined;
    onAdded(id: string): void;
}
export interface SessionHostLike {
    readonly ref: SessionHostRef;
    /** Optional synchronous vetoes on Zen-validated virtual IDs. Do not re-enter the Registry. */
    ownsWorkspace?(id: string): boolean;
    ownsSession?(id: string): boolean;
    renderWorkspaceAdder?(props: WorkspaceAdderProps): import('react').ReactNode;
    readonly draftScope?: string;
    readWorkspaces(signal: AbortSignal): Promise<SessionHostDirectoryWorkspaceBaseline>;
    readAgentPresets(signal: AbortSignal): Promise<SessionHostDirectoryAgentPresetRoster>;
    readModels(signal: AbortSignal): Promise<SessionHostDirectoryModelCatalog>;
    readPermissions(workspaceId: string, signal: AbortSignal): Promise<SessionHostDirectoryPermissionCatalog>;
    connectBlank(request: SessionHostConnectBlankRequest, signal: AbortSignal): Promise<SessionHostConnectBlankResult>;
}
export interface SessionHostProviderLike {
    readonly id: string;
    readonly hosts: ObservableSnapshot<SessionHostDiscovery>;
    resolve(hostId: string): SessionHostLike | undefined;
    hostForSession?(sessionId: string): string | undefined;
    hostForWorkspace?(workspaceId: string): string | undefined;
}
interface SessionHostScopeLike {
    get(service: string): unknown;
    provide?(service: 'zenSessionHostAdapters', value: ZenSessionHostAdapters): unknown;
    effect(execute: () => () => void, label?: string): unknown;
}
export interface SessionHostContextLike {
    inject(deps: string[], callback: (scope: SessionHostScopeLike) => void): unknown;
}
export type FetchLike = (input: string, init?: RequestInit) => Promise<ResponseLike>;
export interface ResponseLike {
    readonly ok: boolean;
    readonly status?: number;
    json(): Promise<unknown>;
}
/** Stable failure shape mirroring Core SessionHostRegistryError codes. */
export declare class ZenSessionHostError extends Error {
    readonly name = "ZenSessionHostError";
    readonly code: string;
    constructor(code: string, message: string, cause?: unknown);
}
export interface ZenSessionHostProviderOptions {
    readonly renderWorkspaceAdder?: (serverId: string, signal: AbortSignal, props: WorkspaceAdderProps) => import('react').ReactNode;
    readonly renderIcon?: (serverId: string) => import('react').ReactNode;
    readonly fetchImpl?: FetchLike;
    readonly pollMs?: number;
    readonly allocateBlank?: (request: SessionHostConnectBlankRequest & {
        hostObservation: string;
    }, signal: AbortSignal) => Promise<string>;
}
export interface ZenSessionHostProviderHandle {
    readonly provider: SessionHostProviderLike;
    readonly adapters: ZenSessionHostAdapters;
    dispose(): void;
}
type Identity = 'session' | 'workspace' | 'preset' | 'provider';
export interface ZenAdapterTarget {
    readonly ref: SessionHostRef;
    readonly signal: AbortSignal;
    readonly draftScope?: string;
    readonly renderWorkspaceAdder?: SessionHostLike['renderWorkspaceAdder'];
    read<K extends SessionHostDirectoryReadOperation>(kind: K, workspaceId: string | undefined, signal: AbortSignal): Promise<SessionHostDirectoryReadValueMap[K]>;
    nativeId(kind: Identity, id: string): string;
    virtualId(kind: Identity, id: string): string;
    allocateBlank?(request: SessionHostConnectBlankRequest, signal: AbortSignal): Promise<string>;
}
type AdapterFactory = (target: ZenAdapterTarget) => SessionHostLike;
export interface ZenSessionHostAdapters {
    readonly version: 1;
    register(factory: AdapterFactory): () => void;
}
/**
 * Create one Zen Session Host Provider plus its disposal hook.
 * Polling starts only while at least one subscriber observes the discovery
 * snapshot, and every Host observation change retires the previous Adapter.
 */
export declare function createZenSessionHostProvider(options?: ZenSessionHostProviderOptions): ZenSessionHostProviderHandle;
/**
 * Mount the optional Zen Provider inside its own Cordis child fiber.
 * On an older Core without `sessionHosts`, the injection never runs, so no
 * directory request or polling is started. The registration is an effect of
 * the injected fiber and is unregistered (and its adapters retired) on unload.
 */
export declare function registerZenSessionHostProvider(ctx: SessionHostContextLike, options?: ZenSessionHostProviderOptions): void;
export {};
//# sourceMappingURL=session-host-provider.d.ts.map