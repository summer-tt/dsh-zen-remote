'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createHash } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const http = require('node:http')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { PeerMux } = require('../lib/peer/mux.js')
const { createRelayHandler } = require('../lib/relay-server.js')
const { createRelayPool } = require('../lib/relay-pool.js')
const { createShareStore } = require('../lib/share-store.js')
const { installIntercept } = require('../lib/intercept.js')
const { RelayError } = require('../lib/relay-client.js')
const { toVirtual } = require('../lib/virtual-id.js')
const { SECRET, FOLLOW_ARGS, makeEventsGate, makeLocalGate, LocalEventsGateway, collectFrames, waitFor, fakeClock } = require('./helpers/relay-e2e-harness.cjs')

const id = FOLLOW_ARGS.request.address.sessionId
const relayId = '0123abcd'
const version = 'host-version'

// Exchange real encrypted gateway frames. Only the gateway transport and the Core service are test doubles.
async function peerHistory(t, {
  legacy = false, browserVersion = false, v4 = true, cold = false, gatewayPage, attestedPage, listing, clock, diagnostic, controller,
  supportsExpectedPromptTurn = true, supportsQueueActions = true, supportsSharedDrafts = false, promptInvoke,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zr-peer-history-'))
  const store = createShareStore({ file: join(root, 'shares.json'), idleHours: 48 })
  store.share(id)
  const reads = []
  const promptCalls = []
  const expectedPromptTurn = typeof supportsExpectedPromptTurn === 'function'
    ? supportsExpectedPromptTurn
    : () => supportsExpectedPromptTurn
  const service = {
    ...(browserVersion ? { supportsBrowserHistoryVersion: true } : {}),
    async readRelayHistoryPage(request, _signal, authorized) {
      reads.push({ method: 'page', request, authorized: authorized() })
      if (cold) return undefined
      if (attestedPage) return attestedPage(request)
      return { historyVersion: version, header: { id }, records: [] }
    },
    async *followRelayHistory(request, _signal, authorized) {
      reads.push({ method: 'follow', request, authorized: authorized() })
      yield { type: 'snapshot', historyVersion: version, header: { id }, records: [], cursor: 8 }
    },
    isCurrentRelayHistoryVersion: (sessionId, value) => sessionId === id && value === version,
  }
  if (!v4) delete service.isCurrentRelayHistoryVersion
  const handler = createRelayHandler({
    secret: SECRET, store,
    serverInfo: { serverId: relayId, serverName: () => 'Host', dshVersion: 'test' },
    getHistoryWindowService: () => legacy || (controller && controller.state !== 'ready') ? undefined : service,
    isSessionControllerMissing: () => controller?.state === 'missing',
    clock, diagnostic,
    supportsQueueActions: () => supportsQueueActions,
    supportsExpectedPromptTurn: expectedPromptTurn,
    ...(supportsSharedDrafts ? { supportsSharedDrafts: () => true } : {}),
    gateway: {
      wireStream: { open: async (_endpoint, _payload, _uplink, _peer, signal) => makeEventsGate(signal).iterable },
      invoke: async call => {
        if (call.namespace === 'session' && call.method === 'prompt') {
          promptCalls.push(call)
          return promptInvoke !== undefined ? promptInvoke(call) : { accepted: true }
        }
        if (call.method === 'page') return gatewayPage?.(call.args.request) ?? { records: [], legacy: true }
        return listing ? listing(call) : { items: [] }
      },
      async *stream({ method, args }) {
        assert.equal(method, 'follow')
        reads.push({ method, request: args.request })
        yield { type: 'snapshot', header: { id }, records: [], cursor: 8 }
      },
    },
  })
  const a = generatePeerIdentity()
  const b = generatePeerIdentity()
  const common = { networkId: '0123456789abcdef', relaySecret: () => SECRET }
  const A = new PeerMux({ ...common, identity: a, relayHandler: () => undefined,
    sendGatewayBinary: bytes => setImmediate(() => B.handleGatewayFrame(bytes)) })
  const B = new PeerMux({ ...common, identity: b, relayHandler: () => handler,
    sendGatewayBinary: bytes => setImmediate(() => A.handleGatewayFrame(bytes)) })
  const lifetime = new AbortController()
  const { signal } = lifetime
  let handle
  const pool = createRelayPool({ stateFile: join(root, 'state.json'), computeOwnFingerprints: () => ({}), clock,
    onStateChange: () => handle?.notePoolEvent(), onServerRemoved: () => handle?.notePoolEvent() })
  t.after(() => {
    lifetime.abort()
    handle?.uninstall()
    pool.stop()
    handler.closeAll()
    A.close()
    B.close()
    rmSync(root, { recursive: true, force: true })
  })
  const connectMux = () => {
    A.ensureSession(b.nodeId, b.publicKeyHex, 'B')
    B.ensureSession(a.nodeId, a.publicKeyHex, 'A')
    A.enableRelayPath(b.nodeId)
  }
  const replaceMuxSession = () => {
    B.dropSession(a.nodeId)
    A.dropSession(b.nodeId)
    connectMux()
  }
  connectMux()
  const mount = (target = pool) => target.mountVirtual({ entryId: b.nodeId, serverId: b.nodeId, serverName: 'B',
    fetchImpl: A.createFetchForPeer(b.nodeId) }).client
  const client = mount()
  const info = await client.connect()
  assert.equal(info.serverId, relayId)
  assert.equal(pool.isVirtual(b.nodeId), true)
  assert.equal(pool.getByServerId(b.nodeId).client, client)
  const openBrowser = async () => {
    const peer = { principal: { kind: 'owner' } }
    const gate = makeLocalGate(signal)
    const gateway = new LocalEventsGateway(gate)
    if (listing) gateway.dispatchRpc = async () => ({ ok: true, value: { items: [] } })
    handle = installIntercept({ raw: gateway, pool, getHistoryBrowserPeer: () => peer, prewarm: false, diagnostic })
    gate.push({ type: 'ready', clientId: 'browser' })
    gate.push({ type: 'emit', event: 'api-session/history-owner', args: [{ ownerEpoch: 'owner', supportsHistoryWindowStart: true }] })
    const frames = []
    const events = await gateway.wireStream.open('$events', { args: {} }, undefined, peer, signal)
    let ended = false
    const reading = (async () => { for await (const frame of events) frames.push(frame) })().finally(() => { ended = true })
    t.after(() => reading)
    const address = { kind: 'session', sessionId: toVirtual(b.nodeId, id) }
    const page = fields => gateway.rpcBridge('session/page', { args: { request: {
      address, beforeSeq: 3, throughSeq: 8, ...fields,
    } } }, signal, peer)
    const follow = fields => gateway.wireStream.open('session/follow', { args: { request: { address, ...fields } } }, undefined, peer, signal)
    const prompt = fields => gateway.rpcBridge('session/prompt', { args: { request: {
      requestId: 'peer-staged-id', sessionId: address.sessionId, mode: 'queue',
      content: [{ type: 'text', text: 'synthetic peer prompt' }], ...fields,
    } } }, signal, peer)
    const next = async (old, serverId = b.nodeId) => {
      const find = () => frames.find(f => f.event === 'api-session/history-route' && f.args[0].serverId === serverId &&
        f.args[0].available && f.args[0].routeEpoch !== old)?.args[0]
      await waitFor(() => find() !== undefined)
      return find()
    }
    const list = _request => gateway.rpcBridge('session/list', { args: { _request } }, signal, peer)
    return { frames, address, page, follow, prompt, handle, next, list, gate, ended: () => ended }
  }
  return { handler, device: `peer:${a.nodeId}`, nodeId: b.nodeId, store, client, pool, info, signal, reads, promptCalls, mount, openBrowser, replaceMuxSession }
}

// The same relay handler also receives ordinary authenticated gateway HTTP. A device string alone is not a mux identity.
async function httpRelay(t, handler) {
  const server = http.createServer((req, res) => handler(req, res).catch(() => res.destroy()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return (device, endpoint, body) => fetch(`http://127.0.0.1:${server.address().port}/_dsh/zen-remote/relay/v1/${endpoint}`, {
    method: 'POST', signal: AbortSignal.timeout(3000), body: JSON.stringify(body), headers: {
      'x-zen-remote-secret': SECRET, 'x-zen-remote-via': 'gateway', 'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': device,
    },
  })
}

function historyEvents(env) {
  return env.client.openStream('$zr', 'events', {}, env.signal, { historyEvents: true })[Symbol.asyncIterator]()
}

test('cold titles cross a paired encrypted relay into both legacy lists and window-specific snapshots', async t => {
  const row = { sessionId: id, formatStatus: 'current', running: false, agentAvailable: false, updatedAt: 1, blank: false }
  const titleSnapshot = { title: 'From the log', asOfSeq: 41 }
  const queries = []
  const env = await peerHistory(t, { listing: call => {
    if (call.namespace !== 'session') return { items: [] }
    if (call.method === 'list') return { items: [row] }
    queries.push([call.namespace, call.method, call.args])
    return { kind: 'sequenced', values: { title: titleSnapshot.title, privateState: 'hidden' }, asOfSeq: 41 }
  } })
  const fake = await httpRelay(t, env.handler)
  const other = await fake(env.device, 'invoke', { namespace: 'session', method: 'list', args: { _request: {} } })
  assert.equal((await other.json()).value.items[0].titleSnapshot, undefined)
  assert.equal(queries.length, 0)
  const browser = await env.openBrowser()
  const route = await browser.next()
  const virtual = { ...row, sessionId: browser.address.sessionId, titleSnapshot }
  assert.deepEqual((await browser.list({})).value.items, [virtual])
  const request = { incrementalRelay: true, relayEventClientId: 'browser', relaySnapshotVersion: 1, relaySyncVersion: 1 }
  assert.equal((await browser.list(request)).value.relaySyncVersion, 1)
  const snapshot = () => browser.frames.find(frame => frame.event === 'api-session/relay-snapshot' && frame.args[0].relaySyncVersion === 1)?.args[0]
  await waitFor(() => snapshot() !== undefined)
  assert.equal(snapshot().relayEventClientId, 'browser')
  assert.equal(snapshot().routeEpoch, route.routeEpoch)
  assert.equal(snapshot().complete, true)
  assert.deepEqual(snapshot().items, [virtual])
  assert.ok(queries.length >= 2)
  for (const query of queries) assert.deepEqual(query, ['session', 'projections', { request: { sessionId: id } }])
  assert.equal(Object.hasOwn(row, 'titleSnapshot'), false)
})

test('history handshake distinguishes paired desktop, HTTP peer header and authenticated mux', async t => {
  const env = await peerHistory(t)
  const post = await httpRelay(t, env.handler)
  const paired = await (await post('desktop-1', 'handshake', {})).json()
  assert.equal(paired.supportsVerifiedHistoryWindow, true)
  assert.equal(paired.supportsExpectedPromptTurn, true)
  assert.equal(paired.queueActionsVersion, 2)
  const forged = await (await post(env.device, 'handshake', {})).json()
  assert.equal(forged.ok, true)
  assert.equal(forged.supportsVerifiedHistoryWindow, undefined)
  assert.equal(forged.supportsExpectedPromptTurn, undefined)
  assert.equal(forged.queueActionsVersion, undefined)
  const stream = await post(env.device, 'stream', { namespace: '$zr', method: 'events', args: {}, historyEvents: true })
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    let line = ''
    while (!line.includes('\n')) {
      const part = await reader.read()
      assert.equal(part.done, false)
      line += part.value
    }
    assert.equal(JSON.parse(line.split('\n')[0]).frame.type, 'ready')
  } finally { await reader.cancel() }
  assert.equal(env.info.supportsExpectedPromptTurn, true)
  assert.equal(env.info.queueActionsVersion, undefined)
  assert.equal(env.info.supportsVerifiedHistoryWindow, true)
})

test('mux history leg authorizes shared v4 reads and staged prompts, never HTTP replay or queue edits', async t => {
  const env = await peerHistory(t)
  const [ready] = await collectFrames(historyEvents(env), 1)
  assert.equal(ready.type, 'history-ready')
  assert.equal(ready.historyPageVersion, 4)
  assert.match(ready.leg, /^[a-f0-9]{32}$/)
  assert.match(ready.shareEpoch, /^[a-f0-9]{32}$/)
  const read = () => env.client.invoke('session', 'page', FOLLOW_ARGS, env.signal, ready.leg, ready.shareEpoch)
  assert.equal((await read()).historyVersion, version)
  const post = await httpRelay(t, env.handler)
  const fields = { namespace: 'session', args: FOLLOW_ARGS, historyEventLeg: ready.leg }
  for (const [endpoint, args] of [['invoke', { method: 'page', historyPageVersion: 4, historyShareEpoch: ready.shareEpoch }],
    ['stream', { method: 'follow' }]]) {
    const reply = await post(env.device, endpoint, { ...fields, ...args })
    assert.equal(reply.status, 403)
    assert.equal((await reply.json()).error.code, 'history-route-changed')
  }
  const invoke = (method, request) => env.client.invoke('session', method, { request }, env.signal, ready.leg)
  const prompt = { sessionId: id, requestId: 'test-id', mode: 'steer', expectedTurn: { startSeq: 3 },
    content: [{ type: 'text', text: 'test' }] }
  assert.deepEqual(await invoke('prompt', prompt), { accepted: true })
  assert.deepEqual(env.promptCalls.map(call => call.args), [{ request: prompt }])
  const replay = await post(env.device, 'invoke', { namespace: 'session', args: { request: prompt }, method: 'prompt', historyEventLeg: ready.leg })
  assert.equal(replay.status, 403)
  assert.equal((await replay.json()).error.code, 'prompt-route-mismatch')
  await assert.rejects(env.client.invoke('session', 'prompt', { request: { ...prompt, queueEditDelivery: 'send' } }, env.signal, ready.leg),
    { code: 'bad-request' })
  await assert.rejects(invoke('promptQueueEdit', { ...prompt, queueEditDelivery: 'check' }), { code: 'queue-route-mismatch' })
  await assert.rejects(invoke('updateQueueCompatible', { sessionId: id, itemId: 'a',
    action: { kind: 'move', anchorItemId: 'b', position: 'after', expectedQueueRevision: 0 } }), { code: 'queue-route-mismatch' })
  env.store.unshare(id, 'manual')
  env.store.share(id)
  await assert.rejects(read(), { code: 'history-route-changed' })
  await assert.rejects(invoke('prompt', { ...prompt, requestId: 'rotated-id' }), { code: 'prompt-route-mismatch' })
  assert.equal(env.promptCalls.length, 1)
  assert.equal(env.reads.length, 1)
})

test('authenticated peer publishes staged prompt capability and relays versioned steer receipts with dedupe and turn checks', async t => {
  const currentTurn = { startSeq: 7 }
  const delivered = new Map()
  const env = await peerHistory(t, {
    supportsSharedDrafts: true,
    promptInvoke: async call => {
      const request = call.args.request
      const prior = delivered.get(request.requestId)
      if (prior !== undefined) return prior
      if (request.expectedTurn !== undefined && request.expectedTurn.startSeq !== currentTurn.startSeq) {
        throw Object.assign(new Error('Original turn is no longer available for steering.'), {
          code: 'session/prompt-turn-unavailable',
          details: { sessionId: request.sessionId, startSeq: request.expectedTurn.startSeq },
        })
      }
      const receipt = { accepted: true, requestId: request.requestId }
      delivered.set(request.requestId, receipt)
      return receipt
    },
  })
  assert.equal(env.info.supportsVerifiedHistoryWindow, true)
  assert.equal(env.info.supportsExpectedPromptTurn, true)
  assert.equal(env.info.sharedDraftsVersion, 1)
  assert.equal(env.info.queueActionsVersion, undefined)
  const browser = await env.openBrowser()
  const route = await browser.next()
  assert.equal(route.supportsExpectedPromptTurn, true)
  assert.equal(route.historyPageVersion, 4)
  assert.equal(route.queueActionsVersion, undefined)
  const content = [
    { type: 'text', text: 'synthetic peer steer' },
    { type: 'image', mediaType: 'image/png', data: 'AA==' },
  ]
  const fields = {
    requestId: 'peer-steer-1', mode: 'steer', expectedTurn: { startSeq: 7 },
    draftVersion: 3, draftGeneration: 'gen-a', clientTimeZone: 'Asia/Shanghai', content,
    expectedRouteEpoch: route.routeEpoch,
  }
  const receipt = { accepted: true, requestId: 'peer-steer-1' }
  assert.deepEqual(await browser.prompt(fields), { ok: true, value: receipt })
  assert.equal(env.promptCalls.length, 1)
  assert.deepEqual(env.promptCalls[0].args, { request: {
    requestId: 'peer-steer-1', sessionId: id, mode: 'steer', expectedTurn: { startSeq: 7 },
    draftVersion: 3, draftGeneration: 'gen-a', clientTimeZone: 'Asia/Shanghai', content,
  } })
  assert.deepEqual(await browser.prompt(fields), { ok: true, value: receipt })
  assert.equal(env.promptCalls.length, 2)
  assert.deepEqual(env.promptCalls[1].args, env.promptCalls[0].args)
  currentTurn.startSeq = 8
  assert.deepEqual(await browser.prompt(fields), { ok: true, value: receipt })
  assert.equal(env.promptCalls.length, 3)
  const stale = await browser.prompt({ ...fields, requestId: 'peer-steer-stale' })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'session/prompt-turn-unavailable')
  assert.equal(env.promptCalls.length, 4)
  assert.deepEqual(env.promptCalls[3].args.request.expectedTurn, { startSeq: 7 })
  assert.deepEqual(await browser.prompt({ requestId: 'peer-queue-1', mode: 'queue',
    content: [{ type: 'text', text: 'queued over the peer leg' }], expectedRouteEpoch: route.routeEpoch }), {
    ok: true, value: { accepted: true, requestId: 'peer-queue-1' },
  })
  assert.equal(env.promptCalls.length, 5)
  assert.deepEqual(env.promptCalls[4].args.request, {
    requestId: 'peer-queue-1', sessionId: id, mode: 'queue', content: [{ type: 'text', text: 'queued over the peer leg' }],
  })
  const queueEdit = await browser.prompt({ ...fields, requestId: 'peer-queue-edit', queueEditDelivery: 'send' })
  assert.equal(queueEdit.error.code, 'queue-actions-unsupported')
  assert.equal(env.promptCalls.length, 5)
})

test('authenticated peer staged prompts require verified history and live Host capability', async t => {
  const noCap = await peerHistory(t, { supportsExpectedPromptTurn: false })
  assert.equal(noCap.info.supportsVerifiedHistoryWindow, true)
  assert.equal(noCap.info.supportsExpectedPromptTurn, undefined)
  assert.equal(noCap.info.queueActionsVersion, undefined)
  const [ready] = await collectFrames(historyEvents(noCap), 1)
  assert.equal(ready.type, 'history-ready')
  await assert.rejects(noCap.client.invoke('session', 'prompt', { request: {
    sessionId: id, requestId: 'no-cap', mode: 'steer', expectedTurn: { startSeq: 1 }, content: [{ type: 'text', text: 'test' }],
  } }, noCap.signal, ready.leg), { code: 'expected-turn-unsupported' })
  const browser = await noCap.openBrowser()
  const route = await browser.next()
  assert.equal(route.supportsExpectedPromptTurn, undefined)
  const refused = await browser.prompt({ expectedRouteEpoch: route.routeEpoch, mode: 'steer', expectedTurn: { startSeq: 1 } })
  assert.equal(refused.error.code, 'expected-turn-unsupported')
  assert.equal(noCap.promptCalls.length, 0)

  let capable = true
  const live = await peerHistory(t, { supportsExpectedPromptTurn: () => capable })
  assert.equal(live.info.supportsExpectedPromptTurn, true)
  const [liveReady] = await collectFrames(historyEvents(live), 1)
  capable = false
  await assert.rejects(live.client.invoke('session', 'prompt', { request: {
    sessionId: id, requestId: 'live-cap', mode: 'steer', expectedTurn: { startSeq: 1 }, content: [{ type: 'text', text: 'test' }],
  } }, live.signal, liveReady.leg), { code: 'expected-turn-unsupported' })
  assert.equal(live.promptCalls.length, 0)
})

test('authenticated peer staged prompts stay fenced to the active mux, event leg and share', async t => {
  const env = await peerHistory(t)
  const request = requestId => ({ request: {
    sessionId: id, requestId, mode: 'steer', expectedTurn: { startSeq: 2 },
    content: [{ type: 'text', text: 'leg fenced' }],
  } })
  const prompt = (client, leg, requestId) => client.invoke('session', 'prompt', request(requestId), env.signal, leg)
  await assert.rejects(env.client.invoke('session', 'prompt', request('no-leg'), env.signal), { code: 'prompt-route-mismatch' })
  await assert.rejects(prompt(env.client, 'f'.repeat(32), 'stale-leg'), { code: 'prompt-route-mismatch' })
  const [ready] = await collectFrames(historyEvents(env), 1)
  assert.equal(ready.type, 'history-ready')
  assert.deepEqual(await prompt(env.client, ready.leg, 'active-leg'), { accepted: true })
  env.store.unshare(id, 'manual')
  await assert.rejects(prompt(env.client, ready.leg, 'unshared-old'), { code: 'not-shared' })
  const [unsharedLeg] = await collectFrames(historyEvents(env), 1)
  assert.equal(unsharedLeg.type, 'history-ready')
  await assert.rejects(prompt(env.client, unsharedLeg.leg, 'unshared'), { code: 'not-shared' })
  env.store.share(id)
  await assert.rejects(prompt(env.client, ready.leg, 'rotated-leg'), { code: 'prompt-route-mismatch' })
  assert.deepEqual(await prompt(env.client, unsharedLeg.leg, 'reshared'), { accepted: true })
  env.pool.unmountVirtual(env.nodeId)
  env.replaceMuxSession()
  const client = env.mount()
  await client.connect()
  await assert.rejects(prompt(client, unsharedLeg.leg, 'reconnected-old'), { code: 'prompt-route-mismatch' })
  const [fresh] = await collectFrames(historyEvents({ client, signal: env.signal }), 1)
  assert.equal(fresh.type, 'history-ready')
  assert.notEqual(fresh.leg, unsharedLeg.leg)
  assert.deepEqual(await prompt(client, fresh.leg, 'reconnected-new'), { accepted: true })
  assert.deepEqual(env.promptCalls.map(call => call.args.request.requestId), ['active-leg', 'reshared', 'reconnected-new'])
})

test('virtual peer publishes an owner-bound v4 route, verifies follow/page and rejects the old mount after removal', async t => {
  const env = await peerHistory(t)
  const pairing = env.pool.getByServerId(env.nodeId).historyPairing
  assert.ok(pairing, 'authenticated virtual mount needs a history pairing')
  const { frames, address, page, follow, handle, next } = await env.openBrowser()
  const route = await next()
  const ownerIndex = frames.findIndex(f => f.event === 'api-session/history-owner')
  assert.ok(ownerIndex >= 0 && ownerIndex < frames.findIndex(f => f.event === 'api-session/history-route'))
  assert.equal(route.serverId, env.nodeId)
  assert.equal(route.historyPageVersion, 4)
  assert.equal(route.supportsExpectedPromptTurn, true)
  assert.equal(route.queueActionsVersion, undefined)
  assert.ok(route.cacheEpoch && Number.isSafeInteger(route.cacheRevision) && route.continuityEpoch)
  const scope = { serverId: route.serverId, cacheEpoch: route.cacheEpoch, cacheRevision: route.cacheRevision }
  const web = { verifiedHistoryWindow: true, historyRouteEpoch: route.routeEpoch }
  const request = { ...web, remoteHistoryPageVersion: 4 }
  for (const fields of [web, request]) {
    const stream = await follow({ ...fields, historyWindowStart: 1 })
    const iterator = stream[Symbol.asyncIterator]()
    const [opening] = await collectFrames(iterator, 1)
    assert.equal(opening.header.id, address.sessionId)
    assert.equal(opening.historyVersion, version)
    await iterator.return()
  }
  assert.equal((await page(request)).value.historyVersion, version)
  const desktopRead = () => handle.readDesktopHistoryPage(address.sessionId, scope, 8, 3, env.signal)
  assert.equal((await desktopRead()).header.id, address.sessionId)
  assert.equal(env.reads[0].request.historyWindowStart, 1)
  assert.deepEqual(env.reads.map(r => [r.method, r.authorized, r.request.address.sessionId]),
    [['follow', true, id], ['follow', true, id], ['page', true, id], ['page', true, id]])
  assert.equal(env.pool.unmountVirtual(env.nodeId), true)
  assert.equal(await desktopRead(), undefined)
  await env.mount().connect()
  const fresh = await next(route.routeEpoch)
  assert.notEqual(env.pool.getByServerId(env.nodeId).historyPairing, pairing)
  assert.notEqual(fresh.cacheEpoch, route.cacheEpoch)
  assert.notEqual(fresh.continuityEpoch, route.continuityEpoch)
  assert.equal(fresh.supportsExpectedPromptTurn, true)
  assert.equal((await page(request)).error.code, 'history-route-changed')
  assert.equal(await desktopRead(), undefined)
  assert.equal(env.reads.length, 4)
  assert.equal((await page({ ...request, historyRouteEpoch: fresh.routeEpoch })).value.historyVersion, version)
})

test('virtual peer retries history admission when nodeId differs from relay handshake serverId', async t => {
  const clock = fakeClock()
  const env = await peerHistory(t, { clock })
  assert.notEqual(env.nodeId, env.info.serverId)
  const browser = await env.openBrowser()
  const route = await browser.next()
  const openStream = env.client.openStream.bind(env.client)
  let firstAttempt = true
  let openAttempts = 0
  env.client.openStream = (namespace, method, ...args) => {
    openAttempts++
    if (namespace === 'session' && method === 'follow') {
      assert.equal('streamPressureVersion' in args[0].request, false)
      assert.equal('streamSource' in args[0].request, false)
    }
    if (firstAttempt && namespace === 'session' && method === 'follow') {
      firstAttempt = false
      throw new RelayError('too-many-streams', 'busy', 429)
    }
    return openStream(namespace, method, ...args)
  }
  const stream = await browser.follow({ verifiedHistoryWindow: true, historyRouteEpoch: route.routeEpoch,
    streamPressureVersion: 1, streamSource: 'pendingHero' })
  const iterator = stream[Symbol.asyncIterator]()
  assert.deepEqual(await iterator.next(), { value: { type: 'stream-pressure' }, done: false })
  const opening = iterator.next()
  await waitFor(() => clock.pending === 1)
  assert.equal(openAttempts, 1)
  assert.equal(clock.pending, 1)
  clock.advance(250)
  const first = await opening
  assert.equal(first.done, false)
  assert.equal(first.value.header.id, browser.address.sessionId)
  assert.equal(openAttempts, 2)
  assert.equal(env.reads.filter(read => read.method === 'follow').length, 1)
  await iterator.return()
})

test('verified history returns a localized busy message after bounded retries', async t => {
  const clock = fakeClock()
  const env = await peerHistory(t, { clock })
  const browser = await env.openBrowser()
  const route = await browser.next()
  const open = env.client.openStream.bind(env.client)
  env.client.openStream = (namespace, method, ...args) => {
    if (namespace === 'session' && method === 'follow') throw new RelayError('too-many-streams', 'private', 429)
    return open(namespace, method, ...args)
  }
  const stream = await browser.follow({ verifiedHistoryWindow: true, historyRouteEpoch: route.routeEpoch })
  const failed = assert.rejects(stream[Symbol.asyncIterator]().next(), {
    code: 'too-many-streams', message: '远端订阅已满，请稍后重试', isDSHRemoteError: true,
  })
  for (const delay of [250, 500, 1000]) {
    await waitFor(() => clock.pending === 1)
    clock.advance(delay)
  }
  await failed
})

async function desktopReader(env) {
  const { address, handle, next } = await env.openBrowser()
  const { serverId, cacheEpoch, cacheRevision } = await next()
  const scope = { serverId, cacheEpoch, cacheRevision }
  return {
    sessionId: address.sessionId,
    read: (chunk, ifVersion, grant = scope) =>
      handle.readDesktopHistoryPage(address.sessionId, grant, 8, 3, env.signal, ifVersion, chunk),
    scope,
  }
}

test('private v4 keeps the Host byte slices intact across PeerMux and virtualizes only the header', async t => {
  const records = [0, 1, 2].map(seq => ({ type: 'event', event: { seq, time: seq, type: 'tool/result',
    data: { text: seq === 2 ? '历史🙂'.repeat(30000) : 'small' } } }))
  const bytes = Buffer.from(JSON.stringify(records))
  assert.ok(bytes.length > 256 * 1024)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const split = bytes.indexOf('历史') + 150001 // Mid-codepoint: a receiver must not decode individual chunks as text.
  const base = { historyVersion: version, header: { id, createdAt: 42 }, cursor: 8, hasMore: false,
    previousHistoryVersion: 'before-rewind', unchangedBeforeSeq: 2 }
  const env = await peerHistory(t, { attestedPage(request) {
    if (!request.historyChunk) return undefined
    const { offset } = request.historyChunk
    const data = bytes.subarray(offset, offset === 0 ? split : bytes.length).toString('base64')
    return { ...base, historyChunk: { offset, totalBytes: bytes.length, data, sha256 } }
  } })
  const { read, sessionId } = await desktopReader(env)
  const parts = []
  for (const chunk of [{ offset: 0 }, { offset: split, version }]) {
    const first = chunk.offset === 0
    const reply = await read(chunk, first ? 'before-rewind' : undefined)
    assert.deepEqual(env.reads.at(-1), { method: 'page', authorized: true, request: {
      ...FOLLOW_ARGS.request, throughSeq: 8, beforeSeq: 3, remoteHistoryPageVersion: 4,
      ...(first ? { ifRemoteHistoryVersion: 'before-rewind' } : {}), historyChunk: chunk,
    } })
    const { historyChunk, ...meta } = reply
    assert.deepEqual(meta, { ...base, header: { ...base.header, id: sessionId } })
    const { data, ...info } = historyChunk
    assert.deepEqual(info, { offset: chunk.offset, totalBytes: bytes.length, sha256 })
    parts.push(Buffer.from(data, 'base64'))
  }
  assert.equal(env.reads.length, 2)
  assert.ok(Buffer.concat(parts).equals(bytes))
})

test('private v4 accepts an unsplit response from an older Host and omits the chunk field for older readers', async t => {
  const env = await peerHistory(t)
  const { read, sessionId } = await desktopReader(env)
  const expected = { historyVersion: version, header: { id: sessionId }, records: [] }
  assert.deepEqual(await read(), expected)
  assert.equal(Object.hasOwn(env.reads[0].request, 'historyChunk'), false)
  assert.deepEqual(await read({ offset: 0 }), expected)
  assert.deepEqual(env.reads[1].request.historyChunk, { offset: 0 })
})

test('private v4 chunk publication still checks the scope, Session id, live version and sharing', async t => {
  const env = await peerHistory(t, { attestedPage: () => response })
  const { read, scope } = await desktopReader(env)
  const chunk = { offset: 1, version }
  const response = { historyVersion: version, header: { id: 'different' }, cursor: 8, hasMore: false,
    historyChunk: { offset: 1, totalBytes: 2, data: 'XQ==', sha256: createHash('sha256').update('[]').digest('hex') } }
  assert.equal(await read(chunk, undefined, { ...scope, cacheRevision: scope.cacheRevision + 1 }), undefined)
  assert.equal(env.reads.length, 0)
  assert.equal(await read(chunk), undefined)
  response.header.id = id
  response.historyVersion = 'retired'
  await assert.rejects(read(chunk), { code: 'history-version-changed' })
  env.store.unshare(id, 'manual')
  assert.equal(await read(chunk), undefined)
  assert.equal(env.reads.length, 2)
})

test('private v4 withholds a pending chunk after the Session is unshared and shared again', async t => {
  const entered = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const env = await peerHistory(t, { attestedPage() { entered.resolve(); return pending.promise } })
  const { read } = await desktopReader(env)
  const result = read({ offset: 1, version })
  await Promise.race([entered.promise, result])
  env.store.unshare(id, 'manual')
  env.store.share(id)
  pending.resolve({ historyVersion: version, header: { id }, cursor: 8, hasMore: false,
    historyChunk: { offset: 1, totalBytes: 2, data: 'XQ==', sha256: createHash('sha256').update('[]').digest('hex') } })
  assert.equal(await result, undefined)
  assert.equal(env.reads.length, 1)
})

for (const method of ['page', 'follow']) {
  for (const mode of ['ordinary', 'verified', 'v4']) {
    test(`UI ${mode} session/${method} cannot forward a private historyChunk`, async t => {
      let ordinaryPage
      const env = await peerHistory(t, { gatewayPage(request) { ordinaryPage = request } })
      const browser = await env.openBrowser()
      const route = await browser.next()
      const fields = {
        historyChunk: { offset: 11, version: 'from-ui' },
        ...(mode === 'ordinary' ? {} : { verifiedHistoryWindow: true, historyRouteEpoch: route.routeEpoch }),
        ...(mode === 'v4' ? { remoteHistoryPageVersion: 4 } : {}),
      }
      if (method === 'page') {
        assert.equal((await browser.page(fields)).ok, true)
      } else {
        const iterator = (await browser.follow(fields))[Symbol.asyncIterator]()
        try { assert.equal((await iterator.next()).value.header.id, browser.address.sessionId) }
        finally { await iterator.return() }
      }
      const request = ordinaryPage ?? env.reads[0]?.request
      assert.equal(request?.address.sessionId, id)
      assert.equal(Object.hasOwn(request, 'historyChunk'), false)
    })
  }
}

for (const { label, browserVersion, v4 } of [
  { label: 'capable v4 Host', browserVersion: true, v4: true },
  { label: 'Desktop-only v4 Host', browserVersion: false, v4: true },
  { label: 'Host without v4', browserVersion: true, v4: false },
]) {
  test(`Web history paging via ${label} uses attestation only on explicit mutual support`, async t => {
    const env = await peerHistory(t, { browserVersion, v4 })
    const browser = await env.openBrowser()
    const route = await browser.next()
    assert.equal(route.historyPageVersion, v4 ? 4 : undefined)
    const web = { verifiedHistoryWindow: true, historyRouteEpoch: route.routeEpoch, beforeSeq: 805, throughSeq: 900 }
    assert.equal((await browser.page(web)).value.legacy, true)
    assert.equal(env.reads.length, 0, 'a verified route alone must not select Desktop paging')
    const result = await browser.page({ ...web, browserHistoryVersion: true })
    if (browserVersion && v4) {
      assert.equal(result.value.historyVersion, version)
      assert.deepEqual(env.reads, [{ method: 'page', authorized: true, request: {
        ...FOLLOW_ARGS.request, beforeSeq: 805, throughSeq: 900, browserHistoryVersion: true, remoteHistoryPageVersion: 4,
      } }])
    } else {
      assert.equal(result.value.legacy, true)
      assert.deepEqual(env.reads, [])
    }
  })
}

for (const change of ['none', 'rewind', 'unshare']) {
  test(`Web history on a cold session rechecks the ordinary page (concurrent change: ${change})`, async t => {
    const pending = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const env = await peerHistory(t, { browserVersion: true, cold: true, gatewayPage(request) {
      entered.resolve(request)
      return pending.promise
    } })
    const browser = await env.openBrowser()
    const route = await browser.next()
    const result = browser.page({ verifiedHistoryWindow: true, historyRouteEpoch: route.routeEpoch, browserHistoryVersion: true })
    const fallback = await Promise.race([entered.promise, result.then(() => null)])
    if (change === 'rewind') env.handler.invalidateHistoryPages(id)
    if (change === 'unshare') env.store.unshare(id, 'manual')
    pending.resolve({ records: [], legacy: true })
    const reply = await result
    assert.equal(fallback?.address.sessionId, id, 'an unavailable live version still permits an ordinary Web page')
    if (change === 'none') assert.equal(reply.value.legacy, true)
    else {
      assert.equal(reply.ok, false)
      assert.ok(['not-shared', 'history-route-changed', 'history-version-changed'].includes(reply.error.code))
    }
    assert.equal(env.reads.length, 1, 'try the browser version service before the ordinary gateway')
    assert.equal(env.reads[0].request.browserHistoryVersion, true)
  })
}

async function negotiatedBrowser(env) {
  const browser = await env.openBrowser()
  const route = await browser.next()
  await browser.list({ incrementalRelay: true, relayEventClientId: 'browser', relaySnapshotVersion: 1, relaySyncVersion: 1 })
  const received = epoch => browser.frames.some(f => f.event === 'api-session/relay-snapshot' && f.args[0].routeEpoch === epoch)
  await waitFor(() => received(route.routeEpoch))
  return { ...browser, route, received }
}

test('parked virtual peer retries a missing controller without ending the negotiated window or reusing a grant', { timeout: 5000 }, async t => {
  const clock = fakeClock()
  const controller = { state: 'ready' }
  const records = []
  const diagnostic = (event, _level, fields) => {
    if (event === 'relay.history_handshake') records.push([event, fields.reason])
  }
  const env = await peerHistory(t, { clock, controller, diagnostic, listing: () => ({ items: [] }) })
  const other = await peerHistory(t, { clock, listing: () => ({ items: [] }) })
  await other.mount(env.pool).connect()
  const browser = await negotiatedBrowser(env)
  const healthy = await browser.next(undefined, other.nodeId)
  await waitFor(() => browser.received(healthy.routeEpoch))
  const old = browser.route.routeEpoch
  const pairing = env.pool.getByServerId(env.nodeId).historyPairing
  const read = historyRouteEpoch => browser.page({ verifiedHistoryWindow: true, remoteHistoryPageVersion: 4, historyRouteEpoch })
  // PeerEngine parks the authenticated mount across peer-left(offline), then resumes on a fresh mux path.
  env.client.disconnect()
  env.replaceMuxSession()
  controller.state = 'missing'
  env.client.resume()
  const first = await env.client.connect().catch(error => error)
  browser.gate.push({ type: 'marker' })
  await waitFor(() => browser.ended() || browser.frames.some(f => f.type === 'marker'))
  assert.equal(browser.ended(), false, 'temporarily missing controller must not close the entire $events stream')
  assert.equal(first.status, 503)
  assert.equal(first.code, 'offline')
  assert.equal(env.client.state, 'offline')
  assert.equal(env.client.historyAdmissionIdentity, undefined)
  assert.equal(env.pool.getByServerId(env.nodeId).historyPairing, pairing)
  assert.equal((await read(old)).ok, false)
  assert.equal(env.reads.length, 0)
  const otherPage = await browser.page({ address: { kind: 'session', sessionId: toVirtual(other.nodeId, id) },
    verifiedHistoryWindow: true, remoteHistoryPageVersion: 4, historyRouteEpoch: healthy.routeEpoch })
  assert.equal(otherPage.value.historyVersion, version, 'the other Host keeps its original verified route')
  clock.advance(1000)
  await assert.rejects(env.client.connect(), { status: 503, code: 'offline' })
  controller.state = 'ready'
  clock.advance(2000)
  const fresh = await browser.next(old)
  await waitFor(() => browser.received(fresh.routeEpoch))
  assert.equal((await read(old)).error.code, 'history-route-changed')
  assert.equal((await read(fresh.routeEpoch)).value.historyVersion, version)
  assert.deepEqual(records.map(([, reason]) => reason), ['history-service-ready', 'history-service-pending', 'history-service-ready'])
})

test('only authenticated mux handshakes wait, bounded per controller outage, and legacy controllers answer immediately', async t => {
  const clock = fakeClock()
  const controller = { state: 'ready' }
  const env = await peerHistory(t, { clock, controller })
  const post = await httpRelay(t, env.handler)
  controller.state = 'missing'
  for (const device of ['desktop-1', env.device]) {
    const response = await post(device, 'handshake', {})
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.supportsVerifiedHistoryWindow, undefined)
    assert.equal(body.supportsExpectedPromptTurn, device === 'desktop-1' ? true : undefined)
  }
  const pending = () => assert.rejects(env.client.connect(), { code: 'offline', status: 503 })
  await pending()
  await assert.rejects(env.client.invoke('session', 'list', { _request: {} }), { code: 'offline' })
  assert.equal(env.client.state, 'offline')
  for (const delay of [1000, 2000]) {
    clock.advance(delay)
    await pending()
  }
  clock.advance(5000)
  await waitFor(() => env.client.state === 'online')
  assert.equal(env.client.handshakeInfo.supportsVerifiedHistoryWindow, undefined)
  assert.equal(env.client.handshakeInfo.supportsExpectedPromptTurn, undefined)
  controller.state = 'ready'
  const ready = await env.client.connect()
  assert.equal(ready.supportsVerifiedHistoryWindow, true)
  assert.equal(ready.supportsExpectedPromptTurn, true)
  controller.state = 'missing'
  await pending()
  controller.state = 'legacy'
  const legacy = await env.client.connect()
  assert.equal(legacy.supportsVerifiedHistoryWindow, undefined)
  assert.equal(legacy.supportsExpectedPromptTurn, undefined)
})

