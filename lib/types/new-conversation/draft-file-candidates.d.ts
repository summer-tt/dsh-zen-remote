import { type DraftPermissionPolicy } from './draft-permissions.js';
import { NewConversationError } from './index.js';
export declare const DRAFT_FILE_CANDIDATES_METHOD = "draftFileCandidates";
export interface DraftFileCandidatesRequest {
    readonly workspaceId: string;
    readonly query: string;
    readonly permissionPreset?: string;
}
export interface DraftFileCandidate {
    readonly path: string;
    readonly kind: 'file' | 'directory';
    readonly external?: true;
    readonly browseOnly?: true;
}
export type ListDraftFileCandidates = (request: DraftFileCandidatesRequest, signal: AbortSignal, device?: string) => Promise<readonly DraftFileCandidate[]>;
export interface DraftSearchPolicyRequest {
    readonly kind: 'workspace' | 'directory' | 'external' | 'session' | 'draft-title';
    readonly query: string;
    readonly owner: object;
    readonly limit: number;
}
export type ResolveDraftSearchPolicy = (request: DraftSearchPolicyRequest) => unknown;
interface WorkspaceRegistry {
    get(id: string): {
        readonly path: string;
    } | undefined;
}
export declare function draftFileCandidatesUnsupported(cause?: unknown): NewConversationError;
export declare function parseDraftFileCandidatesRequest(input: unknown): DraftFileCandidatesRequest;
export declare function draftFileCandidateRows(input: unknown, query?: string): readonly DraftFileCandidate[];
export declare function createDraftFileCandidates(getRegistry: () => WorkspaceRegistry | undefined, entrypoint?: string, getExternal?: () => unknown, remote?: boolean, getGrantedRoots?: (device: string, workspaceId: string) => Promise<readonly string[]>, resolvePermission?: DraftPermissionPolicy['resolve'], resolvePolicy?: ResolveDraftSearchPolicy): ListDraftFileCandidates;
export {};
//# sourceMappingURL=draft-file-candidates.d.ts.map