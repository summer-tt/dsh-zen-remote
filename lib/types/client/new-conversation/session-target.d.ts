export interface SessionTargetHost {
    readonly hostId: string;
    readonly peerNodeId?: string;
}
/** One verified direct peer link suffices to address either end from the other. */
export declare function peerSessionTarget(hosts: readonly SessionTargetHost[], composerHost: string, sessionId: string): string | undefined;
/** Match Core ui-reference's plain-text fallback and agent target format. */
export declare function formatSessionTarget(label: string, locator?: string): string;
//# sourceMappingURL=session-target.d.ts.map