test('a confirmed downgrade after a peer restart revokes the cache and ends the verified generation', async t => {
  const controller = { state: 'ready' }
  const reasons = []
  const env = await peerHistory(t, { controller, listing: () => ({ items: [] }),
    diagnostic(event, _level, fields) {
      if (event !== 'relay.history_route') reasons.push([event, fields.reason])
      throw new Error('diagnostic sink unavailable')
    } })
  const browser = await negotiatedBrowser(env)
  env.client.disconnect()
  env.replaceMuxSession()
  controller.state = 'legacy'
  env.client.resume()
  assert.equal((await env.client.connect()).supportsVerifiedHistoryWindow, undefined)
  await waitFor(browser.ended)
  assert.equal(env.pool.getByServerId(env.nodeId).historyPairing, undefined)
  assert.ok(browser.frames.some(f => f.event === 'api-session/history-route' && f.args[0].revokedCacheEpoch === browser.route.cacheEpoch))
  assert.deepEqual(reasons.slice(-2), [['relay.history_handshake', 'history-unsupported'], ['relay.events_ended', 'history-downgrade']])
})

test('removing a pending peer immediately revokes cached history and cancels retries', async t => {
  const clock = fakeClock()
  const controller = { state: 'ready' }
  const env = await peerHistory(t, { clock, controller, listing: () => ({ items: [] }) })
  const browser = await negotiatedBrowser(env)
  controller.state = 'missing'
  clock.advance(30_000)
  await waitFor(() => env.client.state === 'offline')
  assert.notEqual(env.client.nextRetryAt, null)
  assert.equal(env.pool.unmountVirtual(env.nodeId), true)
  assert.equal(env.client.nextRetryAt, null)
  await waitFor(() => browser.frames.some(f => f.event === 'api-session/history-route' && f.args[0].revokedCacheEpoch === browser.route.cacheEpoch))
  assert.equal(browser.ended(), false)
  assert.equal((await browser.page({ verifiedHistoryWindow: true, historyRouteEpoch: browser.route.routeEpoch })).ok, false)
  assert.equal(env.reads.length, 0)
})

