/* dsh-zen-remote · multi-server intercept routing (src/intercept.ts, MS-3)
 *
 * The POOL half of installIntercept: two fake relay clients behind a fake
 * pool, exercising the per-serverId routing of single calls and session
 * streams, the multi-server merge of the three global reads + modelCatalog,
 * and the per-server pending-event cancel discipline of the merged $events
 * stream. The single-relay behavior stays pinned by intercept.test.cjs —
 * this file only drives `pool:`, and the two must never disagree about the
 * wire shapes.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { installIntercept } = require('../lib/intercept.js')
const { createRelayClient, RelayError } = require('../lib/relay-client.js')
const { createRelayHandler, loadServerId, resolveDshVersion } = require('../lib/relay-server.js')
const { createShareStore } = require('../lib/share-store.js')
const { toVirtual, VIRTUAL_GROUP_NAME_MARK: MARK, encodeServerIdZeroWidth } = require('../lib/virtual-id.js')

const SID_A = 'aaa11111'
const SID_B = 'bbb22222'
const VA = (id) => toVirtual(SID_A, id)
const VB = (id) => toVirtual(SID_B, id)
// MS-4: a remote model group's heading carries the server id's 32 zero-width
// bits between two marks, BEFORE the display name — the browser half reads
// the server back out of the heading text alone.
const MARK_A = encodeServerIdZeroWidth(SID_A)
const MARK_B = encodeServerIdZeroWidth(SID_B)

class FakeTypertGateway {
  constructor(spec = {}) {
    this.spec = spec
    this.rpcCalls = []
    this.streamCalls = []
    this.wireStream = {
      open: (endpoint, payload, uplink, peer, signal) => this.openWireStream(endpoint, payload, uplink, peer, signal, { signal }),
    }
    this.rpcBridge = (endpoint, payload, signal, peer) => this.dispatchRpc(endpoint, payload, signal, peer)
    this.wireTap = (endpoint, payload, uplink, peer, signal, control) => this.openWireStream(endpoint, payload, uplink, peer, control.signal, control)
  }
  operatorPeer() { return { id: 'operator-peer' } }
  dispatchRpc(endpoint, payload, signal, peer) {
    this.rpcCalls.push({ endpoint, payload, signal, peer })
    const scripted = this.spec.rpc ? this.spec.rpc[endpoint] : undefined
    if (scripted !== undefined) return Promise.resolve(scripted)
    return Promise.resolve({ ok: true, value: { endpoint } })
  }
  async openWireStream(endpoint, payload, uplink, peer, signal, control) {
    this.streamCalls.push({ endpoint, payload, uplink, peer, signal, control })
    const scripted = this.spec.stream ? this.spec.stream[endpoint] : undefined
    if (scripted instanceof Error) {
      return (async function* () { throw scripted })()
    }
    return (async function* () {
      for (const frame of scripted ?? [{ type: 'baseline', value: { items: [] } }]) yield frame
    })()
  }
}

/** A controllable stream leg: the test pushes frames, finishes it, throws,
 * and the generator honors its signal like the real relay client does. */
