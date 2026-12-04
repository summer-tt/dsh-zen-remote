const assert = require('node:assert/strict')
const { test } = require('node:test')

async function fixture() {
  const { SharedReadStreams } = await import('../lib/shared-read-streams.js')
  const requests = []
  const relay = {
    subscribe() { return () => {} },
    openStream(namespace, method, args, signal) {
      const { promise, resolve } = Promise.withResolvers()
      const { promise: finish, resolve: end } = Promise.withResolvers()
      requests.push({ namespace, method, args, signal, baseline: resolve, end })
      return (async function* () {
        const aborted = new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true }))
        const frame = await Promise.race([promise, aborted])
        if (frame === undefined) return
        yield frame
        await Promise.race([finish, aborted])
      })()
    },
  }
  return { streams: new SharedReadStreams(), relay, requests }
}

for (const endpoint of ['workspace/follow', 'session/control']) {
  test(`${endpoint} shares overlapping starts and gives late joins a fresh Host opening`, async () => {
    const { streams, relay, requests } = await fixture()
    const [abortA, abortB, abortC] = Array.from({ length: 3 }, () => new AbortController())
    const a = streams.open(relay, endpoint, abortA.signal)
    const b = streams.open(relay, endpoint, abortB.signal)
    const [first, second] = [a.next(), b.next()]
    assert.equal(requests.length, 1)
    const baseline = { type: 'baseline', value: { beforeUnshare: true } }
    requests[0].baseline(baseline)
    assert.equal((await first).value, baseline)
    assert.equal((await second).value, baseline)
    const c = streams.open(relay, endpoint, abortC.signal)
    const late = c.next()
    assert.equal(requests.length, 2)
    const freshBaseline = { type: 'baseline', value: {} }
    requests[1].baseline(freshBaseline)
    assert.equal((await late).value, freshBaseline)
    abortA.abort()
    assert.equal(requests[0].signal.aborted, false)
    abortB.abort()
    assert.equal(requests[0].signal.aborted, true)
    assert.equal(requests[1].signal.aborted, false)
    abortC.abort()
    await Promise.all([a.return(), b.return(), c.return()])
  })
}

test('sharing stays scoped to the relay instance and endpoint', async () => {
  const { streams, relay, requests } = await fixture()
  const controllers = Array.from({ length: 3 }, () => new AbortController())
  const iterators = [
    streams.open(relay, 'workspace/follow', controllers[0].signal),
    streams.open(relay, 'session/control', controllers[1].signal),
    streams.open({ ...relay }, 'workspace/follow', controllers[2].signal),
  ]
  const reads = iterators.map(iterator => iterator.next())
  assert.equal(requests.length, 3)
  assert.deepEqual(requests.map(({ namespace, method }) => `${namespace}/${method}`), ['workspace/follow', 'session/control', 'workspace/follow'])
  controllers.forEach(controller => controller.abort())
  assert.ok((await Promise.all(reads)).every(result => result.done))
})

test('a new pairing cannot join an opening or receive its old frames', async () => {
  const { streams, relay, requests } = await fixture()
  const controller = new AbortController()
  relay.handshakeInfo = { serverId: 'same-host' }
  relay.lastHandshakeDigest = 'first-pairing'
  const old = streams.open(relay, 'session/control', controller.signal).next()
  relay.lastHandshakeDigest = 'new-pairing'
  const current = streams.open(relay, 'session/control', controller.signal).next()
  assert.equal(requests.length, 2)
  requests[0].baseline({ type: 'baseline', value: 'old' })
  requests[1].baseline({ type: 'baseline', value: 'new' })
  assert.equal((await old).done, true)
  assert.equal((await current).value.value, 'new')
  controller.abort()
})

for (const notify of [false, true]) {
  test(`a pairing change discards queued frames ${notify ? 'on notification' : 'at delivery'}`, async () => {
    const { SharedReadStreams } = await import('../lib/shared-read-streams.js')
    const controller = new AbortController()
    const produced = Promise.withResolvers()
    const finish = Promise.withResolvers()
    let stateChanged = () => {}
    const relay = {
      lastHandshakeDigest: 'old',
      subscribe(callback) { stateChanged = callback; return () => {} },
      async *openStream() {
        yield 'baseline'
        yield 'queued old delta'
        produced.resolve()
        await finish.promise
      },
    }
    try {
      const iterator = new SharedReadStreams().open(relay, 'session/control', controller.signal)
      assert.equal((await iterator.next()).value, 'baseline')
      await produced.promise
      relay.lastHandshakeDigest = 'new'
      if (notify) stateChanged()
      assert.equal((await iterator.next()).done, true)
    } finally {
      controller.abort()
      finish.resolve()
    }
  })
}

test('a slow subscriber fails independently when its queue reaches the bound', async () => {
  const { SharedReadStreams } = await import('../lib/shared-read-streams.js')
  const controller = new AbortController()
  const streams = new SharedReadStreams()
  let requests = 0
  const relay = {
    subscribe() { return () => {} },
    async *openStream() {
      requests++
      for (let i = 0; i < 40; i++) yield i
    },
  }
  const fast = streams.open(relay, 'workspace/follow', controller.signal)
  const slow = streams.open(relay, 'workspace/follow', controller.signal)
  const slowFirst = slow.next()
  const received = []
  for await (const frame of fast) received.push(frame)
  assert.equal((await slowFirst).value, 0)
  assert.equal(received.length, 40)
  assert.equal(requests, 1)
  await assert.rejects(slow.next(), /too slow/)
})
