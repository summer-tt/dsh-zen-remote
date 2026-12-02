import type { DraftStorage } from './draft-store.ts';
import type { HostId, WorkspaceId } from './target.ts';
interface RecentTargets {
    lastHost: HostId;
    workspaces: Readonly<Record<HostId, WorkspaceId>>;
}
/** Read the desktop profile's last Host and last workspace per Host. */
export declare function readRecentTargets(storage: DraftStorage): RecentTargets | undefined;
/** Record a confirmed creation, retaining the last workspace on other Hosts. */
export declare function rememberTarget(storage: DraftStorage, hostId: HostId, workspaceId: WorkspaceId): void;
export {};
//# sourceMappingURL=recent-targets.d.ts.map