import { type RemoteStatusStore } from '../client-data/remote-status.ts';
import { type HostAppearanceStore } from '../client-data/session-host-appearance.ts';
import type { ClientContext } from './compat/types.ts';
type HostSnapshot = Readonly<{
    label: string;
    path: string;
    light: string;
    dark: string;
}>;
/** Optional Client service `zenHostAppearance`. The path uses a 16 × 16 viewBox. */
export interface ZenHostAppearanceService {
    /** `local` or an eight-digit lowercase hex id. Unknown hosts and disabled appearance yield undefined. */
    getSnapshot(hostId: string): HostSnapshot | undefined;
    subscribe(listener: () => void): () => void;
}
/** Client-only projection of the Host glyph and display name for other plugins. */
export declare function registerHostAppearanceService(ctx: ClientContext, appearance: HostAppearanceStore, status?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>): void;
export {};
//# sourceMappingURL=host-appearance-service.d.ts.map