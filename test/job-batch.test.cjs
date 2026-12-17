'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync } = require('node:fs')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { createRelayHandler } = require('../lib/relay-server.js')
const { RelayError } = require('../lib/relay-client.js')
const { createRelayPool } = require('../lib/relay-pool.js')
const { createShareStore } = require('../lib/share-store.js')
const { decideStream, decideInvoke } = require('../lib/relay-access.js')
const { installIntercept } = require('../lib/intercept.js')
const { toVirtual } = require('../lib/virtual-id.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { PeerMux } = require('../lib/peer/mux.js')
const { SERVER_ID, FakeTypertGateway, createControllableRelay, createGate, install, waitUntil } = require('./helpers/intercept-harness.cjs')

const args = sessionIds => ({ request: { sessionIds } })
const view = owner => ({ id: `job-${owner}`, kind: 'process', label: 'worker', status: 'stopping', startedAt: 1,
  owner, outputLimitBytes: 4096, progress: '3/5', output: { total: 350, earliest: 12, spillPaths: ['worker.log'] } })
const rows = jobs => ({ type: 'rows', jobs })
const open = async (gateway, ids, signal) => (await gateway.wireStream.open('job/listMany', { args: args(ids) },
  undefined, gateway.operatorPeer(), signal))[Symbol.asyncIterator]()
const remoteError = code => ({ isDSHRemoteError: true, code })

test('listMany accepts only a nonempty array of local ids, checks every owner, and deduplicates before the limit', () => {
  const allow = id => id !== 'private'
  const decide = ids => decideStream('job', 'listMany', { ...args(ids), sessionId: 'a' }, allow)
  for (const ids of [undefined, 'a', [], [''], ['a', ' '], ['a', null], ['a', 1], [toVirtual(SERVER_ID, 'a')]]) {
    assert.deepEqual(decide(ids), { allow: false, reason: 'no-session' })
  }
  assert.deepEqual(decide(['a', 'private']), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('job', 'listMany', args(['a']), allow), { allow: false, reason: 'forbidden-method' })
  const ids = Array.from({ length: 4096 }, (_, i) => `id-${i}`)
  assert.deepEqual(decide([...ids, ids[0]]), { allow: true, sessionIds: ids })
  assert.deepEqual(decide([...ids, 'extra']), { allow: false, reason: 'no-session' })
})

// Two real encrypted peers. Use a distinct serving relay id, as in production.
async function pair(t, options = {}) {
  const dir = mkdtempSync(join(process.env.DSH_HOME, 'jobs-'))
  const store = createShareStore({ file: join(dir, 'shares.json'), idleHours: 48 })
  store.share('root')
  const parents = new Map([['child', 'root'], ['grandchild', 'child']])
  const streams = []
  const secret = randomUUID()
  const handler = createRelayHandler({
    secret, store, serverInfo: { serverId: SERVER_ID, serverName: () => 'B', dshVersion: 'test' },
    parentOf: id => parents.get(id), supportsJobListMany: () => true,
    gateway: {
      invoke: async () => ({ items: [] }),
      stream: async call => {
        const gate = createGate(call.signal)
        streams.push({ call, gate })
        return gate.iterable
      },
    }, ...options,
  })
  const a = generatePeerIdentity()
  const b = generatePeerIdentity()
  const common = { networkId: '0123456789abcdef', relaySecret: () => secret }
  const A = new PeerMux({ ...common, identity: a, relayHandler: () => undefined,
    sendGatewayBinary: bytes => setImmediate(() => B.handleGatewayFrame(bytes)) })
  const B = new PeerMux({ ...common, identity: b, relayHandler: () => handler,
    sendGatewayBinary: bytes => setImmediate(() => A.handleGatewayFrame(bytes)) })
  const pool = createRelayPool({ stateFile: join(dir, 'state.json'), computeOwnFingerprints: () => ({}) })
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({ raw: gateway, pool, prewarm: false })
  t.after(() => {
    handle.uninstall()
    pool.stop()
    handler.closeAll()
    A.close()
    B.close()
  })
  A.ensureSession(b.nodeId, b.publicKeyHex, 'B')
  B.ensureSession(a.nodeId, a.publicKeyHex, 'A')
  A.enableRelayPath(b.nodeId)
  const client = pool.mountVirtual({ entryId: b.nodeId, serverId: b.nodeId, serverName: 'B',
    fetchImpl: A.createFetchForPeer(b.nodeId) }).client
  const info = await client.connect()
  const virtual = id => toVirtual(b.nodeId, id)
  const batch = ids => open(gateway, ids.map(virtual))
  return { streams, handler, store, parents, client, info, virtual, batch, handle }
}

test('peer forwards 74/500/1000 children and 4096 ids in one stream each without truncating the request', async t => {
  const f = await pair(t)
  assert.equal(f.info.supportsJobListMany, true)
  for (const n of [74, 500, 1000, 4095]) {
    const children = Array.from({ length: n }, () => `session-${randomUUID()}`)
    for (const id of children) f.parents.set(id, 'root')
    const all = ['root', ...children]
    const count = f.streams.length
    const stream = f.client.openStream('job', 'listMany', { ...args([...all, 'root']), decoy: 'private' })[Symbol.asyncIterator]()
    const first = stream.next()
    await waitUntil(() => f.streams.length > count)
    const { gate, call } = f.streams[count]
    assert.equal(call.method, 'listMany')
    assert.deepEqual(call.args, args(all))
    assert.equal(f.handler.viewerCount('root'), 1)
    const job = view(children.at(-1))
    gate.push({ ...rows([{ ...job, output: { ...job.output, chunks: ['secret'] }, body: 'secret' }, view('private'), view(undefined)]), chunks: ['secret'] })
    assert.deepEqual((await first).value, rows([job]))
    gate.finish()
    assert.equal((await stream.next()).done, true)
    assert.equal(f.handler.viewerCount('root'), 0)
    assert.equal(f.streams.length, count + 1)
  }
})

test('peer checks ancestry, stops on ancestor unshare and requires fresh ownership for detail and kill', async t => {
  const f = await pair(t)
  f.parents.set('cycle', 'cycle')
  f.store.share('other')
  for (const invalid of ['private', 'cycle']) {
    const rejected = f.client.openStream('job', 'listMany', args(['root', invalid]))[Symbol.asyncIterator]()
    await assert.rejects(rejected.next(), { code: 'not-shared' })
  }
  assert.equal(f.streams.length, 0)
  const jobs = f.client.openStream('job', 'listMany', args(['grandchild']))[Symbol.asyncIterator]()
  const pending = jobs.next()
  await waitUntil(() => f.streams.length === 1)
  f.streams[0].gate.push(rows([view('grandchild'), view('other')]))
  assert.deepEqual((await pending).value, rows([view('grandchild')]))
  const request = { sessionId: 'grandchild', jobId: 'job-grandchild' }
  for (const method of ['follow', 'kill']) {
    const n = f.streams.length
    const action = method === 'kill' ? f.client.invoke('job', method, { request })
      : f.client.openStream('job', method, { request })[Symbol.asyncIterator]().next()
    await waitUntil(() => f.streams.length > n)
    assert.equal(f.streams[n].call.method, 'list')
    f.streams[n].gate.push(rows(method === 'follow' ? [] : [{ id: request.jobId }]))
    await assert.rejects(action, { code: 'forbidden' })
  }
  f.store.unshare('root', 'manual')
  await assert.rejects(jobs.next(), { code: 'unshared' })
  assert.ok(f.streams[0].gate.aborted)
  assert.equal(f.handler.viewerCount('grandchild'), 0)
  f.store.share('root')
  const fresh = f.client.invoke('job', 'kill', { request })
  await waitUntil(() => f.streams.length === 4)
  f.streams.at(-1).gate.push(rows([view('grandchild')]))
  assert.deepEqual(await fresh, { items: [] })
})

test('peer rechecks the current parent chain even while compressing a large frame', async t => {
  const f = await pair(t, { compressFrame: async input => { f.parents.delete('child'); return input } })
  const stream = f.client.openStream('job', 'listMany', args(['grandchild']))[Symbol.asyncIterator]()
  const first = stream.next()
  await waitUntil(() => f.streams.length === 1)
  f.streams[0].gate.push(rows([{ ...view('grandchild'), label: 'x'.repeat(2048) }]))
  await assert.rejects(first, { code: 'unshared' })
  assert.ok(f.streams[0].gate.aborted)
})

test('peer opens one stream per 1001-session viewer and releases each independently on cancellation', async t => {
  const f = await pair(t, { maxStreamsPerDevice: () => 48 })
  const children = Array.from({ length: 1000 }, () => `session-${randomUUID()}`)
  for (const child of children) f.parents.set(child, 'root')
  const ids = ['root', ...children]
  const viewers = []
  for (const windows of [1, 3, 5, 10]) {
    while (viewers.length < windows) {
      const stop = new AbortController()
      const iter = f.client.openStream('job', 'listMany', args(ids), stop.signal)[Symbol.asyncIterator]()
      viewers.push({ stop, first: iter.next() })
    }
    await waitUntil(() => f.handler.viewerCount('root') === windows)
    assert.equal(f.handler.viewerCount(children.at(-1)), windows)
    assert.equal(f.streams.length, windows)
  }
  for (const { stop, first } of viewers) {
    stop.abort()
    stop.abort()
    assert.equal((await first).done, true)
  }
  await waitUntil(() => f.handler.viewerCount('root') === 0)
  assert.equal(f.handler.viewerCount(children.at(-1)), 0)
  assert.ok(f.streams.every(({ gate }) => gate.aborted))
})

test('interceptor maps each peer id and owner, clears stale rows on revocation, and preserves 429 without fanout', async t => {
  const f = await pair(t, { maxStreamsPerDevice: () => 1 })
  const stream = await f.batch(['root', 'grandchild', 'root'])
  const first = stream.next()
  await waitUntil(() => f.streams.length === 1)
  assert.deepEqual(f.streams[0].call.args, args(['root', 'grandchild']))
  f.streams[0].gate.push(rows([view('grandchild')]))
  assert.deepEqual((await first).value, rows([{ ...view('grandchild'), owner: f.virtual('grandchild') }]))
  const extra = await f.batch(['root'])
  await assert.rejects(extra.next(), remoteError('too-many-streams'))
  const failures = f.handle.diagnostics().recentFailures.filter(item => item.endpoint === 'job/listMany')
  assert.equal(failures.length, 1)
  assert.equal(failures[0].code, 'too-many-streams')
  assert.equal(failures[0].activeStreams, 1)
  assert.equal(failures[0].limit, 1)
  assert.deepEqual(failures[0].streamsByEndpoint, { 'job/listMany': 1 })
  assert.equal(f.virtual('root'), toVirtual(failures[0].serverId, 'root'))
  assert.equal(f.client.state, 'online')
  assert.equal(f.streams.length, 1)
  f.store.unshare('root', 'manual')
  assert.deepEqual((await stream.next()).value, rows([]))
  await assert.rejects(stream.next(), remoteError('unshared'))
})

test('interceptor reports only confirmed legacy hosts as unsupported, without opening remote streams', async t => {
  const f = await pair(t, { supportsJobListMany: () => false })
  assert.equal(f.info.supportsJobListMany, undefined)
  const old = await f.batch(['root'])
  await assert.rejects(old.next(), remoteError('gateway/method-not-found'))
  await assert.rejects(f.client.openStream('job', 'listMany', args(['root']))[Symbol.asyncIterator]().next(),
    { code: 'gateway/method-not-found' })
  assert.equal(f.streams.length, 0)
})

test('interceptor keeps HTTP 429 and refusal errors out of the old-host fallback', async t => {
  const gateway = new FakeTypertGateway()
  const relay = createControllableRelay()
  relay.handshakeInfo.supportsJobListMany = true
  const { handle } = install(gateway, relay)
  t.after(() => handle.uninstall())
  for (const [status, expected] of [[429, 'too-many-streams'], [403, 'bad-response']]) {
    const stream = await open(gateway, [toVirtual(SERVER_ID, 'root')])
    const first = stream.next()
    relay.streams.at(-1).gate.throwNow(new RelayError('gateway/method-not-found', undefined, status))
    await assert.rejects(first, remoteError(expected))
  }
  assert.deepEqual(relay.streams.map(s => s.method), ['listMany', 'listMany'])
  const limited = handle.diagnostics().recentFailures.filter(e => e.code === 'too-many-streams')
  assert.equal(limited.length, 1)
  assert.equal(limited[0].serverId, SERVER_ID)
  const unknown = await open(gateway, [toVirtual(SERVER_ID, 'root')])
  const result = unknown.next()
  relay.streams.at(-1).gate.throwNow(new RelayError('private-marker', undefined, 403))
  await assert.rejects(result)
  assert.equal(handle.diagnostics().recentFailures.at(-1).code, 'relay-error')
  assert.equal(JSON.stringify(handle.diagnostics()).includes('private-marker'), false)
})

test('interceptor rejects mixed routes, passes local batches through, and drops old generations', async t => {
  const gateway = new FakeTypertGateway({ stream: { 'job/listMany': [rows([])] } })
  const relay = createControllableRelay()
  relay.handshakeInfo.supportsJobListMany = true
  const { handle } = install(gateway, relay)
  t.after(() => handle.uninstall())
  const root = toVirtual(SERVER_ID, 'root')
  for (const id of ['local', toVirtual('0123abcd', 'foreign'), toVirtual(SERVER_ID, root), 'zr~invalid']) {
    await assert.rejects(open(gateway, [root, id]), remoteError('remote-mismatch'))
  }
  assert.equal(gateway.streamCalls.length, 0)
  assert.equal(relay.streams.length, 0)
  const local = await open(gateway, ['root'])
  assert.deepEqual((await local.next()).value, rows([]))
  assert.equal(gateway.streamCalls.length, 1)
  const remote = await open(gateway, [root])
  const first = remote.next()
  relay.streams[0].gate.push(rows([view('foreign'), view(undefined), view('root')]))
  assert.deepEqual((await first).value, rows([{ ...view('root'), owner: root }]))
  const next = remote.next()
  relay.authenticatedCredentialsIdentity = {}
  relay.transition('online')
  await assert.rejects(next, remoteError('remote-offline'))
  assert.equal(relay.streams[0].aborted, true)
  relay.transition('offline')
  delete relay.handshakeInfo.supportsJobListMany
  await assert.rejects((await open(gateway, [root])).next(), remoteError('remote-offline'))
  assert.equal(relay.streams.length, 1)
})
