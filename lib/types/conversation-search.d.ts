export declare const CONVERSATION_SEARCH_NAMESPACE = "zenConversationSearch";
interface SearchOptions {
    caseSensitive?: boolean;
    wholeWord?: boolean;
    kinds?: string[];
    includeSubagents?: boolean;
    limit?: number;
}
export type ConversationSearchRequest = {
    operation: 'search';
    query: string;
    options?: SearchOptions;
} | {
    operation: 'sessionHits';
    sessionId: string;
    query: string;
    options?: SearchOptions;
} | {
    operation: 'message';
    sessionId: string;
    seq: number;
};
interface ConversationSearchService {
    search(query: string, options: SearchOptions | undefined, isAccessible: (id: string) => boolean): Promise<unknown>;
    sessionHits(id: string, query: string, options: SearchOptions | undefined): Promise<unknown>;
    message(id: string, seq: number): Promise<unknown>;
}
export declare function isConversationSearchService(value: unknown): value is ConversationSearchService;
/** The operation is a separate field in the browser request and the method on the relay wire. */
export declare function parseConversationSearchRequest(operation: unknown, args: unknown): ConversationSearchRequest | undefined;
export declare function resolveSearchSession(request: ConversationSearchRequest, hostId: string): ConversationSearchRequest | undefined;
export declare function callConversationSearch(service: ConversationSearchService, request: ConversationSearchRequest, isAccessible: (id: string) => boolean): Promise<unknown>;
/** Reject the whole DTO whenever its ids cannot be attested. Totals and truncation describe rows outside the returned page. */
export declare function checkConversationSearchResult(request: ConversationSearchRequest, value: unknown, wasAllowed: (id: string) => boolean): 'not-shared' | 'bad-response' | undefined;
/** Rewrite the DTO's structured ids, leaving snippets and literal text untouched. */
export declare function virtualizeConversationSearchResult(request: ConversationSearchRequest, value: unknown, hostId: string): unknown;
export {};
//# sourceMappingURL=conversation-search.d.ts.map