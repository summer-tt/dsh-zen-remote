export interface DraftPermissionOption {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
}
export declare function DraftPermissionPicker({ options, value, hostName, disabled, zh, onSelect }: {
    options: readonly DraftPermissionOption[];
    value: string | undefined;
    hostName: string;
    disabled: boolean;
    zh: boolean;
    onSelect: (value: string | undefined) => void;
}): import("react").JSX.Element;
//# sourceMappingURL=DraftPermissionPicker.d.ts.map