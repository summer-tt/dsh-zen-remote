export interface DraftPermissionOption {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
    readonly fullAccess?: true;
}
export type DraftPermissionState = 'workspace-required' | 'checking' | 'ready' | 'preset-unavailable' | 'unsupported' | 'unavailable';
export declare function draftPermissionMessage(state: DraftPermissionState, zh: boolean): string;
export declare function DraftPermissionPicker({ options, value, hostName, disabled, zh, onSelect, state }: {
    options: readonly DraftPermissionOption[];
    state: DraftPermissionState;
    value: string | undefined;
    hostName: string;
    disabled: boolean;
    zh: boolean;
    onSelect: (value: string | undefined) => void;
}): import("react").JSX.Element;
//# sourceMappingURL=DraftPermissionPicker.d.ts.map