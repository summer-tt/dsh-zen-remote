export interface DraftPermissionOption {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
}
export type DraftPermissionState = 'workspace-required' | 'checking' | 'ready' | 'not-granted' | 'unsupported' | 'unavailable';
export declare function draftPermissionMessage(state: DraftPermissionState, zh: boolean): string;
export declare function DraftPermissionPicker({ options, value, hostName, disabled, zh, onSelect, state, onRefresh }: {
    options: readonly DraftPermissionOption[];
    state: DraftPermissionState;
    onRefresh?: (() => void) | undefined;
    value: string | undefined;
    hostName: string;
    disabled: boolean;
    zh: boolean;
    onSelect: (value: string | undefined) => void;
}): import("react").JSX.Element;
//# sourceMappingURL=DraftPermissionPicker.d.ts.map