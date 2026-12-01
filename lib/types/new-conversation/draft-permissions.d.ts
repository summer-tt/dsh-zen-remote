export declare const DRAFT_PERMISSION_CATALOG = "draftPermissionCatalog";
export declare const DRAFT_PERMISSION_GRANTS = "zen-remote-draft-permission-grants.json";
export interface DraftPermissionOption {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
}
export declare function isDraftPermissionName(value: unknown): value is string;
export declare function parseDraftPermissionAddress(value: unknown): {
    workspaceId: string;
};
export declare function parseDraftPermissionOptions(value: unknown): readonly DraftPermissionOption[];
export declare function createDraftPermissionPolicy(file: string, getPresets: () => unknown, hasWorkspace: (id: string) => boolean): {
    catalog(device: string, workspaceId: string): Promise<{
        options: DraftPermissionOption[];
    }>;
    resolve(device: string, workspaceId: string, preset: string): Promise<{
        fullAccess: boolean;
        apply(session: unknown): void;
        matches(session: unknown): boolean;
    }>;
};
export type DraftPermissionPolicy = ReturnType<typeof createDraftPermissionPolicy>;
export type ResolvedDraftPermission = Awaited<ReturnType<DraftPermissionPolicy['resolve']>>;
//# sourceMappingURL=draft-permissions.d.ts.map