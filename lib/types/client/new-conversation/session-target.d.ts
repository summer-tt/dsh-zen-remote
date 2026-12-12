export interface SessionTargetHost {
    readonly hostId: string;
    readonly peerNodeId?: string;
    readonly peerFingerprint?: string;
}
/** The presentation Host's authenticated directory binds both endpoints to its Zen network. */
export declare function peerSessionTarget(hosts: readonly SessionTargetHost[], composerHost: string, sessionId: string): string | undefined;
/** Map a delivery identity to a known presentation route. Callers still check Session visibility. */
export declare function peerSessionOpenAddress(hosts: readonly SessionTargetHost[], peerNodeId: string, nativeSessionId: string, peerFingerprint?: string): string | undefined;
/** Match Core ui-reference's plain-text fallback and agent target format. */
export declare function formatSessionTarget(label: string, locator?: string): string;
//# sourceMappingURL=session-target.d.ts.map