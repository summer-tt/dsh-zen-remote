/* dsh-zen-remote · retrieval coordinator (src/history-retrieval.ts)
 *
 * In-flight dedup for page fetch, cold-safe snapshot and revalidation, with
 * subscriber reference counting, per-subscriber abort isolation, last
 * subscriber cancellation, operation ownership, namespace/generation fences
 * and late-response discarding. Drives the TypeScript source through Node's
 * type stripping with a resolution hook for `.js` import specifiers.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src')

if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.startsWith('./') &&
        specifier.endsWith('.js') &&
        context.parentURL !== undefined &&
        context.parentURL.includes('/src/')
      ) {
        try {
          return nextResolve(specifier, context)
        } catch (error) {
          if (error?.code === 'ERR_MODULE_NOT_FOUND') {
            return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
          }
          throw error
        }
      }
      return nextResolve(specifier, context)
    },
  })
}

let retrievalModule
let typesModule

async function load() {
  if (retrievalModule === undefined) {
    retrievalModule = await import(pathToFileURL(path.join(SRC, 'history-retrieval.ts')).href)
    typesModule = await import(pathToFileURL(path.join(SRC, 'history-types.ts')).href)
  }
  return { retrieval: retrievalModule, types: typesModule }
}

function fakeClock(start = 1_700_000_000_000) {
  let now = start
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      const entry = { id, fn, runAt: now + ms }
      timers.set(id, entry)
      return { id, unref() {} }
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object' && 'id' in handle) timers.delete(handle.id)
    },
    advance(ms) {
      now += ms
      while (true) {
        let due
        for (const entry of timers.values()) {
          if (entry.runAt <= now && (due === undefined || entry.runAt < due.runAt)) due = entry
        }
        if (due === undefined) break
        timers.delete(due.id)
        due.fn()
      }
    },
    pendingCount: () => timers.size,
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

function createFetcher() {
  const calls = []
  const fetcher = (context, signal) => {
    const flight = deferred()
    calls.push({
      context,
      signal,
      resolve: flight.resolve,
      reject: flight.reject,
      promise: flight.promise,
    })
    return flight.promise
  }
  return { fetcher, calls }
}

async function captureRejection(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('expected promise to reject')
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

async function settlesWithinMicrotasks(promise, rounds = 4) {
  let settled = false
  promise.then(
    () => { settled = true },
    () => { settled = true },
  )
  await flushMicrotasks(rounds)
  return settled
}

const EPOCH_A = 'a'.repeat(32)
const EPOCH_B = 'b'.repeat(32)
const SESSION_ADDRESS = { kind: 'session', sessionId: 'session-1' }

function makeNamespace(serverId = 'abcd1234', pairingEpoch = EPOCH_A) {
  return { serverId, pairingEpoch }
}

function pageRequest(overrides = {}) {
  return {
    namespace: makeNamespace(),
    address: SESSION_ADDRESS,
    params: { beforeSeq: 20, maxMessages: 10 },
    throughSeq: 25,
    ...overrides,
  }
}

function snapshotRequest(overrides = {}) {
  return {
    namespace: makeNamespace(),
    address: SESSION_ADDRESS,
    maxMessages: 500,
    turnWindow: { minMessages: 50, minTurns: 2 },
    assistantStream: true,
    ...overrides,
  }
}

function revalidationRequest(overrides = {}) {
  return {
    namespace: makeNamespace(),
    address: SESSION_ADDRESS,
    target: 'snapshot',
    knownCursor: 12,
    ...overrides,
  }
}

test('dedup key builders keep page fetch, cold-safe snapshot and revalidation disjoint', async () => {
  const { retrieval: r } = await load()
  const ns = makeNamespace()
  const addr = 'session-1'
  const pageKey = r.historyPageFetchDedupKey(ns, addr, { beforeSeq: 20, maxMessages: 10 }, { throughSeq: 25 })
  assert.equal(typeof pageKey, 'string')
  assert.equal(
    r.historyPageFetchDedupKey(ns, SESSION_ADDRESS, { beforeSeq: 20, maxMessages: 10 }, { throughSeq: 25 }),
    pageKey,
    'string and selector address forms share one key',
  )
  assert.equal(
    r.historyPageFetchDedupKey(ns, addr, { beforeSeq: 20, maxMessages: 10, minMessages: 5 }),
    r.historyPageFetchDedupKey(ns, addr, { beforeSeq: 20, maxMessages: 10, turnWindow: { minMessages: 5 } }),
    'flat and nested turn-window params canonicalize to the same key',
  )
  assert.notEqual(
    r.historyPageFetchDedupKey(ns, addr, { beforeSeq: 20, maxMessages: 10 }, { throughSeq: 26 }),
    pageKey,
  )
  assert.notEqual(
    r.historyPageFetchDedupKey(ns, addr, { beforeSeq: 20, maxMessages: 10 }, { throughSeq: 25, variant: 'v2' }),
    pageKey,
  )

  const snapshotKey = r.historyColdSafeSnapshotDedupKey(ns, addr, {
    maxMessages: 500,
    turnWindow: { minMessages: 50, minTurns: 2 },
    assistantStream: true,
  })
  assert.equal(typeof snapshotKey, 'string')
  assert.equal(
    r.historyColdSafeSnapshotDedupKey(ns, addr, {
      maxMessages: 500,
      minMessages: 50,
      minTurns: 2,
      assistantStream: true,
    }),
    snapshotKey,
  )
  assert.notEqual(
    r.historyColdSafeSnapshotDedupKey(ns, addr, {
      maxMessages: 500,
      minMessages: 50,
      minTurns: 2,
      assistantStream: false,
    }),
    snapshotKey,
  )
  assert.notEqual(
    r.historyColdSafeSnapshotDedupKey(ns, addr, {
      maxMessages: 500,
      minMessages: 50,
      minTurns: 2,
      assistantStream: true,
      knownCursor: 3,
    }),
    snapshotKey,
  )

  const revalidationKey = r.historyRevalidationDedupKey(ns, addr, { target: 'snapshot', knownCursor: 12 })
  assert.equal(typeof revalidationKey, 'string')
  assert.equal(
    r.historyRevalidationDedupKey(ns, addr, { knownCursor: 12 }),
    revalidationKey,
    'revalidation defaults to the snapshot target',
  )
  assert.notEqual(
    r.historyRevalidationDedupKey(ns, addr, { target: 'page', knownCursor: 12 }),
    revalidationKey,
  )

  assert.notEqual(r.historyPageFetchDedupKey(ns, addr, {}), r.historyColdSafeSnapshotDedupKey(ns, addr, {}))
  assert.notEqual(r.historyPageFetchDedupKey(ns, addr, {}), r.historyRevalidationDedupKey(ns, addr, {}))
  assert.notEqual(r.historyColdSafeSnapshotDedupKey(ns, addr, {}), r.historyRevalidationDedupKey(ns, addr, {}))
  assert.match(pageKey, /^\["page-fetch"/)
  assert.match(snapshotKey, /^\["cold-safe-snapshot"/)
  assert.match(revalidationKey, /^\["revalidation"/)

  assert.equal(r.historyPageFetchDedupKey({ serverId: 'bad', pairingEpoch: EPOCH_A }, addr), undefined)
  assert.equal(r.historyPageFetchDedupKey(ns, ''), undefined)
  assert.equal(r.historyColdSafeSnapshotDedupKey(ns, addr, { minMessages: 10, maxMessages: 5 }), undefined)
  assert.equal(r.historyRevalidationDedupKey(ns, addr, { target: 'other' }), undefined)
})

test('page fetch deduplicates concurrent subscribers and one abort does not cancel the shared fetch', async () => {
  const { retrieval: r } = await load()
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchPage: fetcher })
  const abortA = new AbortController()
  const pA = coordinator.fetchPage(pageRequest(), { signal: abortA.signal })
  const pB = coordinator.fetchPage(pageRequest())

  assert.equal(calls.length, 1)
  assert.equal(coordinator.stats().inFlightCount, 1)
  assert.equal(coordinator.stats().subscriberCount, 2)
  assert.equal(calls[0].context.kind, 'page-fetch')
  assert.equal(calls[0].context.params.beforeSeq, 20)
  assert.equal(calls[0].context.throughSeq, 25)
  assert.equal(calls[0].context.address.sessionId, 'session-1')
  const key = calls[0].context.key
  assert.equal(coordinator.hasInFlight(key), true)

  abortA.abort()
  const errorA = await captureRejection(pA)
  assert.equal(r.isHistoryRetrievalError(errorA, 'aborted'), true)
  assert.equal(calls[0].signal.aborted, false, 'remaining subscriber keeps the shared fetch alive')
  assert.equal(coordinator.stats().subscriberCount, 1)

  const value = { formatVersion: 1, records: [] }
  calls[0].resolve(value)
  assert.equal(await pB, value)
  assert.equal(coordinator.stats().inFlightCount, 0)
  assert.equal(coordinator.hasInFlight(key), false)

  const pC = coordinator.fetchPage(pageRequest())
  assert.equal(calls.length, 2, 'a settled operation is not reused')
  calls[1].resolve('second')
  assert.equal(await pC, 'second')
})

test('last subscriber abort cancels the fetch and late resolution/rejection are discarded', async () => {
  const { retrieval: r } = await load()
  const discarded = []
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: fetcher,
    onDiscard: (event) => discarded.push(event),
  })
  const abort1 = new AbortController()
  const abort2 = new AbortController()
  const p1 = coordinator.fetchPage(pageRequest(), { signal: abort1.signal })
  const p2 = coordinator.fetchPage(pageRequest(), { signal: abort2.signal })
  assert.equal(calls.length, 1)

  abort1.abort()
  const error1 = await captureRejection(p1)
  assert.equal(r.isHistoryRetrievalError(error1, 'aborted'), true)
  assert.equal(calls[0].signal.aborted, false)
  abort2.abort()
  const error2 = await captureRejection(p2)
  assert.equal(r.isHistoryRetrievalError(error2, 'aborted'), true)
  assert.equal(calls[0].signal.aborted, true, 'last subscriber abort aborts the upstream fetch')
  assert.equal(coordinator.stats().inFlightCount, 0)

  calls[0].resolve('late-page')
  await flushMicrotasks()
  assert.equal(discarded.length, 1)
  assert.equal(discarded[0].kind, 'page-fetch')
  assert.equal(discarded[0].outcome, 'resolved')
  assert.equal(discarded[0].reason, 'aborted')
  assert.equal(discarded[0].operationId, 1)
  assert.equal(coordinator.stats().discardedLateResponses, 1)

  const lateFetcher = createFetcher()
  const lateCoordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: lateFetcher.fetcher,
    onDiscard: (event) => discarded.push(event),
  })
  const abort3 = new AbortController()
  const p3 = lateCoordinator.fetchPage(pageRequest(), { signal: abort3.signal })
  abort3.abort()
  await captureRejection(p3)
  lateFetcher.calls[0].reject(new Error('late failure'))
  await flushMicrotasks()
  assert.equal(discarded.length, 2)
  assert.equal(discarded[1].outcome, 'rejected')
  assert.equal(lateCoordinator.stats().discardedLateResponses, 1)
})

test('late response from an abandoned operation cannot disturb its replacement (operation ownership)', async () => {
  const { retrieval: r } = await load()
  const discarded = []
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: fetcher,
    onDiscard: (event) => discarded.push(event),
  })
  const abortOld = new AbortController()
  const oldPromise = coordinator.fetchPage(pageRequest(), { signal: abortOld.signal })
  assert.equal(calls.length, 1)
  abortOld.abort()
  await captureRejection(oldPromise)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(coordinator.stats().inFlightCount, 0)

  const newPromise = coordinator.fetchPage(pageRequest())
  assert.equal(calls.length, 2)
  const key = calls[1].context.key
  assert.equal(coordinator.hasInFlight(key), true)
  assert.equal(coordinator.stats().inFlight[0].operationId, 2)

  calls[0].resolve('stale')
  await flushMicrotasks()
  assert.equal(coordinator.hasInFlight(key), true, 'old late resolution must not clear the new operation')
  assert.equal(coordinator.stats().inFlight[0].operationId, 2)
  assert.equal(await settlesWithinMicrotasks(newPromise), false, 'new subscriber stays pending')
  assert.equal(discarded.length, 1)
  assert.equal(discarded[0].operationId, 1)
  assert.equal(discarded[0].reason, 'aborted')

  calls[1].resolve('fresh')
  assert.equal(await newPromise, 'fresh')
  assert.equal(coordinator.stats().inFlightCount, 0)
})

test('fenceNamespace aborts subscribers, discards late responses, and fences stale generations', async () => {
  const { retrieval: r } = await load()
  const ns = makeNamespace()
  const discarded = []
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: fetcher,
    onDiscard: (event) => discarded.push(event),
  })
  assert.equal(coordinator.generation(ns), 1)
  const oldPromise = coordinator.fetchPage(pageRequest({ namespace: ns }))
  assert.equal(coordinator.stats().inFlight[0].generation, 1)

  assert.equal(coordinator.fenceNamespace(ns), 2)
  const oldError = await captureRejection(oldPromise)
  assert.equal(r.isHistoryRetrievalError(oldError, 'fenced'), true)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(coordinator.stats().inFlightCount, 0)

  const stalePromise = coordinator.fetchPage(pageRequest({ namespace: ns, generation: 1 }))
  const staleError = await captureRejection(stalePromise)
  assert.equal(r.isHistoryRetrievalError(staleError, 'fenced'), true)
  assert.equal(calls.length, 1, 'stale generation neither starts nor joins a fetch')

  const fresh = coordinator.fetchPage(pageRequest({ namespace: ns }))
  const joined = coordinator.fetchPage(pageRequest({ namespace: ns, generation: 2 }))
  assert.equal(calls.length, 2)
  assert.equal(coordinator.stats().subscriberCount, 2)

  calls[0].resolve('old-generation')
  await flushMicrotasks()
  assert.equal(coordinator.stats().inFlightCount, 1)
  assert.equal(await settlesWithinMicrotasks(fresh), false)
  assert.equal(discarded.length, 1)
  assert.equal(discarded[0].reason, 'fenced')
  assert.equal(discarded[0].generation, 1)
  assert.equal(discarded[0].outcome, 'resolved')

  calls[1].resolve('new-generation')
  assert.equal(await fresh, 'new-generation')
  assert.equal(await joined, 'new-generation')
  assert.equal(coordinator.generation(ns), 2)
  assert.equal(coordinator.stats().discardedLateResponses, 1)
})

test('fenceServer fences every epoch of one server without touching other servers', async () => {
  const { retrieval: r } = await load()
  const nsA1 = makeNamespace('aaaaaaaa', EPOCH_A)
  const nsA2 = makeNamespace('aaaaaaaa', EPOCH_B)
  const nsB = makeNamespace('bbbbbbbb', EPOCH_A)
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchPage: fetcher })
  const pA1 = coordinator.fetchPage(pageRequest({ namespace: nsA1, address: 'session-a1' }))
  const pA2 = coordinator.fetchPage(pageRequest({ namespace: nsA2, address: 'session-a2' }))
  const pB = coordinator.fetchPage(pageRequest({ namespace: nsB, address: 'session-b' }))
  assert.equal(calls.length, 3)

  assert.equal(coordinator.fenceServer('aaaaaaaa'), 2)
  const [errorA1, errorA2] = await Promise.all([captureRejection(pA1), captureRejection(pA2)])
  assert.equal(r.isHistoryRetrievalError(errorA1, 'fenced'), true)
  assert.equal(r.isHistoryRetrievalError(errorA2, 'fenced'), true)
  assert.equal(coordinator.generation(nsA1), 2)
  assert.equal(coordinator.generation(nsA2), 2)
  assert.equal(coordinator.generation(nsB), 1)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(calls[2].signal.aborted, false)
  assert.equal(coordinator.fenceServer('cccccccc'), 0)

  calls[2].resolve('b-value')
  assert.equal(await pB, 'b-value')
})

test('fenceAll increments every namespace generation and rejects all active subscribers', async () => {
  const { retrieval: r } = await load()
  const ns1 = makeNamespace('aaaaaaaa')
  const ns2 = makeNamespace('bbbbbbbb')
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchPage: fetcher })
  const p1 = coordinator.fetchPage(pageRequest({ namespace: ns1 }))
  const p2 = coordinator.fetchPage(pageRequest({ namespace: ns2 }))
  assert.equal(coordinator.fenceAll(), 2)
  const [error1, error2] = await Promise.all([captureRejection(p1), captureRejection(p2)])
  assert.equal(r.isHistoryRetrievalError(error1, 'fenced'), true)
  assert.equal(r.isHistoryRetrievalError(error2, 'fenced'), true)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(coordinator.generation(ns1), 2)
  assert.equal(coordinator.generation(ns2), 2)
  assert.equal(coordinator.stats().inFlightCount, 0)
})

test('isNamespaceCurrent fences active operations on start and at settlement', async () => {
  const { retrieval: r } = await load()
  const ns = makeNamespace()
  let current = true
  const discarded = []
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: fetcher,
    isNamespaceCurrent: (candidate) => current && candidate.pairingEpoch === ns.pairingEpoch,
    onDiscard: (event) => discarded.push(event),
  })

  const first = coordinator.fetchPage(pageRequest({ namespace: ns }))
  current = false
  const blocked = coordinator.fetchPage(pageRequest({ namespace: ns, address: 'session-2' }))
  const [blockedError, firstError] = await Promise.all([captureRejection(blocked), captureRejection(first)])
  assert.equal(r.isHistoryRetrievalError(blockedError, 'fenced'), true)
  assert.equal(r.isHistoryRetrievalError(firstError, 'fenced'), true)
  assert.equal(calls.length, 1, 'non-current namespace never starts a fetch')
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(coordinator.stats().inFlightCount, 0)

  current = true
  const late = coordinator.fetchPage(pageRequest({ namespace: ns, address: 'session-3' }))
  assert.equal(calls.length, 2)
  current = false
  calls[1].resolve('stale-namespace-result')
  const lateError = await captureRejection(late)
  assert.equal(r.isHistoryRetrievalError(lateError, 'fenced'), true)
  assert.equal(discarded.length, 1)
  assert.equal(discarded[0].reason, 'namespace-changed')
  assert.equal(discarded[0].outcome, 'resolved')
  assert.equal(coordinator.stats().discardedLateResponses, 1)
})

test('page, cold-safe snapshot and revalidation dedup keys are independent and own their fetchers', async () => {
  const { retrieval: r } = await load()
  const pageFetcher = createFetcher()
  const snapshotFetcher = createFetcher()
  const revalidationFetcher = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: pageFetcher.fetcher,
    fetchColdSafeSnapshot: snapshotFetcher.fetcher,
    revalidate: revalidationFetcher.fetcher,
  })
  const ns = makeNamespace()
  const pagePromise = coordinator.fetchPage(pageRequest({ namespace: ns }))
  const snapshotPromise = coordinator.fetchColdSafeSnapshot(snapshotRequest({ namespace: ns }))
  const revalidationPromise = coordinator.revalidate(revalidationRequest({ namespace: ns }))
  const revalidationJoined = coordinator.revalidate(revalidationRequest({ namespace: ns }))

  assert.equal(pageFetcher.calls.length, 1)
  assert.equal(snapshotFetcher.calls.length, 1)
  assert.equal(revalidationFetcher.calls.length, 1, 'revalidation dedups its own subscribers')
  const stats = coordinator.stats()
  assert.equal(stats.inFlightCount, 3)
  assert.equal(stats.subscriberCount, 4)
  assert.equal(new Set(stats.inFlight.map((entry) => entry.key)).size, 3)
  assert.deepEqual(
    new Set(stats.inFlight.map((entry) => entry.kind)),
    new Set(['page-fetch', 'cold-safe-snapshot', 'revalidation']),
  )
  assert.notEqual(pageFetcher.calls[0].context.key, snapshotFetcher.calls[0].context.key)
  assert.notEqual(pageFetcher.calls[0].context.key, revalidationFetcher.calls[0].context.key)
  assert.notEqual(snapshotFetcher.calls[0].context.key, revalidationFetcher.calls[0].context.key)

  const revalidationPagePromise = coordinator.revalidate(revalidationRequest({
    namespace: ns,
    target: 'page',
    params: { beforeSeq: 5 },
  }))
  assert.equal(revalidationFetcher.calls.length, 2, 'page-targeted revalidation has its own key')
  assert.equal(coordinator.stats().inFlightCount, 4)

  pageFetcher.calls[0].resolve('page-value')
  snapshotFetcher.calls[0].resolve('snapshot-value')
  revalidationFetcher.calls[0].resolve('reval-value')
  revalidationFetcher.calls[1].resolve('reval-page-value')
  assert.equal(await pagePromise, 'page-value')
  assert.equal(await snapshotPromise, 'snapshot-value')
  assert.equal(await revalidationPromise, 'reval-value')
  assert.equal(await revalidationJoined, 'reval-value')
  assert.equal(await revalidationPagePromise, 'reval-page-value')
  assert.equal(coordinator.stats().inFlightCount, 0)
})

test('cold-safe snapshot normalizes nested/flat options, forwards payload and shares one fetch', async () => {
  const { retrieval: r } = await load()
  const { fetcher, calls } = createFetcher()
  const clock = fakeClock(5000)
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchColdSafeSnapshot: fetcher, clock })
  const ns = makeNamespace()
  const payload = { source: 'test' }
  const p1 = coordinator.fetchColdSafeSnapshot({
    namespace: ns,
    address: { kind: 'session', sessionId: 'session-1' },
    maxMessages: 500,
    turnWindow: { minMessages: 50, minTurns: 2 },
    assistantStream: true,
    knownCursor: 9,
    variant: 'follow-cold',
    payload,
  })
  const p2 = coordinator.fetchColdSafeSnapshot({
    namespace: ns,
    address: 'session-1',
    maxMessages: 500,
    minMessages: 50,
    minTurns: 2,
    assistantStream: true,
    knownCursor: 9,
    variant: 'follow-cold',
    payload: { ignoredDifferentPayload: true },
  })
  assert.equal(calls.length, 1, 'equivalent canonical snapshot requests share one cold-safe fetch')
  const context = calls[0].context
  assert.equal(context.kind, 'cold-safe-snapshot')
  assert.equal(context.maxMessages, 500)
  assert.equal(context.minMessages, 50)
  assert.equal(context.minTurns, 2)
  assert.equal(context.assistantStream, true)
  assert.equal(context.knownCursor, 9)
  assert.equal(context.variant, 'follow-cold')
  assert.deepEqual(context.payload, payload, 'owner payload is forwarded to the fetcher')
  assert.equal(context.startedAt, 5000)
  assert.equal(context.address.sessionId, 'session-1')
  assert.equal(context.identity.originalSessionId, 'session-1')
  assert.equal(context.generation, 1)
  assert.equal(calls[0].signal.aborted, false)
  assert.equal(coordinator.stats().subscriberCount, 2)

  calls[0].resolve({ ok: true, mode: 'full', snapshot: {} })
  assert.deepEqual(await p1, { ok: true, mode: 'full', snapshot: {} })
  assert.deepEqual(await p2, { ok: true, mode: 'full', snapshot: {} })

  const p3 = coordinator.fetchColdSafeSnapshot({
    namespace: ns,
    address: 'session-1',
    maxMessages: 500,
    assistantStream: true,
    knownCursor: 10,
  })
  assert.equal(calls.length, 2, 'different knownCursor starts a separate fetch')
  calls[1].resolve('next')
  assert.equal(await p3, 'next')
})

test('invalid requests, missing fetchers, pre-aborted subscribers and disposed coordinators fail closed', async () => {
  const { retrieval: r } = await load()
  const pageFetcher = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchPage: pageFetcher.fetcher })
  const emptyCoordinator = r.createHistoryRetrievalCoordinator()
  const invalidPromises = [
    coordinator.fetchPage(null),
    coordinator.fetchPage({ ...pageRequest(), namespace: { serverId: 'nope', pairingEpoch: EPOCH_A } }),
    coordinator.fetchPage({ ...pageRequest(), address: '' }),
    coordinator.fetchPage({ ...pageRequest(), params: { beforeSeq: -1 } }),
    coordinator.fetchPage({ ...pageRequest(), generation: 0 }),
    coordinator.fetchColdSafeSnapshot({ namespace: makeNamespace(), address: 'session-1' }),
    coordinator.revalidate({ namespace: makeNamespace(), address: 'session-1', target: 'invalid' }),
    emptyCoordinator.fetchPage(pageRequest()),
  ]
  const errors = await Promise.all(invalidPromises.map((promise) => captureRejection(promise)))
  assert.deepEqual(
    errors.map((error) => error.code),
    [
      'invalid-request',
      'invalid-request',
      'invalid-request',
      'invalid-request',
      'invalid-request',
      'no-fetcher',
      'invalid-request',
      'no-fetcher',
    ],
  )
  for (const error of errors) assert.equal(error instanceof r.HistoryRetrievalError, true)
  assert.equal(pageFetcher.calls.length, 0)

  assert.throws(() => coordinator.fenceNamespace({}), TypeError)
  assert.throws(() => coordinator.generation({}), TypeError)
  assert.throws(() => coordinator.fenceServer(''), TypeError)

  const preAborted = new AbortController()
  preAborted.abort()
  const abortedError = await captureRejection(coordinator.fetchPage(pageRequest(), { signal: preAborted.signal }))
  assert.equal(r.isHistoryRetrievalError(abortedError, 'aborted'), true)
  assert.equal(pageFetcher.calls.length, 0)

  const discarded = []
  const liveFetcher = createFetcher()
  const liveCoordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: liveFetcher.fetcher,
    onDiscard: (event) => discarded.push(event),
  })
  const live = liveCoordinator.fetchPage(pageRequest())
  liveCoordinator.dispose()
  const disposedError = await captureRejection(live)
  assert.equal(r.isHistoryRetrievalError(disposedError, 'disposed'), true)
  assert.equal(liveFetcher.calls[0].signal.aborted, true)
  assert.equal(liveCoordinator.stats().inFlightCount, 0)
  assert.equal(liveCoordinator.stats().disposed, true)
  const afterDispose = await captureRejection(liveCoordinator.fetchPage(pageRequest()))
  assert.equal(r.isHistoryRetrievalError(afterDispose, 'disposed'), true)
  liveCoordinator.dispose()
  liveFetcher.calls[0].resolve('too-late')
  await flushMicrotasks()
  assert.equal(discarded.length, 1)
  assert.equal(discarded[0].reason, 'disposed')
  assert.equal(discarded[0].outcome, 'resolved')
})

test('fetch rejections propagate to all subscribers, sync throws reject, and abort listeners are cleaned up', async () => {
  const { retrieval: r } = await load()
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchPage: fetcher })
  const p1 = coordinator.fetchPage(pageRequest())
  const p2 = coordinator.fetchPage(pageRequest())
  const failure = new Error('network down')
  calls[0].reject(failure)
  const [error1, error2] = await Promise.all([captureRejection(p1), captureRejection(p2)])
  assert.equal(error1, failure)
  assert.equal(error2, failure)
  assert.equal(coordinator.stats().inFlightCount, 0)

  const throwCoordinator = r.createHistoryRetrievalCoordinator({
    fetchPage: () => {
      throw new Error('sync boom')
    },
  })
  const syncError = await captureRejection(throwCoordinator.fetchPage(pageRequest()))
  assert.equal(syncError.message, 'sync boom')

  function trackedSignal() {
    const listeners = new Set()
    const signal = {
      aborted: false,
      listeners,
      addEventListener(type, fn) {
        if (type === 'abort') listeners.add(fn)
      },
      removeEventListener(type, fn) {
        if (type === 'abort') listeners.delete(fn)
      },
      abort() {
        if (signal.aborted) return
        signal.aborted = true
        for (const fn of [...listeners]) fn()
      },
    }
    return signal
  }
  const signal1 = trackedSignal()
  const signal2 = trackedSignal()
  const trackedFetcher = createFetcher()
  const trackedCoordinator = r.createHistoryRetrievalCoordinator({ fetchPage: trackedFetcher.fetcher })
  const p3 = trackedCoordinator.fetchPage(pageRequest(), { signal: signal1 })
  const p4 = trackedCoordinator.fetchPage(pageRequest(), { signal: signal2 })
  assert.equal(signal1.listeners.size, 1)
  assert.equal(signal2.listeners.size, 1)
  signal1.abort()
  assert.equal(signal1.listeners.size, 0)
  await captureRejection(p3)
  assert.equal(trackedFetcher.calls[0].signal.aborted, false)
  assert.equal(signal2.listeners.size, 1)
  trackedFetcher.calls[0].resolve('ok')
  assert.equal(await p4, 'ok')
  assert.equal(signal2.listeners.size, 0, 'abort listener removed on settle')
})

test('stats reports in-flight operations with fake-clock timestamps and subscriber counts', async () => {
  const { retrieval: r } = await load()
  const clock = fakeClock(1000)
  const { fetcher, calls } = createFetcher()
  const coordinator = r.createHistoryRetrievalCoordinator({ fetchPage: fetcher, clock })
  const p1 = coordinator.fetchPage(pageRequest({ address: 'session-a' }))
  clock.advance(250)
  const p2 = coordinator.fetchPage(pageRequest({ address: 'session-b' }))
  const p2b = coordinator.fetchPage(pageRequest({ address: 'session-b' }))
  assert.equal(calls.length, 2)
  const stats = coordinator.stats()
  assert.equal(stats.inFlightCount, 2)
  assert.equal(stats.subscriberCount, 3)
  assert.equal(stats.inFlight[0].operationId, 1)
  assert.equal(stats.inFlight[0].startedAt, 1000)
  assert.equal(stats.inFlight[0].subscribers, 1)
  assert.equal(stats.inFlight[1].operationId, 2)
  assert.equal(stats.inFlight[1].startedAt, 1250)
  assert.equal(stats.inFlight[1].subscribers, 2)
  assert.equal(calls[0].context.startedAt, 1000)
  assert.equal(calls[1].context.startedAt, 1250)
  assert.equal(clock.pendingCount(), 0, 'coordinator does not arm timers')

  calls[0].resolve('a')
  calls[1].resolve('b')
  assert.equal(await p1, 'a')
  assert.equal(await p2, 'b')
  assert.equal(await p2b, 'b')
  assert.deepEqual(coordinator.stats().inFlight, [])
})