test('a new authenticated mux session with the same node id cannot reuse the previous history leg', async t => {
  const env = await peerHistory(t)
  const [old] = await collectFrames(historyEvents(env), 1)
  assert.equal(old.type, 'history-ready')
  const read = (client, leg) => client.invoke('session', 'page', FOLLOW_ARGS, env.signal, leg.leg, leg.shareEpoch)
  assert.equal((await read(env.client, old)).historyVersion, version)
  env.pool.unmountVirtual(env.nodeId)
  env.replaceMuxSession()
  const client = env.mount()
  await client.connect()
  const [fresh] = await collectFrames(historyEvents({ client, signal: env.signal }), 1)
  assert.equal(fresh.type, 'history-ready')
  assert.notEqual(fresh.leg, old.leg)
  await assert.rejects(read(client, old), { code: 'history-route-changed' })
  assert.equal((await read(client, fresh)).historyVersion, version)
  assert.equal(env.reads.length, 2)
})

test('virtual peer without the Host history service retains ordinary pages but cannot claim a verified route', async t => {
  const env = await peerHistory(t, { legacy: true })
  assert.equal(env.info.supportsVerifiedHistoryWindow, undefined)
  assert.equal(env.info.supportsExpectedPromptTurn, undefined)
  assert.equal(env.info.queueActionsVersion, undefined)
  const post = await httpRelay(t, env.handler)
  const paired = await (await post('desktop-1', 'handshake', {})).json()
  assert.equal(paired.supportsVerifiedHistoryWindow, undefined)
  assert.equal(paired.supportsExpectedPromptTurn, true)
  assert.equal(paired.queueActionsVersion, undefined)
  const forged = await (await post(env.device, 'handshake', {})).json()
  assert.equal(forged.supportsExpectedPromptTurn, undefined)
  const [first] = await collectFrames(historyEvents(env), 1)
  assert.equal(first.type, 'ready')
  const { page, frames } = await env.openBrowser()
  assert.equal((await page({})).value.legacy, true)
  assert.equal((await page({ verifiedHistoryWindow: true, historyRouteEpoch: 'old' })).error.code, 'history-route-changed')
  assert.equal(frames.some(frame => frame.event === 'api-session/history-route'), false)
  assert.deepEqual(env.reads, [])
})
