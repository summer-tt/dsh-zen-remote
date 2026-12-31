export interface DraftCompletionSession {
    readonly id: string;
    readonly hostId?: string;
    readonly sameWorkspace: boolean;
    readonly label: string;
    readonly cwd?: string;
    readonly updatedAt?: number;
    /** Only a durable title is eligible for enhanced scoring; cwd and id display fallbacks stay literal. */
    readonly titled?: boolean;
}
export interface DraftFileCandidate {
    readonly path: string;
    readonly kind: 'file' | 'directory';
    readonly browseOnly?: true;
}
export interface DraftFileReference {
    readonly offset: number;
    readonly length: number;
    readonly label: string;
    readonly clipboardText: string;
    readonly appearance: 'file' | 'folder';
}
export declare function draftFileReference(offset: number, label: string, clipboardText: string, appearance: DraftFileReference['appearance']): DraftFileReference;
export declare function replaceDraftFileReferences(references: readonly DraftFileReference[], start: number, end: number, insertedLength: number): DraftFileReference[];
/** Preserve references outside an edit when the legacy textarea owns the draft. */
export declare function updateDraftFileReferences(references: readonly DraftFileReference[], before: string, after: string): readonly DraftFileReference[];
export interface DraftCompletionToken {
    readonly trigger: '@' | '/';
    readonly query: string;
    readonly quoted: boolean;
    readonly position: 'leading' | 'inline';
    readonly span: {
        readonly start: number;
        readonly end: number;
    };
}
/** These native actions require an open Session and never run in a draft. */
export declare const SESSION_ONLY_COMMANDS: readonly [{
    readonly name: "compact";
    readonly alias: "压缩";
}, {
    readonly name: "export";
    readonly alias: "导出";
}, {
    readonly name: "rewind";
}, {
    readonly name: "undo";
}];
export declare function bareSessionOnlyCommand(text: string): string | undefined;
/** Use the native @ grammar first, then the native slash word and URL boundaries. */
export declare function detectDraftCompletion(text: string, caret: number, files?: readonly DraftFileReference[]): DraftCompletionToken | null;
/** Quote paths with spaces. A directory drill leaves any opening quote live. */
export declare function formatDraftFileMention(candidate: DraftFileCandidate, quoted: boolean, drill?: boolean): string | undefined;
export declare function formatDraftSessionMention({ id, label }: Pick<DraftCompletionSession, 'id' | 'label'>): string;
/** Both native reference modes take precedence over stored file metadata. */
export declare function draftNativeSessionReferenceSpans(text: string): {
    offset: number;
    length: number;
    label: string;
    clipboardText: string;
}[];
/** Only titles containing their own @ need help locating the start of a peer mention. */
export declare function draftPeerMentions(sessions: readonly DraftCompletionSession[], hostId: string, locate: (host: string, id: string) => string | undefined): Map<string | undefined, string[]>;
/** Recover session chips without changing the text copied or sent to the Host. */
export declare function draftSessionReferenceSpans(text: string, options?: {
    unavailable?: string;
    files?: readonly DraftFileReference[] | undefined;
    peerMentions?: ReadonlyMap<string | undefined, readonly string[]>;
}): {
    offset: number;
    length: number;
    label: string;
    clipboardText: string;
}[];
/** Make the selected skill match the Host's whitespace-bounded /name grammar. */
export declare function replaceDraftSkill(text: string, token: DraftCompletionToken, name: string): {
    caret: number;
    text: string;
};
export declare function isDraftSkillReserved(name: string): boolean;
/** Keep the suffix outside the native trigger span, including any existing separator. */
export declare function replaceDraftCompletion(text: string, token: DraftCompletionToken, replacement: string, separate?: boolean): {
    text: string;
    caret: number;
};
export interface DraftTitlePolicyRequest {
    readonly kind: 'draft-title';
    readonly query: string;
    readonly owner: object;
    readonly limit: number;
}
export interface DraftTitlePolicy {
    score(label: string): number | undefined;
}
export type ResolveDraftTitlePolicy = (request: DraftTitlePolicyRequest) => DraftTitlePolicy | undefined;
/**
 * Keep workspace and Host priority, then rank literal matches ahead of policy
 * scores within each group. Equal tiers keep the input time order; the 50-row
 * limit applies after matching.
 */
export declare function matchDraftCompletionSessions(sessions: readonly DraftCompletionSession[], query: string, hostId?: string, resolvePolicy?: ResolveDraftTitlePolicy): readonly DraftCompletionSession[];
//# sourceMappingURL=completion.d.ts.map