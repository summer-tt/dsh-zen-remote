import type { RelayClient } from './relay-client.js';
export type SharedReadEndpoint = 'workspace/follow' | 'session/control';
/**
 * Coalesce overlapping openings on the same relay client. Each renderer takes
 * part before any frame arrives and receives the Host's original baseline.
 * A late subscriber opens its own stream: an earlier control baseline may
 * contain projections that the Host has since stopped sharing.
 */
export declare class SharedReadStreams {
    private readonly pending;
    open(client: RelayClient, endpoint: SharedReadEndpoint, signal: AbortSignal): AsyncGenerator<unknown>;
}
//# sourceMappingURL=shared-read-streams.d.ts.map