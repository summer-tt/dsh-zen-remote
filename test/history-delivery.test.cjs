/* dsh-zen-remote · history cache delivery coverage
 *
 * Cross-cutting delivery assertions for the history cache implementation:
 * profile-injected page persistence with 0700/0600 and no token on disk,
 * pairingEpoch namespace isolation, coordinator generation fences, the
 * memory -> persistent -> remote read order (plus epoch switch and
 * revocation invalidation), and the recent-access Top 10 / running gate for
 * cold-safe background prewarm.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { installIntercept } = require('../lib/intercept.js')
const {
  createHistoryPageStore,
  historyPageFileName,
  HISTORY_PAGE_STORE_DIRECTORY,
} = require('../lib/history-page-store.js')
const {
  createHistoryRetrievalCoordinator,
  isHistoryRetrievalError,
} = require('../lib/history-retrieval.js')
const { createSessionHistoryCache } = require('../lib/session-history-cache.js')
const {
  createSessionPrewarmScheduler,
  DEFAULT_PREWARM_TOP_N,
} = require('../lib/session-prewarm.js')
const historyTypes = require('../lib/history-types.js')
const { FakeTypertGateway, SERVER_ID, LOCAL_ID, VIRTUAL_ID } = require('./helpers/intercept-harness.cjs')

const EPOCH_A = 'a'.repeat(32)
const EPOCH_B = 'b'.repeat(32)
const SESSION_ADDRESS = { kind: 'session', sessionId: LOCAL_ID }
const PAGE_PARAMS = { beforeSeq: 10, maxMessages: 20, minMessages: 5, minTurns: 1 }

function tempProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-delivery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function walkFiles(root) {
  const out = []
  const visit = (dir, rel = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) visit(path.join(dir, entry.name), child)
      else if (entry.isFile()) out.push(child)
    }
  }
  if (fs.existsSync(root)) visit(root)
  return out.sort()
}

function namespaceDirs(root) {
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).filter((name) => name.startsWith('v1-'))
}

function makeRecord({ namespace = { serverId: 'a1b2c3d4', pairingEpoch: EPOCH_A }, sessionId = 'session-private' } = {}) {
  const address = { kind: 'session', sessionId }
  return {
    formatVersion: 1,
    serverId: namespace.serverId,
    pairingEpoch: namespace.pairingEpoch,
    originalSessionId: sessionId,
    address,
    addressKey: `session:${sessionId}`,
    beforeSeq: 20,
    params: { beforeSeq: 20, maxMessages: 10 },
    range: { throughSeq: 25, startSeq: 1, endSeq: 18 },
    records: [{ type: 'event', event: { seq: 1, type: 'message', data: { text: 'private conversation' } } }],
    hasMore: true,
    writtenAt: 1000,
    headerFingerprint: 'fp-1',
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function captureRejection(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('expected promise to reject')
}

async function drainMicrotasks(rounds = 80) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

async function flushTurns(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, ms = 2000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function spyHistoryStore(real) {
  const counts = { getPage: 0, putPage: 0, deleteServer: 0, purgeAll: 0 }
  return {
    counts,
    rootDir: real.rootDir,
    profileDataDir: real.profileDataDir,
    getPage(...args) {
      counts.getPage += 1
      return real.getPage(...args)
    },
    putPage(...args) {
      counts.putPage += 1
      return real.putPage(...args)
    },
    deleteServer(...args) {
      counts.deleteServer += 1
      return real.deleteServer(...args)
    },
    purgeAll(...args) {
      counts.purgeAll += 1
      return real.purgeAll(...args)
    },
    getPageByLookupKey: (...args) => real.getPageByLookupKey(...args),
    listPages: (...args) => real.listPages(...args),
    queryPagesByRange: (...args) => real.queryPagesByRange(...args),
    deletePage: (...args) => real.deletePage(...args),
    deleteSession: (...args) => real.deleteSession(...args),
    purgeNamespace: (...args) => real.purgeNamespace(...args),
    maintain: (...args) => real.maintain(...args),
  }
}

function createHistoryRelay({ pairingEpoch = EPOCH_A, serverId = SERVER_ID } = {}) {
  const listeners = new Set()
  const relay = {
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId, serverName: '主服务器', dshVersion: '0.0.0', fingerprints: {} },
    authenticatedCredentialsIdentity: {},
    historyAdmissionIdentity: {},
    pairingEpoch,
    pageCalls: [],
    pageResponses: [],
    invoke(namespace, method, args, signal) {
      if (namespace === 'session' && method === 'page') {
        const call = { args, signal }
        relay.pageCalls.push(call)
        const next = relay.pageResponses.shift()
        if (typeof next === 'function') return next(args, signal, call)
        return Promise.resolve(next ?? { records: [], hasMore: false })
      }
      return Promise.resolve(namespace === 'session' && method === 'list' ? { items: [] } : {})
    },
    openStream() {
      throw new Error('history page test must not open a stream')
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    transition(state) {
      relay.state = state
      for (const listener of [...listeners]) listener(state)
    },
  }
  return relay
}

function createInterceptClock() {
  let now = 1_700_000_000_000
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    random: () => 0.5,
    setTimeout(fn, ms) {
      const id = nextId++
      const timer = { id, fn, at: now + ms }
      timers.set(id, timer)
      return { id, unref() {} }
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object' && 'id' in handle) timers.delete(handle.id)
    },
    advance(ms) {
      now += ms
      const due = [...timers.values()].filter((timer) => timer.at <= now).sort((a, b) => a.at - b.at)
      for (const timer of due) {
        timers.delete(timer.id)
        timer.fn()
      }
    },
  }
}

function installHistoryHandle({ relay, profileDataDir, cache, store }) {
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({
    raw: gateway,
    relay,
    getServerId: () => SERVER_ID,
    clock: createInterceptClock(),
    profileDataDir,
    historyCache: cache,
    historyPageStore: store,
    prewarm: false,
  })
  return { gateway, handle }
}

function pageResponse(label = 'remote-page') {
  return {
    header: { id: LOCAL_ID, version: 'v1' },
    records: [8, 9].map((seq) => ({
      type: 'event',
      event: { seq, type: 'message', time: seq * 1000, data: { text: `${label}-${seq}` } },
    })),
    hasMore: true,
  }
}

function requestPage(gateway) {
  return gateway.rpcBridge(
    'session/page',
    {
      args: {
        request: {
          address: { kind: 'session', sessionId: VIRTUAL_ID },
          beforeSeq: 10,
          throughSeq: 15,
          maxMessages: 20,
          turnWindow: { minMessages: 5, minTurns: 1 },
        },
      },
    },
    undefined,
    gateway.operatorPeer(),
  )
}

function prewarmSnapshot(sessionId, cursor = 10) {
  return {
    type: 'snapshot',
    header: { id: sessionId },
    cursor,
    records: [{
      type: 'event',
      event: { seq: cursor, type: 'message', time: cursor * 1000, data: { text: `rec-${cursor}` } },
    }],
    hasMore: false,
  }
}

test('page store: profile data dir injection, 0700/0600, strict fields, no token on disk and epoch isolation', (t) => {
  const profile = tempProfile(t)
  const namespace = { serverId: 'a1b2c3d4', pairingEpoch: EPOCH_A }
  const otherNamespace = { serverId: 'a1b2c3d4', pairingEpoch: EPOCH_B }
  const secret = 'super-secret-token-value'
  const address = { kind: 'session', sessionId: 'session-private' }

  assert.throws(
    () => createHistoryPageStore({}),
    (error) => error instanceof Error && error.code === 'invalid-profile-dir',
  )
  assert.throws(
    () => createHistoryPageStore({ profileDataDir: 'relative/profile' }),
    (error) => error instanceof Error && error.code === 'invalid-profile-dir',
  )

  const store = createHistoryPageStore({ profileDataDir: profile })
  const root = path.join(profile, HISTORY_PAGE_STORE_DIRECTORY)
  assert.equal(store.rootDir, root)
  assert.equal(store.profileDataDir, profile)

  const record = makeRecord({ namespace })
  const tainted = {
    ...record,
    token: secret,
    authorization: `Bearer ${secret}`,
    credentials: { token: secret },
  }
  assert.equal(store.putPage(tainted), true)
  const fetched = store.getPage(namespace, 'session-private', record.params)
  assert.deepEqual(fetched, record)
  assert.equal(Object.hasOwn(fetched, 'token'), false)
  assert.equal(Object.hasOwn(fetched, 'authorization'), false)
  assert.equal(Object.hasOwn(fetched, 'credentials'), false)

  const namespaceDir = path.join(root, historyTypes.historyNamespaceKey(namespace))
  const pagesDir = path.join(namespaceDir, 'pages')
  const indexFile = path.join(namespaceDir, 'index.json')
  const [pageFile] = fs.readdirSync(pagesDir)
  assert.match(pageFile, /^[0-9a-f]{64}\.json$/u)
  assert.equal(pageFile.includes('session-private'), false)
  assert.equal(pageFile.includes(secret), false)
  for (const rel of walkFiles(profile)) {
    const full = path.join(profile, rel)
    assert.equal(full.startsWith(root + path.sep), true)
    assert.equal(rel.includes('session-private'), false)
    const text = fs.readFileSync(full, 'utf8')
    assert.equal(text.includes(secret), false)
    assert.equal(text.includes('Bearer'), false)
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(root).mode & 0o777, 0o700)
    assert.equal(fs.statSync(namespaceDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(pagesDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(indexFile).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.join(pagesDir, pageFile)).mode & 0o777, 0o600)
  }

  assert.equal(store.getPage(otherNamespace, 'session-private', record.params), undefined)
  assert.deepEqual(store.listPages(otherNamespace), [])
  assert.equal(
    store.getPage(namespace, 'session-private', record.params, { currentNamespace: otherNamespace }),
    undefined,
  )
  const reopened = createHistoryPageStore({ profileDataDir: profile })
  assert.deepEqual(reopened.getPage(namespace, 'session-private', record.params), record)

  const second = makeRecord({ namespace, sessionId: 'session-second' })
  assert.equal(store.putPage(second), true)
  const secondKey = historyTypes.historyPageLookupKey(
    namespace,
    { originalSessionId: 'session-second', addressKey: 'session:session-second' },
    second.params,
  )
  const secondPath = path.join(pagesDir, historyPageFileName(secondKey))
  fs.writeFileSync(secondPath, '{ not-json')
  const report = store.maintain()
  assert.equal(report.corruptPagesQuarantined, 1)
  const quarantineDir = path.join(namespaceDir, 'quarantine')
  const quarantined = fs.readdirSync(quarantineDir)
  assert.equal(quarantined.length, 1)
  assert.match(quarantined[0], /corrupt/u)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(quarantineDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(path.join(quarantineDir, quarantined[0])).mode & 0o777, 0o600)
  }
  assert.equal(fs.readFileSync(path.join(quarantineDir, quarantined[0]), 'utf8').includes(secret), false)
})

test('identity namespace and retrieval generation fence isolate epochs and fence every operation kind', async (t) => {
  const profile = tempProfile(t)
  const nsA = { serverId: 'a1b2c3d4', pairingEpoch: EPOCH_A }
  const nsB = { serverId: 'a1b2c3d4', pairingEpoch: EPOCH_B }
  const address = { kind: 'session', sessionId: 'session-1' }
  const params = { beforeSeq: 5 }
  const recordA = {
    formatVersion: 1,
    serverId: nsA.serverId,
    pairingEpoch: nsA.pairingEpoch,
    originalSessionId: 'session-1',
    address,
    addressKey: 'session:session-1',
    beforeSeq: 5,
    params,
    range: { throughSeq: 5, startSeq: 1, endSeq: 4 },
    records: [1, 2, 3, 4].map((seq) => ({
      type: 'event',
      event: { seq, type: 'message', data: { text: `a-${seq}` } },
    })),
    hasMore: true,
    writtenAt: 1,
    headerFingerprint: 'fp-a',
  }

  assert.equal(historyTypes.matchHistoryNamespace(nsA, nsB), undefined)
  assert.equal(historyTypes.isCurrentHistoryNamespace(nsA, nsB), false)
  assert.notEqual(historyTypes.historyNamespaceKey(nsA), historyTypes.historyNamespaceKey(nsB))
  assert.notEqual(
    historyTypes.historyPageLookupKey(nsA, { originalSessionId: 'session-1', addressKey: 'session:session-1' }, params),
    historyTypes.historyPageLookupKey(nsB, { originalSessionId: 'session-1', addressKey: 'session:session-1' }, params),
  )

  const store = createHistoryPageStore({ profileDataDir: profile })
  assert.equal(store.putPage(recordA), true)
  assert.equal(store.getPage(nsB, 'session-1', params), undefined)
  assert.equal(store.getPage(nsA, 'session-1', params, { currentNamespace: nsB }), undefined)
  assert.deepEqual(store.listPages(nsB), [])
  const root = path.join(profile, HISTORY_PAGE_STORE_DIRECTORY)
  assert.equal(fs.existsSync(path.join(root, historyTypes.historyNamespaceKey(nsA))), true)
  assert.equal(fs.existsSync(path.join(root, historyTypes.historyNamespaceKey(nsB))), false)

  const cache = createSessionHistoryCache()
  assert.equal(cache.putPage(recordA), true)
  assert.equal(cache.getPage(nsB, address, params), undefined)
  assert.equal(cache.getPage(nsA, address, params, { currentNamespace: nsB }), undefined)
  assert.ok(cache.getPage(nsA, address, params, { currentNamespace: nsA }))

  const makeFetcher = () => {
    const calls = []
    const fetcher = (context, signal) => {
      const flight = deferred()
      calls.push({ context, signal, ...flight })
      return flight.promise
    }
    return { calls, fetcher }
  }
  const pageFetcher = makeFetcher()
  const snapshotFetcher = makeFetcher()
  const revalidationFetcher = makeFetcher()
  const discarded = []
  const coordinator = createHistoryRetrievalCoordinator({
    fetchPage: pageFetcher.fetcher,
    fetchColdSafeSnapshot: snapshotFetcher.fetcher,
    revalidate: revalidationFetcher.fetcher,
    onDiscard: (event) => discarded.push(event),
  })

  const pagePromise = coordinator.fetchPage({
    namespace: nsA,
    address: 'session-1',
    params: { beforeSeq: 5 },
    throughSeq: 5,
  })
  const snapshotPromise = coordinator.fetchColdSafeSnapshot({
    namespace: nsA,
    address: 'session-1',
    maxMessages: 500,
  })
  const revalidationPromise = coordinator.revalidate({
    namespace: nsA,
    address: 'session-1',
    target: 'snapshot',
    knownCursor: 2,
  })
  assert.equal(pageFetcher.calls.length, 1)
  assert.equal(snapshotFetcher.calls.length, 1)
  assert.equal(revalidationFetcher.calls.length, 1)
  assert.equal(coordinator.generation(nsA), 1)

  assert.equal(coordinator.fenceNamespace(nsA), 2)
  const errors = await Promise.all(
    [pagePromise, snapshotPromise, revalidationPromise].map((promise) => captureRejection(promise)),
  )
  for (const error of errors) assert.equal(isHistoryRetrievalError(error, 'fenced'), true)
  for (const call of [pageFetcher.calls[0], snapshotFetcher.calls[0], revalidationFetcher.calls[0]]) {
    assert.equal(call.signal.aborted, true)
  }
  const stale = await captureRejection(coordinator.fetchPage({
    namespace: nsA,
    address: 'session-1',
    params: { beforeSeq: 5 },
    generation: 1,
  }))
  assert.equal(isHistoryRetrievalError(stale, 'fenced'), true)
  assert.equal(pageFetcher.calls.length, 1, 'stale generation never starts or joins a fetch')

  pageFetcher.calls[0].resolve({ records: [] })
  snapshotFetcher.calls[0].resolve({ ok: true })
  revalidationFetcher.calls[0].resolve({})
  await flushTurns()
  assert.equal(discarded.length, 3)
  assert.equal(coordinator.stats().inFlightCount, 0)
  assert.equal(coordinator.stats().discardedLateResponses, 3)

  const otherPromise = coordinator.fetchPage({
    namespace: nsB,
    address: 'session-1',
    params: { beforeSeq: 5 },
    throughSeq: 5,
  })
  assert.equal(pageFetcher.calls.length, 2)
  assert.equal(coordinator.generation(nsB), 1)
  pageFetcher.calls[1].resolve({ records: ['b'] })
  assert.deepEqual(await otherPromise, { records: ['b'] })
  assert.equal(coordinator.fenceServer(nsA.serverId), 2)
  assert.equal(coordinator.generation(nsA), 3)
  assert.equal(coordinator.generation(nsB), 2)
})

test('switch: page reads run memory -> persistent -> remote, and epoch rotation plus revocation isolate and purge namespaces', async (t) => {
  const profile = tempProfile(t)
  const nsA = { serverId: SERVER_ID, pairingEpoch: EPOCH_A }
  const nsB = { serverId: SERVER_ID, pairingEpoch: EPOCH_B }
  const relay = createHistoryRelay({ pairingEpoch: EPOCH_A })
  relay.pageResponses.push(pageResponse('page-a'))
  const realStore = createHistoryPageStore({ profileDataDir: profile })
  const spy = spyHistoryStore(realStore)
  const cache = createSessionHistoryCache()
  const { gateway, handle } = installHistoryHandle({
    relay,
    profileDataDir: profile,
    cache,
    store: spy,
  })
  t.after(() => handle.uninstall())

  const first = await requestPage(gateway)
  assert.equal(first.ok, true)
  assert.equal(relay.pageCalls.length, 1, 'cold read reaches remote')
  assert.equal(spy.counts.getPage, 1, 'memory miss probes persistent store')
  assert.equal(spy.counts.putPage, 1, 'remote result fills persistent store')
  assert.equal(cache.stats().pageCount, 1, 'remote result fills memory cache')
  const storedA = realStore.getPage(nsA, SESSION_ADDRESS, PAGE_PARAMS)
  assert.ok(storedA)
  assert.deepEqual(storedA.range, { throughSeq: 15, startSeq: 8, endSeq: 9 })
  assert.equal(fs.existsSync(path.join(realStore.rootDir, historyTypes.historyNamespaceKey(nsA))), true)
  assert.equal(
    walkFiles(realStore.rootDir).some((rel) => fs.readFileSync(path.join(realStore.rootDir, rel), 'utf8').includes('pairing-token-sentinel')),
    false,
  )

  const second = await requestPage(gateway)
  assert.equal(second.ok, true)
  assert.equal(relay.pageCalls.length, 1, 'memory hit answers without remote RPC')
  assert.equal(spy.counts.getPage, 1, 'memory hit short-circuits persistent lookup')
  assert.deepEqual(second.value.records.map((record) => record.event.seq), [8, 9])

  const relay2 = createHistoryRelay({ pairingEpoch: EPOCH_A })
  relay2.pageResponses.push(pageResponse('page-b'))
  const realStore2 = createHistoryPageStore({ profileDataDir: profile })
  const spy2 = spyHistoryStore(realStore2)
  const cache2 = createSessionHistoryCache()
  const installed2 = installHistoryHandle({
    relay: relay2,
    profileDataDir: profile,
    cache: cache2,
    store: spy2,
  })
  t.after(() => installed2.handle.uninstall())

  const third = await requestPage(installed2.gateway)
  assert.equal(third.ok, true)
  assert.equal(relay2.pageCalls.length, 0, 'persistent hit answers without remote RPC')
  assert.equal(spy2.counts.getPage, 1)
  assert.equal(spy2.counts.putPage, 0)
  assert.equal(cache2.stats().pageCount, 0)
  assert.deepEqual(third.value.records.map((record) => record.event.seq), [8, 9])

  relay2.pairingEpoch = EPOCH_B
  const fourth = await requestPage(installed2.gateway)
  assert.equal(fourth.ok, true)
  assert.equal(relay2.pageCalls.length, 1, 'rotated epoch misses old namespace and fetches remote')
  assert.equal(spy2.counts.putPage, 1, 'new epoch page persists under its own namespace')
  assert.equal(cache2.stats().pageCount, 1)
  const storedB = realStore2.getPage(nsB, SESSION_ADDRESS, PAGE_PARAMS)
  assert.ok(storedB)
  assert.deepEqual(storedB.records.map((record) => record.event.seq), [8, 9])
  assert.equal(
    realStore2.getPage(nsA, SESSION_ADDRESS, PAGE_PARAMS, { currentNamespace: nsB }),
    undefined,
  )
  assert.equal(fs.existsSync(path.join(realStore2.rootDir, historyTypes.historyNamespaceKey(nsA))), true)
  assert.equal(fs.existsSync(path.join(realStore2.rootDir, historyTypes.historyNamespaceKey(nsB))), true)
  const reopened = createHistoryPageStore({ profileDataDir: profile })
  assert.ok(reopened.getPage(nsA, SESSION_ADDRESS, PAGE_PARAMS))
  assert.equal(
    reopened.getPage(nsA, SESSION_ADDRESS, PAGE_PARAMS, { currentNamespace: nsB }),
    undefined,
  )

  relay2.transition('revoked')
  assert.equal(spy2.counts.deleteServer, 1)
  assert.equal(cache2.stats().pageCount, 0)
  assert.equal(cache2.stats().totalBytes, 0)
  assert.deepEqual(namespaceDirs(realStore2.rootDir), [])
})

test('switch: revocation fences an in-flight retrieval, discards late pages and lets the next generation fetch', async (t) => {
  const profile = tempProfile(t)
  const relay = createHistoryRelay({ pairingEpoch: EPOCH_A })
  const flights = []
  relay.invoke = (namespace, method, args, signal) => {
    if (namespace === 'session' && method === 'page') {
      const flight = deferred()
      flights.push({ args, signal, ...flight })
      return flight.promise
    }
    return Promise.resolve(namespace === 'session' && method === 'list' ? { items: [] } : {})
  }
  const realStore = createHistoryPageStore({ profileDataDir: profile })
  const spy = spyHistoryStore(realStore)
  const cache = createSessionHistoryCache()
  const { gateway, handle } = installHistoryHandle({
    relay,
    profileDataDir: profile,
    cache,
    store: spy,
  })
  t.after(() => handle.uninstall())

  const pending = requestPage(gateway)
  await waitFor(() => flights.length === 1)
  assert.equal(flights[0].signal.aborted, false)
  assert.equal(spy.counts.putPage, 0)

  relay.transition('revoked')
  const fencedEnvelope = await pending
  assert.equal(fencedEnvelope.ok, false)
  assert.match(fencedEnvelope.error.message, /fenced/i)
  assert.equal(flights[0].signal.aborted, true)
  assert.equal(spy.counts.deleteServer, 1)
  assert.equal(spy.counts.putPage, 0)
  assert.equal(cache.stats().pageCount, 0)

  flights[0].resolve(pageResponse('late'))
  await flushTurns()
  assert.equal(spy.counts.putPage, 0, 'late settlement never writes the persistent store')
  assert.equal(cache.stats().pageCount, 0)
  assert.deepEqual(namespaceDirs(realStore.rootDir), [])

  relay.transition('online')
  const next = requestPage(gateway)
  await waitFor(() => flights.length === 2)
  assert.equal(flights[1].signal.aborted, false)
  flights[1].resolve(pageResponse('fresh'))
  const freshEnvelope = await next
  assert.equal(freshEnvelope.ok, true)
  assert.equal(spy.counts.putPage, 1)
  assert.equal(cache.stats().pageCount, 1)
  const stored = realStore.getPage({ serverId: SERVER_ID, pairingEpoch: EPOCH_A }, SESSION_ADDRESS, PAGE_PARAMS)
  assert.ok(stored)
  assert.deepEqual(stored.records.map((record) => record.event.seq), [8, 9])
})

test('prewarm: Top 10 follows recent remote access (not updatedAt), skips subagent/running/unknown, and uses cold-safe snapshots only', async () => {
  assert.equal(DEFAULT_PREWARM_TOP_N, 10)
  const clock = createInterceptClock()
  const cache = createSessionHistoryCache({ clock })
  const calls = []
  let inFlight = 0
  let maxInFlight = 0
  const client = {
    state: 'online',
    async fetchSessionSnapshot(request) {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      calls.push(request)
      await Promise.resolve()
      inFlight -= 1
      return { ok: true, mode: 'full', snapshot: prewarmSnapshot(request.address.sessionId) }
    },
    openStream() {
      throw new Error('prewarm must not open a foreground stream')
    },
    invoke() {
      throw new Error('prewarm must not invoke relay methods')
    },
  }
  const scheduler = createSessionPrewarmScheduler({
    cache,
    getOnlineTargets: () => [{ serverId: 'srv-1', client }],
    isForegroundBusy: () => false,
    clock,
  })

  const items = Array.from({ length: 12 }, (_, index) => ({
    sessionId: `s-${index + 1}`,
    updatedAt: new Date(1_700_000_000_000 + (12 - index) * 1000).toISOString(),
    running: false,
  }))
  items.push({ sessionId: 'sub-agent', origin: 'subagent', updatedAt: '2026-01-01T00:00:00Z', running: false })
  items.push({ sessionId: 'child-root', parentSession: 's-1', updatedAt: '2026-01-01T00:00:00Z', running: false })
  scheduler.noteSessionList('srv-1', { items })
  await drainMicrotasks()
  assert.deepEqual(scheduler.recentSessions('srv-1'), [])
  assert.equal(calls.length, 0, 'session/list metadata alone never manufactures recency')

  for (let index = 1; index <= 12; index += 1) scheduler.noteSessionAccess('srv-1', `s-${index}`)
  scheduler.noteSessionAccess('srv-1', 's-3')
  scheduler.noteSessionAccess('srv-1', 's-7')
  assert.deepEqual(scheduler.recentSessions('srv-1').slice(0, 3), ['s-7', 's-3', 's-12'])
  await drainMicrotasks()

  assert.equal(maxInFlight, 1, 'strict concurrency=1 per server')
  assert.deepEqual(
    calls.map((request) => request.address.sessionId),
    ['s-7', 's-3', 's-12', 's-11', 's-10', 's-9', 's-8', 's-6', 's-5', 's-4'],
  )
  assert.equal(cache.stats().prewarmedCount, 10)
  for (const id of ['s-1', 's-2', 'sub-agent', 'child-root']) {
    assert.equal(cache.getSnapshot('srv-1', id), undefined)
  }
  for (const request of calls) {
    assert.equal(request.address.kind, 'session')
    assert.equal('activate' in request, false)
    assert.equal(request.assistantStream, true)
    assert.equal(request.maxMessages, 500)
    assert.deepEqual(request.turnWindow, { minMessages: 50, minTurns: 2 })
  }
  scheduler.dispose()
})

test('prewarm: running:true and unknown running states are skipped for cold and refresh until running:false', async () => {
  const clock = createInterceptClock()
  const cache = createSessionHistoryCache({ clock })
  const calls = []
  const client = {
    state: 'online',
    async fetchSessionSnapshot(request) {
      calls.push(request)
      if (request.knownCursor === 10) {
        return {
          ok: true,
          mode: 'delta',
          baseCursor: 10,
          cursor: 12,
          records: [11, 12].map((seq) => ({
            type: 'event',
            event: { seq, type: 'message', time: seq * 1000, data: { text: `rec-${seq}` } },
          })),
          hasMore: false,
        }
      }
      return { ok: true, mode: 'full', snapshot: prewarmSnapshot(request.address.sessionId) }
    },
  }
  const scheduler = createSessionPrewarmScheduler({
    cache,
    getOnlineTargets: () => [{ serverId: 'srv-1', client }],
    isForegroundBusy: () => false,
    clock,
  })

  scheduler.noteSessionList('srv-1', {
    items: [
      { sessionId: 's-idle', updatedAt: 1000, running: false },
      { sessionId: 's-run', updatedAt: 2000, running: true },
      { sessionId: 's-unknown', updatedAt: 3000 },
    ],
  })
  for (const id of ['s-idle', 's-run', 's-unknown', 's-missing']) scheduler.noteSessionAccess('srv-1', id)
  await drainMicrotasks()
  assert.deepEqual(calls.map((request) => request.address.sessionId), ['s-idle'])

  scheduler.noteSessionStatus('srv-1', 's-run', false)
  scheduler.syncTargets()
  await drainMicrotasks()
  assert.deepEqual(calls.map((request) => request.address.sessionId), ['s-idle', 's-run'])

  scheduler.noteControlFrame('srv-1', { type: 'projection', sessionId: 's-unknown', seq: 20 })
  await drainMicrotasks()
  assert.deepEqual(
    calls.map((request) => request.address.sessionId),
    ['s-idle', 's-run'],
    'unknown running state stays ineligible even with a control watermark',
  )

  scheduler.noteSessionStatus('srv-1', 's-unknown', false)
  scheduler.syncTargets()
  await drainMicrotasks()
  assert.deepEqual(
    calls.map((request) => request.address.sessionId),
    ['s-idle', 's-run', 's-unknown'],
  )

  scheduler.noteSessionStatus('srv-1', 's-idle', true)
  const beforeDirty = calls.length
  scheduler.noteControlFrame('srv-1', { type: 'projection', sessionId: 's-idle', seq: 12 })
  await drainMicrotasks()
  assert.equal(calls.length, beforeDirty, 'control refresh waits while running:true')
  scheduler.noteSessionStatus('srv-1', 's-idle', false)
  await drainMicrotasks()
  assert.equal(calls.length, beforeDirty + 1)
  assert.equal(calls.at(-1).knownCursor, 10)
  assert.equal(cache.getSnapshot('srv-1', 's-idle').cursor, 12)
  scheduler.dispose()
})
