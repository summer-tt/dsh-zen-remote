import { type DraftCompletionSession, type ResolveDraftTitlePolicy } from './completion.ts';
import { type HostDirectorySnapshot } from './target.ts';
export declare function draftSessionReferenceAvailability(directory: HostDirectorySnapshot, hostId: string): 'available' | 'offline' | 'unsupported';
interface SessionRow {
    readonly id: string;
    readonly displayTitle?: string | undefined;
    readonly title?: string | undefined;
    readonly cwd?: string | undefined;
    readonly blank?: boolean | undefined;
    readonly origin?: string | undefined;
    readonly updatedAt: number;
}
/** Rank visible Sessions by selected workspace, then Host, then recency within each group. */
export declare function draftCompletionSessions(target: {
    hostId: string;
    workspaceId: string | undefined;
}, workspaces: readonly {
    workspaceId: string;
    path?: string;
    sessionIds: readonly string[];
}[], sessions: {
    readonly ids: readonly string[];
    readonly byId: Readonly<Record<string, SessionRow | undefined>>;
}, archivedIds: readonly string[]): {
    updatedAt: number;
    cwd?: string;
    id: string;
    hostId: string;
    sameWorkspace: boolean;
    label: string;
    titled: boolean;
}[];
/** Only the draft Host can resolve a Session reference. Other Hosts supply delivery targets. */
export declare function draftSessionMenu(sessions: readonly DraftCompletionSession[], query: string, options: {
    hostId: string;
    directory: HostDirectorySnapshot;
    localHost: string;
    formatAge: (at: number | undefined) => string | undefined;
    resolvePolicy?: ResolveDraftTitlePolicy | undefined;
}): {
    availability: "offline" | "unsupported" | "available";
    rows: ({
        kind: "session-target";
        sessionId: string;
        description?: string;
        id: string;
        section: "sessions";
        label: string;
    } | {
        kind: "session";
        mention: string;
        description?: string;
        id: string;
        section: "sessions";
        label: string;
    })[];
};
export {};
//# sourceMappingURL=completion-sessions.d.ts.map