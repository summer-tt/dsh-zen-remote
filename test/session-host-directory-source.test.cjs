'use strict'
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { test } = require('node:test')
const { createClientHandler } = require('../lib/client-routes.js')
const { RelayError } = require('../lib/relay-client.js')
const { createSessionHostDirectorySource } = require('../lib/session-host-directory-source.js')
const { SESSION_HOST_DIRECTORY_ROUTE } = require('../lib/session-host-directory-wire.js')

const capabilities = { workspaces: true, agentPresets: true, models: false, permissions: true, connectBlank: false }
const described = { version: 1, capabilities }
const workspace = { version: 1, value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
const defaultPermission = { value: 'standard', name: 'Standard' }
const permissions = { version: 1, value: { options: [defaultPermission], defaultOptions: [defaultPermission], defaultPreset: 'standard' } }
const caller = () => new AbortController().signal

function fixture() {
  const entries = new Map()
  const peers = new Map()
  const calls = []
  const virtual = new Set()
  const pool = {
    entries: () => Array.from(entries.values()),
    getByEntryId: id => entries.get(id),
    isVirtual: id => virtual.has(id),
  }
  const directory = createSessionHostDirectorySource(pool, id => peers.get(id))
  function add(id, overrides = {}, remote = {}) {
    const pairingEpoch = '1'.repeat(32)
    const client = {
      state: 'online',
      authenticatedCredentialsIdentity: {},
      pairingEpoch,
      handshakeInfo: { serverId: 'a51ca51c' },
      route: (_namespace, method, args) => method === 'describe' ? described : args.operation === 'permissions' ? permissions : workspace,
      invoke(namespace, method, args, signal) {
        calls.push({ id, namespace, method, args, signal })
        return Promise.resolve(client.route(namespace, method, args, signal))
      },
      ...remote,
    }
    const row = {
      entryId: id,
      serverId: 'a51ca51c',
      serverUrl: 'https://paired.invalid',
      pairingEpoch,
      serverName: `Name ${id}`,
      displayName: `Name ${id}`,
      client,
      ...overrides,
    }
    entries.set(id, row)
    return row
  }
  function address(hostId, operation = 'workspaces', extra = {}) {
    const row = directory.snapshot().hosts.find(item => item.hostId === hostId)
    assert.ok(row, `observed ${hostId}`)
    return { version: 1, operation, hostId, observation: row.observation, ...extra }
  }
  return { directory, entries, peers, calls, virtual, add, address }
}

test('shared draft directory exposes capability only after negotiation and separates replacement pairings', () => {
  const f = fixture()
  const entry = f.add('selected', {}, { handshakeInfo: { serverId: 'a51ca51c', sharedDraftsVersion: 1 } })
  const current = () => f.directory.snapshot().hosts[0]
  const first = current()
  assert.equal(first.connectBlank, true)
  assert.equal(first.serverId, entry.serverId)
  assert.ok(Number.isSafeInteger(first.workspaceEpoch))
  assert.ok(typeof first.draftScope === 'string' && first.draftScope.length > 0)
  assert.equal(current().draftScope, first.draftScope)
  const previous = f.directory.draftRoute(entry.serverId, entry.client, first.observation)
  assert.equal(previous.aborted, false)
  entry.historyPairingReplacing = true
  f.directory.notePoolEvent('selected')
  assert.equal(previous.aborted, true)
  assert.notEqual(current().connectBlank, true)
  delete entry.historyPairingReplacing
  entry.pairingEpoch = entry.client.pairingEpoch = '2'.repeat(32)
  entry.client.authenticatedCredentialsIdentity = {}
  f.directory.notePoolEvent('selected')
  const replacement = current()
  assert.equal(replacement.connectBlank, true)
  assert.notEqual(replacement.draftScope, first.draftScope)
  assert.notEqual(replacement.observation, first.observation)
  assert.throws(() => f.directory.draftRoute(entry.serverId, entry.client, first.observation), { code: 'host-observation-changed' })
  const active = f.directory.draftRoute(entry.serverId, entry.client, replacement.observation)
  delete entry.client.handshakeInfo.sharedDraftsVersion
  f.directory.notePoolEvent('selected')
  assert.equal(active.aborted, true)
  assert.notEqual(current().connectBlank, true)
  assert.equal(f.calls.length, 0)
})

test('selected Host directory does not connect to or wait for unrelated Hosts', async () => {
  const f = fixture()
  const delayed = Promise.withResolvers()
  f.add('test-a', {}, { route: () => delayed.promise })
  f.add('test-b')
  f.add('test-c', { serverName: undefined, displayName: 'https://should-not-be-exposed.invalid' }, { state: 'offline' })
  const listing = f.directory.snapshot()
  assert.deepEqual(listing.hosts.map(row => row.phase), ['ready', 'ready', 'offline'])
  assert.equal(listing.hosts[2].label, 'a51ca51c')
  assert.equal(f.calls.length, 0)
  for (const row of listing.hosts) {
    assert.deepEqual(Object.keys(row).sort(), ['hostId', 'label', 'observation', 'phase'])
    assert.match(row.observation, /^[0-9a-f]{32}$/u)
  }
  const pending = f.directory.invoke(f.address('test-a', 'describe'), caller())
  try {
    assert.deepEqual(await f.directory.invoke(f.address('test-b'), caller()), workspace)
    assert.deepEqual(await f.directory.invoke(f.address('test-b', 'permissions', { workspaceId: 'example-workspace' }), caller()), permissions)
    assert.deepEqual(f.calls.map(({ id, namespace, method, args }) => ({ id, namespace, method, args })), [
      { id: 'test-a', namespace: 'zenSessionHostDirectory', method: 'describe', args: { version: 1 } },
      { id: 'test-b', namespace: 'zenSessionHostDirectory', method: 'read', args: { version: 1, operation: 'workspaces' } },
      { id: 'test-b', namespace: 'zenSessionHostDirectory', method: 'read', args: { version: 1, operation: 'permissions', workspaceId: 'example-workspace' } },
    ])
    await assert.rejects(f.directory.invoke(f.address('test-c'), caller()), { code: 'remote-offline' })
    assert.equal(f.calls.length, 3)
  } finally {
    delayed.resolve(described)
  }
  assert.deepEqual(await pending, described)
})

test('only names can change without retiring an observation; offline/online between GETs still retires it', async () => {
  const f = fixture()
  const selected = f.add('selected')
  const other = f.add('other')
  const initial = f.address('selected')
  const initialOther = f.address('other')
  selected.displayName = selected.serverName = 'Renamed'
  f.directory.notePoolEvent('selected')
  assert.equal(f.directory.snapshot().hosts[0].label, 'Renamed')
  assert.deepEqual(f.address('selected'), initial)
  selected.client.state = 'offline'
  f.directory.notePoolEvent('selected')
  selected.client.state = 'online'
  f.directory.notePoolEvent('selected')
  assert.notEqual(f.address('selected').observation, initial.observation)
  await assert.rejects(f.directory.invoke(initial, caller()), { code: 'host-observation-changed' })
  assert.equal(f.calls.length, 0)
  assert.deepEqual(f.address('other'), initialOther)
  assert.deepEqual(await f.directory.invoke(initialOther, caller()), workspace)
  assert.equal(other.client.state, 'online')
})

test('pairing replacement aborts admitted reads and rejects late results even if transport finishes', async () => {
  const f = fixture()
  const delayed = Promise.withResolvers()
  const selected = f.add('picked', {}, { route: () => delayed.promise })
  const initial = f.address('picked')
  const pending = f.directory.invoke(initial, caller())
  selected.historyPairingReplacing = true
  f.directory.notePoolEvent('picked')
  assert.equal(f.calls[0].signal.aborted, true)
  delete selected.historyPairingReplacing
  selected.pairingEpoch = selected.client.pairingEpoch = '2'.repeat(32)
  selected.client.authenticatedCredentialsIdentity = {}
  delayed.resolve(workspace)
  await assert.rejects(pending, { code: 'host-observation-changed' })
  assert.notEqual(f.address('picked').observation, initial.observation)
  await assert.rejects(f.directory.invoke(initial, caller()), { code: 'host-observation-changed' })
  assert.equal(f.calls.length, 1)
})

test('peer ready requires the currently authenticated mux; replacing a peer session expires the observation', async () => {
  const f = fixture()
  f.virtual.add('remote')
  const entry = f.add('remote', { serverId: 'remote' })
  const fingerprint = 'a'.repeat(64)
  assert.equal(f.directory.snapshot().hosts[0].phase, 'offline')
  await assert.rejects(f.directory.invoke(f.address('remote'), caller()), { code: 'remote-offline' })
  f.peers.set('remote', { session: Symbol(), fingerprint })
  const active = f.address('remote')
  assert.deepEqual(await f.directory.invoke(active, caller()), workspace)
  f.peers.set('remote', { session: Symbol(), fingerprint })
  await assert.rejects(f.directory.invoke(active, caller()), { code: 'host-observation-changed' })
  entry.client.authenticatedCredentialsIdentity = undefined
  assert.equal(f.directory.snapshot().hosts[0].phase, 'unavailable')
  await assert.rejects(f.directory.invoke(f.address('remote'), caller()), { code: 'remote-offline' })
  assert.equal(f.calls.length, 1)
})

test('caller cancellation, entry removal and row disposal reject reads from retired observations', async () => {
  const f = fixture()
  const reads = Array.from({ length: 3 }, () => Promise.withResolvers())
  const options = { route: () => reads.shift().promise }
  f.add('picked', {}, options)
  const first = f.address('picked')
  const controller = new AbortController()
  const cancelled = reads[0]
  const pending = f.directory.invoke(first, controller.signal)
  controller.abort()
  assert.equal(f.calls[0].signal.aborted, true)
  cancelled.resolve(workspace)
  await assert.rejects(pending, { name: 'AbortError' })

  const removed = reads[0]
  const old = f.directory.invoke(first, caller())
  f.entries.delete('picked')
  f.directory.notePoolEvent('picked')
  assert.equal(f.calls[1].signal.aborted, true)
  removed.resolve(workspace)
  await assert.rejects(old, { code: 'host-observation-changed' })

  const disposed = reads[0]
  f.add('picked', {}, options)
  const address = f.address('picked')
  assert.notEqual(address.observation, first.observation)
  const final = f.directory.invoke(address, caller())
  f.directory.dispose()
  assert.equal(f.calls[2].signal.aborted, true)
  disposed.resolve(workspace)
  await assert.rejects(final, { code: 'host-observation-changed' })
  assert.deepEqual(f.directory.snapshot(), { version: 1, hosts: [] })
})

test('unknown or extra request fields are refused before transport; unsupported target never falls back', async () => {
  const f = fixture()
  const row = f.add('only')
  const address = f.address('only')
  for (const body of [
    { ...address, operation: 'connectBlank' },
    { ...address, operation: 'models', workspaceId: 'example-workspace' },
    { ...address, method: 'list' },
    { ...address, version: 2 },
    { ...address, observation: 'nope' },
    { ...address, operation: 'permissions', workspaceId: 'zr~a51ca51c~example-workspace' },
  ]) await assert.rejects(f.directory.invoke(body, caller()), { code: 'bad-request' })
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.directory.invoke({ ...address, hostId: 'other' }, caller()), { code: 'host-observation-changed' })
  row.client.route = () => { throw new RelayError('forbidden-method', undefined, 403) }
  await assert.rejects(f.directory.invoke(address, caller()), { code: 'remote-unsupported', status: 501 })
  assert.equal(f.calls.length, 1)
  row.client.route = () => { throw new RelayError('workspace-not-found', undefined, 404) }
  const permissionAddress = f.address('only', 'permissions', { workspaceId: 'missing' })
  await assert.rejects(f.directory.invoke(permissionAddress, caller()), { code: 'workspace-not-found', status: 404 })
  row.client.route = () => workspace
  await assert.rejects(f.directory.invoke(permissionAddress, caller()), { code: 'bad-response', status: 502 })
  row.client.route = () => ({ ...described, capabilities: { ...capabilities, connectBlank: true } })
  await assert.rejects(f.directory.invoke(f.address('only', 'describe'), caller()), { code: 'bad-response' })
})

