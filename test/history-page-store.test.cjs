/* dsh-zen-remote · history page store (src/history-page-store.ts)
 *
 * Drives the TypeScript source through Node's type stripping with a
 * resolution hook for the host's `.js` import specifiers. Every test uses a
 * temporary profile directory under os.tmpdir() and removes it afterwards;
 * no real user profile or HOME path is ever written.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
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

let storeModule
let typesModule

async function loadModules() {
  if (storeModule === undefined) {
    storeModule = await import(pathToFileURL(path.join(SRC, 'history-page-store.ts')).href)
    typesModule = await import(pathToFileURL(path.join(SRC, 'history-types.ts')).href)
  }
  return { store: storeModule, types: typesModule }
}

function tempProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-page-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeNamespace(overrides = {}) {
  return { serverId: 'a1b2c3d4', pairingEpoch: 'b'.repeat(32), ...overrides }
}

function addressOf({ sessionId = 'session-1', parentSessionId, mode } = {}) {
  if (parentSessionId !== undefined) {
    return {
      kind: 'subagent',
      parentSessionId,
      childSessionId: sessionId,
      ...(mode !== undefined ? { mode } : {}),
    }
  }
  return { kind: 'session', sessionId }
}

function makeRecord({
  namespace = makeNamespace(),
  sessionId = 'session-1',
  parentSessionId,
  mode,
  params = { beforeSeq: 20, maxMessages: 10 },
  range = { throughSeq: 25, startSeq: 1, endSeq: 25 },
  records = [{ type: 'event', event: { seq: 1, type: 'turn/start' } }],
  hasMore = true,
  writtenAt = 1000,
  headerFingerprint = 'fingerprint-1',
  formatVersion = 1,
} = {}) {
  const address = addressOf({ sessionId, parentSessionId, mode })
  const addressKey = address.kind === 'session'
    ? `session:${address.sessionId}`
    : `subagent:${JSON.stringify([address.parentSessionId, address.childSessionId, address.mode ?? ''])}`
  const originalSessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
  return {
    formatVersion,
    serverId: namespace.serverId,
    pairingEpoch: namespace.pairingEpoch,
    originalSessionId,
    address,
    addressKey,
    ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
    params,
    range,
    records,
    hasMore,
    writtenAt,
    headerFingerprint,
  }
}

function lookupKeyFor(types, namespace, record) {
  return types.historyPageLookupKey(
    namespace,
    { originalSessionId: record.originalSessionId, addressKey: record.addressKey },
    record.params,
  )
}

function namespacePaths(storeRoot, types, namespace) {
  const dir = path.join(storeRoot, types.historyNamespaceKey(namespace))
  return {
    dir,
    pagesDir: path.join(dir, 'pages'),
    quarantineDir: path.join(dir, 'quarantine'),
    indexFile: path.join(dir, 'index.json'),
  }
}

function posixMode(target) {
  return fs.statSync(target).mode & 0o777
}

test('put/get/list/query round-trip: schema, layout, permissions and namespace isolation', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile, now: () => 123456 })
  const namespace = makeNamespace()
  const record = makeRecord({ namespace })
  const lookupKey = lookupKeyFor(types, namespace, record)
  const fileName = mod.historyPageFileName(lookupKey)
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  const paths = namespacePaths(root, types, namespace)
  const pagePath = path.join(paths.pagesDir, fileName)

  assert.equal(store.rootDir, root)
  assert.equal(store.profileDataDir, profile)
  assert.equal(store.putPage(record), true)
  assert.equal(store.putPage({}), false, 'malformed input never touches disk')

  assert.equal(fs.existsSync(paths.indexFile), true, 'index.json is created')
  assert.equal(fs.existsSync(pagePath), true, 'page file is addressed by sha256(lookupKey)')
  const envelope = JSON.parse(fs.readFileSync(pagePath, 'utf8'))
  assert.equal(envelope.kind, mod.HISTORY_PAGE_FILE_KIND)
  assert.equal(envelope.schemaVersion, mod.HISTORY_PAGE_STORE_SCHEMA_VERSION)
  assert.deepEqual(envelope.namespace, namespace)
  assert.equal(envelope.lookupKey, lookupKey)
  assert.equal(envelope.checksum, mod.historyPageChecksum(mod.normalizeHistoryPageRecord(record)))
  assert.deepEqual(envelope.page, record)

  if (process.platform !== 'win32') {
    assert.equal(posixMode(root), 0o700)
    assert.equal(posixMode(paths.dir), 0o700)
    assert.equal(posixMode(paths.pagesDir), 0o700)
    assert.equal(posixMode(paths.indexFile), 0o600)
    assert.equal(posixMode(pagePath), 0o600)
  }
  assert.deepEqual(
    fs.readdirSync(paths.dir).filter((name) => name.startsWith('.tmp-')),
    [],
    'no temporary files remain',
  )

  assert.deepEqual(store.getPage(namespace, addressOf({ sessionId: 'session-1' }), record.params), record)
  assert.deepEqual(store.getPage(namespace, 'session-1', record.params), record, 'string session address works')
  assert.equal(store.getPage(namespace, 'session-1', { beforeSeq: 21 }), undefined)
  assert.equal(store.getPage(makeNamespace({ pairingEpoch: 'c'.repeat(32) }), 'session-1', record.params), undefined)
  assert.equal(
    store.getPage(namespace, 'session-1', record.params, { currentNamespace: makeNamespace({ pairingEpoch: 'c'.repeat(32) }) }),
    undefined,
    'stale live namespace fails closed',
  )
  assert.deepEqual(
    store.getPage(namespace, 'session-1', record.params, { currentNamespace: namespace }),
    record,
  )
  assert.equal(store.getPage(namespace, 'session-1', record.params, { headerFingerprint: 'other' }), undefined)
  assert.deepEqual(
    store.getPage(namespace, 'session-1', record.params, { headerFingerprint: 'fingerprint-1' }),
    record,
  )
  assert.deepEqual(store.getPageByLookupKey(namespace, lookupKey), record)
  assert.deepEqual(
    store.getPageByLookupKey(namespace, lookupKey, { currentNamespace: namespace }),
    record,
  )

  const list = store.listPages(namespace)
  assert.equal(list.length, 1)
  const metadata = list[0]
  assert.deepEqual(metadata.namespace, namespace)
  assert.equal(metadata.lookupKey, lookupKey)
  assert.equal(metadata.file, fileName)
  assert.equal(metadata.originalSessionId, 'session-1')
  assert.deepEqual(metadata.address, record.address)
  assert.equal(metadata.addressKey, record.addressKey)
  assert.deepEqual(metadata.params, record.params)
  assert.equal(metadata.paramsKey, types.historyPageParamsKey(record.params))
  assert.equal(metadata.beforeSeq, 20)
  assert.deepEqual(metadata.range, record.range)
  assert.equal(metadata.hasMore, true)
  assert.equal(metadata.writtenAt, 1000)
  assert.equal(metadata.headerFingerprint, 'fingerprint-1')
  assert.equal(metadata.recordCount, 1)
  assert.equal(metadata.byteLength, fs.statSync(pagePath).size)
  assert.equal(metadata.checksum, envelope.checksum)

  assert.equal(store.queryPagesByRange(namespace, 'session-1', { startSeq: 10, endSeq: 20 }).length, 1)
  assert.equal(store.queryPagesByRange(namespace, 'session-1', { throughSeq: 25 }).length, 1)
  assert.equal(store.queryPagesByRange(namespace, 'session-1', { throughSeq: 26 }).length, 0)
  assert.equal(store.queryPagesByRange(namespace, 'session-1', { startSeq: 30, endSeq: 40 }).length, 0)
  assert.equal(store.queryPagesByRange(namespace, 'session-1', { throughSeq: 25 }, { headerFingerprint: 'x' }).length, 0)
  assert.deepEqual(store.queryPagesByRange(namespace, 'session-1', { startSeq: 30 }), [])
  assert.deepEqual(store.listPages(namespace, { originalSessionId: 'other' }), [])
  assert.deepEqual(store.listPages(namespace, { range: { startSeq: 5, endSeq: 6 } }).length, 1)
  assert.deepEqual(store.listPages(namespace, { range: { startSeq: 26, endSeq: 30 } }), [])

  const reopened = mod.createHistoryPageStore({ profileDataDir: profile })
  assert.deepEqual(reopened.getPage(namespace, 'session-1', record.params), record)
  const report = reopened.maintain()
  assert.equal(report.namespacesScanned, 1)
  assert.equal(report.pagesIndexed, 1)
  assert.equal(report.corruptPagesQuarantined, 0)
  assert.equal(report.orphanPagesRecovered, 0)
})

test('subagent addresses, latest-window params and multiple pages coexist', async (t) => {
  const { store: mod } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile })
  const namespace = makeNamespace()

  const subagent = makeRecord({
    namespace,
    sessionId: 'child-1',
    parentSessionId: 'parent-1',
    mode: 'explore',
    params: {},
    range: { startSeq: 5, endSeq: 9 },
    hasMore: false,
    writtenAt: 2000,
    headerFingerprint: 'fp-child',
  })
  const latest = makeRecord({
    namespace,
    sessionId: 'child-1',
    parentSessionId: 'parent-1',
    mode: 'explore',
    params: { maxMessages: 20 },
    range: { startSeq: 10, endSeq: 15 },
    writtenAt: 1500,
    headerFingerprint: 'fp-child',
  })
  const otherSession = makeRecord({
    namespace,
    sessionId: 'session-2',
    params: { beforeSeq: 8 },
    range: { startSeq: 1, endSeq: 7 },
    writtenAt: 3000,
  })
  assert.equal(store.putPage(subagent), true)
  assert.equal(store.putPage(latest), true)
  assert.equal(store.putPage(otherSession), true)

  const address = addressOf({ sessionId: 'child-1', parentSessionId: 'parent-1', mode: 'explore' })
  assert.deepEqual(store.getPage(namespace, address, {}), subagent)
  assert.deepEqual(store.getPage(namespace, address, { maxMessages: 20 }), latest)
  assert.equal(store.getPage(namespace, 'child-1', {}), undefined, 'bare child id is not the subagent selector')
  const byAddress = store.listPages(namespace, { address })
  assert.equal(byAddress.length, 2)
  assert.equal(byAddress[0].writtenAt, 2000, 'newest page comes first')
  assert.equal(byAddress[1].writtenAt, 1500)
  assert.equal(byAddress[0].beforeSeq, undefined, 'latest page metadata omits beforeSeq')
  assert.equal(store.listPages(namespace, { address, range: { startSeq: 14, endSeq: 30 } }).length, 1)
  assert.equal(store.listPages(namespace, { originalSessionId: 'child-1' }).length, 2)

  const updated = { ...subagent, records: [{ type: 'event', event: { seq: 6 } }], writtenAt: 2500 }
  assert.equal(store.putPage(updated), true)
  assert.deepEqual(store.getPage(namespace, address, {}), updated)
  assert.equal(store.listPages(namespace, { address: addressOf({ sessionId: 'child-1', parentSessionId: 'parent-1', mode: 'explore' }) }).length, 2)

  const updatedRecord = updated
  assert.deepEqual(store.getPageByLookupKey(namespace, store.listPages(namespace, { address }).find((entry) => entry.writtenAt === 2500).lookupKey), updatedRecord)
  assert.equal(store.listPages(namespace).length, 3)
})

test('record validation rejects malformed pages and obeys maxPageBytes', async (t) => {
  const { store: mod } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile, maxPageBytes: 2000 })
  const record = makeRecord()
  assert.equal(store.putPage(null), false)
  assert.equal(store.putPage([]), false)
  assert.equal(store.putPage({ ...record, formatVersion: 99 }), false)
  assert.equal(store.putPage({ ...record, serverId: '../bad' }), false)
  assert.equal(store.putPage({ ...record, pairingEpoch: 'nope' }), false)
  assert.equal(store.putPage({ ...record, addressKey: 'session:someone-else' }), false)
  assert.equal(store.putPage({ ...record, originalSessionId: 'someone-else' }), false)
  assert.equal(store.putPage({ ...record, beforeSeq: 21 }), false)
  assert.equal(store.putPage({ ...record, range: { startSeq: 5, endSeq: 2 } }), false)
  assert.equal(store.putPage({ ...record, records: 'not-an-array' }), false)
  assert.equal(store.putPage({ ...record, writtenAt: -1 }), false)
  assert.equal(store.putPage({ ...record, headerFingerprint: '' }), false)
  const cyclic = {}
  cyclic.self = cyclic
  assert.equal(store.putPage({ ...record, records: [cyclic] }), false)
  assert.equal(fs.existsSync(path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)), false, 'rejected records write nothing')

  assert.equal(store.putPage(record), true)
  const large = makeRecord({ records: [{ type: 'event', event: { seq: 2, text: 'x'.repeat(5000) } }] })
  assert.equal(store.putPage(large), false, 'oversized page is rejected before writing')
  assert.equal(store.listPages(makeNamespace()).length, 1)
})

test('profile data directory injection and path safety', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const record = makeRecord()
  assert.throws(
    () => mod.createHistoryPageStore({}),
    (error) => error instanceof mod.HistoryPageStoreError && error.code === 'invalid-profile-dir',
  )
  assert.throws(
    () => mod.createHistoryPageStore({ profileDataDir: 'relative/profile' }),
    (error) => error instanceof mod.HistoryPageStoreError && error.code === 'invalid-profile-dir',
  )
  assert.throws(
    () => mod.resolveHistoryPageStoreDir(''),
    (error) => error instanceof mod.HistoryPageStoreError,
  )
  assert.equal(
    mod.resolveHistoryPageStoreDir('/tmp/example-profile'),
    path.join('/tmp/example-profile', mod.HISTORY_PAGE_STORE_DIRECTORY),
  )

  const missing = mod.createHistoryPageStore({ profileDataDir: path.join(profile, 'missing-profile') })
  assert.throws(
    () => missing.putPage(record),
    (error) => error instanceof mod.HistoryPageStoreError && error.code === 'invalid-profile-dir',
  )
  assert.equal(missing.getPage(makeNamespace(), 'session-1', record.params), undefined)

  const outside = path.join(profile, 'outside')
  fs.mkdirSync(outside)
  const sentinel = path.join(outside, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'untouched')
  const symlinkStoreRoot = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  fs.symlinkSync(outside, symlinkStoreRoot)
  const symlinkStore = mod.createHistoryPageStore({ profileDataDir: profile })
  assert.throws(
    () => symlinkStore.putPage(record),
    (error) => error instanceof mod.HistoryPageStoreError && error.code === 'unsafe-path',
  )
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched')
  assert.deepEqual(fs.readdirSync(outside), ['sentinel.txt'])
  fs.unlinkSync(symlinkStoreRoot)

  const store = mod.createHistoryPageStore({ profileDataDir: profile })
  assert.equal(store.putPage(record), true)
  const namespace = makeNamespace()
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  const paths = namespacePaths(root, types, namespace)
  const lookupKey = lookupKeyFor(types, namespace, record)
  const pagePath = path.join(paths.pagesDir, mod.historyPageFileName(lookupKey))

  const outsidePage = path.join(outside, 'page.json')
  fs.copyFileSync(pagePath, outsidePage)
  fs.rmSync(pagePath)
  fs.symlinkSync(outsidePage, pagePath)
  assert.equal(store.getPage(namespace, 'session-1', record.params), undefined, 'symlinked page is never read')
  assert.equal(fs.existsSync(outsidePage), true)
  const report = store.maintain()
  assert.equal(report.orphanFilesQuarantined >= 1, true)
  assert.equal(fs.existsSync(pagePath), false, 'symlink entry moved out of pages')
  assert.equal(fs.existsSync(outsidePage), true, 'symlink target is untouched')

  const pagesDir = paths.pagesDir
  fs.rmSync(pagesDir, { recursive: true, force: true })
  fs.symlinkSync(outside, pagesDir)
  assert.throws(
    () => store.putPage(record),
    (error) => error instanceof mod.HistoryPageStoreError && error.code === 'unsafe-path',
  )
  assert.deepEqual(fs.readdirSync(outside), ['page.json', 'sentinel.txt'])
  fs.unlinkSync(pagesDir)

  assert.equal(store.putPage(record), true)
  if (process.platform !== 'win32') {
    fs.chmodSync(root, 0o755)
    fs.chmodSync(paths.dir, 0o755)
    fs.chmodSync(paths.pagesDir, 0o755)
    fs.chmodSync(paths.indexFile, 0o644)
    fs.chmodSync(path.join(paths.pagesDir, mod.historyPageFileName(lookupKey)), 0o644)
  }
  const repaired = store.maintain()
  if (process.platform !== 'win32') {
    assert.equal(repaired.permissionsRepaired >= 3, true)
    assert.equal(posixMode(root), 0o700)
    assert.equal(posixMode(paths.dir), 0o700)
    assert.equal(posixMode(paths.pagesDir), 0o700)
    assert.equal(posixMode(paths.indexFile), 0o600)
    assert.equal(posixMode(path.join(paths.pagesDir, mod.historyPageFileName(lookupKey))), 0o600)
  }

  assert.deepEqual(store.listPages({ serverId: '../x', pairingEpoch: 'b'.repeat(32) }), [])
  assert.equal(store.getPage({ serverId: '../x', pairingEpoch: 'b'.repeat(32) }, 'session-1', record.params), undefined)
  assert.equal(store.deletePage({ serverId: '../x', pairingEpoch: 'b'.repeat(32) }, 'session-1', record.params), false)
  assert.equal(store.putPage(makeRecord({ namespace: { serverId: '../bad', pairingEpoch: 'b'.repeat(32) } })), false)
})

test('corrupt pages, unsupported versions and corrupt/unknown indexes are quarantined and rebuilt', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile, now: () => 9000 })
  const namespace = makeNamespace()
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  const paths = namespacePaths(root, types, namespace)

  const first = makeRecord({ sessionId: 'session-1', writtenAt: 1001 })
  const second = makeRecord({ sessionId: 'session-2', writtenAt: 1002 })
  const healthy = makeRecord({ sessionId: 'session-3', writtenAt: 1003 })
  assert.equal(store.putPage(first), true)
  assert.equal(store.putPage(second), true)
  assert.equal(store.putPage(healthy), true)
  const firstPath = path.join(paths.pagesDir, mod.historyPageFileName(lookupKeyFor(types, namespace, first)))
  const secondPath = path.join(paths.pagesDir, mod.historyPageFileName(lookupKeyFor(types, namespace, second)))
  const healthyPath = path.join(paths.pagesDir, mod.historyPageFileName(lookupKeyFor(types, namespace, healthy)))

  fs.writeFileSync(firstPath, '{ broken json')
  const tampered = JSON.parse(fs.readFileSync(secondPath, 'utf8'))
  tampered.page.records.push({ type: 'event', event: { seq: 99 } })
  fs.writeFileSync(secondPath, JSON.stringify(tampered))

  const unknownFileName = `${'f'.repeat(64)}.json`
  fs.writeFileSync(
    path.join(paths.pagesDir, unknownFileName),
    JSON.stringify({ kind: mod.HISTORY_PAGE_FILE_KIND, schemaVersion: 99, namespace, lookupKey: 'x', page: {}, checksum: '0'.repeat(64) }),
  )
  const futurePageFileName = `${'e'.repeat(64)}.json`
  fs.writeFileSync(
    path.join(paths.pagesDir, futurePageFileName),
    JSON.stringify({
      kind: mod.HISTORY_PAGE_FILE_KIND,
      schemaVersion: mod.HISTORY_PAGE_STORE_SCHEMA_VERSION,
      namespace,
      lookupKey: 'x',
      page: { ...first, formatVersion: 99 },
      checksum: '0'.repeat(64),
    }),
  )

  const report = store.maintain()
  assert.equal(report.corruptPagesQuarantined, 2)
  assert.equal(report.unsupportedPagesQuarantined, 2)
  assert.equal(report.pagesIndexed, 1)
  assert.equal(fs.existsSync(firstPath), false)
  assert.equal(fs.existsSync(secondPath), false)
  assert.equal(fs.existsSync(path.join(paths.pagesDir, unknownFileName)), false)
  assert.equal(fs.existsSync(path.join(paths.pagesDir, futurePageFileName)), false)
  assert.equal(fs.existsSync(healthyPath), true)
  const quarantined = fs.readdirSync(paths.quarantineDir)
  assert.equal(quarantined.length, 4)
  assert.equal(quarantined.every((name) => name.includes('.corrupt-') || name.includes('.unsupported-version-')), true)
  assert.equal(store.getPage(namespace, 'session-1', first.params), undefined)
  assert.equal(store.getPage(namespace, 'session-2', second.params), undefined)
  assert.deepEqual(store.getPage(namespace, 'session-3', healthy.params), healthy)
  assert.equal(store.listPages(namespace).length, 1)

  fs.writeFileSync(paths.indexFile, '{ definitely not json')
  const indexReport = store.maintain()
  assert.equal(indexReport.corruptIndexesQuarantined, 1)
  assert.equal(indexReport.pagesIndexed, 1)
  assert.equal(fs.readdirSync(paths.quarantineDir).some((name) => name.includes('corrupt-index')), true)
  const rebuiltIndex = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))
  assert.equal(rebuiltIndex.kind, mod.HISTORY_PAGE_INDEX_KIND)
  assert.equal(rebuiltIndex.schemaVersion, mod.HISTORY_PAGE_STORE_SCHEMA_VERSION)
  assert.equal(rebuiltIndex.entries.length, 1)
  assert.deepEqual(store.getPage(namespace, 'session-3', healthy.params), healthy)

  fs.writeFileSync(
    paths.indexFile,
    JSON.stringify({ kind: mod.HISTORY_PAGE_INDEX_KIND, schemaVersion: 99, namespace, entries: [] }),
  )
  const futureReport = store.maintain()
  assert.equal(futureReport.unsupportedIndexesQuarantined, 1)
  assert.equal(futureReport.orphanPagesRecovered, 1)
  assert.equal(JSON.parse(fs.readFileSync(paths.indexFile, 'utf8')).schemaVersion, 1)
  assert.deepEqual(store.getPage(namespace, 'session-3', healthy.params), healthy)
})

test('orphan pages are adopted, orphan files quarantined, temporary files and missing entries cleaned', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile })
  const namespace = makeNamespace()
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  const paths = namespacePaths(root, types, namespace)

  const kept = makeRecord({ sessionId: 'kept', writtenAt: 2000 })
  const missing = makeRecord({ sessionId: 'missing', writtenAt: 1000 })
  assert.equal(store.putPage(kept), true)
  assert.equal(store.putPage(missing), true)

  const orphanRecord = makeRecord({ sessionId: 'orphan', writtenAt: 1500 })
  const orphanKey = lookupKeyFor(types, namespace, orphanRecord)
  const orphanPath = path.join(paths.pagesDir, mod.historyPageFileName(orphanKey))
  fs.writeFileSync(
    orphanPath,
    JSON.stringify({
      kind: mod.HISTORY_PAGE_FILE_KIND,
      schemaVersion: mod.HISTORY_PAGE_STORE_SCHEMA_VERSION,
      namespace,
      lookupKey: orphanKey,
      page: orphanRecord,
      checksum: mod.historyPageChecksum(mod.normalizeHistoryPageRecord(orphanRecord)),
    }),
  )
  fs.writeFileSync(path.join(paths.pagesDir, 'orphan.bin'), 'not a page')
  fs.writeFileSync(path.join(paths.pagesDir, '.tmp-leftover'), 'partial')
  fs.writeFileSync(path.join(paths.dir, '.tmp-index-leftover'), 'partial')

  const missingPath = path.join(paths.pagesDir, mod.historyPageFileName(lookupKeyFor(types, namespace, missing)))
  fs.unlinkSync(missingPath)

  const report = store.maintain()
  assert.equal(report.orphanPagesRecovered, 1)
  assert.equal(report.orphanFilesQuarantined, 1)
  assert.equal(report.missingPageEntriesRemoved, 1)
  assert.equal(report.tempFilesRemoved >= 2, true)
  assert.equal(report.pagesIndexed, 2)
  assert.equal(fs.existsSync(orphanPath), true)
  assert.equal(fs.existsSync(path.join(paths.pagesDir, 'orphan.bin')), false)
  assert.equal(fs.existsSync(missingPath), false)
  assert.deepEqual(store.getPage(namespace, 'orphan', orphanRecord.params), orphanRecord)
  assert.equal(store.getPage(namespace, 'missing', missing.params), undefined)
  const keys = store.listPages(namespace).map((entry) => entry.lookupKey)
  assert.equal(keys.length, 2)
  assert.equal(keys.includes(orphanKey), true)

  const index = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))
  assert.equal(index.entries.some((entry) => entry.originalSessionId === 'missing'), false)
})

test('legacy bare records and legacy indexes migrate to the current envelope and index schema', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile })
  const namespace = makeNamespace()
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  const paths = namespacePaths(root, types, namespace)
  fs.mkdirSync(paths.pagesDir, { recursive: true, mode: 0o700 })

  const bareRecord = makeRecord({ sessionId: 'legacy-bare', writtenAt: 10 })
  delete bareRecord.formatVersion
  bareRecord.version = 1
  const bareKey = lookupKeyFor(types, namespace, bareRecord)
  const barePath = path.join(paths.pagesDir, mod.historyPageFileName(bareKey))
  fs.writeFileSync(barePath, JSON.stringify(bareRecord))

  const envelopeRecord = makeRecord({ sessionId: 'legacy-envelope', writtenAt: 20 })
  const envelopeKey = lookupKeyFor(types, namespace, envelopeRecord)
  const envelopePath = path.join(paths.pagesDir, mod.historyPageFileName(envelopeKey))
  fs.writeFileSync(
    envelopePath,
    JSON.stringify({ namespace, lookupKey: envelopeKey, page: envelopeRecord }),
  )

  fs.writeFileSync(
    paths.indexFile,
    JSON.stringify({ version: 0, namespace, pages: [{ lookupKey: bareKey }] }),
  )

  const report = store.maintain()
  assert.equal(report.indexesMigrated, 1)
  assert.equal(report.pagesMigrated, 2)
  assert.equal(report.orphanPagesRecovered, 2)
  assert.equal(report.pagesIndexed, 2)

  const migratedBare = JSON.parse(fs.readFileSync(barePath, 'utf8'))
  assert.equal(migratedBare.kind, mod.HISTORY_PAGE_FILE_KIND)
  assert.equal(migratedBare.schemaVersion, mod.HISTORY_PAGE_STORE_SCHEMA_VERSION)
  assert.equal(migratedBare.lookupKey, bareKey)
  assert.equal(typeof migratedBare.checksum, 'string')
  assert.equal(migratedBare.page.formatVersion, 1)
  assert.equal(migratedBare.page.originalSessionId, 'legacy-bare')

  const migratedEnvelope = JSON.parse(fs.readFileSync(envelopePath, 'utf8'))
  assert.equal(migratedEnvelope.kind, mod.HISTORY_PAGE_FILE_KIND)
  assert.equal(migratedEnvelope.schemaVersion, mod.HISTORY_PAGE_STORE_SCHEMA_VERSION)
  const migratedIndex = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))
  assert.equal(migratedIndex.kind, mod.HISTORY_PAGE_INDEX_KIND)
  assert.equal(migratedIndex.schemaVersion, mod.HISTORY_PAGE_STORE_SCHEMA_VERSION)
  assert.equal(migratedIndex.entries.length, 2)

  assert.equal(store.getPage(namespace, 'legacy-bare', bareRecord.params).records.length, 1)
  assert.equal(store.getPage(namespace, 'legacy-envelope', envelopeRecord.params).records.length, 1)
})

test('deletion, epoch isolation and purge remove exactly the requested namespaces', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile })
  const oldNamespace = makeNamespace({ pairingEpoch: '1'.repeat(32) })
  const newNamespace = makeNamespace({ pairingEpoch: '2'.repeat(32) })
  const otherServer = makeNamespace({ serverId: 'deadbeef', pairingEpoch: '3'.repeat(32) })
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)

  const oldOne = makeRecord({ namespace: oldNamespace, sessionId: 's1', writtenAt: 1 })
  const oldTwo = makeRecord({ namespace: oldNamespace, sessionId: 's2', writtenAt: 2 })
  const newOne = makeRecord({ namespace: newNamespace, sessionId: 's1', params: {}, writtenAt: 3 })
  const other = makeRecord({ namespace: otherServer, sessionId: 's1', writtenAt: 4 })
  assert.equal(store.putPage(oldOne), true)
  assert.equal(store.putPage(oldTwo), true)
  assert.equal(store.putPage(newOne), true)
  assert.equal(store.putPage(other), true)

  assert.equal(store.getPage(newNamespace, 's1', oldOne.params), undefined)
  assert.equal(store.getPage(oldNamespace, 's1', oldOne.params, { currentNamespace: newNamespace }), undefined)
  assert.deepEqual(store.getPage(oldNamespace, 's1', oldOne.params), oldOne)
  assert.deepEqual(store.getPage(newNamespace, 's1', newOne.params), newOne)

  assert.equal(store.deletePage(oldNamespace, 's1', oldOne.params), true)
  assert.equal(store.deletePage(oldNamespace, 's1', oldOne.params), false)
  assert.equal(store.getPage(oldNamespace, 's1', oldOne.params), undefined)
  assert.equal(store.listPages(oldNamespace).length, 1)

  assert.equal(store.deleteSession(oldNamespace, ['s2', 'unknown']), 1)
  assert.equal(store.listPages(oldNamespace).length, 0)
  assert.equal(store.putPage(oldOne), true)

  const removedFromOld = store.purgeNamespace(oldNamespace)
  assert.equal(removedFromOld, 1)
  assert.equal(fs.existsSync(path.join(root, types.historyNamespaceKey(oldNamespace))), false)
  assert.equal(store.listPages(newNamespace).length, 1, 'other epoch files survive')
  assert.equal(store.listPages(otherServer).length, 1)

  const removedServer = store.deleteServer(oldNamespace.serverId)
  assert.equal(removedServer, 1)
  assert.equal(fs.existsSync(path.join(root, types.historyNamespaceKey(newNamespace))), false)
  assert.equal(store.listPages(otherServer).length, 1)
  assert.equal(store.purgeAll(), 1)
  assert.equal(fs.existsSync(path.join(root, types.historyNamespaceKey(otherServer))), false)
  assert.equal(store.deleteServer('../bad'), 0)
})

test('identical logical page rewrites replace the file and index atomically without leftovers', async (t) => {
  const { store: mod, types } = await loadModules()
  const profile = tempProfile(t)
  const store = mod.createHistoryPageStore({ profileDataDir: profile })
  const namespace = makeNamespace()
  const record = makeRecord({ records: [{ type: 'event', event: { seq: 1, type: 'turn/start' } }] })
  assert.equal(store.putPage(record), true)
  const root = path.join(profile, mod.HISTORY_PAGE_STORE_DIRECTORY)
  const paths = namespacePaths(root, types, namespace)
  const lookupKey = lookupKeyFor(types, namespace, record)
  const pagePath = path.join(paths.pagesDir, mod.historyPageFileName(lookupKey))
  const beforeStat = fs.statSync(paths.indexFile)
  const replacement = {
    ...record,
    records: [{ type: 'event', event: { seq: 2, type: 'turn/end' } }],
    writtenAt: 5000,
  }
  assert.equal(store.putPage(replacement), true)
  const afterStat = fs.statSync(paths.indexFile)
  assert.equal(afterStat.isFile(), true)
  assert.equal(beforeStat.isFile(), true)
  assert.deepEqual(store.getPage(namespace, 'session-1', record.params), replacement)
  assert.equal(store.listPages(namespace).length, 1)
  assert.equal(store.listPages(namespace)[0].writtenAt, 5000)
  assert.deepEqual(
    fs.readdirSync(paths.pagesDir).filter((name) => name.startsWith('.tmp-')),
    [],
  )
  assert.deepEqual(
    fs.readdirSync(paths.dir).filter((name) => name.startsWith('.tmp-')),
    [],
  )
  assert.equal(fs.existsSync(pagePath), true)
  const envelope = JSON.parse(fs.readFileSync(pagePath, 'utf8'))
  assert.equal(envelope.checksum, mod.historyPageChecksum(mod.normalizeHistoryPageRecord(replacement)))
  const index = JSON.parse(fs.readFileSync(paths.indexFile, 'utf8'))
  assert.equal(index.entries.length, 1)
  assert.equal(index.entries[0].checksum, envelope.checksum)
})
