/**
 * Back-gesture plumbing: a stack of dismissible layers mirrored into
 * `history`, so Android's system back gesture closes what is on top instead
 * of leaving the PWA.
 *
 * Why this exists at all: the phone shell's page stack is pure store state
 * (`nav-store.ts`), and nothing ever pushed a history entry. Android's edge
 * swipe IS the browser's back, so with an empty history it exited the app and
 * the next launch was a cold reload. The edge is also where the system
 * gesture lives, which is why the plugin's own edge-swipe never fired on
 * Android — those pixels never reach the page. `systemGestureExclusionRects`
 * is a native-app API with no web equivalent, so the gesture cannot be
 * blocked; it can only be *given something to do*. (An early version called
 * `history.back()` from the custom gesture and was removed as "a no-op
 * against an SPA" — the no-op was the missing history entry, not `back()`.)
 *
 * Each entry belongs to one live layer instance. Restored pages can still
 * carry the previous document's depth. Never use that number to decide
 * whether a tap should close a layer or how far to navigate.
 */
export interface HistoryLayer {
    id: string;
    close: () => void;
}
export declare function pushLayer(layer: HistoryLayer): void;
export declare function popLayer(id: string): void;
export declare function hasLayer(id: string): boolean;
export declare function layerDepth(): number;
export declare function resetLayers(): void;
//# sourceMappingURL=history-nav.d.ts.map