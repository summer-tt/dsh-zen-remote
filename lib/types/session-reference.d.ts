/**
 * Both `dsh-session:` (snapshot) and `dsh-session-id:` (identity) use the
 * same routing and share checks at both ends (T41a-fix2):
 *
 * - the CODEC — the canonical reference addresses the host's own parser
 *   accepts (dsh-session-reference lib/index.js: a Markdown mention
 *   `@[label](URI)` or a bare URI; the payload is
 *   base64url(JSON.stringify(sessionId)) and the decode is CANONICAL —
 *   re-encoding must reproduce the URI byte for byte);
 * - the SCAN RULE — which texts of one relayed call DSH would inject
 *   through. `prepareDirectMessages` parses the text blocks of EVERY
 *   user-sourced message, including prompts, replacement content from a
 *   queue edit, and raw slash-command input that a handler steers as a new
 *   user message (`/plan <text>` in dsh-plan-mode). The rule reads:
 *
 *     `session/prompt` / `subagents/prompt` → the text blocks of
 *       `request.content`;
 *     `session/updateQueue` (`edit`) → the text blocks of `request.action.content`;
 *     `commands/execute` → EVERY string in the arguments, recursively —
 *       the injection surface is whatever the command's handler does with
 *       the line, so the scan does not depend on the argument field name.
 *
 *   Everything else contributes nothing. The relay server decodes every
 *   reference found in these texts and refuses the call when one names a
 *   session off its share table (relay-server.ts); the sub-client restores
 *   THIS server's virtual ids inside them and refuses references naming
 *   anything else (intercept.ts). One module serves both so the ends
 *   cannot drift — the previous two private copies are gone.
 *
 * Pure functions, no I/O; safe for both the host bundle and the tests.
 */
/** The canonical reference shape, as {@link decodeSessionReferenceUri}
 * consumes it. Match group 1 is a mention's URI, group 2 a bare URI. */
export declare const SESSION_REFERENCE_URI: RegExp;
export declare function encodeSessionReferenceUri(sessionId: string): string;
/**
 * Decode either Session URI the way the host does, or `undefined` when
 * it is not canonical. The host parser THROWS on non-canonical addresses —
 * those become gateway business errors — so an address this decoder rejects
 * can never inject anything and needs no guarding.
 */
export declare function decodeSessionReferenceUri(uri: string): string | undefined;
type ReferenceEdit = {
    end: number;
    delta: number;
};
/** Rewrite canonical reference IDs while preserving surrounding text and mention labels. */
export declare function mapSessionReferenceIds(text: string, mapId: (id: string) => string | undefined, edits?: ReferenceEdit[]): string;
/** Keep quote offsets aligned as route prefixes change reference lengths. */
export declare function mapReferenceBlock(block: unknown, mapId: (id: string) => string | undefined, admitted?: boolean): unknown;
/** Project native identity tags for the browser without mutating cached events. */
export declare function mapSessionIdentityRecords(frame: unknown, virtualize: (id: string) => string): unknown;
/** Only structured Session mentions carry routing identities. Plain text is user data.
 * Offsets and lengths are UTF-16 code units, just like String.slice. The map
 * callback receives the 1-based ordinal of the Session row, allocated when the
 * row's first canonical URI is decoded and reused across its fields; rows in
 * offset order count once and non-Session or plain cross-Host target rows do
 * not count. */
export declare function mapDraftReferences(document: string, map: (id: string, ordinal: number) => string | undefined): string;
type TextVisitor = (text: string, block?: Record<string, unknown>) => string;
/**
 * Apply `visit` to EVERY text of one call the host would inject through —
 * the scan rule above, in one place. The args are mutated IN PLACE where
 * the rule reaches (content blocks) and rebuilt clone-on-write where it
 * walks recursively (commands/execute); the returned args are what should
 * travel (identical to the input when `visit` was the identity on every
 * text). Both ends call THIS to decide what to scan — the server to check,
 * the client to rewrite — so the two cannot disagree on where references
 * hide.
 */
export declare function mapReferenceTexts(namespace: string, method: string, args: unknown, visit: TextVisitor): unknown;
export declare function collectReferenceTexts(namespace: string, method: string, args: unknown): string[];
export {};
//# sourceMappingURL=session-reference.d.ts.map