function createGate(signal) {
  const pending = []
  let wake = () => {}
  let finished = false
  const iterable = (async function* () {
    const onAbort = () => { finished = true; wake() }
    if (signal?.aborted) return
    signal?.addEventListener('abort', onAbort)
    try {
      while (true) {
        if (pending.length > 0) {
          const next = pending.shift()
          if (next.kind === 'frame') yield next.frame
          else if (next.kind === 'throw') throw next.error
          else return
        } else if (finished) {
          return
        } else {
          await new Promise((resolve) => { wake = resolve })
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  })()
  return {
    iterable,
    push: (frame) => { pending.push({ kind: 'frame', frame }); wake() },
    finish: () => { finished = true; wake() },
    throwNow: (error) => { pending.push({ kind: 'throw', error }); wake() },
    get aborted() { return signal?.aborted === true },
  }
}

/** One fake relay client per pooled server: online with a handshake by
 * default, records every invoke/openStream/postEventResult, hands out
 * independent controllable gates per openStream. */
function createMultiRelay(serverId, overrides = {}) {
  const listeners = new Set()
  const relay = {
    serverId,
    state: 'online',
    authenticatedCredentialsIdentity: {},
    compat: undefined,
    handshakeInfo: { relayProtocol: 1, serverId, serverName: 'server', dshVersion: '0.0.0', fingerprints: {} },
    invokes: [],
    streams: [],
    results: [],
    invokeValues: {},
    invokeThrow: undefined,
    resultValue: undefined,
    resultThrow: undefined,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    transition(state) {
      relay.state = state
      for (const listener of [...listeners]) listener(state)
    },
    invoke(namespace, method, args, signal) {
      relay.invokes.push({ namespace, method, args, signal })
      const staged = relay.invokeValues[`${namespace}/${method}`]
      if (staged !== undefined) return Promise.resolve(staged)
      if (relay.invokeThrow) return Promise.reject(relay.invokeThrow)
      return Promise.resolve({ whatever: true })
    },
    postEventResult(eventId, result, signal) {
      relay.results.push({ eventId, result, signal })
      if (relay.resultThrow) return Promise.reject(relay.resultThrow)
      return Promise.resolve(relay.resultValue)
    },
    openStream(namespace, method, args, signal) {
      const gate = createGate(signal)
      relay.streams.push({ namespace, method, args, gate, get aborted() { return signal?.aborted === true } })
      return gate.iterable
    },
    ...overrides,
  }
  return relay
}

/** A hand-rolled pool double: the test controls the pairing order and the
 * display names (already derived — deriveDisplayServerNames itself is
 * pinned by relay-pool.test.cjs), plus add/remove + a change broadcast. */
function createFakePool(initial = []) {
  const views = [...initial]
  return {
    entries: () => views.map((view) => ({ ...view })),
    getByServerId(serverId) {
      const found = views.find((view) => view.serverId === serverId)
      return found === undefined ? undefined : { ...found }
    },
    add(view) { views.push(view) },
    remove(entryId) {
      const index = views.findIndex((view) => view.entryId === entryId)
      if (index >= 0) views.splice(index, 1)
    },
    views,
  }
}

function makeEntry(serverId, displayName, client) {
  return {
    entryId: `entry-${serverId ?? Math.random().toString(16).slice(2, 10)}`,
    serverUrl: `http://${serverId ?? 'pending'}.test:3088`,
    serverId,
    serverName: displayName,
    displayName,
    client,
    createdAt: 1_700_000_000_000,
  }
}

function makeLog() {
  const lines = []
  return { lines, log: (format, ...args) => lines.push([format, ...args]) }
}

function installPool(raw, pool, overrides = {}) {
  const logging = makeLog()
  const handle = installIntercept({
    raw,
    pool,
    localDshVersion: overrides.localDshVersion,
    ...(overrides.getCurrentSession !== undefined ? { getCurrentSession: overrides.getCurrentSession } : {}),
    ...(overrides.clock !== undefined ? { clock: overrides.clock } : {}),
    ...(overrides.createSessionInventorySlot !== undefined ? { createSessionInventorySlot: overrides.createSessionInventorySlot } : {}),
    log: logging.log,
  })
  // The pool-mode install fires one proactive modelCatalog fetch per
  // already-online entry; tests assert their OWN calls' records.
  for (const entry of pool.entries()) entry.client.invokes.length = 0
  return { handle, ...logging }
}

/** The gateway for the merged-stream tests: the LOCAL stream is one
 * controllable gate, so the test drives the local side frame by frame. */
function createMergeGateway() {
  const gateway = new FakeTypertGateway()
  const localGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return localGate.iterable
  }
  return { gateway, localGate }
}

/** Read exactly `count` frames, failing loudly on a stall. */
async function readSome(iterator, count, ms = 2000) {
  const frames = []
  for (let i = 0; i < count; i += 1) {
    let timer
    const result = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for merged frame ${frames.length + 1}/${count}`)), ms)
      }),
    ]).finally(() => clearTimeout(timer))
    if (result.done) throw new Error(`merged stream ended after ${frames.length} of ${count} frames`)
    frames.push(result.value)
  }
  return frames
}

/** Let the fire-and-forget pumps settle a few microtask turns. */
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function bothRelays() {
  return { relayA: createMultiRelay(SID_A), relayB: createMultiRelay(SID_B) }
}

function bothPool(relayA, relayB) {
  return createFakePool([makeEntry(SID_A, 'MacBook-1', relayA), makeEntry(SID_B, 'MacBook-2', relayB)])
}

test('MS-3 routing: an invoke on server A\'s session travels only through A\'s client, restored and rewritten for A', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge(
    'session/cancel',
    { args: { request: { sessionId: VA('session-x') } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(relayA.invokes.length, 1, 'A\'s client served the call')
  assert.equal(relayB.invokes.length, 0, 'B\'s client never saw A\'s call')
  assert.deepEqual(relayA.invokes[0].args, { request: { sessionId: 'session-x' } }, 'the id traveled restored')
  assert.deepEqual(envelope, { ok: true, value: { whatever: true } })
  handle.uninstall()
})

test('MS-3 routing: a call carrying two servers\' virtual ids refuses remote-mismatch, neither client is touched', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge(
    'subagents/prompt',
    { args: { request: { parentSessionId: VA('p1'), childSessionId: VB('c1') } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-mismatch')
  assert.equal(relayA.invokes.length, 0)
  assert.equal(relayB.invokes.length, 0)
  handle.uninstall()
})

test('MS-3 routing: an empty pool and a pool of never-handshook entries both answer remote-offline', async () => {
  const gateway = new FakeTypertGateway()
  const empty = installPool(gateway, createFakePool([]))
  let envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VA('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-offline')
  empty.handle.uninstall()

  const pendingClient = createMultiRelay(SID_A)
  const neverHandshook = createFakePool([makeEntry(undefined, 'pending', pendingClient)])
  const offline = installPool(gateway, neverHandshook)
  envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VA('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-offline', 'no handshook server in the pool — the honest offline answer')
  assert.equal(pendingClient.invokes.length, 0)
  offline.handle.uninstall()
})

test('MS-3 routing: a handshook pool without the target server answers remote-mismatch', async () => {
  const { relayA } = bothRelays()
  const pool = createFakePool([makeEntry(SID_A, 'MacBook-1', relayA)])
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VB('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-mismatch', 'the id names a server this pool does not serve')
  assert.equal(relayA.invokes.length, 0)
  handle.uninstall()
})

test('MS-3 routing: a WRITE whose target leg is offline refuses remote-offline without traveling', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  relayB.transition('offline')
  const envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VB('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-offline')
  assert.equal(relayB.invokes.length, 0)
  handle.uninstall()
})

test('MS-3 routing: $events/result routes by the eventId\'s serverId; a missing leg answers the stale-result silent ok', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const outcome = { ok: true, value: undefined }
  const envelope = await gateway.rpcBridge('$events/result', { args: { eventId: VB('tok.e1'), outcome } }, undefined, gateway.operatorPeer())
  assert.equal(relayB.results.length, 1, 'B\'s client answered the event')
  assert.deepEqual(relayB.results[0].eventId, 'tok.e1', 'the id traveled restored')
  assert.deepEqual(relayB.results[0].result, outcome)
  assert.equal(relayA.results.length, 0)
  assert.deepEqual(envelope, { ok: true, value: undefined })

  // The server left the pool: nothing can settle its events anymore — the
  // stale-result silent ok, never a refusal envelope (that would restart
  // the UI's whole $events generation).
  pool.remove(`entry-${SID_B}`)
  handle.notePoolEvent()
  const late = await gateway.rpcBridge('$events/result', { args: { eventId: VB('tok.e2'), outcome } }, undefined, gateway.operatorPeer())
  assert.deepEqual(late, { ok: true, value: undefined }, 'a removed leg answers silent ok')
  assert.equal(relayB.results.length, 1, 'and nothing traveled')
  handle.uninstall()
})

test('MS-3 routing: a session/follow on server B\'s session opens on B\'s client with B-rewritten frames', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const control = { signal: undefined }
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VB('s1'), assistantStream: true } } } },
    undefined,
    undefined,
    undefined,
    control,
  )
  await settle()
  assert.equal(relayB.streams.length, 1, 'B\'s client opened the stream')
  assert.equal(relayA.streams.length, 0, 'A\'s client was never touched')
  assert.deepEqual(relayB.streams[0].args.request.address.sessionId, 's1', 'the address traveled restored')
  relayB.streams[0].gate.push({ type: 'snapshot', header: { id: 's1' } })
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const frames = await readSome(iterator, 1)
  assert.deepEqual(frames[0].header.id, VB('s1'), 'the snapshot id came back virtualized for B')
  await iterator.return?.(undefined)
  handle.uninstall()
})

function workspaceBaseline(workspaceId, title, sessionIds) {
  return { type: 'baseline', value: { items: [{ workspaceId, title, sessionIds }], archivedSessionIds: [], pinnedSessionIds: [] } }
}

test('MS-3 workspace merge: the order frame is [...local, ...A, ...B] in PAIRING order, whatever the connect order', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const slotEntryIds = []
  const { handle } = installPool(gateway, pool, {
    createSessionInventorySlot: (serverId) => {
      const slot = {
        replace() {},
        dispose() {},
      }
      slotEntryIds.push(serverId)
      return slot
    },
  })
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  // The generator body (and with it the per-server slot pumps) starts on the
  // first next() — push the local baseline and read it, THEN look for the
  // legs.
  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  const [localBaseline] = await readSome(iterator, 1)
  assert.equal(localBaseline.type, 'baseline')
  assert.deepEqual(localBaseline.value.deferredRelayServers, [SID_A, SID_B])
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA && legB, 'each pooled server runs its own remote workspace pump')

  // B delivers FIRST (it connected first) — the pairing order still rules.
  // A remote baseline's whole update is 4 frames: upsert + the canonical
  // order/archived/pinned trio.
  legB.gate.push(workspaceBaseline('w-b', '工作区B', ['sb1']))
  const framesB = await readSome(iterator, 4)
  assert.equal(framesB[0].type, 'upsert')
  assert.equal(framesB[0].workspace.workspaceId, VB('w-b'))
  assert.equal(framesB[0].workspace.title, 'MacBook-2 · 工作区B', 'the pool display name titles the group')
  assert.deepEqual(framesB[1].workspaceIds, ['ws-local', VB('w-b')])
  assert.deepEqual(framesB[3].deferredRelayServers, [SID_A])

  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  const framesA = await readSome(iterator, 4)
  assert.equal(framesA[0].type, 'upsert')
  assert.equal(framesA[0].workspace.workspaceId, VA('w-a'))
  assert.equal(framesA[0].workspace.title, 'MacBook-1 · 工作区A')
  assert.deepEqual(framesA[3].deferredRelayServers, [])
  assert.deepEqual(
    framesA[1].workspaceIds,
    ['ws-local', VA('w-a'), VB('w-b')],
    'A joined AFTER B but still sorts first — pairing order, not connect order',
  )
  assert.deepEqual(slotEntryIds.sort(), [SID_A, SID_B], 'one inventory slot per server, keyed by serverId')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('defer only missing online workspaces and release a Host after both archive and pin sets, including empty lists', async t => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  pool.add(makeEntry('00000003', 'offline', createMultiRelay('00000003', { state: 'offline' })))
  pool.add(makeEntry('INVALID!', 'invalid', createMultiRelay('INVALID!')))
  pool.add({ ...makeEntry('00000004', 'replacing', createMultiRelay('00000004')), historyPairingReplacing: true })
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const reader = (await gateway.wireStream.open('workspace/follow', { args: {} }))[Symbol.asyncIterator]()
  t.after(async () => { await reader.return(); handle.uninstall() })
  const first = reader.next()
  await settle()
  const empty = { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
  relayA.streams[0].gate.push(empty)
  await settle()
  localGate.push(empty)
  assert.deepEqual((await first).value.value, { ...empty.value, deferredRelayServers: [SID_B] })
  relayB.streams[0].gate.push({ type: 'baseline', value: { items: [], archivedSessionIds: ['archived'], pinnedSessionIds: ['pinned'] } })
  assert.deepEqual(await readSome(reader, 3), [
    { type: 'order', workspaceIds: [] },
    { type: 'archived', archivedSessionIds: [VB('archived')] },
    { type: 'pinned', pinnedSessionIds: [VB('pinned')], deferredRelayServers: [] },
  ])
  relayB.streams[0].gate.push(empty)
  assert.deepEqual((await readSome(reader, 3)).at(-1), { type: 'pinned', pinnedSessionIds: [], deferredRelayServers: [] })
})

for (const outcome of ['empty', 'offline', 'unpaired', 'revoked', 'removed', 'failure', 'early close', 'replacement', 'transient']) {
  test(`a missing workspace releases its own wait on ${outcome} without another Host update`, async t => {
    const clock = fakeClock()
    const relay = createMultiRelay(SID_A)
    const pool = createFakePool([makeEntry(SID_A, 'A', relay)])
    const { gateway, localGate } = createMergeGateway()
    const { handle } = installPool(gateway, pool, { clock })
    const reader = (await gateway.wireStream.open('workspace/follow', { args: {} }))[Symbol.asyncIterator]()
    t.after(async () => { await reader.return(); handle.uninstall() })
    const empty = { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
    localGate.push(empty)
    assert.deepEqual((await readSome(reader, 1))[0].value.deferredRelayServers, [SID_A])
    if (outcome === 'removed' || outcome === 'transient') {
      if (outcome === 'transient') {
        relay.streams[0].gate.push(empty)
        await settle() // its empty trio is queued when the transport disappears
      }
      pool.remove(`entry-${SID_A}`)
      handle.notePoolEvent(outcome === 'transient' ? { transientOfflineServerId: SID_A } : { removedServerId: SID_A })
    } else if (outcome === 'replacement') {
      pool.views[0].historyPairingReplacing = true
      handle.notePoolEvent()
    } else if (outcome === 'failure') relay.streams[0].gate.throwNow(new RelayError('too-many-streams', 'busy', 429))
    else if (outcome === 'early close') relay.streams[0].gate.finish()
    else if (outcome === 'empty') relay.streams[0].gate.push(empty)
    else relay.transition(outcome)
    assert.deepEqual(await readSome(reader, 3), [
      { type: 'order', workspaceIds: [] },
      { type: 'archived', archivedSessionIds: [] },
      { type: 'pinned', pinnedSessionIds: [], deferredRelayServers: [] },
    ])
    if (outcome === 'failure') {
      clock.advance(5000)
      relay.streams.at(-1).gate.push(workspaceBaseline('w', 'recovered', ['s']))
      const recovered = await readSome(reader, 4)
      assert.equal(recovered[0].type, 'upsert')
      assert.deepEqual(recovered[3].deferredRelayServers, [])
    }
  })
}

test('revocation fences an unconsumed baseline in every queued Host merge and still finishes the restore', async t => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const reader = (await gateway.wireStream.open('workspace/follow', { args: {} }))[Symbol.asyncIterator]()
  t.after(async () => { await reader.return(); handle.uninstall() })
  localGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual((await readSome(reader, 1))[0].value.deferredRelayServers, [SID_A, SID_B])
  relayA.streams[0].gate.push({ type: 'baseline', value: { items: [], archivedSessionIds: ['hidden'], pinnedSessionIds: ['secret'] } })
  await settle()
  relayB.streams[0].gate.push({ type: 'baseline', value: { items: [], archivedSessionIds: ['archived'], pinnedSessionIds: ['keep'] } })
  await settle()
  relayA.transition('revoked')
  localGate.push({ type: 'marker' })
  assert.deepEqual(await readSome(reader, 4), [
    { type: 'order', workspaceIds: [] },
    { type: 'archived', archivedSessionIds: [VB('archived')] },
    { type: 'pinned', pinnedSessionIds: [VB('keep')], deferredRelayServers: [] },
    { type: 'marker' },
  ])
})

for (const recovery of ['retry', 'late connection']) {
  for (const loss of ['revoked', 'pairing replaced']) {
    test(`queued workspace metadata is discarded after ${recovery} when access is lost (${loss})`, async t => {
      const clock = fakeClock()
      const { relayA, relayB } = bothRelays()
      if (recovery === 'late connection') relayA.transition('offline')
      const pool = bothPool(relayA, relayB)
      const { gateway, localGate } = createMergeGateway()
      const { handle } = installPool(gateway, pool, { clock })
      const reader = (await gateway.wireStream.open('workspace/follow', { args: {} }))[Symbol.asyncIterator]()
      t.after(async () => { await reader.return(); handle.uninstall() })
      localGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
      const [initial] = await readSome(reader, 1)
      if (recovery === 'retry') {
        assert.deepEqual(initial.value.deferredRelayServers, [SID_A, SID_B])
        relayA.streams[0].gate.throwNow(new RelayError('too-many-streams', 'busy', 429))
        await settle()
        clock.advance(5000)
      } else {
        assert.deepEqual(initial.value.deferredRelayServers, [SID_B])
        relayA.transition('online')
      }
      await settle()
      const a = workspaceBaseline('private', 'private-name', ['hidden'])
      relayA.streams.at(-1).gate.push({ ...a, value: { ...a.value, archivedSessionIds: ['hidden'], pinnedSessionIds: ['secret'] } })
      await settle()
      relayB.streams[0].gate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: ['keep'] } })
      await settle()
      // The retry signal queued an older pin set with only B deferred. It must not
      // acknowledge A's later baseline, which the reader has not even seen yet.
      if (recovery === 'retry') assert.deepEqual((await readSome(reader, 3)).at(-1).deferredRelayServers, [SID_B])
      if (loss === 'revoked') {
        relayA.authenticatedCredentialsIdentity = undefined
        relayA.transition('revoked')
      } else {
        pool.views[0].historyPairingReplacing = true
        handle.notePoolEvent()
      }
      localGate.push({ type: 'marker' })
      const delivered = []
      for (;;) {
        const [frame] = await readSome(reader, 1)
        if (frame.type === 'marker') break
        if (frame.type !== 'remove') delivered.push(frame)
      }
      assert.deepEqual(delivered, [
        { type: 'order', workspaceIds: [] },
        { type: 'archived', archivedSessionIds: [] },
        { type: 'pinned', pinnedSessionIds: [VB('keep')], deferredRelayServers: [] },
      ])
    })
  }
}

test('MS-3 workspace merge: a local baseline after cached remote baselines composes all servers in pairing order', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  // Start the generator (first next()), then cache both remote baselines.
  const started = iterator.next()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA && legB, 'each pooled server runs its own remote workspace pump')
  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  legB.gate.push(workspaceBaseline('w-b', '工作区B', []))
  await settle()
  // Nothing may have left the merged stream yet: the UI has seen nothing.
  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  const firstResult = await started
  assert.equal(firstResult.done, false)
  const baseline = firstResult.value
  assert.equal(baseline.type, 'baseline')
  assert.equal(Object.hasOwn(baseline.value, 'deferredRelayServers'), false)
  assert.deepEqual(
    baseline.value.items.map((item) => item.workspaceId),
    ['ws-local', VA('w-a'), VB('w-b')],
    'one baseline; all workspaces on connected servers (including empty ones) are shown in pairing order',
  )
  const upserts = await readSome(iterator, 2)
  assert.deepEqual(
    upserts.map((frame) => frame.workspace.workspaceId),
    [VA('w-a'), VB('w-b')],
    'each shown server\'s upserts follow in pairing order',
  )

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 workspace merge: removing server A takes only A\'s group down and leaves B\'s pump untouched', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(iterator, 1)
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA && legB)
  // Both baselines: 4 frames each.
  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  legB.gate.push(workspaceBaseline('w-b', '工作区B', ['sb1']))
  await readSome(iterator, 8)
  await settle()

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const [removeA, orderAfter, archivedAfter, pinnedAfter] = await readSome(iterator, 4)
  assert.deepEqual(removeA, { type: 'remove', workspaceId: VA('w-a') }, 'only A\'s workspace was removed')
  assert.deepEqual(orderAfter.workspaceIds, ['ws-local', VB('w-b')], 'the merged order was re-emitted without A')
  assert.deepEqual(archivedAfter.archivedSessionIds, [])
  assert.deepEqual(pinnedAfter.pinnedSessionIds, [])
  assert.equal(legB.aborted, false, 'B\'s pump was never aborted')
  assert.equal(legA.aborted, true, 'A\'s pump was cut')

  // B keeps working: its frames still merge (a remote pinned frame re-airs
  // the canonical trio — order/archived/pinned).
  legB.gate.push({ type: 'pinned', pinnedSessionIds: ['sb1'] })
  const pinnedUpdate = await readSome(iterator, 3)
  assert.deepEqual(pinnedUpdate[2].pinnedSessionIds, [VB('sb1')])

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 workspace merge: a display-name change re-upserts the group under the new title', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(iterator, 1)
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA)
  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  await readSome(iterator, 4)

  // A is renamed so the collision (and its -1 suffix) goes away — the fake
  // pool's views mutate exactly like deriveDisplayServerNames would on the
  // next entries() read.
  pool.views[0].displayName = 'desk'
  handle.notePoolEvent()
  const [renamed] = await readSome(iterator, 4)
  assert.equal(renamed.type, 'upsert')
  assert.equal(renamed.workspace.title, 'desk · 工作区A', 'the un-suffixed name now titles the group')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 control merge: each server\'s control stream virtualizes into the main channel under its own ids', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('session/control', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'baseline', value: { projections: {} } })
  const [baseline] = await readSome(iterator, 1)
  assert.equal(baseline.type, 'baseline')
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'session' && leg.method === 'control')
  const legB = relayB.streams.find((leg) => leg.namespace === 'session' && leg.method === 'control')
  assert.ok(legA && legB, 'each pooled server runs its own control pump')

  legA.gate.push({ type: 'projection', sessionId: 's1', key: 'modelSelection', value: { lastUsed: { provider: 'prov', model: 'm1' } }, seq: 3 })
  legB.gate.push({ type: 'projection', sessionId: 's2', key: 'k', value: 1, seq: 7 })
  const [frameA, frameB] = await readSome(iterator, 2)
  assert.equal(frameA.sessionId, VA('s1'), 'A\'s projection carries A\'s virtual id')
  assert.equal(frameB.sessionId, VB('s2'), 'B\'s projection carries B\'s virtual id')
  // The modelSelection rewrite keys on the frame's OWN server (A).
  assert.equal(frameA.value.lastUsed.provider, VA('prov'))

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('control merge: the local Core determines the frame format across mixed remote versions', async t => {
  // Desktop passes the build version to its Electron Host even without a CLI package.
  const previous = process.env.DSH_CLIENT_VERSION
  let desktopVersion
  try {
    process.env.DSH_CLIENT_VERSION = '0.3.0-rc.2+fork.1'
    desktopVersion = resolveDshVersion()
  } finally {
    if (previous === undefined) delete process.env.DSH_CLIENT_VERSION
    else process.env.DSH_CLIENT_VERSION = previous
  }
  assert.equal(desktopVersion, '0.3.0-rc.2+fork.1')
  for (const [localDshVersion, batched] of [[desktopVersion, true], ['0.2.2-alpha.3', true], ['0.2.2-alpha.2', false], ['unknown', false]]) {
    const { relayA, relayB } = bothRelays()
    relayA.handshakeInfo.dshVersion = '0.2.1-alpha.2'
    relayB.handshakeInfo.dshVersion = '0.3.0-rc.2'
    const { gateway, localGate } = createMergeGateway()
    const { handle } = installPool(gateway, bothPool(relayA, relayB), { localDshVersion })
    const controller = new AbortController()
    t.after(() => { controller.abort(); localGate.finish(); handle.uninstall() })
    const stream = await gateway.wireTap('session/control', { args: {} }, undefined, undefined, undefined, controller)
    const iterator = stream[Symbol.asyncIterator]()
    const local = { type: 'baseline', value: { projections: {} } }
    localGate.push(local)
    assert.deepEqual(await readSome(iterator, 1), [local])
    const leg = relay => relay.streams.find(({ method }) => method === 'control').gate
    leg(relayA).push({ type: 'baseline', value: { projections: { s: { asOfSeq: 0, values: { title: 'A', agentPreset: 'preset' } } } } })
    const expected = (virtual, seq, title) => {
      const frame = { type: 'projection', sessionId: virtual('s'), seq }
      const changes = [{ key: 'title', val: title }, { key: 'agentPreset', val: virtual('preset') }]
      return batched
        ? [{ ...frame, changes }]
        : changes.map(change => ({ ...frame, key: change.key, value: change.val, changes: [change] }))
    }
    const a = expected(VA, 0, 'A')
    assert.deepEqual(await readSome(iterator, a.length), a)
    leg(relayB).push({ type: 'projection', sessionId: 's', seq: 3, changes: [{ key: 'title', val: 'B' }, { key: 'agentPreset', val: 'preset' }] })
    const b = expected(VB, 3, 'B')
    assert.deepEqual(await readSome(iterator, b.length), b)
    const marker = { type: 'projection', sessionId: 'local', seq: 4, changes: [{ key: 'title', val: 'L' }] }
    localGate.push(marker)
    assert.equal((await readSome(iterator, 1))[0], marker, 'no additional remote frame remains in the channel')
    await iterator.return()
  }
})

for (const mode of ['pool', 'single']) {
  for (const [localDshVersion, batched] of [['0.3.0-rc.2', true], ['0.2.2-alpha.2', false]]) {
    test(`control merge: recheck buffered projections after revocation (${mode}, ${localDshVersion})`, async t => {
      const relay = createMultiRelay(SID_A)
      const { gateway, localGate } = createMergeGateway()
      const handle = mode === 'pool'
        ? installPool(gateway, createFakePool([makeEntry(SID_A, 'A', relay)]), { localDshVersion }).handle
        : installIntercept({ raw: gateway, relay, getServerId: () => SID_A, localDshVersion })
      const controller = new AbortController()
      t.after(() => { controller.abort(); localGate.finish(); handle.uninstall() })
      const stream = await gateway.wireTap('session/control', { args: {} }, undefined, undefined, undefined, controller)
      const iterator = stream[Symbol.asyncIterator]()
      const opening = readSome(iterator, 1)
      await settle()
      const remote = relay.streams.find(leg => leg.method === 'control').gate
      remote.push({ type: 'baseline', value: { projections: {
        first: { asOfSeq: 1, values: { title: 'first', pinned: false } },
        second: { asOfSeq: 2, values: { title: 'second', pinned: true } },
      } } })
      await settle()
      const local = { type: 'baseline', value: { projections: {} } }
      localGate.push(local)
      assert.deepEqual(await opening, [local])
      const frame = { type: 'projection', sessionId: VA('first'), seq: 1 }
      const changes = [{ key: 'title', val: 'first' }, { key: 'pinned', val: false }]
      const expected = batched
        ? [{ ...frame, changes }]
        : changes.map(change => ({ ...frame, key: change.key, value: change.val, changes: [change] }))
      assert.deepEqual(await readSome(iterator, expected.length), expected)

      // Both sessions entered the output queue when the local baseline opened it.
      // Revoke while the consumer is paused between those sessions.
      relay.authenticatedCredentialsIdentity = undefined
      relay.transition('revoked')
      const marker = { type: 'projection', sessionId: 'local', seq: 3, changes: [{ key: 'title', val: 'local' }] }
      localGate.push(marker)
      assert.deepEqual(await readSome(iterator, 1), [marker], 'skip all pending fields of the revoked session')
      await iterator.return()
    })
  }
}

test('MS-3 control merge: local baseline before peer joins pool still forwards late peer live projections immediately', async () => {
  const pool = createFakePool([])
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('session/control', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  // Local session/control emits baseline BEFORE any remote peer joins the pool.
  localGate.push({ type: 'baseline', value: { projections: {} } })
  const [baseline] = await readSome(iterator, 1)
  assert.equal(baseline.type, 'baseline')

  // Peer A joins/connects afterward: its control leg opens with localBaselineFrame already seeded,
  // so seq: 0 live projection frames must forward immediately without another local baseline.
  const relayA = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'A', relayA))
  handle.notePoolEvent()
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'session' && leg.method === 'control')
  assert.ok(legA, 'late peer opens its control leg upon joining the pool')

  legA.gate.push({
    type: 'projection',
    sessionId: 's-live',
    key: 'modelSelection',
    value: { lastUsed: null, next: { provider: 'prov', model: 'm2', reasoningEffort: 'high' } },
    seq: 0,
  })
  legA.gate.push({
    type: 'projection',
    sessionId: 's-live',
    key: 'agentPreset',
    value: { currentValue: 'preset-a' },
    seq: 0,
  })

  const frames = await readSome(iterator, 2)
  assert.deepEqual(frames[0], {
    type: 'projection',
    sessionId: VA('s-live'),
    key: 'modelSelection',
    value: { lastUsed: null, next: { provider: VA('prov'), model: 'm2', reasoningEffort: 'high' } },
    seq: 0,
    changes: [
      {
        key: 'modelSelection',
        val: { lastUsed: null, next: { provider: VA('prov'), model: 'm2', reasoningEffort: 'high' } },
      },
    ],
  })
  assert.deepEqual(frames[1], {
    type: 'projection',
    sessionId: VA('s-live'),
    key: 'agentPreset',
    value: { currentValue: 'preset-a' },
    seq: 0,
    changes: [
      {
        key: 'agentPreset',
        val: { currentValue: 'preset-a' },
      },
    ],
  })

  await iterator.return?.(undefined)
  handle.uninstall()
})

function listFixture(t, clock = undefined, diagnostic) {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  gateway.spec.rpc = { 'session/list': { ok: true, value: { items: [{ sessionId: 'local1' }] } } }
  const peer = gateway.operatorPeer()
  relayA.handshakeInfo.supportsVerifiedHistoryWindow = true
  pool.views[0].historyPairing = {}
  let eventsGate = localGate
  gateway.openWireStream = async () => eventsGate.iterable
  const handle = installIntercept({ raw: gateway, pool, clock, diagnostic, getHistoryBrowserPeer: () => peer })
  const signal = new AbortController()
  t.after(() => { signal.abort(); handle.uninstall() })
  const list = (_request = { incrementalRelay: true }, controller) =>
    gateway.rpcBridge('session/list', { args: { _request } }, controller?.signal, peer)
  const start = async (gate = localGate, clientId = 'window-1', diagnosticConnectionId) => {
    eventsGate = gate
    const stream = await gateway.wireTap('$events', { args: {} }, undefined, peer, undefined, { signal: signal.signal, diagnosticConnectionId })
    const iterator = stream[Symbol.asyncIterator]()
    gate.push({ type: 'ready', ...(clientId && { clientId }) })
    const [ready, catalog] = await readSome(iterator, 2)
    assert.equal(ready.type, 'ready')
    assert.equal(catalog.event, 'llm/adapters-updated')
    return iterator
  }
  return { relayA, relayB, pool, list, start, handle, localGate, signal, gateway, peer }
}

const nextLoop = () => new Promise(resolve => setImmediate(resolve))
const listCalls = relay => relay.invokes.filter(call => call.method === 'list')

test('incremental list before ready returns local rows, each peer publishes without waiting for siblings', async t => {
  const { relayA, relayB, list, start, handle } = listFixture(t)
  const slow = Promise.withResolvers()
  relayA.invokeValues['session/list'] = slow.promise
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'fast' }] }
  const local = await list()
  assert.deepEqual(local.value, { items: [{ sessionId: 'local1' }], deferredRelayServers: [SID_A, SID_B], relaySnapshotVersion: 1,
    relaySyncVersion: 1, relaySyncServers: [SID_A] })
  assert.equal(listCalls(relayA).length, 0)
  const iterator = await start(undefined, '')
  assert.equal((await readSome(iterator, 1))[0].args[0].sessionId, VB('fast'))
  const legacy = list({})
  await nextLoop()
  assert.equal(listCalls(relayA).length, 1)
  const value = { items: [{ sessionId: 'slow', title: '不应出现在诊断中' }] }
  slow.resolve(value)
  assert.deepEqual((await legacy).value.items.map(row => row.sessionId), ['local1', VA('slow'), VB('fast')])
  assert.equal((await readSome(iterator, 1))[0].args[0].sessionId, VA('slow'))
  const [trace] = handle.diagnostics().recentSessionLists.filter(row => row.serverId === SID_A)
  assert.deepEqual(trace.sources.sort(), ['list', 'status', 'summary'])
  assert.equal(trace.count, 1)
  assert.equal(trace.bytes, Buffer.byteLength(JSON.stringify(value)))
  assert.ok(trace.elapsedMs >= 0)
  assert.equal(JSON.stringify(trace).includes('不应'), false)
  relayB.invokeValues['session/list'] = { items: [], hasMore: true }
  await list()
  await nextLoop()
  relayB.invokeValues['session/list'] = { items: [] }
  await list()
  assert.deepEqual(await readSome(iterator, 1), [{ type: 'emit', event: 'api-session/removed', args: [VB('fast')] }])
  await iterator.return()
})

const confirmList = (list, relayEventClientId = 'window-1') => list({ incrementalRelay: true, relaySnapshotVersion: 1, relayEventClientId })

const negotiated = (relayEventClientId, extra) => ({
  incrementalRelay: true, relaySnapshotVersion: 1, relaySyncVersion: 1, relayEventClientId, ...extra,
})
const receipt = ({ relayEventClientId, revision, serverId, routeEpoch }, result = 'applied') =>
  negotiated(relayEventClientId, { relaySyncAck: { revision, serverId, routeEpoch, result } })

async function readEvent(reader, name) {
  for (let i = 0; i < 15; i++) {
    const [frame] = await readSome(reader, 1)
    if (frame.event === 'api-session/' + name) return frame.args[0]
  }
  assert.fail(`expected ${name}`)
}

test('large roster: allocation and passive hints reuse only acknowledged window rows', async t => {
  const { relayA, relayB, list, start, handle, gateway, peer } = listFixture(t, fakeClock())
  relayA.transition('offline')
  relayB.handshakeInfo.sharedDraftsVersion = 1
  const row = i => ({ sessionId: `session-${String(i).padStart(36, '0')}`, blank: true, running: false,
    agentAvailable: true, updatedAt: i, cwd: '/fixture', projections: { kind: 'sequenced', asOfSeq: i,
      values: { title: null, fixture: 'x'.repeat(900) } } })
  const items = Array.from({ length: 1600 }, (_, i) => row(i))
  relayB.invokeValues['session/list'] = { items }
  const readers = [await start(), await start(createGate(), 'window-2')]
  const receive = () => Promise.all(readers.map(reader => readEvent(reader, 'relay-snapshot')))
  const ack = snapshot => {
    const request = receipt(snapshot)
    request.relaySyncAck.relayReuseVersion = 1
    return list(request)
  }
  await Promise.all(['window-1', 'window-2'].map(id => list(negotiated(id))))
  const [first] = await receive()
  await ack(first)
  const add = row(items.length)
  items.unshift(add)
  relayB.invokeValues['session/allocateBlank'] = { sessionId: add.sessionId }
  const result = await gateway.rpcBridge('session/allocateBlank', { args: { request: {
    workspaceId: VB('workspace'), openRequestId: 'fixture-open',
  } } }, undefined, peer)
  assert.equal(result.ok, true)
  const [created, legacy] = await receive()
  const bytes = snapshot => Buffer.byteLength(JSON.stringify({ type: 'emit', event: 'api-session/relay-snapshot', args: [snapshot] }))
  t.diagnostic(JSON.stringify({ rows: items.length, allocatedBytes: bytes(created), legacyBytes: bytes(legacy), listReads: listCalls(relayB).length }))
  assert.equal(legacy.items.length, items.length)
  assert.equal(created.reuseRevision, first.revision)
  const expand = (snapshot, base) => snapshot.items.map(item => typeof item === 'number' ? base[item] : item)
  assert.deepEqual(expand(created, first.items), legacy.items)
  assert.ok(bytes(created) < 32_768 && bytes(legacy) > 1_048_576)
  await Promise.all([ack(created), ack(legacy)])
  items[1].running = true
  items.push(row(items.length))
  handle.nudgeSummarySync([VB(items.at(-1).sessionId)])
  const passive = await receive()
  for (const [i, snapshot] of passive.entries()) {
    assert.equal(snapshot.reuseRevision, [created, legacy][i].revision)
    assert.equal(snapshot.items[1].running, true)
    assert.equal(snapshot.items.at(-1).sessionId, VB(items.at(-1).sessionId))
    assert.ok(bytes(snapshot) < 32_768)
  }
  await ack(passive[0])
  items.push(row(items.length))
  handle.nudgeSummarySync([VB(items.at(-1).sessionId)])
  const [next, lost] = await receive()
  assert.equal(next.reuseRevision, passive[0].revision)
  assert.equal(lost.reuseRevision, undefined)
  await ack(next)
  handle.refreshSessions('manual')
  const [full] = await receive()
  assert.equal(full.reuseRevision, undefined)
  assert.equal(full.items.length, items.length)
  await Promise.all(readers.map(reader => reader.return()))
})

test('roster reuse falls back for legacy receipts, partial lists, retries and reconnects', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayA.transition('offline')
  const items = Array.from({ length: 128 }, (_, i) => ({ sessionId: `row-${i}` }))
  const value = relayB.invokeValues['session/list'] = { items }
  const readers = [await start(), await start(createGate(), 'window-2')]
  const receive = () => Promise.all(readers.map(reader => readEvent(reader, 'relay-snapshot')))
  const apply = async ([first, legacy]) => {
    const request = receipt(first)
    request.relaySyncAck.relayReuseVersion = 1
    await Promise.all([list(request), list(receipt(legacy))])
  }
  const add = async id => {
    items.push({ sessionId: id })
    handle.nudgeSummarySync([VB(id)])
    const pair = await receive()
    assert.equal(pair[1].reuseRevision, undefined)
    assert.equal(pair[1].items.length, items.length)
    return pair
  }
  await Promise.all(['window-1', 'window-2'].map(id => list(negotiated(id))))
  await apply(await receive())
  const removed = items.shift()
  const pair = await add('missed-delete')
  assert.equal(pair[0].items[0], 1)
  assert.equal(pair[0].complete, true)
  assert.equal(pair[0].items.length, items.length)
  assert.equal(pair[1].items.some(item => item.sessionId === VB(removed.sessionId)), false)
  await list(receipt(pair[0], 'invalid'))
  await list(receipt(pair[1]))
  clock.advance(800)
  const retry = await readEvent(readers[0], 'relay-snapshot')
  assert.equal(retry.reuseRevision, undefined)
  await apply([retry, pair[1]])
  value.hasMore = true
  const partial = await add('partial')
  assert.equal(partial[0].complete, false)
  assert.equal(partial[0].reuseRevision, undefined)
  value.hasMore = false
  await apply(await add('fresh'))
  relayB.transition('offline')
  relayB.transition('online')
  const [reconnected] = await receive()
  assert.equal(reconnected.reuseRevision, undefined)
  assert.equal(reconnected.items.length, items.length)
  await Promise.all(readers.map(reader => reader.return()))
})

test('a successful pre-authorization read cannot complete a window after event admission retries', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle, localGate } = listFixture(t, clock)
  relayB.transition('offline')
  const prior = Promise.withResolvers()
  relayA.invokeValues['session/list'] = prior.promise
  const id = '10000000-0000-4000-8000-000000000000'
  const reader = await start(localGate, 'window-1', id)
  localGate.push({ type: 'emit', event: 'api-session/history-owner', args: [{}] })
  await readEvent(reader, 'history-owner')
  clock.advance(3000) // A delayed confirmation must fence a read already started by legacy fallback.
  assert.equal(listCalls(relayA).length, 1)
  await list(negotiated('window-1'))
  const state = () => handle.sessionSyncStatus().find(s => s.serverId === SID_A)
  assert.equal((await readEvent(reader, 'relay-sync-state')).requiresRoute, true)
  assert.equal(state().windows[0].authorization, 'waiting')
  for (const delay of [600, 1200]) {
    relayA.streams.at(-1).gate.throwNow(new RelayError('too-many-streams', 'private-marker', 429))
    await nextLoop()
    const failure = handle.diagnostics().recentFailures.at(-1)
    assert.equal(failure.windowId, id)
    assert.equal(failure.retryDelayMs, delay)
    assert.equal(failure.serverId, SID_A)
    assert.notEqual(state().state, 'ready')
    clock.advance(delay)
    await nextLoop()
  }
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'fresh', titleSnapshot: { title: 'private-marker', asOfSeq: 1 } }] }
  relayA.streams.at(-1).gate.push({ type: 'history-ready', leg: 'a'.repeat(32), shareEpoch: 'b'.repeat(32) })
  const route = await readEvent(reader, 'history-route')
  const snapshot = await readEvent(reader, 'relay-snapshot')
  assert.equal(snapshot.routeEpoch, route.routeEpoch)
  assert.equal(snapshot.relayEventClientId, 'window-1')
  assert.deepEqual(snapshot.items.map(item => item.sessionId), [VA('fresh')])
  prior.resolve({ items: [{ sessionId: 'obsolete' }] })
  await nextLoop()
  assert.equal(state().readState, 'ready')
  assert.equal(state().state, 'pending')
  await list(receipt({ ...snapshot, routeEpoch: 'obsolete' }))
  assert.equal(state().state, 'pending')
  await list(receipt(snapshot))
  assert.equal(state().state, 'ready')
  assert.equal(listCalls(relayA).length, 2)
  assert.equal(JSON.stringify(handle.diagnostics()).includes('private-marker'), false)
  relayA.transition('revoked')
  await list(receipt(snapshot))
  assert.equal(state(), undefined)
  await reader.return()
  assert.equal(clock.pending, 0)
})

test('windows share a read but confirm independently, and only a failed delivery retries', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayA.transition('offline')
  relayB.invokeValues['session/list'] = { items: [] }
  const readers = [await start(), await start(createGate(), 'window-2')]
  const pull = Promise.withResolvers()
  relayB.invokeValues['session/list'] = pull.promise
  const before = listCalls(relayB).length
  await Promise.all(['window-1', 'window-2'].map(id => list(negotiated(id))))
  assert.equal(listCalls(relayB).length, before + 1)
  pull.resolve({ items: [{ sessionId: 'current' }] })
  const [first, second] = await Promise.all(readers.map(reader => readEvent(reader, 'relay-snapshot')))
  const state = () => handle.sessionSyncStatus().find(s => s.serverId === SID_B)
  await list(receipt(first))
  await list(receipt({ ...second, relayEventClientId: 'window-1' }))
  assert.equal(state().state, 'pending')
  assert.deepEqual(state().windows.map(w => w.application), ['applied', 'delivered'])
  await list(receipt(second, 'incomplete'))
  assert.equal(state().windows[1].reason, 'incomplete')
  clock.advance(800)
  const replacement = await readEvent(readers[1], 'relay-snapshot')
  assert.ok(replacement.revision > second.revision)
  await list(receipt(second))
  assert.equal(state().state, 'pending')
  await list(receipt(replacement))
  assert.equal(state().state, 'ready')
  assert.equal(listCalls(relayB).length, before + 2)
  await Promise.all(readers.map(reader => reader.return()))
  assert.equal(state().windows.length, 0)
  assert.equal(clock.pending, 0)
})

test('a missing receipt triggers a fresh read, and a targeted retry cannot bind a different window', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayA.transition('offline')
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'old' }] }
  const reader = await start()
  const refresh = negotiated('window-1', { relaySyncServerId: SID_B })
  assert.equal((await list(refresh)).error.code, 'gateway/service-unavailable')
  await list(negotiated('window-1'))
  const initial = await readEvent(reader, 'relay-snapshot')
  const before = listCalls(relayB).length
  assert.equal((await list({ ...refresh, relaySyncVersion: 2 })).error.code, 'gateway/arguments-invalid')
  assert.equal((await list({ ...refresh, relayEventClientId: 'other' })).error.code, 'gateway/service-unavailable')
  assert.equal((await list({ ...refresh, relaySyncServerId: SID_A })).error.code, 'gateway/service-unavailable')
  assert.equal((await list(refresh)).ok, true)
  assert.equal(listCalls(relayB).length, before)
  const state = () => handle.sessionSyncStatus().find(s => s.serverId === SID_B)
  clock.advance(15_000)
  assert.equal(state().windows[0].reason, 'timeout')
  await list(receipt(initial))
  assert.equal(state().state, 'failed')
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'new' }] }
  clock.advance(800)
  const fresh = await readEvent(reader, 'relay-snapshot')
  assert.deepEqual(fresh.items.map(row => row.sessionId), [VB('new')])
  await list(receipt(fresh))
  assert.equal(state().state, 'ready')
  assert.equal(listCalls(relayB).length, before + 1)
  await reader.return()
  assert.equal(clock.pending, 0)
})

test('rc.2 incremental rows preserve side and rewind origins and scope the parent to their Host', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start } = listFixture(t, clock)
  relayB.transition('offline')
  const rows = ['side', 'rewind', 'subagent'].map(origin => ({ sessionId: `child-${origin}`, origin, parentSessionId: 'parent' }))
  relayA.invokeValues['session/list'] = { items: rows }
  const active = await start()
  const expected = rows.map(row => ({ ...row, sessionId: VA(row.sessionId), parentSessionId: VA('parent'), running: false }))
  clock.advance(3000)
  assert.deepEqual((await readSome(active, rows.length)).map(frame => frame.args[0]), expected)
  await confirmList(list)
  const [snapshot] = await readSome(active, 1)
  assert.equal(snapshot.event, 'api-session/relay-snapshot')
  assert.deepEqual(snapshot.args[0].items, expected)
  await active.return()
})

test('each window waits for its own snapshot negotiation while old windows fall back independently', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'one' }, { sessionId: 'two' }] }
  const active = await start()
  const legacy = await start(createGate(), 'older-window')
  handle.nudgeSummarySync([VA('one')])
  await list()
  await confirmList(list, 'unknown-window')
  handle.refreshSessions('manual')
  clock.advance(2999)
  assert.equal(listCalls(relayA).length, 0)
  assert.equal((await confirmList(list)).value.relaySnapshotVersion, 1)
  const [first] = await readSome(active, 1)
  assert.equal(first.event, 'api-session/relay-snapshot')
  assert.equal(first.args[0].complete, true)
  assert.deepEqual(first.args[0].items.map(r => r.sessionId), [VA('one'), VA('two')])
  assert.equal(listCalls(relayA).length, 1)
  clock.advance(1)
  assert.deepEqual((await readSome(legacy, 2)).map(f => f.event), ['api-session/added', 'api-session/added'])
  assert.equal(listCalls(relayA).length, 2)
  relayA.invokeValues['session/list'].items.push({ sessionId: 'three' })
  handle.nudgeSummarySync([VA('three')])
  const [next] = await readSome(active, 1)
  assert.ok(next.args[0].revision > first.args[0].revision)
  assert.deepEqual(next.args[0].items.map(r => r.sessionId), [VA('one'), VA('two'), VA('three')])
  const [added] = await readSome(legacy, 1)
  assert.equal(added.event, 'api-session/added')
  assert.equal(added.args[0].sessionId, VA('three'))
  await active.return()
  await legacy.return()
  assert.equal(clock.pending, 0)
})

test('negotiation discards queued legacy additions and preserves late workspace hints', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayA.transition('offline')
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'one' }, { sessionId: 'two' }] }
  const reader = await start()
  clock.advance(3000)
  await nextLoop()
  assert.equal((await readSome(reader, 1))[0].event, 'api-session/added')
  await confirmList(list)
  const [snapshot] = await readSome(reader, 1)
  assert.equal(snapshot.event, 'api-session/relay-snapshot')
  assert.deepEqual(snapshot.args[0].items.map(item => item.sessionId), [VB('one'), VB('two')])
  handle.nudgeSummarySync([VB('late')])
  await nextLoop()
  relayB.invokeValues['session/list'].items.push({ sessionId: 'late' })
  clock.advance(2000)
  const [missing, present] = await readSome(reader, 2)
  assert.deepEqual(missing.args[0].changedSessionIds, [VB('late')])
  assert.deepEqual(present.args[0].items.map(item => item.sessionId), [VB('one'), VB('two'), VB('late')])
  await reader.return()
  assert.equal(clock.pending, 0)
})

test('aborting an unconfirmed window cancels fallback even while the consumer is paused', async t => {
  const clock = fakeClock()
  const { relayA, relayB, start, handle, signal } = listFixture(t, clock)
  const reader = await start()
  relayA.transition('offline')
  relayA.transition('online')
  handle.nudgeSummarySync([VB('queued')])
  signal.abort()
  clock.advance(3000)
  await nextLoop()
  assert.equal(listCalls(relayA).length + listCalls(relayB).length, 0)
  await reader.return()
  assert.equal(clock.pending, 0)
})

test('only a window receiving a Host revocation skips redundant roster removals, observers still receive every ID', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle, pool } = listFixture(t, clock)
  relayA.transition('offline')
  const ids = ['one', 'two', 'three']
  relayB.invokeValues['session/list'] = { items: ids.map(sessionId => ({ sessionId })) }
  const modern = await start()
  const legacy = await start(createGate(), '')
  await list(negotiated('window-1'))
  assert.equal((await readEvent(modern, 'relay-sync-state')).state, 'pending')
  const snapshot = await readEvent(modern, 'relay-snapshot')
  await list(receipt(snapshot))
  await readSome(legacy, ids.length)
  pool.remove(`entry-${SID_B}`)
  handle.notePoolEvent({ removedServerId: SID_B })
  const [revoked, ...cleanup] = await readSome(modern, ids.length + 1)
  assert.equal(revoked.event, 'api-session/relay-sync-state')
  assert.equal(revoked.args[0].serverId, SID_B)
  assert.equal(revoked.args[0].state, 'revoked')
  const source = cleanup[0].args[1]
  assert.ok(source.relayRevision > snapshot.revision)
  const removed = ids.map(id => ({ type: 'emit', event: 'api-session/removed', args: [VB(id)] }))
  assert.deepEqual(cleanup, removed.map(frame => ({ ...frame, args: [...frame.args, source] })))
  assert.deepEqual(await readSome(legacy, ids.length), removed)
  await modern.return()
  await legacy.return()
  assert.equal(clock.pending, 0)
})

test('closing the only window refreshing a Host leaves the other window able to sync', async t => {
  const { relayA, relayB, list, start, handle } = listFixture(t)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [] }
  const first = await start()
  const second = await start(createGate(), 'window-2')
  await confirmList(list, 'window-2')
  assert.equal((await readSome(second, 1))[0].event, 'api-session/relay-snapshot')

  const slow = Promise.withResolvers()
  relayA.invokeValues['session/list'] = slow.promise
  await confirmList(list, 'window-1')
  const request = listCalls(relayA).at(-1)
  assert.equal(request.signal.aborted, false)
  await first.return()
  await nextLoop()
  assert.equal(request.signal.aborted, true)

  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'restored' }] }
  assert.equal(handle.refreshSessions('manual', SID_A), 1, 'the remaining window can start a fresh read')
  slow.resolve({ items: [{ sessionId: 'obsolete' }] })
  const [restored] = await readSome(second, 1)
  assert.equal(restored.event, 'api-session/relay-snapshot')
  assert.deepEqual(restored.args[0].items.map(row => row.sessionId), [VA('restored')])
  await second.return()
})

for (const reason of ['local-events-ended', 'local-events-error', 'abort']) {
  test(`merged events report only unexpected local exits (${reason})`, { timeout: 3000 }, async t => {
    const records = []
    const { start, signal, localGate } = listFixture(t, undefined, (...args) => records.push(args))
    const connectionId = '00000000-0000-4000-8000-000000000001'
    const reader = await start(localGate, 'window-1', connectionId)
    if (reason === 'abort') signal.abort()
    else if (reason === 'local-events-error') localGate.throwNow(new Error('private message'))
    else localGate.finish()
    if (reason === 'local-events-error') await assert.rejects(reader.next(), /private message/)
    else assert.equal((await reader.next()).done, true)
    assert.deepEqual(records, reason === 'abort' ? [] : [['relay.events_ended', 'warn', { connectionId, reason }]])
  })
}

test('an online Host downgrade ends the snapshot stream after revoking the verified route', { timeout: 3000 }, async t => {
  const { relayA, relayB, list, start, localGate, handle } = listFixture(t)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [] }
  const reader = await start()
  localGate.push({ type: 'emit', event: 'api-session/history-owner', args: [{}] })
  await readSome(reader, 1)
  relayA.streams[0].gate.push({ type: 'history-ready', leg: 'a'.repeat(32), shareEpoch: 'b'.repeat(32) })
  const [opened] = await readSome(reader, 1)
  assert.equal(opened.event, 'api-session/history-route')
  const route = opened.args[0]
  assert.equal(route.available, true)
  assert.ok(route.continuityEpoch)
  await confirmList(list)
  assert.equal((await readSome(reader, 1))[0].event, 'api-session/relay-snapshot')

  delete relayA.handshakeInfo.supportsVerifiedHistoryWindow
  handle.notePoolEvent()
  await nextLoop()
  localGate.push({ type: 'marker' })
  let revoked = false
  for await (const frame of reader) {
    assert.notEqual(frame.event, 'api-session/relay-snapshot', 'legacy snapshots require a new window generation')
    assert.notEqual(frame.type, 'marker', 'the old event stream must end on downgrade')
    if (frame.event !== 'api-session/history-route') continue
    const notice = frame.args[0]
    assert.equal(notice.available, false)
    if (notice.routeEpoch === route.routeEpoch) {
      assert.notEqual(notice.suspended, true)
      revoked = true
    }
  }
  assert.equal(revoked, true, 'the verified route was closed permanently')
})

test('history-route diagnostics record emit and close context', { timeout: 3000 }, async t => {
  const records = []
  const diagnostic = (event, level, fields) => records.push({ event, level, fields })
  const { relayA, relayB, start, localGate } = listFixture(t, undefined, diagnostic)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [] }
  const reader = await start()
  localGate.push({ type: 'emit', event: 'api-session/history-owner', args: [{}] })
  assert.equal((await readSome(reader, 1))[0].event, 'api-session/history-owner')
  const gate = relayA.streams.at(-1).gate
  gate.push({ type: 'history-ready', leg: 'a'.repeat(32), shareEpoch: 'b'.repeat(32) })
  const [opened] = await readSome(reader, 1)
  assert.equal(opened.event, 'api-session/history-route')
  const routeEpoch = opened.args[0].routeEpoch
  await nextLoop()
  const openRecord = records.find(row => row.event === 'relay.history_route' && row.fields?.routeEpoch === routeEpoch &&
    row.fields?.available === true)
  assert.ok(openRecord)
  assert.equal(openRecord.level, 'info')
  assert.deepEqual(openRecord.fields, {
    serverId: SID_A, routeEpoch, available: true, suspended: false, triggerReason: 'history-ready',
    transient: false, clientState: 'online', historyEvents: true, slotControllerPresent: true,
  })

  relayA.transition('offline')
  let suspendedFrame
  for (let i = 0; i < 5 && suspendedFrame === undefined; i++) {
    const [frame] = await readSome(reader, 1)
    if (frame.event === 'api-session/history-route') suspendedFrame = frame
  }
  assert.equal(suspendedFrame?.args[0].available, false)
  assert.equal(suspendedFrame?.args[0].suspended, true)
  await nextLoop()
  const closeRecords = records.filter(row => row.event === 'relay.history_route' &&
    row.fields?.routeEpoch === routeEpoch && row.fields?.available === false)
  assert.equal(closeRecords.length, 1, 'a close with an emitted frame logs once')
  assert.deepEqual(closeRecords[0].fields, {
    serverId: SID_A, routeEpoch, available: false, suspended: true, triggerReason: 'state-change',
    transient: true, clientState: 'offline', historyEvents: true, slotControllerPresent: true,
  })
  await reader.return()
})

test('one online Host timeout retries without user actions or queries to healthy peers', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'one' }] }
  relayB.invokeValues['session/list'] = { items: [] }
  const reader = await start()
  clock.advance(3000)
  await readSome(reader, 1)
  delete relayA.invokeValues['session/list']
  relayA.invokeThrow = new RelayError('request-timeout')
  await confirmList(list)
  await nextLoop()
  const [fast] = await readSome(reader, 1)
  assert.equal(fast.args[0].serverId, SID_B)
  const state = () => handle.sessionSyncStatus().find(s => s.serverId === SID_A)
  assert.equal(state().state, 'retrying')
  assert.equal(state().nextRetryAt, clock.now() + 800)
  assert.equal(handle.refreshSessions('visible'), 0)
  const b = listCalls(relayB).length
  clock.advance(800)
  await nextLoop()
  assert.equal(state().retryAttempt, 2)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'one' }] }
  clock.advance(2400)
  const [restored] = await readSome(reader, 1)
  assert.equal(restored.event, 'api-session/relay-snapshot')
  assert.equal(restored.args[0].items[0].sessionId, VA('one'))
  assert.equal(state().state, 'ready')
  assert.equal(state().retryAttempt, 0)
  assert.equal(handle.refreshSessions('periodic'), 0)
  assert.equal(handle.refreshSessions('manual', SID_A), 1)
  assert.equal(listCalls(relayB).length, b)
  await reader.return()
  assert.equal(clock.pending, 0)
})

test('a partial snapshot keeps absent rows and a late snapshot respects mutations made during the read', async t => {
  const { relayA, relayB, list, start } = listFixture(t)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [], hasMore: true }
  const reader = await start()
  await confirmList(list)
  assert.equal((await readSome(reader, 1))[0].args[0].complete, false)
  const slow = Promise.withResolvers()
  relayA.invokeValues['session/list'] = slow.promise
  await confirmList(list)
  const gate = relayA.streams[0].gate
  gate.push({ type: 'emit', event: 'api-session/status', args: ['new', true] })
  gate.push({ type: 'emit', event: 'api-session/status', args: ['ended', false] })
  await readSome(reader, 2)
  slow.resolve({ items: [{ sessionId: 'ended', running: true }] })
  const [frame] = await readSome(reader, 1)
  assert.equal(frame.event, 'api-session/relay-snapshot')
  assert.deepEqual(frame.args[0].changedSessionIds, [VA('new')])
  assert.deepEqual(frame.args[0].items, [{ sessionId: VA('ended'), running: false }])
  await reader.return()
})

test('a create during an older read survives omission and is rechecked only on the destination Host', async t => {
  const { relayA, relayB, handle, list, start } = listFixture(t)
  relayA.invokeValues['session/list'] = relayB.invokeValues['session/list'] = { items: [] }
  const reader = await start()
  await confirmList(list)
  await readSome(reader, 2)
  const before = listCalls(relayB).length
  const old = Promise.withResolvers()
  relayA.invokeValues['session/list'] = old.promise
  assert.equal(handle.refreshSessions('manual', SID_A), 1)
  handle.nudgeSummarySync([VA('created')])
  await nextLoop()
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'created' }] }
  old.resolve({ items: [] })
  const [first, second] = await readSome(reader, 2)
  assert.deepEqual(first.args[0].changedSessionIds, [VA('created')])
  assert.equal(second.args[0].items[0].sessionId, VA('created'))
  assert.equal(listCalls(relayB).length, before)
  await reader.return()
})

test('invalid lists never withdraw rows, valid empty lists notify draft cleanup after the batch', async t => {
  const clock = fakeClock()
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'old' }] }
  const reader = await start()
  clock.advance(3000)
  await readSome(reader, 1)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: '' }] }
  await confirmList(list)
  await nextLoop()
  assert.equal(handle.sessionSyncStatus()[0].lastError, 'invalid-list')
  relayA.invokeValues['session/list'] = { items: [] }
  handle.refreshSessions('manual')
  const [empty, notice] = await readSome(reader, 2)
  assert.equal(empty.event, 'api-session/relay-snapshot')
  assert.deepEqual(empty.args[0].items, [])
  assert.equal(notice.event, 'api-session/removed')
  assert.deepEqual(notice.args, [VA('old'), { relayRevision: empty.args[0].revision }])
  await reader.return()
})

test('two windows share retry backoff, foreground checks and cancellation', async t => {
  const clock = fakeClock()
  clock.random = () => 0.5
  const { relayA, relayB, list, start, handle } = listFixture(t, clock)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [] }
  const first = await start()
  const second = await start(createGate(), 'window-2')
  await confirmList(list)
  await confirmList(list, 'window-2')
  await nextLoop()
  clock.advance(59_999)
  assert.equal(handle.refreshSessions('visible'), 0)
  clock.advance(1)
  assert.equal(handle.refreshSessions('visible'), 1)
  await nextLoop()
  clock.advance(299_999)
  assert.equal(handle.refreshSessions('periodic'), 0)
  clock.advance(1)
  delete relayA.invokeValues['session/list']
  relayA.invokeThrow = new RelayError('gateway/service-unavailable')
  assert.equal(handle.refreshSessions('periodic'), 1)
  for (const delay of [1000, 3000, 10_000, 30_000, 60_000, 300_000, 300_000]) {
    await nextLoop()
    const before = listCalls(relayA).length
    assert.equal(clock.pending, 1)
    clock.advance(delay - 1)
    assert.equal(listCalls(relayA).length, before)
    clock.advance(1)
    assert.equal(listCalls(relayA).length, before + 1)
  }
  await nextLoop()
  relayA.transition('offline')
  assert.equal(clock.pending, 0)
  relayA.invokeThrow = new RelayError('unauthorized')
  relayA.transition('online')
  await nextLoop()
  assert.equal(handle.sessionSyncStatus()[0].state, 'failed')
  const afterAuth = listCalls(relayA).length
  clock.advance(300_000) // let the independent event-stream reopen timers settle
  await nextLoop()
  assert.equal(listCalls(relayA).length, afterAuth)
  assert.equal(clock.pending, 0)
  relayA.invokeThrow = new RelayError('http-503', undefined, 503)
  handle.refreshSessions('manual', SID_A)
  await nextLoop()
  await first.return()
  assert.equal(clock.pending, 1)
  await second.return()
  assert.equal(clock.pending, 0)
})

test('a new events stream reconciles rows withdrawn while the browser was disconnected', async t => {
  const { relayA, relayB, list, start } = listFixture(t)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'withdrawn' }] }
  relayB.invokeValues['session/list'] = { items: [] }
  await list()
  const first = await start(undefined, '')
  assert.equal((await readSome(first, 1))[0].args[0].sessionId, VA('withdrawn'))
  await first.return()
  relayA.invokeValues['session/list'] = { items: [] }
  const second = await start(createGate(undefined), '')
  assert.deepEqual(await readSome(second, 1), [
    { type: 'emit', event: 'api-session/removed', args: [VA('withdrawn')] },
  ])
  await second.return()
})

test('list cancellation detaches a reader and aborts only the final identical request', async t => {
  const { relayA, relayB, list } = listFixture(t)
  relayB.transition('offline')
  const slow = Promise.withResolvers()
  relayA.invokeValues['session/list'] = slow.promise
  const controllers = [new AbortController(), new AbortController(), new AbortController()]
  const readers = controllers.map((controller, i) => list(i === 2 ? { limit: 2 } : {}, controller))
  await nextLoop()
  const calls = listCalls(relayA)
  assert.equal(calls.length, 2)
  controllers[0].abort()
  assert.equal((await readers[0]).value.items.length, 1)
  assert.equal(calls[0].signal.aborted, false)
  controllers[2].abort()
  assert.equal(calls[1].signal.aborted, true)
  slow.resolve({ items: [{ sessionId: 'ok' }] })
  assert.equal((await readers[1]).value.items[1].sessionId, VA('ok'))
  await readers[2]
})

test('a late list cannot re-add a row removed during the read', async t => {
  const { relayA, relayB, list, start, localGate } = listFixture(t)
  const slow = Promise.withResolvers()
  relayA.invokeValues['session/list'] = slow.promise
  relayB.invokeValues['session/list'] = { items: [] }
  const iterator = await start(undefined, '')
  await list()
  localGate.push({ type: 'emit', event: 'api-session/history-owner', args: [{}] })
  await readSome(iterator, 1)
  const { gate } = relayA.streams[0]
  gate.push({ type: 'history-ready', leg: 'a'.repeat(32), shareEpoch: 'b'.repeat(32) })
  assert.equal((await readSome(iterator, 1))[0].event, 'api-session/history-route')
  gate.push({ type: 'history-unshared', leg: 'c'.repeat(32), shareEpoch: 'd'.repeat(32), sessionId: 'gone' })
  const [revocation, unshared, close, open] = await readSome(iterator, 4)
  assert.equal(revocation.event, 'api-session/history-route')
  assert.equal(unshared.event, 'api-session/history-unshared')
  assert.equal(close.event, 'api-session/history-route')
  assert.equal(open.event, 'api-session/history-route')
  slow.resolve({ items: [{ sessionId: 'gone' }] })
  await nextLoop()
  localGate.push({ type: 'marker' })
  assert.deepEqual(await readSome(iterator, 1), [{ type: 'marker' }])
  await iterator.return()
})

test('negotiated streams discard late and queued snapshots across a share epoch change', async t => {
  const { relayA, relayB, list, start, localGate, handle } = listFixture(t)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [] }
  const reader = await start()
  localGate.push({ type: 'emit', event: 'api-session/history-owner', args: [{}] })
  await readSome(reader, 1)
  const { gate } = relayA.streams[0]
  gate.push({ type: 'history-ready', leg: 'a'.repeat(32), shareEpoch: 'b'.repeat(32) })
  await readSome(reader, 1)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'gone' }] }
  await confirmList(list)
  await nextLoop() // snapshot queued but not consumed yet
  const slow = Promise.withResolvers()
  relayA.invokeValues['session/list'] = slow.promise
  handle.refreshSessions('manual')
  gate.push({ type: 'history-unshared', leg: 'c'.repeat(32), shareEpoch: 'd'.repeat(32), sessionId: 'gone' })
  await nextLoop()
  const notifications = await readSome(reader, 4)
  assert.equal(notifications[1].event, 'api-session/history-unshared')
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'current' }] }
  slow.resolve({ items: [{ sessionId: 'gone' }, { sessionId: 'old' }] })
  const [fresh] = await readSome(reader, 1)
  assert.equal(fresh.event, 'api-session/relay-snapshot')
  assert.deepEqual(fresh.args[0].items.map(item => item.sessionId), [VA('current')])
  await reader.return()
})

test('replacing a pairing on the same client isolates old requests and readers', async t => {
  const { relayA, relayB, list, pool, handle } = listFixture(t)
  relayB.transition('offline')
  const old = Promise.withResolvers()
  relayA.invokeValues['session/list'] = old.promise
  const first = list({})
  await nextLoop()
  pool.views[0].historyPairing = {}
  handle.notePoolEvent()
  assert.equal(listCalls(relayA)[0].signal.aborted, true)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'current' }] }
  assert.equal((await list({})).value.items[1].sessionId, VA('current'))
  old.resolve({ items: [{ sessionId: 'obsolete' }] })
  assert.equal((await first).value.items.length, 1)
})

test('timeouts are attributed to one Host, and list diagnostics stay bounded', async t => {
  const { relayA, relayB, list, handle } = listFixture(t)
  relayB.transition('offline')
  relayA.invokeThrow = new RelayError('request-timeout', 'sensitive body')
  for (let i = 0; i < 65; i++) await list({})
  const traces = handle.diagnostics().recentSessionLists
  assert.equal(traces.length, 64)
  assert.ok(traces.every(trace => trace.serverId === SID_A && trace.code === 'request-timeout'))
  assert.equal(JSON.stringify(traces).includes('sensitive'), false)
})

test('MS-3 session/list: every online server is fetched concurrently and merged in pairing order', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'a1' }] }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'b1' }] }
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [{ sessionId: 'local1' }] } } } })
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, gateway.operatorPeer())
  assert.equal(relayA.invokes.length, 1)
  assert.equal(relayB.invokes.length, 1)
  assert.deepEqual(
    envelope.value.items.map((row) => row.sessionId),
    ['local1', VA('a1'), VB('b1')],
  )
  handle.uninstall()
})

test('MS-3 session/list: an offline server is skipped, the online one still merges', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'a1' }] }
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [] } } } })
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, gateway.operatorPeer())
  assert.equal(relayA.invokes.length, 1)
  assert.equal(relayB.invokes.length, 0, 'an offline leg is not asked')
  assert.deepEqual(envelope.value.items.map((row) => row.sessionId), [VA('a1')])
  handle.uninstall()
})

test('MS-3 modelCatalog: per-server caches, displayName-prefixed group names, offline merge from cache, gone after removal', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  relayA.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-a', name: 'ProvA' }], routableProviders: ['prov-a'] }
  relayB.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-b', name: 'ProvB' }], routableProviders: ['prov-b'] }
  const localCatalog = { ok: true, value: { groups: [{ id: 'local-prov', name: '本地' }], routableProviders: ['local-prov'] } }
  const gateway = new FakeTypertGateway({ rpc: { 'session/modelCatalog': localCatalog } })
  const { handle } = installPool(gateway, pool)

  const envelope = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.deepEqual(
    envelope.value.groups,
    [
      { id: 'local-prov', name: '本地' },
      { id: VA('prov-a'), name: `${MARK_A}MacBook-1 · ProvA` },
      { id: VB('prov-b'), name: `${MARK_B}MacBook-2 · ProvB` },
    ],
    'the group names carry each server\'s id bits and display name behind the invisible mark (MS-4 encoding)',
  )
  const callsAfterFirst = relayA.invokes.length + relayB.invokes.length
  assert.equal(callsAfterFirst, 2, 'one fetch per online server')

  relayA.transition('offline')
  const offlineEnvelope = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.deepEqual(offlineEnvelope.value.groups[1], { id: VA('prov-a'), name: `${MARK_A}MacBook-1 · ProvA` }, 'A\'s cache survives its outage')
  assert.equal(relayA.invokes.length, callsAfterFirst - 1, 'the offline leg was not asked again')

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const goneEnvelope = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.deepEqual(
    goneEnvelope.value.groups.map((group) => group.id),
    ['local-prov', VB('prov-b')],
  )
  handle.uninstall()
})

// -- 6. the multi-server $zr/events stream -----------------------------------------

test('pooled session status hydrates silently and reconciles only the reconnecting Host', async (t) => {
  const { relayA, relayB } = bothRelays()
  const id = 'session-common'
  relayA.invokeValues['session/list'] = { items: [{ sessionId: id, running: true }] }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: id, running: false }] }
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, bothPool(relayA, relayB))
  const signal = new AbortController()
  t.after(() => { signal.abort(); handle.uninstall() })
  const stream = await gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: signal.signal })
  const iterator = stream[Symbol.asyncIterator]()
  localGate.push({ type: 'ready' })
  const initial = await readSome(iterator, 4)
  assert.deepEqual(initial.map(frame => frame.type === 'ready' ? 'ready' : frame.event), [
    'ready', 'llm/adapters-updated', 'api-session/added', 'api-session/added',
  ])
  const byId = Object.fromEntries(initial.slice(2).map(frame => [frame.args[0].sessionId, frame.args[0].running]))
  assert.deepEqual(byId, { [VA(id)]: true, [VB(id)]: false })

  relayA.transition('offline')
  relayA.invokeValues['session/list'] = { items: [{ sessionId: id, running: false }] }
  relayA.transition('online')
  assert.deepEqual(await readSome(iterator, 2), [
    { type: 'emit', event: 'llm/adapters-updated', args: [] },
    { type: 'emit', event: 'api-session/status', args: [VA(id), false] },
  ])
  await iterator.return?.()
})

function waterfall(eventId, agentId) {
  return { type: 'waterfall', event: 'tool', eventId, agentId, request: { toolName: 'shell' } }
}

test('MS-3 events: both servers\' waterfalls fold in under their own virtual ids; A dying cancels only A\'s pending events', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'ready' })
  // The local ready passes through, followed by the T52 catalog-refresh
  // emit the servers' fresh serving period synthesized (both were already
  // online when the stream opened).
  const [ready, refresh] = await readSome(iterator, 2)
  assert.equal(ready.type, 'ready', 'the local ready frame passes through')
  assert.deepEqual(refresh, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === '$zr')
  const legB = relayB.streams.find((leg) => leg.namespace === '$zr')
  assert.ok(legA && legB, 'each pooled server runs its own $zr/events pump')

  legA.gate.push(waterfall('w1.e1', 'ag1'))
  legA.gate.push(waterfall('w1.e2', 'ag2'))
  legB.gate.push(waterfall('w2.e9', 'ag9'))
  // Two independent pumps interleave at the channel — arrival order across
  // servers is not deterministic, only per-server order is.
  const wfs = await readSome(iterator, 3)
  assert.deepEqual(
    wfs.map((frame) => frame.eventId).sort(),
    [VA('w1.e1'), VA('w1.e2'), VB('w2.e9')],
  )
  const wfA1 = wfs.find((frame) => frame.eventId === VA('w1.e1'))
  assert.equal(wfA1.agentId, VA('ag1'))
  assert.equal(wfs.find((frame) => frame.eventId === VB('w2.e9')).agentId, VB('ag9'))

  legA.gate.throwNow(new RelayError('offline', 'transport died'))
  const [cancelA1, cancelA2] = await readSome(iterator, 2)
  assert.deepEqual(cancelA1, { type: 'cancel', eventId: VA('w1.e1') })
  assert.deepEqual(cancelA2, { type: 'cancel', eventId: VA('w1.e2') })
  assert.equal(legB.aborted, false, 'B\'s pump was never touched')

  legB.gate.push(waterfall('w2.e10', 'ag10'))
  const [wfB2] = await readSome(iterator, 1)
  assert.equal(wfB2.eventId, VB('w2.e10'))

  // A reconnects: a fresh leg reopens on A's client and delivers again. Its
  // fresh serving period also re-airs the T52 catalog-refresh emit — read
  // that first, then the waterfall on the new leg.
  relayA.transition('offline')
  relayA.transition('online')
  await settle()
  const refreshed = await readSome(iterator, 1)
  assert.deepEqual(refreshed[0], { type: 'emit', event: 'llm/adapters-updated', args: [] }, 'the fresh serving period refreshes the catalog')
  const legA2 = relayA.streams[relayA.streams.length - 1]
  assert.ok(legA2 !== legA, 'a new leg was opened for A')
  legA2.gate.push(waterfall('w1.e3', 'ag3'))
  const [wfA3] = await readSome(iterator, 1)
  assert.equal(wfA3.eventId, VA('w1.e3'))

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 events: removing server A cancels only A\'s pending events and leaves B\'s stream running', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'ready' })
  const [ready, refresh] = await readSome(iterator, 2)
  assert.equal(ready.type, 'ready')
  assert.deepEqual(refresh, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === '$zr')
  const legB = relayB.streams.find((leg) => leg.namespace === '$zr')
  assert.ok(legA && legB)
  legA.gate.push(waterfall('w1.e5', 'ag5'))
  legB.gate.push(waterfall('w2.e7', 'ag7'))
  await readSome(iterator, 2)

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const [cancelA] = await readSome(iterator, 1)
  assert.deepEqual(cancelA, { type: 'cancel', eventId: VA('w1.e5') }, 'only A\'s pending event was canceled')
  assert.equal(legB.aborted, false)

  legB.gate.push(waterfall('w2.e8', 'ag8'))
  const [wfB] = await readSome(iterator, 1)
  assert.equal(wfB.eventId, VB('w2.e8'), 'B\'s pump still serves after A left')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('PAS-5: removing server A emits api-session/removed even for list-only sessions and purges A caches', async () => {
  const { relayA, relayB } = bothRelays()
  relayA.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-a', name: 'ProvA' }], routableProviders: ['prov-a'] }
  relayB.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-b', name: 'ProvB' }], routableProviders: ['prov-b'] }
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway({
    rpc: {
      'session/list': { ok: true, value: { items: [], hasMore: false } },
      'session/modelCatalog': { ok: true, value: { groups: [{ id: 'local', name: 'Local' }], routableProviders: ['local'] } },
    },
  })
  const localGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return localGate.iterable
  }
  const { handle } = installPool(gateway, pool)

  // Seed closedSessions on both A and B via session/follow stream closure (`not-shared`).
  const drainFollow = async (vid) => {
    const it = (await gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: vid } } } }, undefined, undefined, undefined, { signal: undefined }))[Symbol.asyncIterator]()
    const p = it.next().catch(() => {})
    await settle()
    return p
  }
  const followB = drainFollow(VB('s-closed-b'))
  await settle()
  relayB.streams[relayB.streams.length - 1].gate.throwNow(new RelayError('not-shared', 'closed', { reason: 'manual' }))
  await followB
  const followA = drainFollow(VA('s-closed-a'))
  await settle()
  relayA.streams[relayA.streams.length - 1].gate.throwNow(new RelayError('not-shared', 'closed', { reason: 'manual' }))
  await followA

  const catBefore = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.ok(catBefore.value.groups.some((g) => g.id === VA('prov-a')))

  // Open $events AFTER ready settles with empty initial session/list on A.
  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()
  localGate.push({ type: 'ready' })
  await readSome(iterator, 2)
  await settle()

  const legA = relayA.streams.find((leg) => leg.namespace === '$zr')
  assert.ok(legA)
  legA.gate.push(waterfall('w1.p1', 'ag1'))
  await readSome(iterator, 1)

  // Discover `s-list-only` ONLY through the RPC session/list path (never announced on $events).
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 's-list-only', updatedAt: 1, running: false, cwd: '/proj/a' }],
    hasMore: false,
  }
  await gateway.rpcBridge('session/list', { args: { _request: { filter: 'all' } } }, undefined, undefined)
  assert.deepEqual(handle.resolveRemoteFileScope('/proj/a/shot.png'), { serverId: SID_A, sessionId: 's-list-only' })

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const postRemove = await readSome(iterator, 3)
  assert.deepEqual(postRemove[0], { type: 'cancel', eventId: VA('w1.p1') })
  const removedEvents = postRemove.slice(1).map((f) => ({ event: f.event, id: f.args?.[0] })).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(removedEvents, [
    { event: 'api-session/removed', id: VA('s-closed-a') },
    { event: 'api-session/removed', id: VA('s-list-only') },
  ])

  assert.equal(handle.resolveRemoteFileScope('/proj/a/shot.png'), undefined, 'remoteSessionCwds purged for removed server')
  assert.deepEqual(
    handle.diagnostics().closedSessions.map((r) => r.sessionId),
    [VB('s-closed-b')],
    'closedSessions purged for A while B remains intact',
  )
  const catAfter = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.equal(catAfter.value.groups.some((g) => g.id === VA('prov-a')), false, 'serverCatalogCaches purged for A')
  assert.equal(catAfter.value.groups.some((g) => g.id === VB('prov-b')), true, 'B catalog stays intact')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('PAS-5: removing server A before local ready defers api-session/removed until after ready', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)

  // Seed a session in knownVirtualSessionsByServer via session/list before $events opens.
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 's-early', updatedAt: 1, running: false, cwd: '/proj/early' }],
    hasMore: false,
  }
  await gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, undefined)

  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()
  const firstFramePromise = iterator.next()
  await settle()

  // Remove A BEFORE localGate sends `ready`.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  await settle()

  localGate.push({ type: 'ready' })
  const firstResult = await firstFramePromise
  const [second] = await readSome(iterator, 1)
  assert.deepEqual(firstResult.value, { type: 'ready' }, 'local ready precedes deferred api-session/removed')
  assert.deepEqual(second, { type: 'emit', event: 'api-session/removed', args: [VA('s-early')] })

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('pool reload: two windows reconnect through the new module without reusing retired workspace IDs', async (t) => {
  const gateway = new FakeTypertGateway()
  const locals = []
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, signal, control) {
    const local = createGate(signal)
    locals.push(local)
    return local.iterable
  }
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { handle } = installPool(gateway, pool)
  const caller = new AbortController()
  t.after(() => { caller.abort(); handle.uninstall() })
  const follow = async () => {
    const stream = await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, caller.signal, caller)
    locals.at(-1).push(workspaceBaseline('local', 'general', ['s']))
    const iterator = stream[Symbol.asyncIterator]()
    assert.equal((await readSome(iterator, 1))[0].type, 'baseline')
    return iterator
  }
  const windows = [await follow(), await follow()]
  await settle()
  const push = (relay, title) => relay.streams.find(leg => leg.namespace === 'workspace').gate.push(workspaceBaseline('w', title, ['s']))
  push(relayA, 'rund-event')
  push(relayB, 'build-containers')
  for (const window of windows) {
    const frames = await readSome(window, 8)
    assert.deepEqual(frames.filter(f => f.type === 'upsert').map(f => f.workspace.workspaceId), [VA('w'), VB('w')])
  }
  // Peer engine stop precedes interceptor disposal. Also exercise disposal
  // with a remaining slot, as happens when only the gateway dependency restarts.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ removedServerId: SID_A })
  handle.uninstall()
  const unrelated = installPool(new FakeTypertGateway(), createFakePool())
  unrelated.handle.uninstall()
  for (const [i, window] of windows.entries()) {
    const removed = await readSome(window, 8)
    assert.deepEqual(removed.filter(f => f.type === 'remove').map(f => f.workspaceId), [VA('w'), VB('w')])
    locals[i].push({ type: 'order', workspaceIds: ['local'] })
    assert.deepEqual((await readSome(window, 1))[0].workspaceIds, ['local'])
  }
  const next = await import('../lib/intercept.js?reload')
  assert.notEqual(next.installIntercept, installIntercept)
  const fresh = bothRelays()
  const replacement = next.installIntercept({ raw: gateway, pool: bothPool(fresh.relayA, fresh.relayB) })
  t.after(() => replacement.uninstall())
  for (const window of windows) assert.equal((await window.next()).done, true)
  assert.ok(locals.every(local => local.aborted))
  assert.equal(caller.signal.aborted, false)
  const reopened = await follow()
  await settle()
  push(fresh.relayA, 'rund-event')
  push(fresh.relayB, 'build-containers')
  const frames = await readSome(reopened, 8)
  const rows = frames.filter(f => f.type === 'upsert').map(f => f.workspace)
  assert.deepEqual(rows.map(w => [w.workspaceId, w.sessionIds, w.originalTitle]), [
    [VA('#1~w'), [VA('s')], 'rund-event'], [VB('#1~w'), [VB('s')], 'build-containers'],
  ])
  assert.deepEqual(frames.at(-3).workspaceIds, ['local', VA('#1~w'), VB('#1~w')])
  fresh.relayA.invokeValues['workspace/insertSessionBefore'] = { workspace: { workspaceId: 'w', sessionIds: ['s'] } }
  const move = await gateway.rpcBridge('workspace/insertSessionBefore', { args: { request: { workspaceId: VA('#1~w'), sessionId: VA('s') } } })
  assert.equal(move.value.workspace.workspaceId, VA('#1~w'))
  assert.deepEqual(fresh.relayA.invokes.at(-1).args.request, { workspaceId: 'w', sessionId: 's' })
  fresh.relayA.invokeThrow = new RelayError('session/workspace-attach-failed', 'attach failed', 200, undefined, { sessionId: 'child', workspaceId: 'w' })
  const create = await gateway.rpcBridge('session/create', { args: { request: { workspaceId: VA('#1~w') } } })
  assert.deepEqual(create.error.details, { workspaceId: VA('#1~w'), sessionId: VA('child') })
  await reopened.return()
})

test('pool reload during opening waits for a baseline and never reopens a retired relay', async (t) => {
  for (const endpoint of ['workspace/follow', 'session/control']) {
    const { gateway, localGate } = createMergeGateway()
    const { relayA, relayB } = bothRelays()
    const { handle } = installPool(gateway, bothPool(relayA, relayB))
    const stream = await gateway.wireTap(endpoint, { args: {} }, undefined, undefined, undefined, { signal: undefined })
    const iterator = stream[Symbol.asyncIterator]()
    const first = endpoint === 'session/control' ? iterator.next() : undefined
    await settle()
    handle.uninstall()
    const replacement = installPool(gateway, createFakePool())
    t.after(() => replacement.handle.uninstall())
    const baseline = endpoint === 'session/control' ? { type: 'baseline', value: { projections: {} } } : workspaceBaseline('local', 'general', [])
    localGate.push(baseline)
    assert.deepEqual((await (first ?? iterator.next())).value, baseline)
    assert.equal((await iterator.next()).done, true)
    assert.ok(relayA.streams.every(leg => leg.aborted))
    assert.ok(relayB.streams.every(leg => leg.aborted))
    if (first === undefined) assert.equal(relayA.streams.length, 0)
  }
})

test('PAS-5: re-adding the same serverId preserves incremented workspaceEpochs and re-announces sessions', async () => {
  const relayA1 = createMultiRelay(SID_A)
  relayA1.invokeValues['session/list'] = { items: [{ sessionId: 's-rejoin', updatedAt: 10, running: false }], hasMore: false }
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
  let nextLocalGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    if (endpoint === 'workspace/follow') return nextLocalGate.iterable
    return createGate(undefined).iterable
  }
  // Open one workspace/follow and one $events stream on separate controllable gates.
  const wsLocalGate = nextLocalGate
  const eventsLocalGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return endpoint === '$events' ? eventsLocalGate.iterable : wsLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)

  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined }))[Symbol.asyncIterator]()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined }))[Symbol.asyncIterator]()

  wsLocalGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  eventsLocalGate.push({ type: 'ready' })
  const initialEvents = await readSome(evIter, 3)
  assert.equal(initialEvents[2].event, 'api-session/added', 'initial idle state arrives as a summary')
  await settle()

  const legWs1 = relayA1.streams.find((leg) => leg.namespace === 'workspace')
  legWs1.gate.push(workspaceBaseline('w-1', 'WS1', ['s-rejoin']))
  const wsFrames1 = await readSome(wsIter, 4)
  assert.equal(wsFrames1[0].workspace.workspaceId, VA('w-1'))

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const wsRemove = await readSome(wsIter, 4)
  assert.deepEqual(wsRemove[0], { type: 'remove', workspaceId: VA('w-1') })
  const [evRemoved] = await readSome(evIter, 1)
  assert.deepEqual(evRemoved, { type: 'emit', event: 'api-session/removed', args: [VA('s-rejoin')] })

  // Re-add A with fresh client: workspace epoch MUST be preserved (> 0), and session re-announces cleanly.
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['session/list'] = { items: [{ sessionId: 's-rejoin', updatedAt: 10, running: false }], hasMore: false }
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()

  const legWs2 = relayA2.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legWs2)
  legWs2.gate.push(workspaceBaseline('w-1', 'WS1', ['s-rejoin']))
  const wsFrames2 = await readSome(wsIter, 4)
  assert.equal(wsFrames2[0].workspace.workspaceId, VA('#1~w-1'), 're-added server must use incremented workspaceEpochs id')

  // On $events, s-rejoin was cleared from `announced` on removal, so it re-announces via api-session/added.
  const evAfterReadd = await readSome(evIter, 2)
  const reAdded = evAfterReadd.find((f) => f.type === 'emit' && f.event === 'api-session/added')
  assert.deepEqual(reAdded?.args?.[0]?.sessionId, VA('s-rejoin'))

  await wsIter.return?.(undefined)
  await evIter.return?.(undefined)
  handle.uninstall()
})

// peer-resilience T1: a held SESSION_STREAM_HOLD endpoint bound its wait and
// its reopen to the client object captured at open time. A dead leg's pool
// swap (peer-left → unmount → peer-joined → new client under the same
// serverId) left the old client waiting on a `stopped` relay that can never
// go online again — the remote session page froze on 正在加载 until a DSH
// restart. The hold now follows `pool.getByServerId(serverId)` per iteration.

/** A manual clock for the hold's reopen backoff (the serve-again wait costs
 * one backoff step when the re-resolved client already reads online). */
function fakeClock() {
  let now = 1_700_000_000_000
  const timers = []
  return {
    now: () => now,
    random: () => 0,
    setTimeout(fn, ms) {
      const timer = { fn, at: now + ms }
      timers.push(timer)
      return timer
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    advance(ms) {
      now += ms
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)
      for (const timer of due) {
        const index = timers.indexOf(timer)
        if (index >= 0) {
          timers.splice(index, 1)
          timer.fn()
        }
      }
    },
    get pending() { return timers.length },
  }
}

/** Drive the hold's serve-again path to completion: keep settling until the
 * generator arms its backoff timer, fire it, repeat — the generator's
 * re-entry into waitServeAgain spans many microtask turns (IteratorClose on
 * the dead gate + async-generator queue draining), so a fixed settle count
 * races it. `done` marks success: either a stream leg appears on `watchRelay`
 * or nothing more can arm. */
async function driveRecovery(clock, watchRelay) {
  for (let i = 0; i < 40; i += 1) {
    if (watchRelay !== undefined && watchRelay.streams.length > 0) return
    if (clock.pending > 0) clock.advance(10_000)
    await settle()
  }
}

/** A pending `next()` promise that must NOT settle within `ms` — used where
 * the hold is supposed to keep the UI stream open and silent. */
async function expectSilent(pending, ms = 80) {
  let timer
  const raced = await Promise.race([
    pending.then(() => 'settled'),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve('pending'), ms)
    }),
  ]).finally(() => clearTimeout(timer))
  assert.equal(raced, 'pending', 'the held stream must stay open and silent')
}

test('peer-resilience: a held session/follow whose pool entry swaps to a NEW client reopens on the new one (first frame still owed)', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: undefined },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()
  assert.equal(relayA1.streams.length, 1, 'the leg opened on A1')

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  const relayA2 = createMultiRelay(SID_A)
  pool.remove(`entry-${SID_A}`)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()
  await driveRecovery(clock, relayA2)

  const legA2 = relayA2.streams.find((leg) => leg.namespace === 'session' && leg.method === 'follow')
  assert.ok(legA2, 'the hold reopened on the NEW client')
  assert.equal(relayA1.streams.length, 1, 'the dead client never saw another openStream')
  legA2.gate.push({ type: 'snapshot', header: { id: 's1' } })
  const result = await pending
  assert.equal(result.done, false)
  assert.equal(result.value.header.id, VA('s1'), 'the snapshot arrived virtualized through the new leg')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('peer-resilience: a held session/follow past its first frame ends cleanly once the new client serves', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: undefined },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()
  relayA1.streams[0].gate.push({ type: 'snapshot', header: { id: 's1' } })
  const first = await pending
  assert.equal(first.value.header.id, VA('s1'))

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  const relayA2 = createMultiRelay(SID_A)
  pool.remove(`entry-${SID_A}`)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  // Serve-again runs the backoff inside the generator, which resumes over
  // many turns; drive it until the clean end lands (no new leg to watch).
  const donePump = (async () => { for (let i = 0; i < 40; i += 1) { if (clock.pending > 0) clock.advance(10_000); await settle() } })()
  const done = await Promise.race([iterator.next(), donePump.then(() => ({ timedOut: true }))])
  if (done.timedOut === true) throw new Error('held stream never ended after the pool swap')

  // The accepted-generation clean end: the UI retries on a carrier failure,
  // and ITS reopen goes through validate → the new client.
  assert.equal(done.done, true, 'the delivered generation ends cleanly on recovery')
  assert.equal(relayA1.streams.length, 1, 'the dead client never saw another openStream')

  handle.uninstall()
})

test('peer-resilience: a held session/follow outlives a pool entry ABSENCE and resumes on the re-added client', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: undefined },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  // The server is gone from the pool entirely for a while — the hold must
  // neither end nor error, just wait.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  await settle()
  await expectSilent(pending)

  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()
  await driveRecovery(clock, relayA2)
  const legA2 = relayA2.streams[0]
  assert.ok(legA2, 'the re-added client received the reopen')
  legA2.gate.push({ type: 'snapshot', header: { id: 's1' } })
  const result = await pending
  assert.equal(result.value.header.id, VA('s1'))

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('peer-resilience: an aborted held wait releases BOTH subscriptions and never reopens', async () => {
  const relayA1 = createMultiRelay(SID_A)
  // Count live state listeners on the old client — install adds one
  // (catalog watcher) in pool mode, the hold adds one more while waiting.
  let liveSubs = 0
  const realSubscribe = relayA1.subscribe.bind(relayA1)
  relayA1.subscribe = (listener) => {
    liveSubs += 1
    const off = realSubscribe(listener)
    return () => { liveSubs -= 1; off() }
  }
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const installSubs = liveSubs

  const controller = new AbortController()
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: controller.signal },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  assert.equal(liveSubs, installSubs + 1, 'the hold parked one listener on the old client')

  // The page closes while the serverId is gone from the pool entirely.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  await settle()
  await expectSilent(pending)
  controller.abort()
  const result = await pending
  assert.equal(result.done, true, 'abort ends the held wait')
  // The catalog watcher's own listener leaves with the entry (the rescan
  // unsubscribes it) — post-abort the count is one below the install baseline.
  assert.equal(liveSubs, installSubs - 1, 'the state listener was released on abort')

  // The pool watch was released too: re-adding a fresh client must not wake
  // anything — no new openStream, no pending work.
  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()
  assert.equal(relayA2.streams.length, 0, 'no waiter leaked to the new client')

  handle.uninstall()
})

test('T5 e2e: real relay server + client auto-prewarms cold-safely, upgrades to visited on open, and preempts on foreground RPC', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-t5-e2e-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const secret = 'a1b2c3d4'.repeat(8)
  const store = createShareStore({ file: path.join(home, 'shares.json'), idleHours: 48 })
  store.share('s-pre')
  store.share('s-two')
  const serverId = loadServerId(home)

  let nextCount = 0
  let returnCount = 0
  let promoteCalled = false
  let holdSecondSnapshot = null
  const makeRec = (seq, type = 'message') => ({ type: 'event', event: { seq, type, data: { text: `m-${seq}` } } })

  const handler = createRelayHandler({
    secret,
    store,
    serverInfo: { serverId, serverName: () => 'SrvA', dshVersion: '0.2.1', fingerprints: {} },
    gateway: {
      invoke: async (call) => {
        if (call.namespace === 'session' && call.method === 'list') {
          return {
            items: [
              { sessionId: 's-pre', updatedAt: '2026-11-17T10:00:00Z', running: false },
              { sessionId: 's-two', updatedAt: '2026-11-17T09:00:00Z', running: false },
            ],
            hasMore: false,
          }
        }
        if (call.namespace === 'session' && call.method === 'modelCatalog') {
          return { providers: {}, default: undefined }
        }
        if (call.namespace === 'session' && call.method === 'page') {
          return { records: [], hasMore: false }
        }
        return {}
      },
      stream: async (call) => {
        if (call.namespace === 'session' && call.method === 'follow') {
          const id = call.args?.request?.address?.sessionId
          return {
            [Symbol.asyncIterator]() {
              let pulled = 0
              return {
                async next() {
                  nextCount += 1
                  pulled += 1
                  if (id === 's-two' && pulled === 1 && holdSecondSnapshot !== null) {
                    await holdSecondSnapshot.promise
                  }
                  if (pulled === 1) {
                    return {
                      done: false,
                      value: {
                        type: 'snapshot',
                        header: { id },
                        cursor: 2,
                        records: [makeRec(0, 'turn/start'), makeRec(1), makeRec(2)],
                        hasMore: false,
                        projections: { asOfSeq: 2, values: {} },
                        assistantStream: { revision: 0 },
                      },
                    }
                  }
                  promoteCalled = true
                  await new Promise((resolve) => {
                    if (call.signal?.aborted) resolve()
                    else call.signal?.addEventListener('abort', resolve, { once: true })
                  })
                  return { done: true, value: undefined }
                },
                async return() {
                  returnCount += 1
                  return { done: true, value: undefined }
                },
              }
            },
          }
        }
        return (async function* () {})()
      },
    },
  })

  const srv = http.createServer((req, res) => {
    req.headers['x-zen-remote-secret'] = secret
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = 'dev-t5'
    handler(req, res).catch(() => { try { res.destroy() } catch { /* ignore */ } })
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { srv.closeAllConnections(); srv.close(resolve) }))
  const port = srv.address().port

  const client = createRelayClient({
    getServerUrl: () => `http://127.0.0.1:${port}`,
    getToken: () => 'tok',
    infoRefreshMs: 0,
  })
  t.after(() => client.stop())
  await client.connect()

  let releaseTwo
  holdSecondSnapshot = { promise: new Promise((resolve) => { releaseTwo = resolve }) }
  let abortedPrewarmCount = 0
  const origFetchSnap = client.fetchSessionSnapshot.bind(client)
  client.fetchSessionSnapshot = (req, signal) => {
    signal?.addEventListener('abort', () => { abortedPrewarmCount += 1 }, { once: true })
    return origFetchSnap(req, signal)
  }

  const pool = createFakePool([{
    entryId: `entry-${serverId}`,
    serverId,
    displayName: 'SrvA',
    client,
  }])
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({
    raw: gateway,
    pool,
    prewarm: { proactiveListDelayMs: 20, idleDelayMs: 30 },
  })
  t.after(() => handle.uninstall())

  const deadline = Date.now() + 2000
  while (handle.historyCacheStats().prewarmedCount < 1) {
    if (Date.now() > deadline) throw new Error('timed out waiting for s-prewarm')
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(handler.viewerCount('s-pre'), 0, 'prewarm leaves viewerCount at 0')
  assert.equal(promoteCalled, false, 'prewarm never calls second next() / promote')
  assert.ok(returnCount >= 1)

  const pageRes = await gateway.rpcBridge(
    'session/page',
    { args: { request: { address: { kind: 'session', sessionId: toVirtual(serverId, 's-pre') } } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(pageRes.ok, true)
  assert.equal(abortedPrewarmCount >= 1, true, 'foreground RPC aborted in-flight prewarm')

  releaseTwo()
  const deadline2 = Date.now() + 2000
  while (handle.historyCacheStats().prewarmedCount < 2) {
    if (Date.now() > deadline2) throw new Error('timed out waiting for s-two prewarm after idle')
    await new Promise((r) => setTimeout(r, 10))
  }

  const ac = new AbortController()
  const iter = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: toVirtual(serverId, 's-pre') }, assistantStream: true } } },
    undefined,
    gateway.operatorPeer(),
    ac.signal,
    { signal: ac.signal },
  ))[Symbol.asyncIterator]()
  const opened = await iter.next()
  assert.equal(opened.value.type, 'snapshot')
  assert.equal(opened.value.cursor, 2)
  assert.equal(handle.historyCacheStats().visitedCount, 1)
  ac.abort()
  await iter.return?.()
})