test('owner-only HTTP admission and origin checks precede directory work', async t => {
  const f = fixture()
  f.add('picked')
  let admission = { peer: { principal: { kind: 'owner' } } }
  const handler = createClientHandler({ admit: () => admission, getRowConfig: () => ({}), sessionHostDirectory: f.directory })
  const server = createServer((req, res) => { void handler(req, res) }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error))))
  const base = `http://127.0.0.1:${server.address().port}`
  const url = `${base}${SESSION_HOST_DIRECTORY_ROUTE}`
  const body = JSON.stringify(f.address('picked'))
  async function call(headers = {}, address = url, method = 'POST') {
    const response = await fetch(address, { method, headers, ...(method === 'POST' ? { body } : {}) })
    const value = await response.json()
    return { status: response.status, value }
  }

  admission = { rejection: 401 }
  assert.equal((await call()).status, 401)
  admission = { peer: { principal: { kind: 'shared' } } }
  assert.equal((await call({}, url, 'GET')).value.error.code, 'forbidden')
  admission = { peer: { principal: { kind: 'owner' } } }
  assert.equal((await call({ 'x-zen-remote-via': 'gateway' })).value.error.code, 'via-gateway')
  assert.equal((await call({ Origin: 'https://different.invalid' })).value.error.code, 'origin-rejected')
  assert.equal((await call({}, `${url}?other=1`)).value.error.code, 'bad-request')
  assert.equal((await call({}, url, 'GET')).value.value.hosts.length, 1)
  assert.equal(f.calls.length, 0)
  assert.deepEqual(await call({ Origin: base }), { status: 200, value: { ok: true, value: workspace } })
  assert.equal(f.calls.length, 1)

  const selected = f.entries.get('picked').client
  for (const [code, status] of [['offline', 503], ['request-timeout', 504]]) {
    selected.route = () => { throw new RelayError(code, 'target diagnostic not for Browser') }
    assert.deepEqual(await call(), { status, value: { ok: false, error: { code } } })
  }
  selected.route = () => workspace
  assert.deepEqual(await call(), { status: 200, value: { ok: true, value: workspace } })
  assert.equal(f.calls.length, 4)

  const authorised = new AbortController()
  admission = { peer: { principal: { kind: 'owner' }, signal: authorised.signal } }
  const delivered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  selected.route = () => { delivered.resolve(); return finish.promise }
  const pending = call({ Origin: base })
  await delivered.promise
  authorised.abort()
  assert.equal(f.calls[4].signal.aborted, true)
  finish.resolve(workspace)
  assert.deepEqual(await pending, { status: 403, value: { ok: false, error: { code: 'forbidden' } } })
})
