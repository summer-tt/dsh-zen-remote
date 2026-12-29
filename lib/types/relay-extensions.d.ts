declare const operations: readonly ["allocateBlank", "readDraft", "writeDraft", "listDrafts", "draftBlob", "draftStash", "followDraft"];
export type RelayOperation = typeof operations[number];
export interface RelayExtension {
    readonly plugin: string;
    readonly version: number;
    readonly operations: readonly RelayOperation[];
    /** Additional admission rule. Receives a detached copy with native IDs, never credentials. */
    accept(operation: RelayOperation, args: unknown, side: 'source' | 'target'): boolean;
    /** Optional versioned wire representation. Both ends must use the same version.
     * Decoding runs before Zen checks the native request. This cannot select the Core method. */
    readonly codec?: {
        encode(operation: RelayOperation, nativeArgs: unknown): unknown;
        decode(operation: RelayOperation, wireArgs: unknown): unknown;
    };
}
interface Offer {
    readonly plugin: string;
    readonly version: number;
    readonly operation: RelayOperation;
    readonly generation: string;
}
export type RelayOffers = readonly Offer[];
export declare function parseRelayOffers(value: unknown): RelayOffers | undefined;
/** A negotiated method must resolve to its exact live registration, even after a reload. */
export declare class RelayExtensions {
    private readonly entries;
    private readonly disposers;
    private closed;
    register(extension: RelayExtension): () => void;
    dispose(): void;
    offers(): RelayOffers | undefined;
    source(namespace: string, method: string, args: unknown, offers?: RelayOffers): false | {
        method: string;
        signal: AbortSignal;
        args: Record<string, unknown>;
    } | undefined;
    target(namespace: string, method: string, args: unknown, stream: boolean): {
        method: "allocateBlank" | "readDraft" | "writeDraft" | "listDrafts" | "draftBlob" | "draftStash" | "followDraft";
        signal: AbortSignal;
        args: Record<string, unknown>;
    } | undefined;
    private allowed;
}
export {};
//# sourceMappingURL=relay-extensions.d.ts.map