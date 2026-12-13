'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setImmediate: immediate } = require('node:timers/promises')

const { AGENT_SESSIONS_RPC_PATH, createAgentSessionsRpc } = require('../lib/agent-sessions-rpc.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { PeerMux } = require('../lib/peer/mux.js')
const { encodeFrameHeader, PeerFrameType, PEER_FRAME_MAGIC, PEER_FRAME_VERSION } = require('../lib/peer/wire.js')
const { createRelayHandler } = require('../lib/relay-server.js')
const { createShareStore } = require('../lib/share-store.js')

const fingerprintOf = identity => createHash('sha256').update(Buffer.from(identity.publicKeyHex, 'hex')).digest('hex')
const rpcUrl = `http://peer${AGENT_SESSIONS_RPC_PATH}`

function makePair(t, direct, receiverContext, receiverFactory = createAgentSessionsRpc, warn) {
  function makeHost(displayName, context, factory = createAgentSessionsRpc) {
    const identity = generatePeerIdentity()
    let mux
    const rpc = factory(() => ({
      agentSessionIdentity: () => ({ nodeId: identity.nodeId }),
      agentSessionPeers: () => mux.authenticatedPeers(),
      agentSessionFetch: id => mux.sessionPath(id) !== 'none' ? mux.createFetchForPeer(id) : undefined,
    }), context, warn)
    const connect = target => {
      mux = new PeerMux({
        identity,
        networkId: '0123456789abcdef',
        relaySecret: () => '',
        relayHandler: () => undefined,
        agentSessionRequest: rpc.handlePeerRequest,
        sendGatewayBinary: bytes => setImmediate(() => target.mux.handleGatewayFrame(bytes)),
      })
      mux.ensureSession(target.identity.nodeId, target.identity.publicKeyHex, target.displayName)
      t.after(() => { mux.close(); rpc.dispose() })
    }
    return { identity, displayName, service: rpc.service, dispose: rpc.dispose, connect, get mux() { return mux } }
  }
  const a = makeHost('Alpha')
  const b = makeHost('Beta', receiverContext, receiverFactory)
  a.connect(b)
  b.connect(a)
  const start = () => {
    for (const [host, target] of [[a, b], [b, a]]) {
      if (direct) {
        host.mux.setDirectPath(target.identity.nodeId, (frameType, streamId, plaintext, ack) => {
          // Test boundary: the production punch manager opens and validates these frames.
          setImmediate(() => target.mux.handleOpenedFrame({ srcNodeId: host.identity.nodeId, frameType, streamId, ack }, plaintext))
        })
      } else {
        host.mux.enableRelayPath(target.identity.nodeId)
      }
    }
  }
  return { a, b, start }
}

for (const direct of [false, true]) {
  test(`agent session RPC is bidirectional via ${direct ? 'authenticated UDP ingress' : 'signed gateway relay handshake'}`, { timeout: 3000 }, async t => {
    const { a, b, start } = makePair(t, direct)
    assert.deepEqual(a.service.identity(), { nodeId: a.identity.nodeId })
    assert.deepEqual(a.service.peers(), [], 'gateway announcement is insufficient to advertise a grant identity')
    await assert.rejects(a.service.invoke(b.identity.nodeId, 'list', {}), { code: 'peer-offline' })
    start()
    while (!a.service.peers()[0]?.online || !b.service.peers()[0]?.online) await immediate(undefined, { signal: t.signal })
    assert.deepEqual(a.service.peers(), [{ nodeId: b.identity.nodeId, displayName: 'Beta', online: true, peerFingerprint: fingerprintOf(b.identity) }])

    a.service.register(request => ({ ok: true, ...request }))
    const unregister = b.service.register(request => ({ ok: true, ...request }))
    const [fromAlpha, fromBeta] = await Promise.all([
      a.service.invoke(b.identity.nodeId, 'create', { title: '远程会话' }),
      b.service.invoke(a.identity.nodeId, 'delivery', { messageId: 'receipt-1' }),
    ])
    assert.deepEqual(fromAlpha, { ok: true, peerNodeId: a.identity.nodeId, peerFingerprint: fingerprintOf(a.identity), operation: 'create', payload: { title: '远程会话' } })
    assert.deepEqual(fromBeta, { ok: true, peerNodeId: b.identity.nodeId, peerFingerprint: fingerprintOf(b.identity), operation: 'delivery', payload: { messageId: 'receipt-1' } })

    const model = { provider: 'fixture', model: 'flash', reasoningEffort: 'high' }
    const requested = await a.service.invoke(b.identity.nodeId, 'createWithModel', { modelSelection: model })
    assert.deepEqual(requested, { ok: true, peerNodeId: a.identity.nodeId, peerFingerprint: fingerprintOf(a.identity),
      operation: 'createWithModel', payload: { modelSelection: model } })

    const forged = { peerNodeId: 'badbad00', peerFingerprint: 'f'.repeat(64) }
    const response = await a.mux.createFetchForPeer(b.identity.nodeId)(rpcUrl, {
      method: 'POST',
      headers: { 'x-zen-remote-device': `peer:${forged.peerNodeId}`, 'x-peer-fingerprint': forged.peerFingerprint },
      body: JSON.stringify({ ...forged, operation: 'list', payload: {} }),
    })
    assert.deepEqual(await response.json(), { ok: true, peerNodeId: a.identity.nodeId, peerFingerprint: fingerprintOf(a.identity), operation: 'list', payload: {} })

    const businessFailure = { ok: false, code: 'consent-required', message: 'Peer requires approval' }
    const unregisterFresh = b.service.register(() => businessFailure)
    unregister()
    assert.deepEqual(await a.service.invoke(b.identity.nodeId, 'send', {}), businessFailure)
    await assert.rejects(a.service.invoke(b.identity.nodeId, 'list', {}, AbortSignal.abort(new Error('sensitive abort reason'))), { code: 'aborted', message: 'Agent session RPC was aborted' })
    unregisterFresh()
    await assert.rejects(a.service.invoke(b.identity.nodeId, 'list', {}), { code: 'peer-unavailable' })
    b.service.register(() => { throw new Error('sensitive handler details') })
    await assert.rejects(a.service.invoke(b.identity.nodeId, 'list', {}), { code: 'peer-handler-error', message: 'Peer agent session handler failed' })
  })
}

test('gateway frames claiming a known peer must pass decryption', { timeout: 3000 }, async t => {
  const { a, b, start } = makePair(t, false)
  let called = false
  b.service.register(() => { called = true; return {} })
  const forgedFrame = Buffer.concat([
    encodeFrameHeader({ magic: PEER_FRAME_MAGIC, version: PEER_FRAME_VERSION, frameType: PeerFrameType.DATA,
      srcNodeId: a.identity.nodeId, dstNodeId: b.identity.nodeId, streamId: 1, seq: 0n, ack: 0 }),
    Buffer.from(JSON.stringify({ t: 'req', m: 'POST', p: AGENT_SESSIONS_RPC_PATH, h: {} })),
  ])
  b.mux.handleGatewayFrame(forgedFrame)
  assert.deepEqual(b.service.peers(), [])
  start()
  while (!b.service.peers()[0]?.online) await immediate(undefined, { signal: t.signal })
  b.mux.handleGatewayFrame(forgedFrame)
  await immediate()
  assert.equal(called, false)
})

test('agent session RPC bounds the JSON request and cancels a wait after admission', { timeout: 3000 }, async t => {
  const { a, b, start } = makePair(t, true)
  start()
  let entered
  const admitted = new Promise(resolve => { entered = resolve })
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  t.after(() => complete({ ok: true }))
  b.service.register(() => { entered(); return pending })

  await assert.rejects(a.service.invoke(b.identity.nodeId, 'send', { text: 'x'.repeat(1024 * 1024) }), { code: 'payload-too-large' })
  const controller = new AbortController()
  const result = a.service.invoke(b.identity.nodeId, 'send', { text: 'valid' }, controller.signal)
  await admitted
  controller.abort(new Error('sensitive abort reason'))
  await assert.rejects(result, { code: 'aborted', message: 'Agent session RPC was aborted' })
  complete({ ok: true })
  b.service.register(() => ({ ok: true }))
  assert.deepEqual(await a.service.invoke(b.identity.nodeId, 'list', {}), { ok: true })
})

for (const cause of ['disconnect', 'timeout', 'dispose', 'legacy']) {
  test(`agent session RPC bounds actual work and cancels on ${cause}`, { timeout: 5000 }, async t => {
    const { a, b, start } = makePair(t, true)
    start()
    if (cause === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
    const invoke = signal => a.service.invoke(b.identity.nodeId, 'send', {}, signal)
    const signals = []
    let running = 0
    const releases = []
    t.after(() => releases.forEach(resolve => resolve()))
    b.service.register(async request => {
      signals.push(request.signal)
      running++
      try {
        if (cause === 'legacy') await new Promise(resolve => releases.push(resolve))
        else await once(request.signal, 'abort')
        throw new Error('late business failure')
      } finally {
        running--
      }
    })
    for (let round = 1; round <= 2; round++) {
      const controllers = Array.from({ length: 16 }, () => new AbortController())
      const code = cause === 'timeout' ? 'peer-timeout' : cause === 'dispose' ? 'peer-unavailable' : 'aborted'
      const results = Promise.all(controllers.map(c => assert.rejects(invoke(c.signal), { code })))
      while (signals.length < 16 * round) await immediate(undefined, { signal: t.signal })
      assert.equal(running, 16)
      await assert.rejects(invoke(), { code: 'peer-busy' })
      if (cause === 'timeout') t.mock.timers.tick(30_000)
      else if (cause === 'dispose') b.dispose()
      else controllers.forEach(c => c.abort())
      await results
      while (signals.some(signal => !signal.aborted)) await immediate(undefined, { signal: t.signal })
      if (cause === 'legacy') {
        assert.equal(running, 16)
        await assert.rejects(invoke(), { code: 'peer-busy' })
        releases.splice(0).forEach(resolve => resolve())
      }
      await immediate()
      assert.equal(running, 0)
      if (cause === 'dispose') {
        await assert.rejects(invoke(), { code: 'peer-unavailable' })
        return
      }
    }
    b.service.register(() => ({ ok: true }))
    assert.deepEqual(await invoke(), { ok: true })
  })
}

for (const legacy of [false, true]) {
  test(`reload waits for receipts and limits only the same Host (${legacy ? 'ctx.root' : 'Context.root'})`, { timeout: 5000 }, async t => {
    const { Context } = require('@deepseek-ai/cordis')
    const host = new Context()
    const other = new Context()
    t.after(() => host.fiber.dispose())
    t.after(() => other.fiber.dispose())
    const row = root => legacy ? { root } : root.extend()
    const old = makePair(t, true, row(host))
    const fresh = await import('../lib/agent-sessions-rpc.js?reload')
    assert.notEqual(fresh.createAgentSessionsRpc, createAgentSessionsRpc)
    const next = makePair(t, true, row(host), fresh.createAgentSessionsRpc)
    const independent = makePair(t, true, row(other))
    old.start()
    next.start()
    independent.start()
    const receipts = []
    let unblock
    const readback = new Promise(resolve => { unblock = resolve })
    t.after(unblock)
    old.b.service.register(async ({ signal, payload }) => {
      receipts.push(payload)
      await once(signal, 'abort')
      await readback
      payload.verified = true
      return { ok: true }
    })
    const calls = Promise.all(Array.from({ length: 16 }, (_, id) =>
      assert.rejects(old.a.service.invoke(old.b.identity.nodeId, 'send', { id }), { code: 'peer-unavailable' })))
    while (receipts.length < 16) await immediate(undefined, { signal: t.signal })
    const drained = old.b.dispose()
    assert.equal(old.b.dispose(), drained)
    let unloaded = false
    drained.then(() => { unloaded = true })
    await calls
    next.b.service.register(() => ({ ok: true }))
    const invoke = () => next.a.service.invoke(next.b.identity.nodeId, 'send', {})
    await assert.rejects(invoke(), { code: 'peer-busy' })
    independent.b.service.register(() => ({ ok: true }))
    assert.deepEqual(await independent.a.service.invoke(independent.b.identity.nodeId, 'list', {}), { ok: true })
    assert.equal(unloaded, false)
    unblock()
    await drained
    assert.ok(receipts.every(item => item.verified))
    assert.deepEqual(await invoke(), { ok: true })
  })
}

test('Cordis unload reports a stuck consumer and blocks a new module until the receipt is durable', { timeout: 5000 }, async t => {
  const { Context } = require('@deepseek-ai/cordis')
  const host = new Context()
  const warnings = []
  let pair, signal, release
  const receipt = new Promise(resolve => { release = resolve })
  t.after(release)
  t.after(() => host.fiber.dispose())
  const events = []
  const provider = host.plugin(ctx => {
    pair = makePair(t, true, ctx, createAgentSessionsRpc, text => warnings.push(text))
    ctx.provide('zenRemote', { agentSessions: pair.b.service })
    ctx.effect(() => pair.b.dispose)
  })
  await provider.await()
  const consumer = host.plugin({
    inject: ['zenRemote'],
    apply(ctx) {
      ctx.effect(() => ctx.get('zenRemote').agentSessions.register(async request => {
        signal = request.signal
        await receipt
        events.push('verified')
        return {}
      }))
    },
  })
  await consumer.await()
  const fresh = await import('../lib/agent-sessions-rpc.js?replacement')
  const next = makePair(t, true, host.extend(), fresh.createAgentSessionsRpc)
  next.b.service.register(() => ({ ok: true }))
  const invoke = () => next.a.service.invoke(next.b.identity.nodeId, 'list', {})
  pair.start()
  next.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = assert.rejects(pair.a.service.invoke(pair.b.identity.nodeId, 'send', { text: 'private' }), { code: 'peer-unavailable' })
  while (!signal) await immediate(undefined, { signal: t.signal })
  const unloading = provider.dispose().then(() => events.push('unloaded'))
  await immediate()
  assert.equal(signal.aborted, true)
  const detached = consumer.await().then(() => events.push('detached'))
  await pending
  t.mock.timers.tick(29_999)
  assert.deepEqual(warnings, [])
  t.mock.timers.tick(1)
  await immediate()
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /drain timed out.*30000 ms.*1 pending.*reload blocked/)
  assert.doesNotMatch(warnings[0], /private/)
  await assert.rejects(invoke(), { code: 'peer-busy' })
  t.mock.timers.tick(300_000)
  assert.equal(warnings.length, 1)
  assert.deepEqual(events, [])
  release()
  await Promise.all([detached, unloading])
  assert.deepEqual(events, ['verified', 'detached', 'unloaded'])
  assert.deepEqual(await invoke(), { ok: true })
})

test('disposing the caller resets pending mux requests', { timeout: 3000 }, async t => {
  const { a, b, start } = makePair(t, true)
  start()
  let entered
  const admitted = new Promise(resolve => { entered = resolve })
  b.service.register(async ({ signal }) => {
    entered(signal)
    await once(signal, 'abort')
    return {}
  })
  const pending = a.service.invoke(b.identity.nodeId, 'list', {})
  const cancelled = once(await admitted, 'abort')
  a.dispose()
  await assert.rejects(pending, { code: 'aborted' })
  await cancelled
})

test('real HTTP cannot dispatch agent session RPC with anonymous or gateway-stamped headers', { timeout: 3000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'zr-agent-rpc-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const store = createShareStore({ file: join(home, 'shares.json'), idleHours: 48 })
  const relay = createRelayHandler({
    secret: 'test-gateway-secret', store,
    serverInfo: { serverId: '12345678', serverName: () => 'test', dshVersion: 'test', fingerprints: () => ({}) },
    gateway: {},
  })
  const server = createServer(relay)
  t.after(() => { relay.closeAll(); return new Promise(resolve => server.close(resolve)) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}${AGENT_SESSIONS_RPC_PATH}`
  const request = { method: 'POST', body: JSON.stringify({ operation: 'list', payload: {} }) }
  const anonymous = await fetch(url, request)
  assert.equal(anonymous.status, 401)
  await anonymous.body.cancel()
  const stamped = await fetch(url, { ...request, headers: {
    'x-zen-remote-secret': 'test-gateway-secret', 'x-zen-remote-via': 'gateway', 'x-zen-remote-role': 'desktop-client',
    'x-zen-remote-device': 'peer:12345678', 'x-peer-fingerprint': '1'.repeat(64),
  } })
  assert.equal(stamped.status, 404)
  await stamped.body.cancel()
})
