export declare const DRAFT_PATH_GRANTS_FILE = "zen-remote-draft-path-grants.json";
/** Read the serving Host's JSON array of { device, workspaceId, root } grants.
 * Use the relay-authenticated device ID (including the `peer:` prefix for peers)
 * and a canonical directory path. A missing or invalid policy grants nothing.
 */
export declare function readDraftPathGrants(file: string, device: string, workspaceId: string): Promise<readonly string[]>;
//# sourceMappingURL=draft-path-grants.d.ts.map