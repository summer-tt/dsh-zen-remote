const { test } = require('node:test')
const assert = require('node:assert/strict')

test('renderer retention diagnostics follow live owners and visibility across reconnects without posting to a peer', async t => {
  const { observeStreamRetention } = await import('../src/client/effects/stream-retention.ts')
  let diagnosticId = '11111111-1111-4111-8111-111111111111'
  const connection = { get diagnosticConnectionId() { return diagnosticId } }
  const id = 'zr~1234abcd~child'
  const held = { retainedBy: { sidechat: 2, 'private-owner': 1 }, connectedBy: { sidechat: 1 } }
  const signals = new Set()
  const subscribe = notify => { signals.add(notify); return () => signals.delete(notify) }
  const notify = () => { for (const fn of signals) fn() }
  const sessions = { retainInfo: () => ({ getSnapshot: () => held }), list: { subscribe, getSnapshot: () => ({ byId: {
    [id]: { id, retainedBy: held.retainedBy },
    local: { id: 'local', retainedBy: { mainView: 1 } },
  } }) } }
  observeStreamRetention({ get: () => ({}), sessions })()
  assert.equal(signals.size, 0)
  const original = globalThis.document
  const doc = new EventTarget()
  doc.baseURI = 'https://host.invalid/prefix/'
  globalThis.document = doc
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document })
  const posts = []
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    posts.push({ path, body: JSON.parse(init.body), mode: init.mode, redirect: init.redirect })
    return { ok: true }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flush = async () => { t.mock.timers.tick(200); await Promise.resolve() }
  connection.state = { subscribe }
  const { Context } = require('@deepseek-ai/cordis')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  root.provide('connection', connection)
  root.provide('sessions', sessions)
  const fiber = root.plugin({ name: 'zen-retention', inject: ['sessions'], apply(ctx) {
    ctx.effect(() => observeStreamRetention(ctx), 'stream observations')
  } })
  await fiber.await()
  await flush()
  assert.deepEqual(posts, [{ path: 'https://host.invalid/prefix/_dsh/zen-remote/client/stream-retention', mode: 'same-origin', redirect: 'error',
    body: { connectionId: connection.diagnosticConnectionId, rows: [{ id, retainedBy: { sidechat: 2, other: 1 }, connectedBy: { sidechat: 1 }, visible: true }] } }])
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  await flush()
  assert.equal(posts[1].body.rows[0].visible, false)
  doc.visibilityState = 'visible'
  held.connectedBy = { recentViews: 1 }
  diagnosticId = '22222222-2222-4222-8222-222222222222'
  notify(); notify()
  await flush()
  assert.deepEqual(posts[2].body.rows[0].connectedBy, { recentViews: 1 })
  assert.equal(posts[2].body.rows[0].visible, false)
  assert.equal(posts[2].body.connectionId, connection.diagnosticConnectionId)
  held.retainedBy = {}
  notify()
  await flush()
  assert.deepEqual(posts[3].body.rows, [{ id, removed: true }])
  notify(); await fiber.dispose()
  assert.equal(signals.size, 0)
  await flush()
  assert.equal(posts.length, 4)
})