async function readUntil(iterator, predicate, maxFrames = 12, ms = 2000) {
  const seen = []
  for (let i = 0; i < maxFrames; i += 1) {
    const [frame] = await readSome(iterator, 1, ms)
    seen.push(frame)
    if (predicate(frame)) return seen
  }
  throw new Error(`did not observe matching frame within ${maxFrames} frames: ${JSON.stringify(seen)}`)
}

test('peer transient offline -> online keeps session alive without api-session/removed, recovers follow & prompt', async (t) => {
  const relayA1 = createMultiRelay(SID_A)
  relayA1.invokeValues['session/list'] = {
    items: [{ sessionId: 's1', updatedAt: 100, running: false }],
    hasMore: false,
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA1)])
  const wsLocalGate = createGate(undefined)
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return endpoint === '$events' ? evLocalGate.iterable : wsLocalGate.iterable
  }
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const wsAc = new AbortController()
  const evAc = new AbortController()
  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, wsAc.signal, { signal: wsAc.signal }))[Symbol.asyncIterator]()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    wsAc.abort()
    evAc.abort()
    await wsIter.return?.()
    await evIter.return?.()
  })

  wsLocalGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('s1'))
  await settle()

  const legWs1 = relayA1.streams.find((leg) => leg.namespace === 'workspace')
  legWs1.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'w1', title: 'Repo', sessionIds: ['s1'] }],
      orderIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const wsUp = await readSome(wsIter, 4)
  assert.equal(wsUp[0].workspace.workspaceId, VA('w1'))
  assert.equal(wsUp[0].workspace.title, 'NodeA · Repo')

  // Mark session running via $zr/events status event and populate history cache by following s1.
  const legEv1 = relayA1.streams.find((leg) => leg.namespace === '$zr')
  legEv1.gate.push({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  const [statusTrue] = await readSome(evIter, 1)
  assert.deepEqual(statusTrue, { type: 'emit', event: 'api-session/status', args: [VA('s1'), true] })

  const followCtrl = new AbortController()
  const followIter = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') }, assistantStream: true } } },
    undefined, undefined, followCtrl.signal, { signal: followCtrl.signal },
  ))[Symbol.asyncIterator]()
  await settle()
  const liveFollow1 = relayA1.streams.find((leg) => leg.namespace === 'session' && leg.method === 'follow')
  liveFollow1.gate.push({
    type: 'snapshot',
    header: { id: 's1' },
    cursor: 1,
    records: [{ event: { seq: 0, type: 'turn/start' } }, { event: { seq: 1, type: 'user/message' } }],
    hasMore: false,
    projections: { asOfSeq: 1, values: {} },
    assistantStream: { revision: 0 },
  })
  const firstSnap = await followIter.next()
  assert.equal(firstSnap.value.header.id, VA('s1'))
  // Simulate DSH closing previous follow stream while peer goes offline.
  followCtrl.abort()
  await followIter.return?.()

  // Simulate peer transient offline (`virtual-offline`).
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  await settle()

  const [evOfflineStatus] = await readSome(evIter, 1)
  assert.deepEqual(evOfflineStatus, { type: 'emit', event: 'api-session/status', args: [VA('s1'), false] }, 'running flips to false without api-session/removed')
  const wsOfflineFrames = await readSome(wsIter, 4)
  assert.equal(wsOfflineFrames[0].type, 'upsert')
  assert.equal(wsOfflineFrames[0].workspace.workspaceId, VA('w1'))
  assert.equal(wsOfflineFrames[0].workspace.title, 'NodeA · Repo（离线）')
  assert.equal(wsOfflineFrames[1].type, 'order')
  assert.ok(wsOfflineFrames[1].workspaceIds.includes(VA('w1')), 'offline workspace stays in canonical order frame')

  // Opening session/follow while peer is transiently offline serves cached snapshot read-only.
  const offlineFollowIter = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') }, assistantStream: true } } },
    undefined, undefined, undefined, { signal: undefined },
  ))[Symbol.asyncIterator]()
  const cachedSnap = await offlineFollowIter.next()
  assert.equal(cachedSnap.done, false)
  assert.equal(cachedSnap.value.header.id, VA('s1'))
  const endPromise = offlineFollowIter.next()

  // Re-add peer online (`peer-joined`).
  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await settle()

  const wsOnlineFrames = await readSome(wsIter, 4)
  assert.equal(wsOnlineFrames[0].type, 'upsert')
  assert.equal(wsOnlineFrames[0].workspace.workspaceId, VA('w1'), 'workspaceEpochs must NOT bump on transient recovery')
  assert.equal(wsOnlineFrames[0].workspace.title, 'NodeA · Repo')

  // Held offline follow ends cleanly once recovered so DSH re-opens live stream, and prompt RPC works immediately.
  for (let i = 0; i < 10 && clock.pending > 0; i += 1) {
    clock.advance(1_000)
    await settle()
  }
  const endResult = await endPromise
  assert.equal(endResult.done, true)

  const promptRes = await gateway.rpcBridge(
    'session/prompt',
    { args: { request: { sessionId: VA('s1'), mode: 'queue', content: [{ type: 'text', text: 'hi' }] } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(promptRes.ok, true)
  assert.equal(relayA2.invokes.some((i) => i.namespace === 'session' && i.method === 'prompt' && i.args?.request?.sessionId === 's1'), true)

  // Verify no api-session/removed was ever emitted on $events across offline -> online recovery.
  evLocalGate.push({ type: 'sentinel' })
  const trailing = await readUntil(evIter, (f) => f.type === 'sentinel')
  assert.equal(trailing.some((f) => f.event === 'api-session/removed'), false, 'transient offline must never emit api-session/removed')
})

test('peer transient offline -> permanent removedServerId emits api-session/removed and bumps workspaceEpochs', async (t) => {
  const relayA1 = createMultiRelay(SID_A)
  relayA1.invokeValues['session/list'] = {
    items: [{ sessionId: 's-perm', updatedAt: 10, running: false }],
    hasMore: false,
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA1)])
  const wsLocalGate = createGate(undefined)
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return endpoint === '$events' ? evLocalGate.iterable : wsLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const wsAc = new AbortController()
  const evAc = new AbortController()
  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, wsAc.signal, { signal: wsAc.signal }))[Symbol.asyncIterator]()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    wsAc.abort()
    evAc.abort()
    await wsIter.return?.()
    await evIter.return?.()
  })

  wsLocalGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('s-perm'))
  await settle()

  const legWs1 = relayA1.streams.find((leg) => leg.namespace === 'workspace')
  legWs1.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'w-perm', title: 'Repo', sessionIds: ['s-perm'] }],
      orderIds: ['w-perm'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  await readSome(wsIter, 4)

  // Step 1: transient offline keeps session & workspace.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  await readSome(wsIter, 4)

  // Step 2: later permanent removal while still offline emits api-session/removed & removes workspace.
  handle.notePoolEvent({ removedServerId: SID_A })
  const [evRemoved] = await readSome(evIter, 1)
  assert.deepEqual(evRemoved, { type: 'emit', event: 'api-session/removed', args: [VA('s-perm')] })
  const wsRemove = await readSome(wsIter, 4)
  assert.deepEqual(wsRemove[0], { type: 'remove', workspaceId: VA('w-perm') })

  // Step 3: re-joining later uses incremented workspaceEpochs (#1~w-perm).
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['session/list'] = { items: [{ sessionId: 's-perm', updatedAt: 10, running: false }], hasMore: false }
  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await settle()
  const legWs2 = relayA2.streams.find((leg) => leg.namespace === 'workspace')
  legWs2.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'w-perm', title: 'Repo', sessionIds: ['s-perm'] }],
      orderIds: ['w-perm'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const wsRejoin = await readSome(wsIter, 4)
  assert.equal(wsRejoin[0].workspace.workspaceId, VA('#1~w-perm'))
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: nudges summarySync and emits api-session/added for workspace-less child', async (t) => {
  const relayA = createMultiRelay(SID_A)
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 'src-no-ws', updatedAt: 10, running: false }],
    hasMore: false,
  }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-no-ws', sourceArchived: true }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('src-no-ws'))
  await settle()

  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-no-ws', updatedAt: 10, running: false },
      { sessionId: 'child-no-ws', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  const listCallsBefore = relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
  const rewindRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-no-ws'), retractedUserMessageId: 'msg-1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(rewindRes.ok, true)
  assert.deepEqual(rewindRes.value, { newSessionId: VA('child-no-ws'), sourceArchived: true })

  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-no-ws'))
  const addedFrame = added.find((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-no-ws'))
  assert.deepEqual(addedFrame, {
    type: 'emit',
    event: 'api-session/added',
    args: [{ sessionId: VA('child-no-ws'), origin: 'rewind', updatedAt: 100, running: false }],
  })
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, listCallsBefore + 1)
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: summarySync retries rejected session/list with bounded backoff', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 'src-no-ws', updatedAt: 10, running: false }],
    hasMore: false,
  }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-timeout-ok', sourceArchived: true }
  const baseInvoke = relayA.invoke.bind(relayA)
  let failRewindList = false
  relayA.invoke = function (namespace, method, args, signal) {
    if (namespace === 'session' && method === 'list' && failRewindList) {
      failRewindList = false
      relayA.invokes.push({ namespace, method, args, signal })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseInvoke(namespace, method, args, signal)
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('src-no-ws'))
  await settle()

  failRewindList = true
  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-no-ws', updatedAt: 10, running: false },
      { sessionId: 'child-timeout-ok', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  const listCallsBefore = relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
  const rewindRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-no-ws'), retractedUserMessageId: 'msg-1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(rewindRes.ok, true)
  await settle()
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, listCallsBefore + 1)
  assert.ok(clock.pending >= 1)

  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-timeout-ok'))
  const addedFrame = added.find((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-timeout-ok'))
  assert.deepEqual(addedFrame, {
    type: 'emit',
    event: 'api-session/added',
    args: [{ sessionId: VA('child-timeout-ok'), origin: 'rewind', updatedAt: 100, running: false }],
  })
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, listCallsBefore + 2)
})

test('pool summary retries bare timeouts twice per ID and resets the budget on reconnect', async t => {
  const clock = fakeClock()
  const { relayA, relayB, start, handle } = listFixture(t, clock)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [] }
  const reader = await start(undefined, '')
  await settle()
  const before = listCalls(relayA).length
  relayA.invokeThrow = new RelayError('timeout', 'timed out')
  handle.nudgeSummarySync([VA('late'), VA('late')])
  await settle()
  assert.equal(listCalls(relayA).length, before + 1)
  for (const [delay, previous] of [[2000, 1], [10000, 2]]) {
    clock.advance(delay - 1)
    await settle()
    assert.equal(listCalls(relayA).length, before + previous)
    clock.advance(1)
    await settle()
    assert.equal(listCalls(relayA).length, before + previous + 1)
  }
  clock.advance(60000)
  handle.nudgeSummarySync([VA('late')])
  await settle()
  assert.equal(listCalls(relayA).length, before + 3)
  relayA.transition('offline')
  relayA.invokeThrow = undefined
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'late' }] }
  relayA.transition('online')
  await readUntil(reader, frame => frame.event === 'api-session/added' && frame.args[0].sessionId === VA('late'))
  await reader.return()
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: duplicate queued ids consume only one attempt per round', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 'src-dup', updatedAt: 10, running: false }],
    hasMore: false,
  }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-dup', sourceArchived: true }
  const baseInvoke = relayA.invoke.bind(relayA)
  let interceptActive = false
  let roundAfterReady = 0
  let resolveRound0
  relayA.invoke = function (namespace, method, args, signal) {
    if (namespace === 'session' && method === 'list' && interceptActive) {
      relayA.invokes.push({ namespace, method, args, signal })
      roundAfterReady += 1
      if (roundAfterReady === 1) {
        return new Promise((resolve) => {
          resolveRound0 = resolve
        })
      }
      if (roundAfterReady === 2) {
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
    }
    return baseInvoke(namespace, method, args, signal)
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('src-dup'))
  await settle()

  interceptActive = true
  handle.nudgeSummarySync([VA('other-id')])
  await settle()
  assert.equal(roundAfterReady, 1)

  await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-dup'), retractedUserMessageId: 'msg-1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  relayA.streams[0].gate.push({ type: 'emit', event: 'api-session/status', args: ['child-dup', true] })
  relayA.streams[0].gate.push({ type: 'emit', event: 'api-session/status', args: ['child-dup', false] })
  await readUntil(evIter, (f) => f.event === 'api-session/status' && f.args?.[0] === VA('child-dup') && f.args?.[1] === false)
  await settle()
  assert.equal(roundAfterReady, 1)

  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-dup', updatedAt: 10, running: false },
      { sessionId: 'other-id', updatedAt: 20, running: false },
      { sessionId: 'child-dup', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  resolveRound0({
    items: [
      { sessionId: 'src-dup', updatedAt: 10, running: false },
      { sessionId: 'other-id', updatedAt: 20, running: false },
    ],
    hasMore: false,
  })
  await settle()
  assert.equal(roundAfterReady, 2)
  assert.ok(clock.pending >= 1)

  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-dup'))
  assert.equal(roundAfterReady, 3)
  assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-dup')))
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: removing or offlining server A before 2s retry does not strand server B 3s retry', async (t) => {
  for (const mode of ['remove', 'offline']) {
    const clock = fakeClock()
    const relayA = createMultiRelay(SID_A)
    const relayB = createMultiRelay(SID_B)
    const childB = mode === 'remove' ? 'child-b' : 'child-b-offline'
    relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
    relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
    relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-a', sourceArchived: true }
    relayB.invokeValues['rewind/rewind'] = { newSessionId: childB, sourceArchived: true }

    let failNextA = false
    let failNextB = false
    const baseA = relayA.invoke.bind(relayA)
    relayA.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && failNextA) {
        failNextA = false
        relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
      return baseA(ns, m, a, s)
    }
    const baseB = relayB.invoke.bind(relayB)
    relayB.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && failNextB) {
        failNextB = false
        relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
      return baseB(ns, m, a, s)
    }

    const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
    const evLocalGate = createGate(undefined)
    const gateway = new FakeTypertGateway({
      rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
    })
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return evLocalGate.iterable
    }
    const { handle } = installPool(gateway, pool, { clock })
    t.after(() => handle.uninstall())

    const evAc = new AbortController()
    const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
    t.after(async () => {
      evAc.abort()
      await evIter.return?.()
    })

    evLocalGate.push({ type: 'ready' })
    await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
    await settle()

    const listBBase = relayB.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
    const bCallsSinceRewind = () => relayB.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length - listBBase

    // t = 0: A rewind times out -> retry armed at t = 2_000
    failNextA = true
    await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } }, undefined, gateway.operatorPeer())
    await settle()

    // t = 1_000: B rewind times out -> retry scheduled at t = 3_000
    clock.advance(1_000)
    failNextB = true
    relayB.invokeValues['session/list'] = {
      items: [
        { sessionId: 'src-b', updatedAt: 10, running: false },
        { sessionId: childB, origin: 'rewind', updatedAt: 100, running: false },
      ],
      hasMore: false,
    }
    await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VB('src-b'), retractedUserMessageId: 'm2' } } }, undefined, gateway.operatorPeer())
    await settle()
    assert.equal(bCallsSinceRewind(), 1)

    // t = 1_500: server A leaves or goes offline before its 2_000 deadline
    clock.advance(500)
    if (mode === 'remove') {
      pool.remove(`entry-${SID_A}`)
      handle.notePoolEvent({ removedServerId: SID_A })
    } else {
      relayA.transition('offline')
    }
    await settle()

    // t = 2_000 -> A deadline passes cleanly; t = 3_000 -> B retry still fires and announces childB
    clock.advance(500)
    await settle()
    assert.equal(bCallsSinceRewind(), 1, `${mode}: B should not fire early at 2_000`)

    clock.advance(1_000)
    const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB(childB))
    assert.equal(bCallsSinceRewind(), 2, `${mode}: B retry must not be stranded after A stops`)
    assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB(childB)))
  }
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: reconnect refresh on server A while server B session/list is in flight announces child without stranding', async (t) => {
  for (const emptyRetryAtFirst of [false, true]) {
    const clock = fakeClock()
    const relayA = createMultiRelay(SID_A)
    const relayB = createMultiRelay(SID_B)
    const childA = emptyRetryAtFirst ? 'child-a-reconn-empty' : 'child-a-reconn'
    const otherB = emptyRetryAtFirst ? 'other-b-2' : 'other-b'
    relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
    relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
    relayA.invokeValues['rewind/rewind'] = { newSessionId: childA, sourceArchived: true }

    let failNextA = false
    let parkNextB = false
    let resolveBList
    const baseA = relayA.invoke.bind(relayA)
    relayA.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && failNextA) {
        failNextA = false
        relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
      return baseA(ns, m, a, s)
    }
    const baseB = relayB.invoke.bind(relayB)
    relayB.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && parkNextB) {
        parkNextB = false
        relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return new Promise((resolve) => {
          resolveBList = resolve
        })
      }
      return baseB(ns, m, a, s)
    }

    const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
    const evLocalGate = createGate(undefined)
    const gateway = new FakeTypertGateway({
      rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
    })
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return evLocalGate.iterable
    }
    const { handle } = installPool(gateway, pool, { clock })
    t.after(() => handle.uninstall())

    const evAc = new AbortController()
    const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
    t.after(async () => {
      evAc.abort()
      await evIter.return?.()
    })

    evLocalGate.push({ type: 'ready' })
    await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
    await settle()

    // A's workspace-less rewind list fails once (retry scheduled at +2s)
    failNextA = true
    await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } }, undefined, gateway.operatorPeer())
    await settle()

    if (emptyRetryAtFirst) {
      // Offline before 2s, let timer fire empty so retryAt clears before reconnect
      clock.advance(500)
      relayA.transition('offline')
      await settle()
      clock.advance(1_500)
      await settle()
    } else {
      relayA.transition('offline')
      await settle()
    }

    // Keep a list pending on B while A reconnects.
    parkNextB = true
    handle.nudgeSummarySync([VB(otherB)])
    await settle()
    assert.equal(typeof resolveBList, 'function')

    relayA.invokeValues['session/list'] = {
      items: [
        { sessionId: 'src-a', updatedAt: 10, running: false },
        { sessionId: childA, origin: 'rewind', updatedAt: 100, running: false },
      ],
      hasMore: false,
    }
    relayA.transition('online')
    await settle()

    // Each Host owns its read. A can announce the child while B is parked,
    // without first fabricating a completion for an unknown session.
    const frames = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA(childA))
    assert.equal(frames.some((f) => f.event === 'api-session/status' && f.args?.[0] === VA(childA)), false)
    assert.equal(frames.at(-1).args[0].running, false)

    resolveBList({
      items: [
        { sessionId: 'src-b', updatedAt: 10, running: false },
        { sessionId: otherB, updatedAt: 20, running: false },
      ],
      hasMore: false,
    })
    const afterB = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB(otherB))
    assert.equal(afterB.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA(childA)), false)
  }
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: reconnect summary timeout after offline timer expiry still retries child announce', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-a-reconn-timeout', sourceArchived: true }

  let failNextA = false
  let parkNextB = false
  let resolveBList
  const baseA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && failNextA) {
      failNextA = false
      relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseA(ns, m, a, s)
  }
  const baseB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && parkNextB) {
      parkNextB = false
      relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return new Promise((resolve) => {
        resolveBList = resolve
      })
    }
    return baseB(ns, m, a, s)
  }

  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
  await settle()

  // Initial list fails at t=0, offline at t=500, offline timer fires empty at t=2000 clearing retryAt
  failNextA = true
  await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } }, undefined, gateway.operatorPeer())
  await settle()
  clock.advance(500)
  relayA.transition('offline')
  await settle()
  clock.advance(1_500)
  await settle()

  // B starts a parked list while A reconnects
  parkNextB = true
  handle.nudgeSummarySync([VB('other-b-timeout')])
  await settle()

  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-a', updatedAt: 10, running: false },
      { sessionId: 'child-a-reconn-timeout', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  // Fail A's reconnect read independently of B's unresolved request.
  const aCallsBeforeDrain = relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
  failNextA = true
  relayA.transition('online')
  await settle()
  assert.equal(failNextA, false)
  resolveBList({
    items: [
      { sessionId: 'src-b', updatedAt: 10, running: false },
      { sessionId: 'other-b-timeout', updatedAt: 20, running: false },
    ],
    hasMore: false,
  })
  await settle()
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, aCallsBeforeDrain + 1)
  assert.ok(clock.pending >= 1)

  // Advancing 2s triggers retry on A and emits api-session/added
  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-reconn-timeout'))
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, aCallsBeforeDrain + 2)
  assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-reconn-timeout')))
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: transient peer unmount before queued drain still retries reconnect summary timeout', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-a-transient-unmount', sourceArchived: true }

  let parkNextB = false
  let resolveBList
  const baseB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && parkNextB) {
      parkNextB = false
      relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return new Promise((resolve) => {
        resolveBList = resolve
      })
    }
    return baseB(ns, m, a, s)
  }

  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
  await settle()

  // Keep B's session/list open throughout A's workspace-less rewind.
  parkNextB = true
  handle.nudgeSummarySync([VB('other-b-unmount')])
  await settle()
  assert.equal(typeof resolveBList, 'function')

  const rewindRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(rewindRes.ok, true)
  await settle()

  // Transiently unmount A before its missing child can be retried.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  await settle()

  resolveBList({
    items: [
      { sessionId: 'src-b', updatedAt: 10, running: false },
      { sessionId: 'other-b-unmount', updatedAt: 20, running: false },
    ],
    hasMore: false,
  })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('other-b-unmount'))
  await settle()

  // Remount A and time out the shared status and summary read.
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-a', updatedAt: 10, running: false },
      { sessionId: 'child-a-transient-unmount', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  const baseA2 = relayA2.invoke.bind(relayA2)
  let a2ListCalls = 0
  relayA2.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list') {
      a2ListCalls += 1
      if (a2ListCalls === 1) {
        relayA2.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
    }
    return baseA2(ns, m, a, s)
  }

  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await settle()
  assert.equal(a2ListCalls, 1)
  assert.ok(clock.pending >= 1)
  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-transient-unmount'))
  assert.equal(a2ListCalls, 2)
  assert.equal(added.some(f => f.event === 'api-session/status' && f.args?.[0] === VA('child-a-transient-unmount')), false)
  assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-transient-unmount')))
})

