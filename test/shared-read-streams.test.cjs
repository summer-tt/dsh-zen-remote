const assert = require('node:assert/strict')
const { test } = require('node:test')
const { SharedReadStreams } = require('../lib/shared-read-streams.js')
const { RelayError } = require('../lib/relay-client.js')
const { createGate, flushAsync } = require('./helpers/intercept-harness.cjs')

function fixture() {
  const timers = new Map()
  const failures = []
  const requests = []
  const listeners = new Set()
  const relay = {
    state: 'online',
    authenticatedCredentialsIdentity: {},
    handshakeInfo: { serverId: '11223344' },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    notify() { for (const listener of [...listeners]) listener() },
    openStream(namespace, method, args, signal) {
      const gate = createGate(signal)
      const request = { namespace, method, args, signal, gate, afterAbort: undefined }
      requests.push(request)
      return (async function* () {
        try { yield* gate.iterable } finally { await request.afterAbort }
      })()
    },
  }
  const clock = {
    random: () => 0.5,
    setTimeout(fn, delay) { const handle = {}; timers.set(handle, { fn, delay }); return handle },
    clearTimeout(handle) { timers.delete(handle) },
  }
  const runTimer = async delay => {
    const pending = [...timers].find(([, timer]) => timer.delay === delay)
    assert.ok(pending, `no ${delay}ms timer in ${[...timers.values()].map(t => t.delay)}`)
    timers.delete(pending[0])
    pending[1].fn()
    await flushAsync()
  }
  const streams = new SharedReadStreams(clock, (endpoint, code, info) => failures.push({ endpoint, code, ...info }))
  const open = (endpoint = 'workspace/follow', client = relay) => {
    const control = new AbortController()
    const iterator = streams.open(client, endpoint, control.signal)
    return { iterator, abort: () => control.abort(), read: () => iterator.next(), async value() { return (await this.read()).value.frame } }
  }
  return { relay, requests, failures, timers, runTimer, open, listeners }
}

for (const endpoint of ['workspace/follow', 'session/control']) {
  test(`${endpoint} opens one fresh stream for two late joiners after the old stream finishes`, async () => {
    const f = fixture()
    const a = f.open(endpoint)
    const b = f.open(endpoint)
    const first = a.value()
    const second = b.value()
    assert.equal(f.requests.length, 1)
    f.requests[0].gate.push('first baseline')
    assert.deepEqual(await Promise.all([first, second]), ['first baseline', 'first baseline'])
    f.requests[0].gate.push('queued old delta')
    await flushAsync()
    const finalization = Promise.withResolvers()
    f.requests[0].afterAbort = finalization.promise
    const c = f.open(endpoint)
    const d = f.open(endpoint)
    const waiting = [c.value(), d.value()]
    assert.equal(f.timers.size, 1)
    await f.runTimer(25)
    assert.equal(f.requests[0].signal.aborted, true)
    assert.equal(f.requests.length, 1, 'old transport is still closing')
    waiting.push(a.value(), b.value())
    finalization.resolve()
    await flushAsync()
    assert.equal(f.requests.length, 2)
    f.requests[1].gate.push('fresh baseline')
    assert.deepEqual(await Promise.all(waiting), Array(4).fill('fresh baseline'))
    a.abort(); b.abort(); c.abort()
    assert.equal(f.requests[1].signal.aborted, false)
    d.abort()
    await flushAsync()
    assert.equal(f.requests[1].signal.aborted, true)
    assert.equal(f.listeners.size, 0)
  })
}

test('closing the only late joiner preserves the current stream', async () => {
  const f = fixture()
  const a = f.open()
  const first = a.value()
  f.requests[0].gate.push('baseline')
  await first
  const b = f.open()
  const waiting = b.read()
  assert.equal(f.timers.size, 1)
  b.abort()
  assert.equal((await waiting).done, true)
  assert.equal(f.timers.size, 0)
  assert.equal(f.requests[0].signal.aborted, false)
  a.abort()
})

test('refused and disconnected attempts retain one retry and all waiting members', async () => {
  const f = fixture()
  const a = f.open()
  const b = f.open()
  const reads = [a.value(), b.value()]
  f.requests[0].gate.throwNow(new RelayError('too-many-streams', 'busy', 429))
  await flushAsync()
  assert.deepEqual(f.failures, [{ endpoint: 'workspace/follow', code: 'too-many-streams', reason: 'unknown-limit',
    serverId: '11223344', shared: true, subscriberCount: 2, retryDelayMs: 700 }])
  await f.runTimer(700)
  assert.equal(f.requests.length, 2)
  f.relay.state = 'offline'
  f.relay.notify()
  f.requests[1].gate.finish()
  await flushAsync()
  await f.runTimer(2000)
  assert.equal(f.requests.length, 2)
  f.relay.state = 'online'
  f.relay.notify()
  assert.equal(f.requests.length, 3)
  f.requests[2].gate.push('new baseline')
  assert.deepEqual(await Promise.all(reads), ['new baseline', 'new baseline'])
  a.abort(); b.abort()
})

for (const notify of [false, true]) {
  test(`pairing change fences queued and handed-off frames ${notify ? 'with' : 'without'} notification`, async () => {
    const f = fixture()
    const a = f.open('session/control')
    const read = a.read()
    f.requests[0].gate.push('baseline')
    const first = (await read).value
    f.requests[0].gate.push('queued old delta')
    await flushAsync()
    f.relay.authenticatedCredentialsIdentity = {}
    if (notify) f.relay.notify()
    assert.equal(first.current(), false)
    assert.equal((await a.read()).done, true)
    await flushAsync()
    const b = f.open('session/control')
    const fresh = b.value()
    assert.equal(f.requests.length, 2)
    f.requests[1].gate.push('fresh baseline')
    assert.equal(await fresh, 'fresh baseline')
    b.abort()
  })
}

test('endpoint, target and subscriber capacity are independent and bounded', async () => {
  const f = fixture()
  const first = Array.from({ length: 16 }, () => f.open())
  const reads = first.map(reader => reader.read())
  await assert.rejects(f.open().read(), { code: 'too-many-streams' })
  assert.deepEqual(f.failures, [{ endpoint: 'workspace/follow', code: 'too-many-streams', reason: 'local-subscriber-limit',
    serverId: '11223344', shared: true, subscriberCount: 16, limit: 16 }])
  assert.equal(f.requests.length, 1)
  const control = f.open('session/control')
  const other = f.open('workspace/follow', { ...f.relay, handshakeInfo: { serverId: 'other' } })
  reads.push(control.read(), other.read())
  assert.equal(f.requests.length, 3)
  ;[...first, control, other].forEach(reader => reader.abort())
  assert.ok((await Promise.all(reads)).every(result => result.done))
})

test('slow member overflow does not stop the other member or replace its transport', async () => {
  const f = fixture()
  const a = f.open()
  const b = f.open()
  const first = [a.value(), b.value()]
  f.requests[0].gate.push('baseline')
  await Promise.all(first)
  for (let index = 0; index < 40; index++) {
    const frame = a.value()
    f.requests[0].gate.push(index)
    assert.equal(await frame, index)
  }
  await assert.rejects(b.read(), /too slow/)
  assert.equal(f.requests.length, 1)
  a.abort()
})
