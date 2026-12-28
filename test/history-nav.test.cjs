// Back-gesture layer stack. Android's system back is the browser's back, so
// the page stack has to be mirrored into history or the gesture leaves the
// PWA (see history-nav.ts). These drive the real module against a minimal
// history/window stub — no DOM, no session, no DSH.
const assert = require('node:assert/strict')
const test = require('node:test')

/** Minimal history + popstate wiring, faithful to the ordering that matters. */
function harness(t, initial = null) {
  const prevWindow = Object.getOwnPropertyDescriptor(global, 'window')
  const prevLocation = Object.getOwnPropertyDescriptor(global, 'location')
  const prevHistory = Object.getOwnPropertyDescriptor(global, 'history')
  t.after(() => {
    if (prevWindow === undefined) delete global.window
    else Object.defineProperty(global, 'window', prevWindow)
    if (prevLocation === undefined) delete global.location
    else Object.defineProperty(global, 'location', prevLocation)
    if (prevHistory === undefined) delete global.history
    else Object.defineProperty(global, 'history', prevHistory)
  })
  const entries = [{ state: initial }]
  let index = 0
  let onPop = null
  global.window = {
    addEventListener: (type, fn) => { if (type === 'popstate') onPop = fn },
    removeEventListener: () => {},
  }
  global.location = { href: 'https://example.test/' }
  global.history = {
    get state() { return entries[index].state },
    pushState(state) { entries.length = index + 1; entries.push({ state }); index += 1 },
    back() {
      global.history.go(-1)
    },
    go(delta) {
      if (index + delta < 0) return
      index += delta
      onPop && onPop({ state: entries[index].state })
    },
  }
  return { depth: () => index }
}

async function load() {
  // Fresh module per test: the stack is module-level state. Imports the .ts
  // source directly via Node's type stripping, the same way this repo's
  // check-*.mjs self-checks do — the client build inlines everything into one
  // bundle, so there is no standalone module to load.
  const mod = await import('../src/client/history-nav.ts?' + Math.random())
  return mod
}

test('a layer gives the back gesture something to close instead of exiting', async (t) => {
  const h = harness(t)
  const { pushLayer, hasLayer, layerDepth } = await load()
  let closed = false
  pushLayer({ id: 'session', close: () => { closed = true } })
  assert.equal(hasLayer('session'), true)
  assert.equal(h.depth(), 1, 'one history entry to spend')
  global.history.back()
  assert.equal(closed, true, 'back closed the layer')
  assert.equal(layerDepth(), 0)
})

test('nested layers close top-down, one gesture each', async (t) => {
  harness(t)
  const { pushLayer, layerDepth } = await load()
  const order = []
  pushLayer({ id: 'session', close: () => order.push('session') })
  pushLayer({ id: 'info', close: () => order.push('info') })
  assert.equal(layerDepth(), 2)
  global.history.back()
  assert.deepEqual(order, ['info'], 'the sheet closes first, the session stays')
  global.history.back()
  assert.deepEqual(order, ['info', 'session'])
})

test('popLayer closes once and reconciles history', async (t) => {
  harness(t)
  const { pushLayer, popLayer, layerDepth } = await load()
  let closed = 0
  pushLayer({ id: 'info', close: () => { closed += 1 } })
  popLayer('info')
  assert.equal(closed, 1, 'closed exactly once across tap and popstate')
  assert.equal(layerDepth(), 0, 'history and the stack agree')
})

test('closing out of order does not take the layer above with it', async (t) => {
  harness(t)
  const { pushLayer, popLayer, hasLayer } = await load()
  const order = []
  pushLayer({ id: 'session', close: () => order.push('session') })
  pushLayer({ id: 'modal-1', close: () => order.push('modal-1') })
  popLayer('session')
  assert.deepEqual(order, ['session'], 'only the named layer closed')
  assert.equal(hasLayer('modal-1'), true, 'the deeper layer is still open')
})

test('one gesture crossing several entries closes every layer above the target', async (t) => {
  const h = harness(t)
  const { pushLayer, layerDepth } = await load()
  const order = []
  pushLayer({ id: 'a', close: () => order.push('a') })
  pushLayer({ id: 'b', close: () => order.push('b') })
  pushLayer({ id: 'c', close: () => order.push('c') })
  // A restored session or a fast double-back can land more than one entry down.
  global.history.back()
  global.history.back()
  assert.deepEqual(order, ['c', 'b'])
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)
})

test('a throwing layer does not strand the ones underneath it', async (t) => {
  harness(t)
  const { pushLayer, layerDepth } = await load()
  let bottom = false
  pushLayer({ id: 'bottom', close: () => { bottom = true } })
  pushLayer({ id: 'boom', close: () => { throw new Error('nope') } })
  global.history.back()
  global.history.back()
  assert.equal(bottom, true)
  assert.equal(layerDepth(), 0)
})

test('the same id is never stacked twice', async (t) => {
  harness(t)
  const { pushLayer, layerDepth } = await load()
  pushLayer({ id: 'info', close: () => {} })
  pushLayer({ id: 'info', close: () => {} })
  assert.equal(layerDepth(), 1)
})

test('restored depth does not swallow the first tap or spend a second back', async t => {
  const h = harness(t, { dshNav: 1 })
  const nav = await load()
  let closed = 0
  nav.pushLayer({ id: 'session', close: () => closed++ })
  nav.popLayer('session')
  nav.popLayer('session')
  assert.equal(closed, 1)
  assert.equal(h.depth(), 0)
  assert.equal(nav.layerDepth(), 0)
})

test('delayed popstate leaves the list visible and a reopened session intact', async t => {
  const h = harness(t)
  const nav = await load()
  const back = history.back
  let requests = 0
  history.back = () => requests++
  const closed = []
  nav.pushLayer({ id: 'session', close: () => closed.push('old') })
  nav.popLayer('session')
  nav.popLayer('session')
  assert.deepEqual(closed, ['old'])
  assert.equal(requests, 1)
  nav.pushLayer({ id: 'session', close: () => closed.push('new') })
  back()
  assert.equal(h.depth(), 1)
  assert.deepEqual(closed, ['old'])
  back()
  assert.deepEqual(closed, ['old', 'new'])
})

test('archive from info leaves no obsolete session entry on the list', async t => {
  const h = harness(t)
  const nav = await load()
  const closed = []
  for (const id of ['session', 'info']) nav.pushLayer({ id, close: () => closed.push(id) })
  nav.popLayer('session')
  nav.popLayer('info')
  assert.equal(h.depth(), 0)
  assert.deepEqual(closed, ['session', 'info'])
})

test('blocked pushState and foreign history never navigate away on tap', async t => {
  const h = harness(t)
  const nav = await load()
  const push = history.pushState
  history.pushState = () => { throw new Error('blocked') }
  let closed = 0
  const layer = { id: 'session', close: () => closed++ }
  nav.pushLayer(layer)
  nav.popLayer(layer.id)
  assert.equal(h.depth(), 0)
  history.pushState = push
  nav.pushLayer(layer)
  history.pushState({ other: true })
  nav.popLayer(layer.id)
  assert.equal(h.depth(), 2)
  assert.equal(closed, 2)
})
