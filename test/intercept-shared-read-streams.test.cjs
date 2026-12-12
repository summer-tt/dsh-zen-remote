const { test } = require('node:test')
const assert = require('node:assert/strict')
const { FakeTypertGateway, createControllableRelay, createGate, install, LOCAL_BASELINE, REMOTE_BASELINE, readSome, flushAsync, waitForStream } = require('./helpers/intercept-harness.cjs')

test('two gateway callers keep independent local merges but share one remote opening', async t => {
  const gateway = new FakeTypertGateway()
  const relay = createControllableRelay()
  const localGates = []
  gateway.openWireStream = async function (_endpoint, _payload, _uplink, _peer, signal) {
    const gate = createGate(signal)
    localGates.push(gate)
    return gate.iterable
  }
  const { handle } = install(gateway, relay)
  const a = new AbortController()
  const b = new AbortController()
  t.after(() => { a.abort(); b.abort(); handle.uninstall() })
  const [first, second] = await Promise.all([a, b].map(async controller =>
    (await gateway.wireTap('workspace/follow', { args: {} }, undefined, gateway.operatorPeer(), controller.signal, { signal: controller.signal }))[Symbol.asyncIterator](),
  ))
  const waiting = [readSome(first, 1), readSome(second, 1)]
  assert.equal(localGates.length, 2)
  for (const gate of localGates) gate.push(LOCAL_BASELINE)
  await Promise.all(waiting)
  assert.equal(relay.streams.length, 1)
  relay.streams[0].gate.push(REMOTE_BASELINE)
  assert.deepEqual(await readSome(first, 5), await readSome(second, 5))
  a.abort()
  await flushAsync()
  assert.equal(relay.streams[0].aborted, false)
  b.abort()
  await flushAsync()
  assert.equal(relay.streams[0].aborted, true)
})

test('a paused workspace consumer receives an applied removal before the fresh baseline', async t => {
  const a = new AbortController()
  const b = new AbortController()
  const gateway = new FakeTypertGateway()
  const relay = createControllableRelay()
  gateway.openWireStream = async (_endpoint, _payload, _uplink, _peer, signal) => {
    const gate = createGate(signal)
    gate.push(LOCAL_BASELINE)
    return gate.iterable
  }
  const { handle } = install(gateway, relay)
  t.after(() => { a.abort(); b.abort(); handle.uninstall() })
  const open = async controller => (await gateway.wireTap('workspace/follow', { args: {} }, undefined, gateway.operatorPeer(), controller.signal, { signal: controller.signal }))[Symbol.asyncIterator]()
  const first = await open(a)
  await readSome(first, 1)
  relay.streams[0].gate.push(REMOTE_BASELINE)
  const visible = (await readSome(first, 5)).find(frame => frame.type === 'upsert')
  assert.ok(visible)
  relay.streams[0].gate.push({ type: 'remove', workspaceId: REMOTE_BASELINE.value.items[0].workspaceId })
  await flushAsync()
  const second = await open(b)
  await readSome(second, 1)
  await waitForStream(relay, 2)
  const fresh = { ...REMOTE_BASELINE, value: { ...REMOTE_BASELINE.value, items: REMOTE_BASELINE.value.items.slice(1) } }
  relay.streams[1].gate.push(fresh)
  const [queued] = await readSome(first, 1)
  assert.deepEqual(queued, { type: 'remove', workspaceId: visible.workspace.workspaceId })
  const secondRemote = await readSome(second, 4)
  assert.ok(secondRemote.every(frame => frame.type !== 'remove'))
})

test('a control rollover fences the established window before its local baseline and serves the late join', async t => {
  const gateway = new FakeTypertGateway()
  const relay = createControllableRelay()
  const locals = []
  gateway.openWireStream = async (_endpoint, _payload, _uplink, _peer, signal) => {
    const gate = createGate(signal)
    locals.push(gate)
    return gate.iterable
  }
  const { handle } = install(gateway, relay)
  const a = new AbortController()
  const b = new AbortController()
  t.after(() => { a.abort(); b.abort(); handle.uninstall() })
  const open = async controller => (await gateway.wireTap('session/control', { args: {} }, undefined, gateway.operatorPeer(), controller.signal, { signal: controller.signal }))[Symbol.asyncIterator]()
  const baseline = { type: 'baseline', value: { projections: {} } }
  const first = await open(a)
  const pendingFirst = readSome(first, 2)
  assert.equal(relay.streams.length, 1)
  relay.streams[0].gate.push({ type: 'baseline', value: { projections: { remote: { asOfSeq: 7, values: { title: 'old' } } } } })
  await flushAsync()
  const second = await open(b)
  const pendingSecond = readSome(second, 2)
  locals[1].push(baseline)
  await waitForStream(relay, 2)
  assert.equal(relay.streams[0].aborted, true)
  relay.streams[1].gate.push({ type: 'baseline', value: { projections: { remote: { asOfSeq: 8, values: { title: 'fresh' } } } } })
  await flushAsync()
  locals[0].push(baseline)
  const [[localA, projectionA], [localB, projectionB]] = await Promise.all([pendingFirst, pendingSecond])
  assert.deepEqual([localA, localB], [baseline, baseline])
  assert.deepEqual(projectionA, projectionB)
  assert.equal(projectionA.value, 'fresh')
  assert.equal(relay.streams.length, 2)
})