test('summarySync in pool mode: multiple nudges before $events ready preserve all servers batches across initial timeout', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'pre-a-open', updatedAt: 10, running: false },
      { sessionId: 'pre-a-ready', updatedAt: 20, running: false },
    ],
    hasMore: false,
  }
  relayB.invokeValues['session/list'] = {
    items: [
      { sessionId: 'pre-b-open', updatedAt: 10, running: false },
      { sessionId: 'pre-b-ready', updatedAt: 20, running: false },
    ],
    hasMore: false,
  }
  let failNextSummaryA = true
  let failNextSummaryB = true
  const baseA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && failNextSummaryA) {
      failNextSummaryA = false
      relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseA(ns, m, a, s)
  }
  const baseB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && failNextSummaryB) {
      failNextSummaryB = false
      relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseB(ns, m, a, s)
  }

  const pool = bothPool(relayA, relayB)
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  // Nudge consecutive batches before $events opens
  handle.nudgeSummarySync([VA('pre-a-open')])
  handle.nudgeSummarySync([VB('pre-b-open')])

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })
  const firstFramePromise = evIter.next()
  await settle()

  // Nudge consecutive batches after $events opens (stream listener attached) but before local ready
  handle.nudgeSummarySync([VA('pre-a-ready')])
  handle.nudgeSummarySync([VB('pre-b-ready')])

  evLocalGate.push({ type: 'ready' })
  const firstFrame = await firstFramePromise
  assert.deepEqual(firstFrame.value, { type: 'ready' })
  await settle()
  assert.equal(failNextSummaryA, false)
  assert.equal(failNextSummaryB, false)

  assert.ok(clock.pending >= 1)
  clock.advance(2_000)

  const expected = new Set([VA('pre-a-open'), VA('pre-a-ready'), VB('pre-b-open'), VB('pre-b-ready')])
  const seen = new Set()
  const deadlineFrames = await readUntil(
    evIter,
    (f) => {
      if (f.event === 'api-session/added' && typeof f.args?.[0]?.sessionId === 'string') {
        seen.add(f.args[0].sessionId)
      }
      return [...expected].every((id) => seen.has(id))
    },
    20,
  )
  assert.ok(deadlineFrames.length > 0)
  for (const id of expected) {
    assert.ok(seen.has(id), `expected api-session/added for ${id}`)
  }
})
