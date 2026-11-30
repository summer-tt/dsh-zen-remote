import type { RemoteStatusView } from './remote-status.ts';
import type { SettingsFormScope } from './settings-form.ts';
export declare const HOST_APPEARANCE_FIELD = "sessionHostAppearance";
export declare const HOST_COLORS: readonly ["gray", "blue", "teal", "violet", "amber", "rose", "indigo", "green"];
export declare const DEFAULT_PAIRED_HOST_ICON = "monitor";
export declare const COMMON_HOST_ICONS: readonly ["monitor", "cloud", "server", "laptop", "cluster", "terminal", "database", "chip"];
export declare const HOST_ICONS: readonly ["monitor", "cloud", "server", "laptop", "cluster", "terminal", "database", "chip", "box", "rack", "hub", "cabinet", "gpu", "flask", "robot", "board", "tower", "drive", "usb", "memory", "mobile", "disk", "fan", "cube", "tablet", "keyboard", "switcher", "hexagon", "triangle", "diamond", "rings", "minipc", "orb"];
export type HostPresetColor = (typeof HOST_COLORS)[number];
export type HostHexColor = `#${string}`;
export type HostColor = HostPresetColor | HostHexColor;
export type SelectableHostIcon = (typeof HOST_ICONS)[number];
export type HostIcon = SelectableHostIcon;
export interface HostStyle {
    color?: HostColor;
    icon?: HostIcon;
    alias?: string;
}
export interface HostAppearance {
    enabled: boolean;
    sidebar: boolean;
    header: boolean;
    hosts: Readonly<Record<string, HostStyle>>;
    customColors: readonly HostHexColor[];
}
export declare function normalizeHostHexColor(value: unknown): HostHexColor | undefined;
export declare function isHostPresetColor(value: unknown): value is HostPresetColor;
export declare function hostColorHex(color: HostColor): HostHexColor;
export declare function allocateHostColor(icon: HostIcon, used: Iterable<HostStyle>, customColors?: readonly HostHexColor[], random?: () => number): HostColor;
export declare function isSessionHostId(id: string): boolean;
export declare function parseHostAppearance(value: unknown): HostAppearance;
/** Share the heading and Session row's decision about which Host is represented. */
export declare function workspaceBadgeHost(config: HostAppearance, workspaceId: string | undefined): string | undefined;
export declare function visibleSessionHostId(config: HostAppearance, sessionId: string, surface: 'sidebar' | 'header', blank?: boolean): string | undefined;
export declare function resolveHostStyle(config: HostAppearance, hostId: string): Required<Pick<HostStyle, 'color' | 'icon'>>;
export declare function hostDisplayName(hostId: string, status: RemoteStatusView | undefined, localName: string, config?: HostAppearance): string;
export type HostAppearanceStore = ReturnType<typeof createHostAppearanceStore>;
/** One profile settings source shared by both slots, also in compositions with no settings UI. */
export declare function createHostAppearanceStore(): {
    getSnapshot: () => HostAppearance;
    subscribe(listener: () => void): () => void;
    attach(form: SettingsFormScope): () => void;
};
//# sourceMappingURL=session-host-appearance.d.ts.map