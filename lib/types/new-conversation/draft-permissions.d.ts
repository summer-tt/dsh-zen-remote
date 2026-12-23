export declare const DRAFT_PERMISSION_CATALOG = "draftPermissionCatalog";
export interface DraftPermissionOption {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
    readonly fullAccess?: true;
}
export declare function isDraftPermissionName(value: unknown): value is string;
export declare function parseDraftPermissionAddress(value: unknown): {
    workspaceId: string;
};
export declare function parseDraftPermissionOptions(value: unknown): readonly DraftPermissionOption[];
export declare function parseDraftPermissionCatalog(value: unknown): {
    defaultPreset?: string | undefined;
    options: readonly DraftPermissionOption[];
};
export declare function createDraftPermissionPolicy(getPresets: () => unknown, hasWorkspace: (id: string) => boolean): {
    catalog(device: string, workspaceId: string): Promise<{
        options: DraftPermissionOption[];
        defaultPreset?: string | undefined;
    }>;
    resolve(device: string, workspaceId: string, preset: string): Promise<{
        fullAccess: boolean;
        prepare(session: unknown): Promise<(phase: "publish" | "prompt") => void>;
        matches(session: unknown): boolean;
    }>;
};
export type DraftPermissionPolicy = ReturnType<typeof createDraftPermissionPolicy>;
export type ResolvedDraftPermission = Awaited<ReturnType<DraftPermissionPolicy['resolve']>>;
//# sourceMappingURL=draft-permissions.d.ts.map