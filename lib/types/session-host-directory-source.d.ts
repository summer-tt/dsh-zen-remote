import type { RelayPool, RelayPoolEntryView } from './relay-pool.js';
import { type SessionHostDirectoryPhase, type SessionHostDirectorySnapshot } from './session-host-directory-wire.js';
type SourcePool = Pick<RelayPool, 'entries' | 'getByEntryId' | 'isVirtual'>;
export interface SessionHostDirectoryPeer {
    readonly session: symbol;
    readonly fingerprint: string;
}
interface RouteIdentity {
    readonly client: RelayPoolEntryView['client'];
    readonly relayState: RelayPoolEntryView['client']['state'];
    readonly phase: SessionHostDirectoryPhase;
    readonly serverId: string | undefined;
    readonly handshakeId: string | undefined;
    readonly pairingEpoch: string;
    readonly pairingPending: boolean;
    readonly credentials: object | undefined;
    readonly virtual: boolean;
    readonly peer: SessionHostDirectoryPeer | undefined;
    readonly workspaceEpoch: number;
    readonly drafts: boolean;
    readonly nativeCreate: boolean;
}
/** An opaque per-entry observation, shared by all HTTP handler instances for this row. */
export declare function createSessionHostDirectorySource(pool: SourcePool, livePeer: (nodeId: string) => SessionHostDirectoryPeer | undefined, workspaceEpochOf?: (serverId: string) => number): {
    nativeCreateRoute(serverId: string, client: RouteIdentity["client"], observation: unknown, workspace: unknown, native: unknown): AbortSignal;
    draftRoute(serverId: string, client: RouteIdentity["client"], observation?: unknown): AbortSignal;
    snapshot(): SessionHostDirectorySnapshot;
    invoke(body: unknown, caller: AbortSignal, publish?: (value: unknown) => void): Promise<unknown>;
    notePoolEvent: (entryId: string) => void;
    dispose(): void;
};
export type SessionHostDirectorySource = ReturnType<typeof createSessionHostDirectorySource>;
export {};
//# sourceMappingURL=session-host-directory-source.d.ts.map