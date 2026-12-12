export declare const DEFAULT_SERVER_ICON = "server";
export declare const DEFAULT_PAIRED_HOST_ICON = "monitor";
export declare const COMMON_HOST_ICONS: readonly ["monitor", "cloud", "server", "laptop", "cluster", "terminal", "database", "chip"];
export declare const HOST_ICONS: readonly ["monitor", "cloud", "server", "laptop", "cluster", "terminal", "database", "chip", "box", "rack", "hub", "cabinet", "gpu", "flask", "robot", "board", "tower", "drive", "usb", "memory", "mobile", "disk", "fan", "cube", "tablet", "keyboard", "switcher", "hexagon", "triangle", "diamond", "rings", "minipc", "orb"];
export type SelectableHostIcon = (typeof HOST_ICONS)[number];
export declare function parseHostIcon(value: unknown): SelectableHostIcon | undefined;
//# sourceMappingURL=host-icons.d.ts.map