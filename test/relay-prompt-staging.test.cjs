'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRelayClient } = require('../lib/relay-client.js')
const { createRelayPool } = require('../lib/relay-pool.js')
const { installIntercept } = require('../lib/intercept.js')
const { toVirtual } = require('../lib/virtual-id.js')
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
      if (body.namespace === 'session' && body.method === 'prompt') calls.push(body)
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
  return { calls, client, events, frames, prompt, route }
}

test('staged Queue and Steer carry the active Host event leg and preserve the strict turn', async (t) => {
  const service = {}
  const env = await harness.boot({
    shared: ['session-a'], getHistoryWindowService: () => service,
    supportsExpectedPromptTurn: () => true, invoke: () => accepted,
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

test('relay info refresh accepts only literal true and clears a disappeared capability', async (t) => {
  const clock = fakeClock()
  let capability = true
  const client = createRelayClient({
    getServerUrl: () => 'http://synthetic-relay.invalid', getToken: () => 'test-token',
    clock, infoRefreshMs: 100,
    fetchImpl: async () => Response.json({ ok: true, relayProtocol: 1, supportsExpectedPromptTurn: capability }),
  })
  t.after(() => client.stop())
  assert.equal((await client.connect()).supportsExpectedPromptTurn, true)
  capability = 'true'
  clock.advance(100)
  await waitFor(() => !Object.hasOwn(client.handshakeInfo, 'supportsExpectedPromptTurn'))
  assert.equal(client.state, 'online')
})
