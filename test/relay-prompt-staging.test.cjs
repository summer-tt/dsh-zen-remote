'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRelayClient } = require('../lib/relay-client.js')
const { createRelayPool } = require('../lib/relay-pool.js')
const { installIntercept } = require('../lib/intercept.js')
const { toVirtual } = require('../lib/virtual-id.js')
const { encodeSessionReferenceUri } = require('../lib/session-reference.js')
const { pairDesktop } = require('./util.cjs')
const { createE2eHarness, makeLocalGate, LocalEventsGateway, waitFor, collectFrames, fakeClock } = require('./helpers/relay-e2e-harness.cjs')

const harness = createE2eHarness('dsh-zen-remote-prompt-staging-')
test.before(() => harness.start())
test.after(() => harness.stop())

const accepted = { accepted: true }
const expectedTurn = { startSeq: 0 }
const promptRequest = (sessionId, fields) => ({
  requestId: 'staged-test-id', sessionId, mode: 'queue', content: [{ type: 'text', text: 'synthetic prompt' }], ...fields,
})
const promptCalls = (env) => env.invokeCalls.filter(call => call.namespace === 'session' && call.method === 'prompt')

async function openBrowser(t, env, transformResponse) {
  const calls = []
  const fetchImpl = async (url, init) => {
    if (new URL(url).pathname.endsWith('/invoke')) {
      const body = JSON.parse(init.body)
      if (body.namespace === 'session' && ['prompt', 'promptQueueEdit', 'updateQueueCompatible'].includes(body.method)) calls.push(body)
    }
    const response = await fetch(url, init)
    return transformResponse === undefined ? response : transformResponse(url, init, response)
  }
  const pool = createRelayPool({ stateFile: path.join(harness.ROOT, 'prompt-pairing.json'), fetchImpl })
  const events = new AbortController()
  t.after(async () => {
    events.abort()
    pool.stop()
    await env.stop()
  })
  const paired = await pool.pair({ serverUrl: `http://127.0.0.1:${env.proxyPort}`, token: env.deviceToken, deviceId: env.deviceId })
  assert.equal(paired.ok, true)
  const client = paired.entry.client
  const info = await client.connect()
  const gate = makeLocalGate(events.signal)
  const gateway = new LocalEventsGateway(gate)
  const peer = { principal: { kind: 'owner' } }
  const intercept = installIntercept({ raw: gateway, pool, getHistoryBrowserPeer: () => peer, prewarm: false })
  t.after(() => intercept.uninstall())
  gate.push({ type: 'ready', clientId: 'browser' })
  gate.push({ type: 'emit', event: 'api-session/history-owner', args: [{ ownerEpoch: 'owner', supportsHistoryWindowStart: true }] })
  const stream = await gateway.wireStream.open('$events', { args: {} }, undefined, peer, events.signal)
  const frames = []
  const reading = (async () => { for await (const frame of stream) frames.push(frame) })()
  t.after(() => reading)
  const findRoute = () => frames.find(frame => frame.event === 'api-session/history-route' && frame.args[0].available)?.args[0]
  await waitFor(() => findRoute() !== undefined)
  const route = findRoute()
  const prompt = (fields, caller = peer, signal) => gateway.rpcBridge('session/prompt', { args: { request: promptRequest(toVirtual(info.serverId, 'session-a'), fields) } }, signal, caller)
  const updateQueue = (action, { routeEpoch = route.routeEpoch, target = 'session-a', caller = peer } = {}) => {
    const sessionId = toVirtual(info.serverId, target)
    return gateway.rpcBridge('session/updateQueueAdvanced', {
      args: { request: { sessionId, itemId: 'queue-a', queueRouteEpoch: routeEpoch, action } },
    }, undefined, caller)
  }
  const readAttachment = (sessionId, attachment) => gateway.rpcBridge('session/attachment', {
    args: { request: { sessionId: toVirtual(info.serverId, sessionId), attachment } },
  }, undefined, peer)
  return { calls, client, events, frames, prompt, readAttachment, route, updateQueue }
}

