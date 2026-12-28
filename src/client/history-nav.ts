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
  id: string
  close: () => void
}

interface Entry {
  key: string
  layer: HistoryLayer
}

const page = Math.random().toString(36).slice(2)
let serial = 0
let wired = false
const stack: Entry[] = []
// Keep closed entries below a live dialog until the dialog also closes.
const pushed: Entry[] = []
let rewind: ReturnType<typeof setTimeout> | undefined

function keyOf(state: unknown): unknown {
  return (state as { dshNavKey?: unknown } | null)?.dshNavKey
}

function closeEntry(entry: Entry): void {
  const index = stack.indexOf(entry)
  if (index < 0) return
  stack.splice(index, 1)
  try {
    entry.layer.close()
  } catch {
  }
}

function syncHistory(): void {
  // A new session can open before the preceding back traversal completes.
  // Its entry must be pushed on the destination, not on the departing page.
  if (rewind !== undefined) return
  const top = pushed.at(-1)
  if (top && keyOf(history.state) !== top.key) {
    // Another router owns this entry. Do not traverse through it.
    pushed.length = 0
  }
  let keep = pushed.length
  while (keep > 0 && !stack.includes(pushed[keep - 1]!)) keep--
  if (keep < pushed.length) {
    const count = pushed.length - keep
    // Some WebViews silently ignore traversal. Release the queue without
    // retrying back (the entry could already belong to another document).
    rewind = setTimeout(() => {
      rewind = undefined
      pushed.length = 0
      syncHistory()
    }, 1000)
    try {
      if (count === 1) history.back()
      else history.go(-count)
      return
    } catch {
      clearTimeout(rewind)
      rewind = undefined
      pushed.length = 0
    }
  }
  for (const entry of stack) {
    if (pushed.includes(entry)) continue
    try {
      history.pushState({ dshNavKey: entry.key }, '', location.href)
      pushed.push(entry)
    } catch {
      // In-page controls still work when the browser blocks pushState.
      return
    }
  }
}

function onPopState(event: PopStateEvent): void {
  clearTimeout(rewind)
  rewind = undefined
  const index = pushed.findIndex(entry => entry.key === keyOf(event.state))
  // Only close layers actually crossed. A tap has already removed its own
  // layer, and a newly opened layer waiting to be pushed is not in this set.
  for (const entry of pushed.splice(index + 1).reverse()) closeEntry(entry)
  syncHistory()
}

export function pushLayer(layer: HistoryLayer): void {
  if (!wired) {
    window.addEventListener('popstate', onPopState)
    wired = true
  }
  if (hasLayer(layer.id)) return
  stack.push({ key: `${page}-${++serial}`, layer })
  syncHistory()
}

export function popLayer(id: string): void {
  const entry = stack.find(item => item.layer.id === id)
  if (!entry) return
  closeEntry(entry)
  syncHistory()
}

export function hasLayer(id: string): boolean {
  return stack.some(entry => entry.layer.id === id)
}

export function layerDepth(): number {
  return stack.length
}

export function resetLayers(): void {
  clearTimeout(rewind)
  rewind = undefined
  stack.length = 0
  pushed.length = 0
}
