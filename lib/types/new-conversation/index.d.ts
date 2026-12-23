import { type ResolvedDraftPermission } from './draft-permissions.js';
import { type DraftControlsAddress, type DraftControlSelection, type DraftModelControls } from './model-controls.js';
import { type DraftImagePart } from '../client-data/draft-images.js';
export { isManagedConversation } from './journal.js';
export { saveRecentConversationHost } from './preferences.js';
export interface ConversationModel {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
export interface NewConversationRequest {
    readonly workspaceId: string;
    readonly creationRequestId: string;
    readonly requestId: string;
    readonly model: ConversationModel;
    readonly modelControls?: DraftControlSelection;
    readonly text: string;
    readonly images?: readonly DraftImagePart[];
    readonly agentPreset?: string;
    readonly permissionPreset?: string;
    readonly clientTimeZone?: string;
}
export declare class NewConversationError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string, options?: ErrorOptions);
}
/** Parse the complete request before invoking any Host operations. */
export declare function parseNewConversationRequest(input: unknown): NewConversationRequest;
export type ShareState = 'initial' | 'recovering' | 'confirmed';
export interface NewConversationOptions {
    /** The relay checks its connection and referenced Sessions synchronously before enqueue. */
    readonly authorize?: (phase: 'admission' | 'share') => void | Promise<void>;
    /** Resolve the authenticated caller’s explicit preset using the Host policy. */
    readonly resolvePermission?: (workspaceId: string, preset: string) => Promise<ResolvedDraftPermission>;
    /** Persist the link to the Session, or validate a preceding share without reopening a revoked one. */
    readonly confirmShare?: (sessionId: string, state: ShareState) => void | Promise<void>;
}
export interface NewConversationHostOptions {
    /** Resolve public DSH services from the plugin scope. */
    readonly get: (name: string) => unknown;
    readonly isActive?: () => boolean;
    readonly journalDirectory: string;
}
/** Own new-conversation submission until DSH has durably accepted its first prompt. */
export declare class NewConversationHost {
    private readonly submissions;
    private readonly lifetime;
    private readonly readSessionControls;
    private readonly services;
    constructor(services: NewConversationHostOptions);
    /** Revoke this generation's admission and sharing hooks. Core owns accepted prompts. */
    dispose(): void;
    private assertActive;
    isManaged(sessionId: unknown): boolean;
    describeModelControls(address: DraftControlsAddress): Promise<DraftModelControls>;
    /** `scope` is supplied by the authenticated server call site, independently of the wire request. */
    submit(scope: string, input: NewConversationRequest, options?: NewConversationOptions): Promise<{
        sessionId: string;
    }>;
    private process;
    private controller;
    private admit;
    private validateSession;
    private workspace;
    private validateModel;
    private draftModelControls;
    private verifyDraftModelControls;
    private applyDraftModelControls;
    private resolvePreset;
    private presets;
    private service;
}
//# sourceMappingURL=index.d.ts.map