test('staged Queue and Steer carry the active Host event leg and preserve the strict turn', async (t) => {
  const service = {}
  const env = await harness.boot({
    shared: ['session-a'], getHistoryWindowService: () => service,
    supportsExpectedPromptTurn: () => true, supportsQueueActions: () => true, invoke: () => accepted,
  })
  const browser = await openBrowser(t, env)
  const { routeEpoch } = browser.route
  assert.equal(browser.client.handshakeInfo.supportsExpectedPromptTurn, true)
  assert.equal(browser.route.supportsExpectedPromptTurn, true)

  for (const [fields, caller] of [
    [{ expectedRouteEpoch: 'unknown' }],
    [{ expectedRouteEpoch: routeEpoch }, { principal: { kind: 'owner' } }],
    [{ mode: 'steer', expectedTurn }],
  ]) {
    assert.equal((await browser.prompt(fields, caller)).error.code, 'prompt-route-mismatch')
  }
  assert.deepEqual(browser.calls, [], 'refused before the relay fetch')

  const queue = { expectedRouteEpoch: routeEpoch }
  const steer = { expectedRouteEpoch: routeEpoch, mode: 'steer', expectedTurn }
  assert.deepEqual(await browser.prompt(queue), { ok: true, value: accepted })
  assert.deepEqual(await browser.prompt(steer), { ok: true, value: accepted })
  const [queueWire, steerWire] = browser.calls
  assert.match(queueWire.historyEventLeg, /^[a-f0-9]{32}$/u)
  assert.equal(steerWire.historyEventLeg, queueWire.historyEventLeg)
  assert.deepEqual(queueWire.args.request, promptRequest('session-a'))
  assert.deepEqual(steerWire.args.request, promptRequest('session-a', { mode: 'steer', expectedTurn }))
  assert.deepEqual(promptCalls(env).map(call => call.args), [queueWire.args, steerWire.args])

  assert.deepEqual(await browser.prompt({ ...steer, queueEditDelivery: 'send' }), { ok: true, value: accepted })
  const queueEditWire = browser.calls.at(-1)
  assert.equal(queueEditWire.method, 'promptQueueEdit')
  assert.equal(queueEditWire.historyEventLeg, steerWire.historyEventLeg)
  assert.deepEqual(promptCalls(env).at(-1).args.request, promptRequest('session-a', { mode: 'steer', expectedTurn, queueEditDelivery: 'send' }))
})

test('a verified history route without a Host share epoch refuses staging before fetch', async (t) => {
  const service = {}
  const env = await harness.boot({
    shared: ['session-a'], getHistoryWindowService: () => service,
    supportsExpectedPromptTurn: () => true, invoke: () => accepted,
  })
  const stripShareEpoch = (url, init, response) => {
    if (!new URL(url).pathname.endsWith('/stream') || JSON.parse(init.body).historyEvents !== true) return response
    const strip = new TransformStream({
      transform(chunk, controller) { controller.enqueue(chunk.replace(/,"shareEpoch":"[a-f0-9]{32}"/gu, '')) },
    })
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    return new Response(response.body.pipeThrough(new TextDecoderStream()).pipeThrough(strip).pipeThrough(new TextEncoderStream()), {
      status: response.status, headers,
    })
  }
  const browser = await openBrowser(t, env, stripShareEpoch)
  assert.equal((await browser.prompt({ expectedRouteEpoch: browser.route.routeEpoch })).error.code, 'prompt-route-mismatch')
  assert.deepEqual(browser.calls, [])
})

