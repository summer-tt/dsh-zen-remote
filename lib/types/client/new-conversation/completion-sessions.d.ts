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
/** List visible Sessions, favoring the draft's Host and narrowing its native rows to the selected workspace. */
export declare function draftCompletionSessions(target: {
    hostId: string;
    workspaceId: string | undefined;
}, workspaces: readonly {
    workspaceId: string;
    sessionIds: readonly string[];
}[], sessions: {
    readonly ids: readonly string[];
    readonly byId: Readonly<Record<string, SessionRow | undefined>>;
}, archivedIds: readonly string[]): {
    updatedAt: number;
    cwd?: string;
    id: string;
    hostId: string;
    label: string;
}[];
export {};
//# sourceMappingURL=completion-sessions.d.ts.map