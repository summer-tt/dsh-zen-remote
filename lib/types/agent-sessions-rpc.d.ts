import type { IncomingMessage, ServerResponse } from 'node:http';
export declare const AGENT_SESSIONS_RPC_PATH = "/_dsh/zen-remote/relay/v1/agent-sessions";
export type AgentSessionOperation = 'create' | 'createWithModel' | 'send' | 'delivery' | 'list';
export interface AuthenticatedPeerIdentity {
    readonly peerNodeId: string;
    readonly peerFingerprint: string;
}
export interface AgentSessionPeer {
    readonly nodeId: string;
    readonly displayName: string;
    readonly peerFingerprint: string;
    readonly online: boolean;
}
export type AgentSessionHandler = (request: AuthenticatedPeerIdentity & {
    operation: AgentSessionOperation;
    payload: unknown;
    /** Local only. Stop pending work on disconnect, deadline or disposal. */
    readonly signal?: AbortSignal;
}) => Record<string, unknown> | Promise<Record<string, unknown>>;
export interface AgentSessionsService {
    readonly supportsCreateWithModel: true;
    /** Return the unregister function to Cordis so it waits for accepted work. */
    register(handler: AgentSessionHandler): () => void | Promise<void>;
    invoke(peerNodeId: string, operation: AgentSessionOperation, payload: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>;
    peers(): AgentSessionPeer[];
    identity(): {
        nodeId: string;
    } | null;
}
export type AgentSessionPeerRequest = (peer: AuthenticatedPeerIdentity, req: IncomingMessage, res: ServerResponse) => Promise<void>;
interface PeerTransport {
    agentSessionPeers(): AgentSessionPeer[];
    agentSessionIdentity(): {
        nodeId: string;
    };
    agentSessionFetch(peerNodeId: string): typeof fetch | undefined;
}
export declare function createAgentSessionsRpc(transport: () => PeerTransport | undefined, ctx?: object, warn?: (message: string) => void): {
    service: AgentSessionsService;
    handlePeerRequest: AgentSessionPeerRequest;
    dispose(): Promise<void>;
};
export {};
//# sourceMappingURL=agent-sessions-rpc.d.ts.map