test('the Host rechecks paired ownership, current event leg, share and capability for staged invokes', async (t) => {
  const service = {}
  let capable = true
  const env = await harness.boot({
    shared: ['session-a', 'session-b'], getHistoryWindowService: () => service,
    supportsExpectedPromptTurn: () => capable, invoke: () => accepted,
  })
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    await env.stop()
  })
  const info = await env.client.connect()
  assert.equal(info.supportsExpectedPromptTurn, true)
  const events = env.client.openStream('$zr', 'events', {}, controller.signal, { historyEvents: true })[Symbol.asyncIterator]()
  const [ready] = await collectFrames(events, 1)
  assert.equal(ready.type, 'history-ready')
  const invoke = (client, id, fields, leg) => client.invoke('session', 'prompt', { request: promptRequest(id, fields) }, undefined, leg)
  const steer = { mode: 'steer', expectedTurn }
  const refuse = (promise, code) => assert.rejects(promise, { code })

  await refuse(invoke(env.client, 'session-a', steer), 'prompt-route-mismatch')
  await refuse(invoke(env.client, 'session-a', { expectedRouteEpoch: 'unstripped' }, ready.leg), 'bad-request')
  const other = await pairDesktop(env.gwPort, 'other synthetic staging device')
  const otherClient = env.tunedClient({ getToken: () => other.token })
  await refuse(invoke(otherClient, 'session-a', {}, ready.leg), 'prompt-route-mismatch')
  await refuse(invoke(env.client, 'never-shared', {}, ready.leg), 'not-shared')

  capable = false
  await refuse(invoke(env.client, 'session-a', {}, ready.leg), 'expected-turn-unsupported')
  await refuse(invoke(env.client, 'session-a', steer, ready.leg), 'expected-turn-unsupported')
  assert.deepEqual(promptCalls(env), [])
  assert.equal(Object.hasOwn(await env.client.connect(), 'supportsExpectedPromptTurn'), false)
  assert.deepEqual(await invoke(env.client, 'session-a', {}), accepted, 'older, ordinary prompt remains supported')
  capable = true

  env.store.unshare('session-b', 'manual')
  const shareChanged = (await collectFrames(events, 2)).find(frame => frame.type === 'history-unshared')
  assert.ok(shareChanged)
  await refuse(invoke(env.client, 'session-a', {}, ready.leg), 'prompt-route-mismatch')
  assert.deepEqual(await invoke(env.client, 'session-a', {}, shareChanged.leg), accepted)
})

test('staged acknowledgements and transport aborts keep their outcome after the browser event leg closes', async (t) => {
  const service = {}
  const pending = []
  const env = await harness.boot({
    shared: ['session-a'], getHistoryWindowService: () => service,
    supportsExpectedPromptTurn: () => true,
    invoke: (call) => call.method === 'prompt' ? new Promise(resolve => pending.push(resolve)) : { items: [] },
  })
  const browser = await openBrowser(t, env)
  const fields = { expectedRouteEpoch: browser.route.routeEpoch }
  const callerAbort = new AbortController()
  const acknowledged = browser.prompt(fields)
  const interrupted = browser.prompt(fields, undefined, callerAbort.signal)
  await waitFor(() => pending.length === 2)
  browser.events.abort()
  await waitFor(() => env.eventsGates.at(-1).aborted)
  const stale = await browser.prompt(fields)
  assert.equal(stale.error.code, 'prompt-route-mismatch')
  assert.equal(browser.calls.length, 2, 'only the calls admitted before the leg closed reached the relay')

  callerAbort.abort()
  assert.equal((await interrupted).error.code, 'aborted')
  for (const resolve of pending) resolve(accepted)
  assert.deepEqual(await acknowledged, { ok: true, value: accepted })
})

