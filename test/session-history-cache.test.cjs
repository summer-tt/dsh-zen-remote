/* dsh-zen-remote · T2 session-history-store (src/session-history-cache.ts)
 *
 * Pure in-memory cache for remote session snapshots and immutable session/page
 * results: 4-tier byte/count quotas, dual-tier LRU (prewarmed evicted before
 * visited), turn/sourceEventSeqs-safe prefix trimming, offline TTL cleanup, and
 * one-shot handoff slots with leak-free timeout disposal.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  createSessionHistoryCache,
  estimateValueBytes,
  normalizeSessionAddress,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_BYTES_PER_SERVER,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  DEFAULT_MAX_PAGE_BYTES,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_SESSIONS_PER_SERVER,
  DEFAULT_MAX_RECORDS_PER_SESSION,
  DEFAULT_HANDOFF_TTL_MS,
} = require('../lib/session-history-cache.js')
const { createSessionPrewarmScheduler } = require('../lib/session-prewarm.js')
const { RelayError } = require('../lib/relay-client.js')
const {
  canonicalizeHistoryPageParams,
  normalizeHistoryAddressSelector,
} = require('../lib/history-types.js')

function fakeClock(start = 1_700_000_000_000) {
  let now = start
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      const entry = { id, fn, runAt: now + ms, unrefCalled: false }
      timers.set(id, entry)
      return {
        id,
        unref() {
          entry.unrefCalled = true
        },
      }
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object' && 'id' in handle) {
        timers.delete(handle.id)
      }
    },
    advance(ms) {
      now += ms
      while (true) {
        let due
        for (const entry of timers.values()) {
          if (entry.runAt <= now && (due === undefined || entry.runAt < due.runAt)) {
            due = entry
          }
        }
        if (!due) break
        timers.delete(due.id)
        due.fn()
      }
    },
    pendingCount: () => timers.size,
  }
}

function makeSnapshot(cursor, records, extra = {}) {
  return {
    type: 'snapshot',
    header: { id: extra.id ?? 's-1', ...(extra.header ?? {}) },
    cursor,
    records,
    hasMore: extra.hasMore ?? false,
    projections: extra.projections ?? { asOfSeq: cursor, values: {} },
    ...(extra.assistantStream !== undefined ? { assistantStream: extra.assistantStream } : { assistantStream: { revision: 0 } }),
  }
}

function makeEvent(seq, type = 'message', extra = {}) {
  return {
    seq,
    type,
    time: seq * 1000,
    data: { text: extra.text ?? `rec-${seq}` },
    ...(extra.sourceEventSeqs !== undefined ? { sourceEventSeqs: extra.sourceEventSeqs } : {}),
  }
}

function makeRecord(seq, type = 'message', extra = {}) {
  return {
    type: 'event',
    event: makeEvent(seq, type, extra),
  }
}

const EPOCH_A = 'a'.repeat(32)
const EPOCH_B = 'b'.repeat(32)

function makeNamespace(serverId = 'abcd1234', pairingEpoch = EPOCH_A) {
  return { serverId, pairingEpoch }
}

function makeHistoryPageRecord(options = {}) {
  const namespace = options.namespace ?? makeNamespace()
  const address = options.address ?? { kind: 'session', sessionId: 'session-a' }
  const identity = normalizeHistoryAddressSelector(address)
  if (identity === undefined) throw new Error('test helper expects a valid address')
  const params = options.params === undefined
    ? {}
    : canonicalizeHistoryPageParams(options.params)
  if (params === undefined) throw new Error('test helper expects valid canonical params')
  const records = options.records ?? [makeRecord(1), makeRecord(2)]
  const firstSeq = records.length > 0 ? (records[0].event?.seq ?? records[0].seq) : undefined
  const lastSeq = records.length > 0 ? (records.at(-1).event?.seq ?? records.at(-1).seq) : undefined
  const range = options.range ?? {
    ...(firstSeq !== undefined ? { startSeq: firstSeq, endSeq: lastSeq } : {}),
    ...(options.throughSeq !== undefined ? { throughSeq: options.throughSeq } : {}),
  }
  const {
    namespace: _namespace,
    address: _address,
    params: _params,
    records: _records,
    range: _range,
    throughSeq: _throughSeq,
    hasMore,
    ...overrides
  } = options
  return {
    formatVersion: 1,
    serverId: namespace.serverId,
    pairingEpoch: namespace.pairingEpoch,
    originalSessionId: identity.originalSessionId,
    address: identity.address,
    addressKey: identity.addressKey,
    ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
    params,
    range,
    records,
    hasMore: hasMore ?? (firstSeq !== undefined && firstSeq > 0),
    writtenAt: 1_700_000_000_000,
    headerFingerprint: 'header-fp-1',
    ...overrides,
  }
}

test('defaults and address normalization handle root sessions and subagent modes without collision', () => {
  assert.equal(DEFAULT_MAX_TOTAL_BYTES, 64 * 1024 * 1024)
  assert.equal(DEFAULT_MAX_BYTES_PER_SERVER, 24 * 1024 * 1024)
  assert.equal(DEFAULT_MAX_SNAPSHOT_BYTES, 8 * 1024 * 1024)
  assert.equal(DEFAULT_MAX_PAGE_BYTES, 16 * 1024 * 1024)
  assert.equal(DEFAULT_MAX_PAGES, 128)
  assert.equal(DEFAULT_MAX_SESSIONS_PER_SERVER, 32)
  assert.equal(DEFAULT_MAX_RECORDS_PER_SESSION, 600)
  assert.equal(DEFAULT_HANDOFF_TTL_MS, 2000)

  const rootStr = normalizeSessionAddress('s-1')
  const rootObj = normalizeSessionAddress({ kind: 'session', sessionId: 's-1' })
  assert.deepEqual(rootStr, rootObj)
  assert.equal(rootStr.kind, 'session')
  assert.equal(rootStr.sessionId, 's-1')
  assert.equal(rootStr.parentSessionId, undefined)

  const subA = normalizeSessionAddress({ kind: 'subagent', parentSessionId: 'p-1', childSessionId: 'c-1', mode: 'inline' })
  const subB = normalizeSessionAddress({ kind: 'subagent', parentSessionId: 'p-1', childSessionId: 'c-1', mode: 'sidechat' })
  const rootC = normalizeSessionAddress({ kind: 'session', sessionId: 'c-1' })
  assert.equal(subA.kind, 'subagent')
  assert.equal(subA.sessionId, 'c-1')
  assert.equal(subA.parentSessionId, 'p-1')
  assert.notEqual(subA.addressKey, subB.addressKey)
  assert.notEqual(subA.addressKey, rootC.addressKey)
})

test('estimateValueBytes handles cycles and deep nesting safely', () => {
  const cyclic = { a: 'hello' }
  cyclic.self = cyclic
  assert.ok(estimateValueBytes(cyclic) > 0)

  let deep = { leaf: 'x' }
  for (let i = 0; i < 120; i += 1) deep = { next: deep }
  assert.ok(estimateValueBytes(deep) > 0)
})

test('putSnapshot sanitizes assistantStream activeAttempt and prevents prewarmed downgrade of visited', () => {
  const cache = createSessionHistoryCache()
  const raw = makeSnapshot(3, [makeRecord(1), makeRecord(2), makeRecord(3)], {
    assistantStream: { revision: 7, activeAttempt: { attemptId: 'att-1', text: 'partial' } },
  })
  assert.equal(cache.putSnapshot('srv-1', 's-1', raw, 'visited'), true)

  // Mutating caller raw snapshot/records must not mutate cached snapshot
  raw.records.push(makeRecord(999))
  const hit1 = cache.getSnapshot('srv-1', 's-1')
  assert.ok(hit1)
  assert.equal(hit1.tier, 'visited')
  assert.deepEqual(hit1.snapshot.assistantStream, { revision: 0 })
  assert.equal(hit1.snapshot.records.length, 3)

  // Prewarmed refresh must NOT downgrade a visited session
  const newer = makeSnapshot(4, [makeRecord(1), makeRecord(2), makeRecord(3), makeRecord(4)], {
    assistantStream: { revision: 9, activeAttempt: { attemptId: 'att-2' } },
  })
  assert.equal(cache.putSnapshot('srv-1', 's-1', newer, 'prewarmed'), true)
  const hit2 = cache.getSnapshot('srv-1', 's-1')
  assert.equal(hit2.tier, 'visited')
  assert.equal(hit2.cursor, 4)
  assert.deepEqual(hit2.snapshot.assistantStream, { revision: 0 })
})

test('single snapshot exceeding maxSnapshotBytes silently bypasses without evicting warm entries', () => {
  const smallSnap = makeSnapshot(1, [makeRecord(1, 'message', { text: 'a'.repeat(100) })])
  const oneSize = estimateValueBytes(smallSnap)
  const cache = createSessionHistoryCache({
    maxSnapshotBytes: oneSize + 100,
    maxBytesPerServer: oneSize * 4,
    maxTotalBytes: oneSize * 8,
  })
  assert.equal(cache.putSnapshot('srv-1', 'warm-1', smallSnap, 'visited'), true)
  const before = cache.stats()

  const hugeSnap = makeSnapshot(2, [makeRecord(1, 'message', { text: 'b'.repeat(2000) })])
  assert.equal(cache.putSnapshot('srv-1', 'huge-1', hugeSnap, 'prewarmed'), false)
  assert.ok(cache.getSnapshot('srv-1', 'warm-1'), 'warm entry must remain untouched')
  assert.equal(cache.getSnapshot('srv-1', 'huge-1'), undefined)
  assert.deepEqual(cache.stats(), before)
})

test('dual-tier LRU evicts prewarmed before visited across global, per-server, and session-count quotas', () => {
  const recBytes = estimateValueBytes(makeSnapshot(1, [makeRecord(1, 'message', { text: 'x'.repeat(200) })]))
  // Allow roughly 2.5 snapshots globally, 2 per server
  const cache = createSessionHistoryCache({
    maxTotalBytes: Math.floor(recBytes * 2.5),
    maxBytesPerServer: Math.floor(recBytes * 2.5),
    maxSnapshotBytes: recBytes + 200,
    maxSessionsPerServer: 32,
  })

  const s = (id) => makeSnapshot(1, [makeRecord(1, 'message', { text: 'x'.repeat(200) })], { id })
  assert.equal(cache.putSnapshot('srv-1', 'v-1', s('v-1'), 'visited'), true)
  assert.equal(cache.putSnapshot('srv-1', 'p-1', s('p-1'), 'prewarmed'), true)
  // Adding a 3rd entry exceeds maxTotalBytes -> must evict prewarmed 'p-1', NOT older visited 'v-1'
  assert.equal(cache.putSnapshot('srv-1', 'p-2', s('p-2'), 'prewarmed'), true)
  assert.ok(cache.getSnapshot('srv-1', 'v-1'), 'older visited must survive prewarmed eviction')
  assert.equal(cache.getSnapshot('srv-1', 'p-1'), undefined, 'oldest prewarmed is evicted first')
  assert.ok(cache.getSnapshot('srv-1', 'p-2'))

  const countCache = createSessionHistoryCache({ maxSessionsPerServer: 2 })
  assert.equal(countCache.putSnapshot('srv-1', 's1', s('s1'), 'visited'), true)
  assert.equal(countCache.putSnapshot('srv-1', 's2', s('s2'), 'prewarmed'), true)
  assert.equal(countCache.putSnapshot('srv-1', 's3', s('s3'), 'visited'), true)
  assert.equal(countCache.getSnapshot('srv-1', 's2'), undefined, 'prewarmed evicted first under session count cap')
  assert.ok(countCache.getSnapshot('srv-1', 's1'))
  assert.ok(countCache.getSnapshot('srv-1', 's3'))

  // Touch s1 explicitly so s3 is LRU visited; peekSnapshotMeta on s3 must NOT perturb LRU order
  countCache.getSnapshot('srv-1', 's1')
  assert.deepEqual(countCache.peekSnapshotMeta('srv-1', 's3'), { cursor: 1, stale: false, tier: 'visited' })
  assert.equal(countCache.peekSnapshotMeta('srv-1', 'missing'), undefined)
  assert.equal(countCache.putSnapshot('srv-1', 's4', s('s4'), 'visited'), true)
  assert.equal(countCache.getSnapshot('srv-1', 's3'), undefined, 'LRU visited evicted when no prewarmed exists')
  assert.ok(countCache.getSnapshot('srv-1', 's1'))
  assert.ok(countCache.getSnapshot('srv-1', 's4'))
})

test('appendRecord enforces seq continuity, trims at turn/start + sourceEventSeqs boundary, and updates byte totals', () => {
  const cache = createSessionHistoryCache({ maxRecordsPerSession: 5 })
  const initial = makeSnapshot(3, [
    makeRecord(1, 'turn/start'),
    makeRecord(2, 'message', { sourceEventSeqs: [1, 2] }),
    makeRecord(3, 'message', { sourceEventSeqs: [3] }),
  ])
  assert.equal(cache.putSnapshot('srv-1', 's-1', initial, 'visited'), true)

  // Duplicate seq <= cursor is idempotently ignored without turning stale
  assert.equal(cache.appendRecord('srv-1', 's-1', makeRecord(3, 'message')), true)
  assert.equal(cache.getSnapshot('srv-1', 's-1').snapshot.records.length, 3)

  // Turn 2 starts at seq 4, with seq 5 and seq 6 referencing sourceEventSeqs [4, 5] and [4, 6]
  assert.equal(cache.appendRecord('srv-1', 's-1', makeRecord(4, 'turn/start')), true)
  assert.equal(cache.appendRecord('srv-1', 's-1', makeRecord(5, 'message', { sourceEventSeqs: [4, 5] })), true)
  const beforeTrimBytes = cache.stats().totalBytes
  // Pushing seq 6 makes length = 6 > maxRecordsPerSession (5):
  // Should trim whole first turn [seq 1, 2, 3], starting cleanly at seq 4 ('turn/start')!
  assert.equal(cache.appendRecord('srv-1', 's-1', makeRecord(6, 'message', { sourceEventSeqs: [4, 6] })), true)

  const snap = cache.getSnapshot('srv-1', 's-1')
  assert.equal(snap.cursor, 6)
  assert.equal(snap.snapshot.hasMore, true)
  assert.deepEqual(
    snap.snapshot.records.map((r) => r.event.seq),
    [4, 5, 6],
  )
  assert.ok(snap.snapshot.records.every((r) => r.type === 'event' && r.event && typeof r.event.seq === 'number'))
  assert.ok(cache.stats().totalBytes < beforeTrimBytes + estimateValueBytes(makeRecord(6, 'message', { sourceEventSeqs: [4, 6] })))

  // Test fallback when entire window is one long turn with no turn/start inside [minDrop..len-1], respecting sourceEventSeqs
  const singleTurnCache = createSessionHistoryCache({ maxRecordsPerSession: 3 })
  singleTurnCache.putSnapshot('srv-1', 's-2', makeSnapshot(3, [
    makeRecord(1, 'turn/start'),
    makeRecord(2, 'message', { sourceEventSeqs: [2] }),
    makeRecord(3, 'message', { sourceEventSeqs: [2, 3] }), // references seq 2!
  ]), 'visited')
  // Appending bare event seq 4 normalizes to { type: 'event', event } in records
  assert.equal(singleTurnCache.appendRecord('srv-1', 's-2', makeEvent(4, 'message', { sourceEventSeqs: [4] })), true)
  const s2Snap = singleTurnCache.getSnapshot('srv-1', 's-2')
  assert.deepEqual(
    s2Snap.snapshot.records.map((r) => r.event.seq),
    [2, 3, 4],
  )
  assert.equal(s2Snap.snapshot.records[2].type, 'event')

  // Gap in seq marks entry stale and stops appending
  assert.equal(cache.appendRecord('srv-1', 's-1', makeRecord(9, 'message')), false)
  assert.equal(cache.getSnapshot('srv-1', 's-1').stale, true)
})

test('applyDelta merges contiguous records and updates projections/cursor', () => {
  const cache = createSessionHistoryCache()
  cache.putSnapshot('srv-1', 's-1', makeSnapshot(10, [makeRecord(9), makeRecord(10)]), 'visited')
  const merged = cache.applyDelta('srv-1', 's-1', {
    baseCursor: 10,
    cursor: 12,
    records: [makeRecord(11), makeRecord(12)],
    hasMore: true,
    projections: { asOfSeq: 12, values: { title: 'Updated' } },
    assistantStream: { revision: 3, activeAttempt: { id: 'a' } },
  })
  assert.ok(merged)
  assert.equal(merged.cursor, 12)
  assert.deepEqual(merged.records.map((r) => r.event.seq), [9, 10, 11, 12])
  assert.deepEqual(merged.assistantStream, { revision: 0 })
  assert.deepEqual(merged.projections, { asOfSeq: 12, values: { title: 'Updated' } })
})

test('session/page cache ignores throughSeq in key and enforces independent maxPageBytes/maxPages and global budget', () => {
  const p1 = { items: ['a'.repeat(100)] }
  const pSize = estimateValueBytes(p1)
  const cache = createSessionHistoryCache({
    maxPageBytes: Math.floor(pSize * 2.5),
    maxPages: 2,
    maxTotalBytes: Math.floor(pSize * 10),
  })
  assert.equal(cache.putPage('srv-1', 's-1', { beforeSeq: 50, maxMessages: 20, minMessages: 5, minTurns: 1 }, p1), true)
  // Lookup with identical window params succeeds (throughSeq not part of key)
  assert.deepEqual(cache.getPage('srv-1', 's-1', { beforeSeq: 50, maxMessages: 20, minMessages: 5, minTurns: 1 }), p1)

  assert.equal(cache.putPage('srv-1', 's-1', { beforeSeq: 30, maxMessages: 20, minMessages: 5, minTurns: 1 }, p1), true)
  // Touch first page so second becomes LRU
  cache.getPage('srv-1', 's-1', { beforeSeq: 50, maxMessages: 20, minMessages: 5, minTurns: 1 })
  assert.equal(cache.putPage('srv-1', 's-1', { beforeSeq: 10, maxMessages: 20, minMessages: 5, minTurns: 1 }, p1), true)
  assert.equal(cache.getPage('srv-1', 's-1', { beforeSeq: 30, maxMessages: 20, minMessages: 5, minTurns: 1 }), undefined)
  assert.deepEqual(cache.getPage('srv-1', 's-1', { beforeSeq: 50, maxMessages: 20, minMessages: 5, minTurns: 1 }), p1)
  assert.equal(cache.stats().pageCount, 2)
})

test('parkHandoff / takeHandoff cleans up unconsumed slots on TTL expiry and skips cleanup when taken', () => {
  const clock = fakeClock()
  const cache = createSessionHistoryCache({ clock, handoffTtlMs: 2000 })
  let cleanedA = 0
  let returnedA = 0
  cache.parkHandoff('srv-1', 's-1', {
    snapshot: makeSnapshot(5, []),
    upstreamIterator: { return: () => { returnedA += 1 } },
    cleanup: () => { cleanedA += 1 },
  })
  clock.advance(1999)
  assert.equal(cleanedA, 0)
  clock.advance(1)
  assert.equal(cleanedA, 1)
  assert.equal(returnedA, 1)
  assert.equal(cache.takeHandoff('srv-1', 's-1'), undefined)

  // Taken before TTL does not fire cleanup
  let cleanedB = 0
  cache.parkHandoff('srv-1', 's-2', {
    snapshot: makeSnapshot(6, []),
    cleanup: () => { cleanedB += 1 },
  })
  const taken = cache.takeHandoff('srv-1', 's-2')
  assert.ok(taken)
  assert.equal(taken.snapshot.cursor, 6)
  clock.advance(5000)
  assert.equal(cleanedB, 0)
})

test('deleteSessionFamily, deleteServer, and clearAll purge snapshots, pages, and handoffs to zero bytes', () => {
  const clock = fakeClock()
  const cache = createSessionHistoryCache({ clock })
  let handoffCleaned = 0

  cache.putSnapshot('srv-1', 'root-1', makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot('srv-1', { kind: 'subagent', parentSessionId: 'root-1', childSessionId: 'child-1', mode: 'inline' }, makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot('srv-1', 'root-2', makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putPage('srv-1', { kind: 'subagent', parentSessionId: 'root-1', childSessionId: 'child-1', mode: 'inline' }, { beforeSeq: 5 }, { items: [1] })
  cache.parkHandoff('srv-1', 'root-1', { snapshot: makeSnapshot(2, []), cleanup: () => { handoffCleaned += 1 } })

  cache.deleteSessionFamily('srv-1', 'root-1')
  assert.equal(cache.getSnapshot('srv-1', 'root-1'), undefined)
  assert.equal(cache.getSnapshot('srv-1', { kind: 'subagent', parentSessionId: 'root-1', childSessionId: 'child-1', mode: 'inline' }), undefined)
  assert.equal(cache.getPage('srv-1', { kind: 'subagent', parentSessionId: 'root-1', childSessionId: 'child-1', mode: 'inline' }, { beforeSeq: 5 }), undefined)
  assert.equal(handoffCleaned, 1)
  assert.ok(cache.getSnapshot('srv-1', 'root-2'), 'unrelated session preserved')

  cache.clearAll()
  assert.equal(cache.stats().totalBytes, 0)
  assert.equal(cache.stats().snapshotCount, 0)
  assert.equal(cache.stats().pageCount, 0)
  assert.equal(cache.stats().handoffCount, 0)
})

test('childrenOf recursion, deleteServer, updateProjections, markStale, maxPageBytes, and handoff overwrite cleanup', () => {
  const clock = fakeClock()
  const singlePageCap = estimateValueBytes({ items: ['x'.repeat(50)] }) + 50
  const cache = createSessionHistoryCache({
    clock,
    maxSinglePageBytes: singlePageCap,
    maxPageBytes: singlePageCap * 2,
    maxPages: 128,
    maxTotalBytes: singlePageCap * 10,
  })

  // 1. Overwriting an existing handoff slot must cancel old timer and clean up old payload immediately
  let cleanedFirst = 0
  let returnedFirst = 0
  let cleanedSecond = 0
  cache.parkHandoff('srv-1', 's-ov', {
    snapshot: makeSnapshot(1, []),
    upstreamIterator: { return: () => { returnedFirst += 1 } },
    cleanup: () => { cleanedFirst += 1 },
  })
  cache.parkHandoff('srv-1', 's-ov', {
    snapshot: makeSnapshot(2, []),
    cleanup: () => { cleanedSecond += 1 },
  })
  assert.equal(cleanedFirst, 1)
  assert.equal(returnedFirst, 1)
  assert.equal(cleanedSecond, 0)
  const taken = cache.takeHandoff('srv-1', 's-ov')
  assert.equal(taken.snapshot.cursor, 2)
  clock.advance(5000)
  assert.equal(cleanedSecond, 0)

  cache.putSnapshot('srv-1', 'root-a', makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot('srv-1', 'child-a1', makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot('srv-1', 'grandchild-a1', makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot('srv-1', 'other-a', makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot('srv-2', 'root-b', makeSnapshot(1, [makeRecord(1)]), 'visited')

  const childMap = { 'root-a': ['child-a1'], 'child-a1': ['grandchild-a1'] }
  cache.deleteSessionFamily('srv-1', 'root-a', (id) => childMap[id])
  assert.equal(cache.getSnapshot('srv-1', 'root-a'), undefined)
  assert.equal(cache.getSnapshot('srv-1', 'child-a1'), undefined)
  assert.equal(cache.getSnapshot('srv-1', 'grandchild-a1'), undefined)
  assert.ok(cache.getSnapshot('srv-1', 'other-a'))
  assert.ok(cache.getSnapshot('srv-2', 'root-b'))

  const bytesBeforeProj = cache.stats().totalBytes
  assert.equal(cache.updateProjections('srv-1', 'other-a', { asOfSeq: 5, values: { summary: 'x'.repeat(200) } }), true)
  assert.ok(cache.stats().totalBytes > bytesBeforeProj)
  cache.markStale('srv-1', 'other-a')
  assert.equal(cache.getSnapshot('srv-1', 'other-a').stale, true)

  cache.deleteServer('srv-1')
  assert.equal(cache.getSnapshot('srv-1', 'other-a'), undefined)
  assert.ok(cache.getSnapshot('srv-2', 'root-b'))

  // 3. Single page exceeding maxSinglePageBytes bypasses; maxPageBytes evicts LRU page
  const smallPage = { items: ['a'] }
  const bigPage = { items: ['z'.repeat(2000)] }
  assert.equal(cache.putPage('srv-2', 'p', { beforeSeq: 10 }, smallPage), true)
  assert.equal(cache.putPage('srv-2', 'p', { beforeSeq: 20 }, bigPage), false, 'oversized single page bypasses')
  assert.deepEqual(cache.getPage('srv-2', 'p', { beforeSeq: 10 }), smallPage)

  const pageNearCap = { items: ['m'.repeat(30)] }
  assert.equal(cache.putPage('srv-2', 'p', { beforeSeq: 30 }, pageNearCap), true)
  assert.equal(cache.putPage('srv-2', 'p', { beforeSeq: 40 }, pageNearCap), true)
  assert.ok(cache.stats().pageBytes <= singlePageCap * 2)
})

test('T5 prewarm: picks Top 10 recently followed root sessions and enforces concurrency=1', async () => {
  const clock = fakeClock()
  const cache = createSessionHistoryCache({ clock })
  const calls = []
  let inFlight = 0
  let maxInFlight = 0

  const client = {
    state: 'online',
    async fetchSessionSnapshot(req) {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      calls.push(req.address.sessionId)
      await Promise.resolve()
      inFlight -= 1
      return {
        ok: true,
        mode: 'full',
        snapshot: makeSnapshot(1, [makeRecord(1, 'turn/start')], { id: req.address.sessionId }),
      }
    },
  }

  const scheduler = createSessionPrewarmScheduler({
    cache,
    getOnlineTargets: () => [{ serverId: 'srv-1', client }],
    isForegroundBusy: () => false,
    clock,
  })

  // 25 root sessions (s-1 oldest .. s-25 newest) + 2 subagents (must be ignored)
  const items = Array.from({ length: 25 }, (_, i) => ({
    sessionId: `s-${i + 1}`,
    updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    running: false,
  }))
  items.push({ sessionId: 'sub-1', origin: 'subagent', updatedAt: new Date(1_800_000_000_000).toISOString() })
  items.push({ sessionId: 'sub-2', parentSession: 's-25', updatedAt: new Date(1_800_000_000_000).toISOString() })

  for (let i = 1; i <= 25; i += 1) scheduler.noteSessionAccess('srv-1', `s-${i}`)
  scheduler.noteSessionList('srv-1', { items })
  // Drive microtasks until queue settles
  for (let i = 0; i < 60; i += 1) await Promise.resolve()

  assert.equal(maxInFlight, 1, 'concurrency strictly <= 1')
  assert.equal(calls.length, 10, 'only Top 10 recently followed root sessions prewarmed')
  assert.deepEqual(
    calls,
    Array.from({ length: 10 }, (_, i) => `s-${25 - i}`),
    'prewarmed strictly in recent-follow order',
  )
  assert.equal(cache.stats().prewarmedCount, 10)
  assert.equal(cache.getSnapshot('srv-1', 'sub-1'), undefined)
  assert.equal(cache.getSnapshot('srv-1', 'sub-2'), undefined)
  scheduler.dispose()
})

test('T5 prewarm: foreground busy aborts in-flight fetch immediately and resumes after 300ms idle', async () => {
  const clock = fakeClock()
  const cache = createSessionHistoryCache({ clock })
  let busy = false
  const attempts = []

  const client = {
    state: 'online',
    fetchSessionSnapshot(req, signal) {
      const rec = { sessionId: req.address.sessionId, aborted: false }
      attempts.push(rec)
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          rec.aborted = true
          reject(new RelayError('aborted', 'aborted'))
        }, { once: true })
        rec.finish = () => resolve({
          ok: true,
          mode: 'full',
          snapshot: makeSnapshot(1, [makeRecord(1)], { id: req.address.sessionId }),
        })
      })
    },
  }

  const scheduler = createSessionPrewarmScheduler({
    cache,
    getOnlineTargets: () => [{ serverId: 'srv-1', client }],
    isForegroundBusy: () => busy,
    clock,
    idleDelayMs: 300,
  })

  scheduler.noteSessionAccess('srv-1', 's-1')
  scheduler.noteSessionList('srv-1', { items: [{ sessionId: 's-1', updatedAt: 1000, running: false }] })
  await Promise.resolve()
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].aborted, false)

  // Foreground becomes busy -> immediately aborts in-flight prewarm
  busy = true
  scheduler.notifyForegroundBusy('srv-1', true)
  assert.equal(attempts[0].aborted, true)
  await Promise.resolve()

  // Foreground becomes idle -> waits full 300ms before retrying s-1
  busy = false
  scheduler.notifyForegroundBusy('srv-1', false)
  clock.advance(299)
  await Promise.resolve()
  assert.equal(attempts.length, 1, 'must wait full 300ms idle window')

  clock.advance(1)
  await Promise.resolve()
  assert.equal(attempts.length, 2, 'resumed s-1 after 300ms idle')
  attempts[1].finish()
  await Promise.resolve()
  assert.equal(cache.stats().prewarmedCount, 1)
  scheduler.dispose()
})

test('T5 prewarm: status running true->false and control seq>cursor trigger incremental refresh; 404/403/workspace-remove/oversized handled', async () => {
  const clock = fakeClock()
  const sampleSnap = makeSnapshot(10, [makeRecord(10)])
  const snapCap = estimateValueBytes(sampleSnap) + 1000
  const cache = createSessionHistoryCache({ clock, maxSnapshotBytes: snapCap })
  const calls = []
  let mode = 'normal'

  const client = {
    state: 'online',
    async fetchSessionSnapshot(req) {
      calls.push(req)
      if (mode === '404') return { ok: false, reason: 'unsupported' }
      if (mode === '403') throw new RelayError('not-shared', 'closed')
      if (mode === 'oversized') {
        return {
          ok: true,
          mode: 'full',
          snapshot: makeSnapshot(5, [makeRecord(1, 'message', { text: 'z'.repeat(2000) })]),
        }
      }
      if (req.knownCursor === 10) {
        return {
          ok: true,
          mode: 'delta',
          baseCursor: 10,
          cursor: 12,
          records: [makeRecord(11), makeRecord(12)],
          hasMore: false,
        }
      }
      return { ok: true, mode: 'full', snapshot: sampleSnap }
    },
  }

  const scheduler = createSessionPrewarmScheduler({
    cache,
    getOnlineTargets: () => [{ serverId: 'srv-1', client }],
    isForegroundBusy: () => false,
    clock,
  })

  scheduler.noteWorkspaceFrame('srv-1', {
    type: 'baseline',
    value: { items: [{ workspaceId: 'w-1', sessionIds: ['s-1', 's-gone'] }] },
  })
  scheduler.noteSessionList('srv-1', {
    items: [
       { sessionId: 's-1', updatedAt: 2000, running: false },
      { sessionId: 's-gone', updatedAt: 1000, running: false },
    ],
  })
  scheduler.noteSessionAccess('srv-1', 's-1')
  scheduler.noteSessionAccess('srv-1', 's-gone')
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
  assert.equal(cache.getSnapshot('srv-1', 's-1').cursor, 10)
  assert.equal(cache.getSnapshot('srv-1', 's-gone').cursor, 10)

  scheduler.noteSessionStatus('srv-1', 's-1', true)

  // While running=true, control watermark > cursor marks dirty without fetching immediately
  const callsBeforeProj = calls.length
  scheduler.noteControlFrame('srv-1', { type: 'projection', sessionId: 's-1', seq: 12 })
  await Promise.resolve()
  assert.equal(calls.length, callsBeforeProj, 'defers refresh while session is running')

  // running true -> false triggers incremental knownCursor refresh
  scheduler.noteSessionStatus('srv-1', 's-1', false)
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(calls.length, callsBeforeProj + 1)
  assert.equal(calls.at(-1).knownCursor, 10)
  assert.equal(cache.getSnapshot('srv-1', 's-1').cursor, 12)

  // Workspace upsert removing s-gone immediately deletes it from cache
  scheduler.noteWorkspaceFrame('srv-1', {
    type: 'upsert',
    workspace: { workspaceId: 'w-1', sessionIds: ['s-1'] },
  })
  assert.equal(cache.getSnapshot('srv-1', 's-gone'), undefined)

  // Oversized snapshot bypassed without looping
  mode = 'oversized'
  scheduler.noteSessionAccess('srv-1', 's-huge')
  scheduler.noteSessionList('srv-1', { items: [{ sessionId: 's-huge', updatedAt: 3000, running: false }] })
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  const hugeCalls = calls.filter((c) => c.address.sessionId === 's-huge').length
  assert.equal(hugeCalls, 1, 'oversized session is not re-fetched in an infinite loop')

  // 403 not-shared deletes session from cache
  mode = '403'
  scheduler.noteSessionStatus('srv-1', 's-1', true)
  scheduler.noteSessionStatus('srv-1', 's-1', false)
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(cache.getSnapshot('srv-1', 's-1'), undefined)

  // 404 unsupported disables prewarm for server until online reset
  mode = '404'
  scheduler.noteSessionAccess('srv-1', 's-404')
  scheduler.noteSessionList('srv-1', { items: [{ sessionId: 's-404', updatedAt: 4000, running: false }] })
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  const callsAt404 = calls.length
  scheduler.noteSessionList('srv-1', { items: [{ sessionId: 's-after-404', updatedAt: 5000 }] })
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(calls.length, callsAt404, '404 disables further prewarm on same server connection')

  scheduler.dispose()
})

test('empty session cursor -1 advances to 0, invalid snapshots are rejected, and oversized refresh purges stale same-session entry', () => {
  const smallSnap = makeSnapshot(1, [makeRecord(1, 'message', { text: 'a'.repeat(100) })])
  const oneSize = estimateValueBytes(smallSnap)
  const cache = createSessionHistoryCache({
    maxSnapshotBytes: oneSize + 200,
    maxBytesPerServer: oneSize * 4,
    maxTotalBytes: oneSize * 8,
  })

  // Malformed snapshots are rejected without modifying state
  assert.equal(cache.putSnapshot('srv-1', 'bad-1', { type: 'other', cursor: 0, records: [] }, 'visited'), false)
  assert.equal(cache.putSnapshot('srv-1', 'bad-2', { type: 'snapshot', cursor: -2, records: [] }, 'visited'), false)
  assert.equal(cache.putSnapshot('srv-1', 'bad-3', { type: 'snapshot', cursor: 1.5, records: [] }, 'visited'), false)
  assert.equal(cache.putSnapshot('srv-1', 'bad-4', { type: 'snapshot', cursor: 0, records: null }, 'visited'), false)

  // Empty session cursor: -1 -> first event seq: 0
  assert.equal(cache.putSnapshot('srv-1', 'empty-1', makeSnapshot(-1, []), 'visited'), true)
  assert.equal(cache.getSnapshot('srv-1', 'empty-1').cursor, -1)
  assert.equal(cache.appendRecord('srv-1', 'empty-1', makeRecord(0, 'turn/start')), true)
  assert.equal(cache.getSnapshot('srv-1', 'empty-1').cursor, 0)
  assert.equal(cache.getSnapshot('srv-1', 'empty-1').snapshot.records.length, 1)

  // Same-session oversized refresh removes that session's stale prior cache while keeping other warm sessions
  assert.equal(cache.putSnapshot('srv-1', 'warm-keep', smallSnap, 'visited'), true)
  assert.equal(cache.putSnapshot('srv-1', 'grow-1', smallSnap, 'visited'), true)
  const hugeSnap = makeSnapshot(2, [makeRecord(1, 'message', { text: 'z'.repeat(2000) })])
  assert.equal(cache.putSnapshot('srv-1', 'grow-1', hugeSnap, 'visited'), false)
  assert.equal(cache.getSnapshot('srv-1', 'grow-1'), undefined, 'stale same-session entry must be removed on oversized refresh')
  assert.ok(cache.getSnapshot('srv-1', 'warm-keep'), 'unrelated warm session must survive')
})

test('page cache uses namespace + canonical params and fails closed on epoch/header/version mismatch', () => {
  const cache = createSessionHistoryCache()
  const ns = makeNamespace()
  const rotated = makeNamespace(undefined, EPOCH_B)
  const address = { kind: 'session', sessionId: 'session-a' }
  const paramsInput = { maxMessages: 10, turnWindow: { minMessages: 2, minTurns: 1 } }
  const page = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: paramsInput,
    records: [makeRecord(0), makeRecord(1)],
    throughSeq: 1,
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(page), true)

  const found = cache.getPage(ns, address, { minTurns: 1, maxMessages: 10, turnWindow: { minMessages: 2 } })
  assert.ok(found)
  assert.deepEqual(found.params, { maxMessages: 10, minMessages: 2, minTurns: 1 })
  assert.equal(found.headerFingerprint, 'fp-1')
  found.records.push(makeRecord(99))
  assert.equal(cache.getPage(ns, address, paramsInput).records.length, 2, 'cached record must be isolated from caller mutation')

  // Rotated pairing epochs and mismatched live/header fingerprints fail closed.
  assert.equal(cache.getPage(rotated, address, paramsInput), undefined)
  assert.equal(cache.getPage(ns, address, paramsInput, { currentNamespace: rotated }), undefined)
  assert.ok(cache.getPage(ns, address, paramsInput, { currentNamespace: makeNamespace() }))
  assert.equal(cache.getPage(ns, address, paramsInput, { headerFingerprint: 'fp-other' }), undefined)
  assert.ok(cache.getPage(ns, address, paramsInput, { headerFingerprint: 'fp-1' }))
  assert.equal(cache.getPage(ns, address, { maxMessages: 5, minMessages: 6 }), undefined)
  assert.equal(cache.getPage(ns, address, { beforeSeq: -1 }), undefined)

  assert.equal(cache.putPage({ ...page, formatVersion: 2 }), false)
  assert.equal(cache.putPage(ns, address, paramsInput, { ...page, pairingEpoch: EPOCH_B }), false)
  assert.equal(cache.putPage({ ...page, originalSessionId: 'other' }), false)
  assert.equal(cache.putPage({ ...page, addressKey: 'session:other' }), false)
  assert.equal(cache.putPage({ ...page, params: { maxMessages: 5, minMessages: 6 } }), false)
  assert.equal(cache.putPage(ns, address, { beforeSeq: 5 }, page), false, 'explicit params must match the record')

  const params5 = { beforeSeq: 5, maxMessages: 10 }
  const page5 = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: params5,
    records: [makeRecord(3), makeRecord(4)],
    range: { startSeq: 3, endSeq: 4 },
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(ns, address, params5, page5), true)
  assert.ok(cache.getPage(ns, address, { maxMessages: 10, beforeSeq: 5 }))

  const subagent = { kind: 'subagent', parentSessionId: 'p-1', childSessionId: 'c-1', mode: 'explore' }
  const page6 = makeHistoryPageRecord({
    namespace: ns,
    address: subagent,
    records: [makeRecord(1), makeRecord(2)],
    throughSeq: 2,
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(ns, page6), true)
  assert.ok(cache.getPage(ns, subagent, {}))

  // Existing snapshot APIs stay independent and compatible.
  assert.equal(cache.putSnapshot(ns.serverId, 'session-a', makeSnapshot(2, [makeRecord(1), makeRecord(2)]), 'visited'), true)
  assert.ok(cache.getSnapshot(ns.serverId, 'session-a'))
})

test('page cache rejects non-contiguous, inconsistent-range, and bad-hasMore pages', () => {
  const cache = createSessionHistoryCache()
  const ns = makeNamespace()
  const address = { kind: 'session', sessionId: 'validation-session' }
  const emptyAddress = { kind: 'session', sessionId: 'empty-session' }
  const put = (params, overrides) => cache.putPage(makeHistoryPageRecord({ namespace: ns, address, params, ...overrides }))
  const putEmpty = (params, overrides) => cache.putPage(
    makeHistoryPageRecord({ namespace: ns, address: emptyAddress, params, ...overrides }),
  )

  assert.equal(put({}, { records: [makeRecord(8), makeRecord(9), makeRecord(10)], throughSeq: 10 }), true)
  assert.equal(put({ beforeSeq: 5 }, { records: [makeRecord(1), makeRecord(3)], range: { startSeq: 1, endSeq: 3 } }), false, 'seq gap rejected')
  assert.equal(put({ beforeSeq: 5 }, { records: [makeRecord(1), makeRecord(2)], range: { startSeq: 0, endSeq: 2 } }), false, 'startSeq mismatch rejected')
  assert.equal(put({ beforeSeq: 5 }, { records: [makeRecord(1), makeRecord(2)], range: { startSeq: 1, endSeq: 3 } }), false, 'endSeq mismatch rejected')
  assert.equal(put({ beforeSeq: 5 }, { records: [makeRecord(1), makeRecord(2)], hasMore: false }), false, 'hasMore false with startSeq > 0 rejected')
  assert.equal(put({}, { records: [makeRecord(0), makeRecord(1)], hasMore: true, throughSeq: 1 }), false, 'hasMore true with startSeq 0 rejected')
  assert.equal(put({}, { records: [makeRecord(1), makeRecord(2)], throughSeq: 3 }), false, 'latest page must end at throughSeq')
  assert.equal(
    put({ beforeSeq: 5, throughSeq: 10 }, { records: [makeRecord(1), makeRecord(2)], throughSeq: 10 }),
    false,
    'older page must end immediately before beforeSeq',
  )
  assert.equal(
    put({ beforeSeq: 5, throughSeq: 10 }, { records: [makeRecord(1), makeRecord(2), makeRecord(3), makeRecord(4)], throughSeq: 10 }),
    true,
  )
  assert.equal(
    put(
      { beforeSeq: 10, throughSeq: 5 },
      { records: [makeRecord(1), makeRecord(2)], range: { throughSeq: 5, startSeq: 1, endSeq: 2 } },
    ),
    false,
    'beforeSeq must not exceed throughSeq + 1',
  )
  assert.equal(putEmpty({}, { records: [], hasMore: false, range: { throughSeq: -1 } }), true)
  assert.equal(putEmpty({}, { records: [], hasMore: false, range: { throughSeq: 5 } }), false, 'empty latest page at positive cut rejected')
  assert.equal(putEmpty({ beforeSeq: 0 }, { records: [], hasMore: false, range: { throughSeq: 5 } }), true)
  assert.equal(putEmpty({ beforeSeq: 0 }, { records: [], hasMore: false, range: { startSeq: 0, endSeq: 0 } }), false)
  assert.equal(
    put({ beforeSeq: 5 }, { records: [{ type: 'event', event: { type: 'message', time: 1, data: {} } }], range: {} }),
    false,
    'record without seq rejected',
  )
  assert.equal(put({ beforeSeq: 5 }, { records: [], range: { startSeq: 4, endSeq: 3 } }), false)
})

test('page cache validates overlaps, deletes conflicting pages, and updates compatible logical pages', () => {
  const cache = createSessionHistoryCache()
  const ns = makeNamespace()
  const address = { kind: 'session', sessionId: 'overlap-session' }
  const mkRecords = (start, end) => Array.from({ length: end - start + 1 }, (_, i) => makeRecord(start + i))

  const pageA = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: { beforeSeq: 10 },
    records: mkRecords(5, 9),
    headerFingerprint: 'fp-1',
  })
  const pageB = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: { beforeSeq: 12 },
    records: mkRecords(6, 11),
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(pageA), true)
  assert.equal(cache.putPage(pageB), true)
  assert.ok(cache.getPage(ns, address, { beforeSeq: 10 }))
  assert.ok(cache.getPage(ns, address, { beforeSeq: 12 }))

  const latest1 = makeHistoryPageRecord({
    namespace: ns,
    address,
    throughSeq: 20,
    records: mkRecords(18, 20),
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(latest1), true)
  assert.equal(cache.stats().pageCount, 3)
  const latest2 = makeHistoryPageRecord({
    namespace: ns,
    address,
    throughSeq: 22,
    records: mkRecords(19, 22),
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(latest2), true)
  assert.equal(cache.stats().pageCount, 3, 'same logical key replaces instead of duplicating quota')
  assert.deepEqual(cache.getPage(ns, address, {}).records.map((r) => r.event.seq), [19, 20, 21, 22])

  const latestStale = makeHistoryPageRecord({
    namespace: ns,
    address,
    throughSeq: 21,
    records: mkRecords(19, 21),
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(latestStale), false, 'stale older window must not shrink the cached logical page')
  assert.deepEqual(cache.getPage(ns, address, {}).records.map((r) => r.event.seq), [19, 20, 21, 22])

  const conflicting = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: { beforeSeq: 14 },
    records: [
      makeRecord(5), makeRecord(6), makeRecord(7), makeRecord(8),
      makeRecord(9, 'message', { text: 'different-overlap' }),
      makeRecord(10), makeRecord(11), makeRecord(12), makeRecord(13),
    ],
    headerFingerprint: 'fp-1',
  })
  assert.equal(cache.putPage(conflicting), false)
  assert.equal(cache.getPage(ns, address, { beforeSeq: 10 }), undefined, 'conflicting overlap must delete cached page')
  assert.equal(cache.getPage(ns, address, { beforeSeq: 12 }), undefined, 'all conflicting overlaps are deleted')
  assert.ok(cache.getPage(ns, address, {}), 'non-overlapping page survives conflict deletion')

  const fpAddress = { kind: 'session', sessionId: 'fp-session' }
  const oldPage = makeHistoryPageRecord({
    namespace: ns,
    address: fpAddress,
    params: { beforeSeq: 6 },
    records: mkRecords(1, 5),
    headerFingerprint: 'fp-old',
  })
  const newPage = makeHistoryPageRecord({
    namespace: ns,
    address: fpAddress,
    params: { beforeSeq: 6 },
    records: mkRecords(1, 5),
    headerFingerprint: 'fp-new',
  })
  assert.equal(cache.putPage(oldPage), true)
  assert.equal(cache.putPage(newPage), false, 'header fingerprint conflict rejects the conflicting version')
  assert.equal(cache.getPage(ns, fpAddress, { beforeSeq: 6 }), undefined, 'old fingerprint entry is deleted')
  assert.equal(cache.putPage(newPage), true, 'after conflict deletion the valid retry is admitted')
  assert.ok(cache.getPage(ns, fpAddress, { beforeSeq: 6 }))

  const rotated = makeNamespace(undefined, EPOCH_B)
  const rotatedPage = makeHistoryPageRecord({
    namespace: rotated,
    address: fpAddress,
    params: { beforeSeq: 6 },
    records: mkRecords(1, 5),
    headerFingerprint: 'fp-old',
  })
  assert.equal(cache.putPage(rotatedPage), true)
  assert.equal(
    cache.getPage(ns, fpAddress, { beforeSeq: 6 }, { currentNamespace: rotated }),
    undefined,
    'rotated live namespace fails closed on old epoch entries',
  )
  assert.ok(cache.getPage(rotated, fpAddress, { beforeSeq: 6 }, { currentNamespace: rotated }))
})

test('deep session family purge removes nested snapshots, namespaced pages, and handoffs; deleteNamespace is epoch scoped', () => {
  const clock = fakeClock()
  const cache = createSessionHistoryCache({ clock })
  const ns = makeNamespace()
  const rotated = makeNamespace(undefined, EPOCH_B)
  let cleaned = 0
  const root = { kind: 'session', sessionId: 'root-1' }
  const child = { kind: 'subagent', parentSessionId: 'root-1', childSessionId: 'child-1', mode: 'inline' }
  const grand = { kind: 'subagent', parentSessionId: 'child-1', childSessionId: 'grand-1', mode: 'inline' }
  const unrelated = { kind: 'session', sessionId: 'root-2' }
  cache.putSnapshot(ns.serverId, root, makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot(ns.serverId, child, makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot(ns.serverId, grand, makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putSnapshot(ns.serverId, unrelated, makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putPage(makeHistoryPageRecord({ namespace: ns, address: root, records: [makeRecord(1), makeRecord(2)] }))
  cache.putPage(makeHistoryPageRecord({ namespace: ns, address: child, records: [makeRecord(1), makeRecord(2)] }))
  cache.putPage(makeHistoryPageRecord({ namespace: rotated, address: grand, records: [makeRecord(1), makeRecord(2)] }))
  cache.putPage(makeHistoryPageRecord({ namespace: ns, address: unrelated, records: [makeRecord(1), makeRecord(2)] }))
  cache.parkHandoff(ns.serverId, grand, { snapshot: makeSnapshot(2, []), cleanup: () => { cleaned += 1 } })

  // No childrenOf map: the cached parent links still expand the family downward.
  cache.deleteSessionFamily(ns, 'root-1')
  assert.equal(cache.getSnapshot(ns.serverId, root), undefined)
  assert.equal(cache.getSnapshot(ns.serverId, child), undefined)
  assert.equal(cache.getSnapshot(ns.serverId, grand), undefined)
  assert.equal(cache.getPage(ns, root, {}), undefined)
  assert.equal(cache.getPage(ns, child, {}), undefined)
  assert.equal(cache.getPage(rotated, grand, {}), undefined)
  assert.ok(cache.getSnapshot(ns.serverId, unrelated))
  assert.ok(cache.getPage(ns, unrelated, {}))
  assert.equal(cleaned, 1)

  cache.putSnapshot(ns.serverId, child, makeSnapshot(1, [makeRecord(1)]), 'visited')
  cache.putPage(makeHistoryPageRecord({ namespace: ns, address: child, records: [makeRecord(1), makeRecord(2)] }))
  cache.deleteSessionFamily(ns.serverId, 'child-1', (id) => (id === 'child-1' ? ['grand-1'] : undefined))
  assert.equal(cache.getSnapshot(ns.serverId, child), undefined)
  assert.ok(cache.getSnapshot(ns.serverId, unrelated))

  const legacyPage = { items: ['legacy'] }
  cache.putPage(ns.serverId, 'legacy-session', { beforeSeq: 1 }, legacyPage)
  const nsSession = { kind: 'session', sessionId: 'ns-session' }
  const nsA1 = makeHistoryPageRecord({ namespace: ns, address: nsSession, records: [makeRecord(1), makeRecord(2)] })
  const nsB1 = makeHistoryPageRecord({ namespace: rotated, address: nsSession, records: [makeRecord(1), makeRecord(2)] })
  assert.equal(cache.putPage(nsA1), true)
  assert.equal(cache.putPage(nsB1), true)
  cache.deleteNamespace(ns)
  assert.equal(cache.getPage(ns, nsSession, {}), undefined)
  assert.ok(cache.getPage(rotated, nsSession, {}))
  assert.deepEqual(cache.getPage(ns.serverId, 'legacy-session', { beforeSeq: 1 }), legacyPage)

  assert.equal(cache.deletePage(rotated, nsSession, {}), true)
  assert.equal(cache.deletePage(rotated, nsSession, {}), false)
  assert.equal(cache.getPage(rotated, nsSession, {}), undefined)
})

test('page logical quota counts canonical logical pages once, preserves LRU, and rejects oversized bypass', () => {
  const ns = makeNamespace()
  const address = { kind: 'session', sessionId: 'quota-session' }
  const mkPage = (beforeSeq, startSeq) => makeHistoryPageRecord({
    namespace: ns,
    address,
    params: { beforeSeq },
    records: [0, 1, 2, 3].map((offset) => makeRecord(startSeq + offset)),
  })
  const pageSize = estimateValueBytes(mkPage(5, 1))
  const cache = createSessionHistoryCache({
    maxSinglePageBytes: Math.floor(pageSize * 1.2),
    maxPageBytes: Math.floor(pageSize * 2.1),
    maxPages: 2,
    maxTotalBytes: Math.floor(pageSize * 10),
  })
  const pA = mkPage(5, 1)
  const pB = mkPage(10, 5)
  assert.equal(cache.putPage(pA), true)
  assert.equal(cache.putPage(pB), true)
  assert.equal(cache.stats().pageCount, 2)
  const bytesAfterTwo = cache.stats().pageBytes

  const pA2 = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: { beforeSeq: 5 },
    records: [0, 1, 2, 3].map((offset) => makeRecord(1 + offset)),
    writtenAt: 1_700_000_000_500,
  })
  assert.equal(cache.putPage(pA2), true)
  assert.equal(cache.stats().pageCount, 2, 're-putting one logical page must not double count quota')
  assert.equal(cache.stats().pageBytes, bytesAfterTwo)

  cache.getPage(ns, address, { beforeSeq: 5 })
  const pC = mkPage(15, 9)
  assert.equal(cache.putPage(pC), true)
  assert.ok(cache.getPage(ns, address, { beforeSeq: 5 }))
  assert.equal(cache.getPage(ns, address, { beforeSeq: 10 }), undefined, 'LRU logical page evicted')
  assert.ok(cache.getPage(ns, address, { beforeSeq: 15 }))
  assert.equal(cache.stats().pageCount, 2)

  const statsBefore = cache.stats()
  const huge = makeHistoryPageRecord({
    namespace: ns,
    address,
    params: { beforeSeq: 30 },
    records: [makeRecord(20, 'message', { text: 'z'.repeat(50_000) })],
  })
  assert.equal(cache.putPage(huge), false)
  assert.deepEqual(cache.stats(), statsBefore)
  assert.ok(cache.getPage(ns, address, { beforeSeq: 5 }))
  assert.ok(cache.getPage(ns, address, { beforeSeq: 15 }))
})
