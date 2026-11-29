import { type HostStyle } from './session-host-appearance.ts';
import type { ClientServerView, SettingsFormOp } from './settings-form.ts';
export interface PairedHostAppearance {
    entryId: string;
    pairingId: string;
    serverUrl: string;
    profile?: string;
    style: HostStyle;
    existingHostIds?: readonly string[];
}
export declare function confirmedAppearanceHost(pending: PairedHostAppearance, servers: readonly ClientServerView[], profile?: string): string | undefined;
export declare function hostStyleOps(hostId: string, style: HostStyle, current?: HostStyle): SettingsFormOp[];
/** Plan from the same settings revision that will fence the write. */
export declare function pairedHostStyleOps(hostId: string, draft: HostStyle, rawAppearance: unknown, existingHostIds: readonly string[]): SettingsFormOp[];
export declare function readPendingHostAppearances(): PairedHostAppearance[];
export declare function storePendingHostAppearances(values: readonly PairedHostAppearance[]): void;
export declare function storeHostAppearanceNotice(): void;
export declare function takeHostAppearanceNotice(): boolean;
//# sourceMappingURL=paired-host-appearance.d.ts.map