test('advanced queue uses the active owner route and round-trips ordered text and images', async (t) => {
  const service = {}
  const enc = encodeSessionReferenceUri
  const text = (id) => ({ type: 'text', text: `  @[A\\] B](${enc(id)}) then ${enc(id)}.  ` })
  const attachment = { attachmentId: 'synthetic-attachment', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const image = { type: 'image', attachment }
  const editContent = [text('session-b'), image, { type: 'text', text: '  unchanged  ' }]
  const editReceipt = { ...accepted, queueRevision: 4 }
  const env = await harness.boot({
    shared: ['session-a', 'session-b'], getHistoryWindowService: () => service,
    supportsQueueActions: () => true,
    invoke: (call) => {
      if (call.method === 'attachment') return { attachment, data: 'Zm9v' }
      return call.args.request?.action?.kind === 'transferEdit' ? { ...editReceipt, editContent } : accepted
    },
  })
  const browser = await openBrowser(t, env)
  const virtual = (id) => toVirtual(browser.client.handshakeInfo.serverId, id)
  assert.equal(browser.client.handshakeInfo.queueActionsVersion, 2)
  assert.equal(browser.route.queueActionsVersion, 2)
  assert.equal(browser.route.supportsExpectedPromptTurn, undefined)
  const transfer = { kind: 'transferEdit', transferId: '2ca2b35d-3da5-49d2-a2b6-1a337a17cb06', expectedQueueRevision: 3 }
  assert.equal((await browser.updateQueue(transfer, { routeEpoch: 'stale' })).error.code, 'queue-route-mismatch')
  assert.equal((await browser.updateQueue(transfer, { caller: { principal: { kind: 'owner' } } })).error.code, 'queue-route-mismatch')
  assert.deepEqual(browser.calls, [])

  const edit = await browser.updateQueue(transfer)
  assert.deepEqual(edit, { ok: true, value: { ...editReceipt, editContent: [text(virtual('session-b')), image, editContent[2]] } })
  const receiptOnly = { ...transfer, receiptOnly: true }
  assert.deepEqual(await browser.updateQueue(receiptOnly), edit)
  const firstWire = browser.calls[0]
  assert.equal(firstWire.method, 'updateQueueCompatible')
  assert.match(firstWire.historyEventLeg, /^[a-f0-9]{32}$/u)
  assert.deepEqual(firstWire.args.request, { sessionId: 'session-a', itemId: 'queue-a', action: transfer })
  const move = { kind: 'move', anchorItemId: 'queue-b', position: 'before', expectedQueueRevision: 4 }
  assert.deepEqual(await browser.updateQueue(move), { ok: true, value: accepted })
  const routed = env.invokeCalls.filter(call => call.method === 'updateQueueAdvanced').map(call => call.args.request)
  assert.deepEqual(routed.map(request => request.action), [transfer, receiptOnly, move])
  assert.ok(routed.every(request => request.sessionId === 'session-a' && request.itemId === 'queue-a' && !('queueRouteEpoch' in request)))
  const read = await browser.readAttachment('session-a', edit.value.editContent[1].attachment)
  assert.deepEqual(read, { ok: true, value: { attachment, data: 'Zm9v' } })
  assert.equal((await browser.readAttachment('secret', attachment)).error.code, 'not-shared')
  assert.equal(env.invokeCalls.filter(call => call.method === 'attachment').length, 1)

  const inline = { type: 'image', mediaType: 'image/png', data: read.value.data }
  const send = (id) => ({ queueEditDelivery: 'send', expectedRouteEpoch: browser.route.routeEpoch, content: [inline, text(id), editContent[2]] })
  const check = { queueEditDelivery: 'check', expectedRouteEpoch: browser.route.routeEpoch, content: [{ type: 'text', text: '' }] }
  const foreignServer = browser.client.handshakeInfo.serverId === '00000000' ? 'ffffffff' : '00000000'
  assert.equal((await browser.prompt(send('session-b'))).error.code, 'remote-unsupported')
  assert.equal((await browser.prompt(send(toVirtual(foreignServer, 'session-b')))).error.code, 'remote-unsupported')
  assert.equal((await browser.prompt({ ...check, expectedRouteEpoch: 'stale' })).error.code, 'queue-route-mismatch')
  assert.equal((await browser.prompt(check, { principal: { kind: 'owner' } })).error.code, 'queue-route-mismatch')
  assert.equal((await browser.prompt({ ...check, expectedRouteEpoch: undefined })).error.code, 'queue-route-mismatch')
  assert.deepEqual(browser.calls.filter(call => call.method === 'promptQueueEdit'), [])
  assert.equal((await browser.prompt(send(virtual('secret')))).error.code, 'not-shared')
  for (const request of [send(virtual('session-b')), check]) {
    assert.deepEqual(await browser.prompt(request), { ok: true, value: accepted })
    assert.equal(browser.calls.at(-1).historyEventLeg, firstWire.historyEventLeg)
    assert.equal(browser.calls.at(-1).method, 'promptQueueEdit')
  }
  const { expectedRouteEpoch: _, ...expectedSend } = send('session-b')
  assert.deepEqual(promptCalls(env).map(call => call.args.request), [
    promptRequest('session-a', expectedSend),
    promptRequest('session-a', { queueEditDelivery: 'check', content: [{ type: 'text', text: '' }] }),
  ])
  assert.equal((await browser.prompt({ ...send(virtual('session-b')), mode: 'steer', expectedTurn })).error.code, 'expected-turn-unsupported')
})

test('advanced queue authorization checks the live Core capability and the paired device', async (t) => {
  const service = {}
  let capable = false
  const env = await harness.boot({
    shared: ['session-a', 'session-b'], getHistoryWindowService: () => service,
    supportsQueueActions: () => capable, invoke: () => accepted,
  })
  const browser = await openBrowser(t, env)
  const action = { kind: 'move', anchorItemId: 'queue-b', position: 'after', expectedQueueRevision: 0 }
  assert.equal(browser.route.queueActionsVersion, undefined, 'older Core still serves history but advertises no queue capability')
  assert.equal((await browser.updateQueue(action)).error.code, 'queue-actions-unsupported')
  assert.equal((await browser.prompt({ queueEditDelivery: 'check', expectedRouteEpoch: browser.route.routeEpoch, content: [{ type: 'text', text: '' }] })).error.code, 'queue-actions-unsupported')
  assert.deepEqual(browser.calls, [])
  const legacyRequest = { request: { sessionId: 'session-a', itemId: 'queue-a', action: { kind: 'edit', content: [{ type: 'text', text: 'legacy edit' }] } } }
  assert.deepEqual(await env.client.invoke('session', 'updateQueue', legacyRequest), accepted)

  const events = env.client.openStream('$zr', 'events', {}, browser.events.signal, { historyEvents: true })[Symbol.asyncIterator]()
  const [ready] = await collectFrames(events, 1)
  assert.equal(ready.type, 'history-ready')
  const invoke = (client, leg, fields = {}) => client.invoke('session', 'updateQueueCompatible', {
    request: { sessionId: 'session-a', itemId: 'queue-a', action, ...fields },
  }, undefined, leg)
  const check = (client, leg, fields) => client.invoke('session', 'promptQueueEdit', {
    request: promptRequest('session-a', { queueEditDelivery: 'check', content: [{ type: 'text', text: '' }], ...fields }),
  }, undefined, leg)
  await assert.rejects(invoke(env.client, ready.leg), { code: 'queue-actions-unsupported' })
  await assert.rejects(check(env.client, ready.leg), { code: 'queue-actions-unsupported' })
  capable = true
  await assert.rejects(invoke(env.client), { code: 'queue-route-mismatch' })
  const other = await pairDesktop(env.gwPort, 'other synthetic queue device')
  const otherClient = env.tunedClient({ getToken: () => other.token })
  await assert.rejects(invoke(otherClient, ready.leg), { code: 'queue-route-mismatch' })
  await assert.rejects(check(otherClient, ready.leg), { code: 'queue-route-mismatch' })
  await assert.rejects(check(env.client), { code: 'queue-route-mismatch' })
  await assert.rejects(check(env.client, ready.leg, { queueEditDelivery: 'invalid' }), { code: 'bad-request' })
  await assert.rejects(env.client.invoke('session', 'prompt', { request: promptRequest('session-a', { queueEditDelivery: 'check' }) }, undefined, ready.leg), { code: 'bad-request' })
  await assert.rejects(env.client.invoke('session', 'updateQueueAdvanced', { request: { sessionId: 'session-a', itemId: 'queue-a', action } }, undefined, ready.leg), { code: 'forbidden-method' })
  await assert.rejects(invoke(env.client, ready.leg, { queueRouteEpoch: 'browser-epoch' }), { code: 'bad-request' })
  await assert.rejects(invoke(env.client, ready.leg, { action: { kind: 'beginEdit' } }), { code: 'bad-request' })
  await assert.rejects(invoke(env.client, ready.leg, { sessionId: 'secret' }), { code: 'not-shared' })
  assert.equal(env.invokeCalls.filter(call => call.method === 'updateQueueAdvanced').length, 0)
  assert.deepEqual(await invoke(env.client, ready.leg), accepted)
  env.store.unshare('session-b', 'manual')
  const shareChanged = (await collectFrames(events, 2)).find(frame => frame.type === 'history-unshared')
  assert.ok(shareChanged)
  await assert.rejects(invoke(env.client, ready.leg), { code: 'queue-route-mismatch' })
  await assert.rejects(check(env.client, ready.leg), { code: 'queue-route-mismatch' })
  assert.deepEqual(await invoke(env.client, shareChanged.leg), accepted)
  assert.deepEqual(await check(env.client, shareChanged.leg), accepted)
})

test('a version-one relay keeps legacy prompt behavior and refuses new queue requests locally', async (t) => {
  const service = {}
  const env = await harness.boot({
    shared: ['session-a'], getHistoryWindowService: () => service,
    supportsExpectedPromptTurn: () => true, supportsQueueActions: () => true, invoke: () => accepted,
  })
  const advertiseVersionOne = async (url, _init, response) => {
    if (!new URL(url).pathname.endsWith('/handshake')) return response
    return Response.json({ ...await response.json(), queueActionsVersion: 1 })
  }
  const browser = await openBrowser(t, env, advertiseVersionOne)
  const route = browser.route
  const action = { kind: 'move', anchorItemId: 'queue-b', position: 'after', expectedQueueRevision: 0 }
  assert.equal(route.queueActionsVersion, undefined)
  assert.equal((await browser.updateQueue(action)).error.code, 'queue-actions-unsupported')
  for (const queueEditDelivery of ['send', 'check']) {
    const result = await browser.prompt({ queueEditDelivery, expectedRouteEpoch: route.routeEpoch })
    assert.equal(result.error.code, 'queue-actions-unsupported')
  }
  assert.deepEqual(browser.calls, [])
  assert.deepEqual(await browser.prompt({ expectedRouteEpoch: route.routeEpoch }), { ok: true, value: accepted })
  assert.deepEqual(browser.calls.map(call => call.method), ['prompt'])
})

test('relay info refresh accepts only supported capability values and clears them when absent', async (t) => {
  const clock = fakeClock()
  let capability = true
  let queueVersion = 2
  const client = createRelayClient({
    getServerUrl: () => 'http://synthetic-relay.invalid', getToken: () => 'test-token',
    clock, infoRefreshMs: 100,
    fetchImpl: async () => Response.json({
      ok: true, relayProtocol: 1, supportsExpectedPromptTurn: capability, queueActionsVersion: queueVersion,
    }),
  })
  t.after(() => client.stop())
  const info = await client.connect()
  assert.equal(info.supportsExpectedPromptTurn, true)
  assert.equal(info.queueActionsVersion, 2)
  capability = 'true'
  queueVersion = 1
  clock.advance(100)
  await waitFor(() => !Object.hasOwn(client.handshakeInfo, 'supportsExpectedPromptTurn'))
  assert.equal(Object.hasOwn(client.handshakeInfo, 'queueActionsVersion'), false)
  assert.equal(client.state, 'online')
})
