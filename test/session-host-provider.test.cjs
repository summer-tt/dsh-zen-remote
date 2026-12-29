'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Context } = require('@deepseek-ai/cordis')

const load = () => import('../src/client/session-host-provider.ts?' + Math.random())

const ROUTE = '/_dsh/zen-remote/client/session-host-directory'
const PROVIDER_ID = 'zen-remote'

const ok = (value) => ({ ok: true, value })
const snapshot = (hosts) => ok({ version: 1, hosts })
const readOk = (value) => ok({ version: 1, value })
const failure = (code, message) => ({ ok: false, error: { code, ...(message === undefined ? {} : { message }) } })

const WORKSPACES_DTO = {
  items: [{
    workspaceId: 'native-ws',
    path: '/srv/project',
    title: 'Project',
    sessionIds: ['native-session-1'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  }],
  archivedSessionIds: [],
  pinnedSessionIds: [],
}
const PRESETS_DTO = {
  presets: [{ id: 'default', isDefault: true, name: 'Default', description: 'Default preset' }],
}
const MODELS_DTO = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  routableProviders: ['deepseek'],
  groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
  failures: [],
}
const PERMISSIONS_DTO = {
  options: [{ value: 'ask', name: 'Ask' }],
  defaultOptions: [{ value: 'ask', name: 'Ask' }],
  defaultPreset: 'ask',
}

function createFetchStub() {
  const requests = []
  const fetchImpl = (url, init = {}) => {
    let resolvePromise
    let rejectPromise
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const request = {
      url,
      method: init.method ?? 'GET',
      headers: init.headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      init,
      signal: init.signal,
      responded: false,
      respond(payload, options = {}) {
        if (request.responded) throw new Error('fetch stub already responded')
        request.responded = true
        resolvePromise({ ok: options.ok ?? true, status: options.status ?? 200, json: async () => payload })
      },
      respondWithDeferredJson(payload, options = {}) {
        if (request.responded) throw new Error('fetch stub already responded')
        request.responded = true
        let releaseJson
        const json = new Promise((resolve) => { releaseJson = resolve })
        resolvePromise({ ok: options.ok ?? true, status: options.status ?? 200, json: () => json })
        return { release: () => releaseJson(payload) }
      },
      fail(error) {
        if (request.responded) throw new Error('fetch stub already responded')
        request.responded = true
        rejectPromise(error)
      },
    }
    requests.push(request)
    return promise
  }
  return { requests, fetchImpl }
}

async function flush() {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(check, label = 'condition') {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function host(hostId, observation, overrides = {}) {
  return { hostId, label: `Host ${hostId.toUpperCase()}`, phase: 'ready', observation, ...overrides }
}

function collect(provider) {
  const snapshots = []
  const unsubscribe = provider.hosts.subscribe(() => {
    snapshots.push(provider.hosts.getSnapshot())
  })
  return { snapshots, unsubscribe, latest: () => provider.hosts.getSnapshot() }
}

function createFakeRegistry() {
  const providers = new Map()
  const registerCalls = []
  return {
    providers,
    registerCalls,
    registerProvider(provider) {
      if (providers.has(provider.id)) throw new Error('duplicate provider')
      providers.set(provider.id, provider)
      registerCalls.push(provider)
      const unsubscribe = provider.hosts.subscribe(() => {})
      let active = true
      return () => {
        if (!active) return
        active = false
        unsubscribe()
        providers.delete(provider.id)
      }
    },
  }
}

function createFakeContext({ present, registry }) {
  const injected = []
  const effects = []
  return {
    ctx: {
      inject(deps, callback) {
        injected.push([...deps])
        if (!present) return undefined
        const scope = {
          get(name) {
            return name === 'sessionHosts' ? registry : undefined
          },
          effect(execute, label) {
            const cleanup = execute()
            effects.push({ label, cleanup })
            return cleanup
          },
        }
        callback(scope)
        return undefined
      },
    },
    injected,
    effects,
  }
}

test('a snapshot with malformed or duplicate Host entries is rejected by the shared strict parser', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([
      host('node-a', 'obs-a'),
      host('node-a', 'obs-b'),
      { hostId: 'node-b', label: 'B', phase: 'bogus', observation: 'obs-b' },
    ]))
    await waitFor(() => collected.latest().phase === 'error', 'error snapshot')
    assert.deepEqual(collected.latest(), {
      phase: 'error',
      error: 'Session host directory returned an invalid snapshot',
    })
    assert.equal(handle.provider.resolve('node-a'), undefined)
    assert.equal(collected.latest().hosts, undefined)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('provider publishes Core-shaped Host entries with connectBlank false and never claims Session or Workspace ownership', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    assert.deepEqual(handle.provider.hosts.getSnapshot(), { phase: 'loading' })
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    assert.equal(stub.requests[0].url, ROUTE)
    assert.equal(stub.requests[0].method, 'GET')
    assert.equal(stub.requests[0].body, undefined)
    assert.equal(stub.requests[0].init.cache, 'no-store')

    stub.requests[0].respond(snapshot([
      host('node-a', 'obs-a'),
      host('node-b', 'obs-b', { label: 'Workstation', phase: 'offline' }),
    ]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready snapshot')
    const published = collected.latest()
    assert.deepEqual(published, {
      phase: 'ready',
      hosts: [
        {
          ref: { providerId: PROVIDER_ID, hostId: 'node-a' },
          label: 'Host NODE-A',
          phase: 'ready',
          generation: 1,
          capabilities: { connectBlank: false },
        },
        {
          ref: { providerId: PROVIDER_ID, hostId: 'node-b' },
          label: 'Workstation',
          phase: 'offline',
          generation: 1,
          capabilities: { connectBlank: false },
        },
      ],
    })
    assert.equal(handle.provider.id, PROVIDER_ID)
    assert.equal(handle.provider.hostForSession?.('zr~aaaaaaaa~session-1'), undefined)
    assert.equal(handle.provider.hostForWorkspace?.('zr~aaaaaaaa~workspace-1'), undefined)
    assert.equal(handle.provider.hostForSession?.('native-session'), undefined)
    assert.equal(handle.provider.resolve('missing'), undefined)
    assert.equal(handle.provider.resolve(''), undefined)
    assert.equal(stub.requests.length, 1, 'no background describe requests')
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('an empty Host list is a ready discovery, not a pending Provider', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([]))
    await waitFor(() => collected.latest().phase === 'ready', 'empty ready snapshot')
    assert.deepEqual(collected.latest(), { phase: 'ready', hosts: [] })
    assert.equal(handle.provider.resolve('node-a'), undefined)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('polling starts only with a subscriber, stops on the last unsubscribe, and ignores a late snapshot from the old poll', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 25 })
  try {
    await flush()
    assert.equal(stub.requests.length, 0, 'no request before subscribe')

    const first = handle.provider.hosts.subscribe(() => {})
    await waitFor(() => stub.requests.length === 1, 'first GET')
    const stale = stub.requests[0]
    first()
    assert.equal(stale.signal.aborted, true, 'unsubscribe aborts the in-flight snapshot')

    const second = handle.provider.hosts.subscribe(() => {})
    await waitFor(() => stub.requests.length === 2, 'second GET')
    stub.requests[1].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => handle.provider.hosts.getSnapshot().phase === 'ready', 'new snapshot ready')

    stale.respond(snapshot([host('stale', 'obs-stale')]))
    await flush()
    assert.deepEqual(handle.provider.hosts.getSnapshot().hosts.map(item => item.ref.hostId), ['node-a'])
    assert.equal(handle.provider.resolve('stale'), undefined)

    t.mock.timers.tick(25)
    await waitFor(() => stub.requests.length === 3, 'poll GET')
    second()
    assert.equal(stub.requests[2].signal.aborted, true)
    t.mock.timers.tick(100)
    await flush()
    assert.equal(stub.requests.length, 3, 'no polling after the last unsubscribe')
  } finally {
    handle.dispose()
  }
})

test('an unchanged observation keeps generation and Adapter while a label change does not abort reads', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    const read = adapter.readWorkspaces(new AbortController().signal)
    await waitFor(() => stub.requests.length === 2, 'workspaces POST')
    assert.equal(stub.requests[1].method, 'POST')

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 3, 'rename poll')
    stub.requests[2].respond(snapshot([host('node-a', 'obs-a', { label: 'Renamed Host' })]))
    await waitFor(() => collected.latest().hosts?.[0]?.label === 'Renamed Host', 'renamed label')

    const info = collected.latest().hosts[0]
    assert.equal(info.generation, 1)
    assert.equal(info.capabilities.connectBlank, false)
    assert.equal(handle.provider.resolve('node-a'), adapter, 'same Adapter for a stable observation')
    assert.equal(stub.requests[1].signal.aborted, false, 'rename does not abort in-flight reads')
    stub.requests[1].respond(readOk(WORKSPACES_DTO))
    assert.deepEqual(await read, WORKSPACES_DTO)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('an observation change retires the previous Adapter and rejects its late result with target-changed', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-1')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const oldAdapter = handle.provider.resolve('node-a')
    assert.ok(oldAdapter)

    const oldRead = oldAdapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 2, 'old models POST')
    const oldRequest = stub.requests[1]

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 3, 'next snapshot GET')
    stub.requests[2].respond(snapshot([host('node-a', 'obs-2')]))
    await waitFor(() => collected.latest().hosts?.[0]?.generation === 2, 'generation 2')

    assert.equal(oldRequest.signal.aborted, true, 'observation change aborts old in-flight read')
    const newAdapter = handle.provider.resolve('node-a')
    assert.ok(newAdapter)
    assert.notEqual(newAdapter, oldAdapter)
    assert.equal(collected.latest().hosts[0].generation, 2)

    oldRequest.respond(readOk({ stale: true }))
    await assert.rejects(oldRead, (error) => error.code === 'session-host/target-changed')
    await assert.rejects(oldAdapter.readWorkspaces(new AbortController().signal), (error) => error.code === 'session-host/target-changed')
    await assert.rejects(
      oldAdapter.connectBlank({ openRequestId: 'open-1', workspaceId: 'native-ws' }, new AbortController().signal),
      (error) => error.code === 'session-host/target-changed',
    )

    const newRead = newAdapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 4, 'new models POST')
    assert.deepEqual(stub.requests[3].body, { version: 1, hostId: 'node-a', observation: 'obs-2', operation: 'models' })
    stub.requests[3].respond(readOk(MODELS_DTO))
    assert.deepEqual(await newRead, MODELS_DTO)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('host removal retires its Adapter and a later reappearance with the same observation gets a new generation', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const firstAdapter = handle.provider.resolve('node-a')
    assert.ok(firstAdapter)

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 2, 'empty poll')
    stub.requests[1].respond(snapshot([]))
    await waitFor(() => collected.latest().hosts?.length === 0, 'host removed')
    assert.equal(handle.provider.resolve('node-a'), undefined)
    await assert.rejects(firstAdapter.readWorkspaces(new AbortController().signal), (error) => error.code === 'session-host/target-changed')

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 3, 'reappear poll')
    stub.requests[2].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().hosts?.length === 1, 'host reappeared')
    assert.equal(collected.latest().hosts[0].generation, 2)
    assert.notEqual(handle.provider.resolve('node-a'), firstAdapter)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('snapshot failures report error while retaining the last valid Hosts for display, then recover', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 2, 'HTTP failure poll')
    stub.requests[1].respond(failure('forbidden'), { ok: false, status: 403 })
    await waitFor(() => collected.latest().phase === 'error', 'error snapshot')
    assert.equal(collected.latest().error, 'forbidden')
    assert.equal(collected.latest().hosts?.length, 1)
    assert.equal(collected.latest().hosts[0].generation, 1)
    assert.equal(handle.provider.resolve('node-a'), adapter, 'last valid entry remains resolvable for display')

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 3, 'malformed snapshot poll')
    stub.requests[2].respond(ok({ version: 2, hosts: [] }))
    await waitFor(
      () => collected.latest().phase === 'error' && collected.latest().error !== 'forbidden',
      'malformed snapshot error',
    )
    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 4, 'recovery poll')
    stub.requests[3].respond(snapshot([host('node-a', 'obs-b')]))
    await waitFor(() => collected.latest().phase === 'ready', 'recovered ready')
    assert.equal(collected.latest().hosts[0].generation, 2)
    assert.notEqual(handle.provider.resolve('node-a'), adapter)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('an initial snapshot failure reports error without Hosts and still polls again', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(failure('remote-unsupported'), { ok: false, status: 501 })
    await waitFor(() => collected.latest().phase === 'error', 'initial error')
    assert.deepEqual(collected.latest(), { phase: 'error', error: 'remote-unsupported' })
    assert.equal(handle.provider.resolve('node-a'), undefined)

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 2, 'retry GET')
    stub.requests[1].respond(snapshot([]))
    await waitFor(() => collected.latest().phase === 'ready', 'recovered empty')
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('each read posts the strict versioned operation and unwraps the native DTO value', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    const cases = [
      ['readWorkspaces', [], 'workspaces', WORKSPACES_DTO, { version: 1, hostId: 'node-a', observation: 'obs-a', operation: 'workspaces' }],
      ['readAgentPresets', [], 'agentPresets', PRESETS_DTO, { version: 1, hostId: 'node-a', observation: 'obs-a', operation: 'agentPresets' }],
      ['readModels', [], 'models', MODELS_DTO, { version: 1, hostId: 'node-a', observation: 'obs-a', operation: 'models' }],
      ['readPermissions', ['native-ws'], 'permissions', PERMISSIONS_DTO, { version: 1, hostId: 'node-a', observation: 'obs-a', operation: 'permissions', workspaceId: 'native-ws' }],
    ]
    for (const [method, args, operation, dto, expectedBody] of cases) {
      const before = stub.requests.length
      const promise = adapter[method](...args, new AbortController().signal)
      await waitFor(() => stub.requests.length === before + 1, `${operation} POST`)
      const request = stub.requests[before]
      assert.equal(request.url, ROUTE)
      assert.equal(request.method, 'POST')
      assert.equal(request.headers['Content-Type'], 'application/json')
      assert.deepEqual(request.body, expectedBody)
      request.respond(readOk(dto))
      assert.deepEqual(await promise, dto)
    }
    assert.equal(stub.requests.some(request => request.method === 'POST' && request.body.operation === 'describe'), false)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('ordinary read failures preserve error codes and do not retire the observation', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    const badVersion = adapter.readWorkspaces(new AbortController().signal)
    await waitFor(() => stub.requests.length === 2, 'bad version POST')
    stub.requests[1].respond(ok({ version: 2, value: WORKSPACES_DTO }))
    await assert.rejects(badVersion, (error) => error.code === 'session-host/invalid-result')
    assert.equal(handle.provider.resolve('node-a'), adapter)

    const missingValue = adapter.readAgentPresets(new AbortController().signal)
    await waitFor(() => stub.requests.length === 3, 'missing value POST')
    stub.requests[2].respond(ok({ version: 1 }))
    await assert.rejects(missingValue, (error) => error.code === 'session-host/invalid-result')
    assert.equal(handle.provider.resolve('node-a'), adapter)

    const offline = adapter.readAgentPresets(new AbortController().signal)
    await waitFor(() => stub.requests.length === 4, 'offline POST')
    stub.requests[3].respond(failure('remote-offline', 'The selected Host is not ready'), { ok: false, status: 503 })
    await assert.rejects(offline, (error) => error.code === 'remote-offline')
    assert.equal(handle.provider.resolve('node-a'), adapter)

    const timeout = adapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 5, 'timeout POST')
    stub.requests[4].respond(failure('request-timeout', 'The host read timed out'), { ok: false, status: 504 })
    await assert.rejects(timeout, (error) => error.code === 'request-timeout')
    assert.equal(handle.provider.resolve('node-a'), adapter)

    const unsupported = adapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 6, 'unsupported POST')
    stub.requests[5].respond(failure('remote-unsupported', 'Missing method'), { ok: false, status: 501 })
    await assert.rejects(unsupported, (error) => error.code === 'remote-unsupported')
    assert.equal(handle.provider.resolve('node-a'), adapter)

    const success = adapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 7, 'successful POST')
    assert.equal(stub.requests[6].body.observation, 'obs-a')
    stub.requests[6].respond(readOk(MODELS_DTO))
    assert.deepEqual(await success, MODELS_DTO)
    assert.equal(handle.provider.resolve('node-a'), adapter)
    assert.equal(collected.latest().hosts[0].generation, 1)

    const before = stub.requests.length
    await assert.rejects(adapter.readPermissions('', new AbortController().signal), (error) => error.code === 'session-host/invalid-request')
    assert.equal(stub.requests.length, before, 'invalid Workspace id is rejected before any request')
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('read results are validated against the requested operation and reject another operation DTO', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    const mismatches = [
      ['readWorkspaces', [], PERMISSIONS_DTO],
      ['readAgentPresets', [], MODELS_DTO],
      ['readModels', [], WORKSPACES_DTO],
      ['readPermissions', ['native-ws'], PRESETS_DTO],
    ]
    for (const [method, args, wrongDto] of mismatches) {
      const before = stub.requests.length
      const promise = adapter[method](...args, new AbortController().signal)
      await waitFor(() => stub.requests.length === before + 1, `${method} mismatch POST`)
      stub.requests[before].respond(readOk(wrongDto))
      await assert.rejects(promise, (error) => error.code === 'session-host/invalid-result')
      assert.equal(handle.provider.resolve('node-a'), adapter, `${method} mismatch does not retire the observation`)
    }

    const beforeNonObject = stub.requests.length
    const nonObject = adapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === beforeNonObject + 1, 'non-object value POST')
    stub.requests[beforeNonObject].respond(readOk([]))
    await assert.rejects(nonObject, (error) => error.code === 'session-host/invalid-result')
    assert.equal(handle.provider.resolve('node-a'), adapter)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('409 host-observation-changed retires the observation, fences parallel old responses, ignores stale snapshots, and recovers with the new observation', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-1')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const oldAdapter = handle.provider.resolve('node-a')
    assert.ok(oldAdapter)

    const first = oldAdapter.readWorkspaces(new AbortController().signal)
    await waitFor(() => stub.requests.length === 2, 'first POST')
    const second = oldAdapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 3, 'second POST')
    const delayed = stub.requests[2].respondWithDeferredJson(readOk(MODELS_DTO))

    stub.requests[1].respond(failure('host-observation-changed', 'The selected Host connection changed'), { ok: false, status: 409 })
    await assert.rejects(
      first,
      (error) => error.code === 'host-observation-changed' && error.message === 'The selected Host connection changed',
    )
    assert.equal(stub.requests[2].signal.aborted, true, 'parallel old request is fenced by the retired Adapter')
    assert.equal(handle.provider.resolve('node-a'), undefined)
    assert.deepEqual(handle.provider.hosts.getSnapshot(), { phase: 'ready', hosts: [] })

    delayed.release()
    await assert.rejects(second, (error) => error.code === 'session-host/target-changed')
    await assert.rejects(oldAdapter.readWorkspaces(new AbortController().signal), (error) => error.code === 'session-host/target-changed')
    await assert.rejects(
      oldAdapter.connectBlank({ openRequestId: 'open-1', workspaceId: 'native-ws' }, new AbortController().signal),
      (error) => error.code === 'session-host/target-changed',
    )

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 4, 'stale observation snapshot GET')
    stub.requests[3].respond(snapshot([host('node-a', 'obs-1')]))
    await flush()
    assert.equal(handle.provider.resolve('node-a'), undefined, 'late snapshot with the retired observation cannot revive the Adapter')
    assert.deepEqual(handle.provider.hosts.getSnapshot().hosts, [])

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 5, 'new observation snapshot GET')
    stub.requests[4].respond(snapshot([host('node-a', 'obs-2')]))
    await waitFor(() => collected.latest().hosts?.length === 1, 'recovered host')
    const newAdapter = handle.provider.resolve('node-a')
    assert.ok(newAdapter)
    assert.notEqual(newAdapter, oldAdapter)
    assert.equal(collected.latest().hosts[0].generation, 2)
    assert.equal(collected.latest().hosts[0].phase, 'ready')

    t.mock.timers.tick(20)
    await waitFor(() => stub.requests.length === 6, 'late old observation snapshot GET')
    stub.requests[5].respond(snapshot([host('node-a', 'obs-1')]))
    await flush()
    assert.equal(handle.provider.resolve('node-a'), newAdapter, 'an older snapshot cannot drop the new observation Adapter')
    assert.equal(collected.latest().hosts?.length, 1)
    assert.equal(collected.latest().hosts[0].generation, 2)

    const read = newAdapter.readModels(new AbortController().signal)
    await waitFor(() => stub.requests.length === 7, 'new observation POST')
    assert.equal(stub.requests[6].body.observation, 'obs-2')
    stub.requests[6].respond(readOk(MODELS_DTO))
    assert.deepEqual(await read, MODELS_DTO)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

for (const mode of ['shared drafts', 'legacy native creation']) test(`${mode} provider binds creation to the observed Host, workspace epoch and preset`, async t => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const calls = []
  const sessionId = 'zr~12345678~S1'
  const workspaceId = 'zr~12345678~#1~W1'
  const handle = createZenSessionHostProvider({
    fetchImpl: stub.fetchImpl, pollMs: 60_000,
    renderIcon: id => `glyph-${id}`,
    allocateBlank: async (request, signal) => { calls.push({ request, signal }); return sessionId },
  })
  const collected = collect(handle.provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  await waitFor(() => stub.requests.length === 1)
  stub.requests[0].respond(snapshot([host('node-a', 'obs-a', {
    serverId: '12345678', workspaceEpoch: 1, connectBlank: true,
    ...(mode === 'shared drafts' ? { draftScope: 'device-a' } : { nativeCreate: true }),
  })]))
  await waitFor(() => ['ready', 'error'].includes(collected.latest().phase))
  assert.equal(collected.latest().phase, 'ready')
  assert.equal(collected.latest().hosts[0].capabilities.connectBlank, true)
  assert.equal(collected.latest().hosts[0].icon, 'glyph-12345678')
  const adapter = handle.provider.resolve('node-a')
  assert.equal(adapter.draftScope, mode === 'shared drafts' ? 'device-a' : undefined)
  const signal = new AbortController().signal
  const request = { workspaceId: 'W1', openRequestId: 'open-1', agentPreset: 'coder' }
  assert.equal((await adapter.connectBlank(request, signal)).sessionId, sessionId)
  assert.deepEqual(calls[0].request, { workspaceId, openRequestId: 'open-1', agentPreset: 'zr~12345678~coder', hostObservation: 'obs-a' })
  assert.equal(handle.provider.hostForSession(sessionId), 'node-a')
  assert.equal(handle.provider.hostForSession('zr~87654321~S1'), undefined)
  assert.equal(handle.provider.hostForWorkspace(workspaceId), 'node-a')
  assert.equal(handle.provider.hostForWorkspace('zr~12345678~#2~W1'), undefined)
  await assert.rejects(adapter.connectBlank({ ...request, resumeSessionId: 'S2' }, signal))
  await assert.rejects(adapter.connectBlank({ ...request, workspaceId: 'zr~87654321~W1' }, signal))
  await assert.rejects(adapter.connectBlank({ ...request, workspaceId: 'zr~12345678~#2~W1' }, signal))
  await assert.rejects(adapter.connectBlank({ ...request, agentPreset: 'zr~87654321~coder' }, signal))
  await assert.rejects(adapter.connectBlank(request, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(calls.length, 1)
})

test('shared draft provider virtualizes all directory identities and restores native workspace for permission reads', async t => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const allocate = []
  const handle = createZenSessionHostProvider({
    fetchImpl: stub.fetchImpl, pollMs: 60_000,
    renderWorkspaceAdder: (serverId, signal, props) => ({ serverId, signal, props }),
    allocateBlank: async request => { allocate.push(request); return 'zr~12345678~S1' },
  })
  const collected = collect(handle.provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  await waitFor(() => stub.requests.length === 1)
  stub.requests[0].respond(snapshot([host('node-a', 'obs-1', {
    serverId: '12345678', workspaceEpoch: 3, draftScope: 'device-a', connectBlank: true,
  })]))
  await waitFor(() => collected.latest().phase === 'ready')
  const adapter = handle.provider.resolve('node-a')
  assert.equal(adapter.draftScope, 'device-a')
  const added = []
  const adder = adapter.renderWorkspaceAdder({ onAdded: id => added.push(id) })
  assert.equal(adder.serverId, '12345678')
  adder.props.onAdded('new-ws')
  assert.deepEqual(added, ['zr~12345678~#3~new-ws'])
  const signal = new AbortController().signal
  const respond = async (pending, count, data) => {
    await waitFor(() => stub.requests.length === count)
    stub.requests[count - 1].respond(readOk(data))
    return pending
  }
  const native = { ...WORKSPACES_DTO, pinnedSessionIds: ['native-session-1'], archivedSessionIds: ['native-session-2'] }
  const workspaces = await respond(adapter.readWorkspaces(signal), 2, native)
  const workspaceId = 'zr~12345678~#3~native-ws'
  assert.equal(workspaces.items[0].workspaceId, workspaceId)
  assert.deepEqual(workspaces.items[0].sessionIds, ['zr~12345678~native-session-1'])
  assert.deepEqual(workspaces.pinnedSessionIds, ['zr~12345678~native-session-1'])
  assert.deepEqual(workspaces.archivedSessionIds, ['zr~12345678~native-session-2'])
  const presets = await respond(adapter.readAgentPresets(signal), 3, PRESETS_DTO)
  const agentPreset = 'zr~12345678~default'
  assert.equal(presets.presets[0].id, agentPreset)
  const catalog = await respond(adapter.readModels(signal), 4, MODELS_DTO)
  assert.deepEqual(catalog.default, { provider: 'zr~12345678~deepseek', model: 'deepseek-chat' })
  assert.equal(catalog.groups[0].id, catalog.default.provider)
  assert.deepEqual(catalog.routableProviders, [catalog.default.provider])
  assert.deepEqual(await respond(adapter.readPermissions(workspaceId, signal), 5, PERMISSIONS_DTO), PERMISSIONS_DTO)
  assert.equal(stub.requests[4].body.workspaceId, 'native-ws')
  await adapter.connectBlank({ workspaceId, agentPreset, openRequestId: 'open-3' }, signal)
  assert.deepEqual(allocate, [{ workspaceId, agentPreset, openRequestId: 'open-3', hostObservation: 'obs-1' }])
  await assert.rejects(adapter.connectBlank({ workspaceId: 'zr~12345678~#1~native-ws', openRequestId: 'old' }, signal))
  assert.equal(allocate.length, 1)
})

test('shared draft provider rejects late opens after a pairing change and never accepts another server ID', async t => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const first = Promise.withResolvers()
  const calls = []
  const handle = createZenSessionHostProvider({
    fetchImpl: stub.fetchImpl, pollMs: 20,
    allocateBlank: async (request, signal) => {
      calls.push({ request, signal })
      return calls.length === 1 ? first.promise : 'zr~87654321~S2'
    },
  })
  const collected = collect(handle.provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  const row = observation => host('node-a', observation, {
    serverId: '12345678', workspaceEpoch: 0, draftScope: observation, connectBlank: true,
  })
  await waitFor(() => stub.requests.length === 1)
  stub.requests[0].respond(snapshot([row('obs-1')]))
  await waitFor(() => ['ready', 'error'].includes(collected.latest().phase))
  assert.equal(collected.latest().phase, 'ready')
  const request = { workspaceId: 'W1', openRequestId: 'open-1' }
  const signal = new AbortController().signal
  const rejected = assert.rejects(handle.provider.resolve('node-a').connectBlank(request, signal))
  await waitFor(() => calls.length === 1)
  assert.equal(calls[0].request.workspaceId, 'zr~12345678~W1')
  t.mock.timers.tick(20)
  await waitFor(() => stub.requests.length === 2)
  stub.requests[1].respond(snapshot([row('obs-2')]))
  await waitFor(() => collected.latest().hosts?.[0]?.generation === 2)
  first.resolve('zr~12345678~S1')
  await rejected
  await assert.rejects(handle.provider.resolve('node-a').connectBlank({ ...request, openRequestId: 'open-2' }, signal))
  assert.equal(calls.length, 2)
})

test('connectBlank rejects legacy directory entries with unsupported and never issues a request', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)
    const before = stub.requests.length
    await assert.rejects(
      adapter.connectBlank(
        { openRequestId: 'open-1', workspaceId: 'native-ws', resumeSessionId: 'native-session', agentPreset: 'default' },
        new AbortController().signal,
      ),
      (error) => error.code === 'session-host/unsupported',
    )
    assert.equal(stub.requests.length, before)
    assert.equal(collected.latest().hosts[0].capabilities.connectBlank, false)
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('caller cancellation rejects before fetch and fences a late response that ignores the abort signal', async () => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    const already = new AbortController()
    already.abort()
    const before = stub.requests.length
    await assert.rejects(adapter.readWorkspaces(already.signal), (error) => error.code === 'session-host/aborted')
    assert.equal(stub.requests.length, before)

    const controller = new AbortController()
    const pending = adapter.readModels(controller.signal)
    await waitFor(() => stub.requests.length === before + 1, 'models POST')
    const request = stub.requests[before]
    controller.abort()
    assert.equal(request.signal.aborted, true)
    request.respond(readOk({ late: true }))
    await assert.rejects(pending, (error) => error.code === 'session-host/aborted')
  } finally {
    collected.unsubscribe()
    handle.dispose()
  }
})

test('provider disposal aborts in-flight reads, retires Adapters, and stops snapshot polling', async (t) => {
  const { createZenSessionHostProvider } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 20 })
  const collected = collect(handle.provider)
  try {
    await waitFor(() => stub.requests.length === 1, 'initial GET')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => collected.latest().phase === 'ready', 'ready')
    const adapter = handle.provider.resolve('node-a')
    assert.ok(adapter)

    const pending = adapter.readAgentPresets(new AbortController().signal)
    await waitFor(() => stub.requests.length === 2, 'agentPresets POST')
    handle.dispose()
    assert.equal(stub.requests[1].signal.aborted, true)
    assert.equal(handle.provider.resolve('node-a'), undefined)
    stub.requests[1].respond(readOk({ late: true }))
    await assert.rejects(pending, (error) => error.code === 'session-host/disposed')
    await assert.rejects(adapter.readWorkspaces(new AbortController().signal), (error) => error.code === 'session-host/disposed')

    t.mock.timers.tick(200)
    await flush()
    assert.equal(stub.requests.length, 2)
    collected.unsubscribe()
  } finally {
    handle.dispose()
  }
})

test('old Core without sessionHosts never mounts the Provider and issues zero directory requests', async () => {
  const { registerZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const fake = createFakeContext({ present: false })
  registerZenSessionHostProvider(fake.ctx, { fetchImpl: stub.fetchImpl, pollMs: 1 })
  await flush()
  assert.deepEqual(fake.injected, [['sessionHosts']])
  assert.equal(fake.effects.length, 0)
  assert.equal(stub.requests.length, 0)
  assert.equal(stub.requests.some(request => request.url === ROUTE), false)
})

test('only a unique Zen-validated target can narrow ownership with a synchronous boolean', async t => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const { provider } = handle
  let collected = collect(provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  const meta = { serverId: '12345678', workspaceEpoch: 4, connectBlank: true, draftScope: 'paired' }
  const current = host('a', 'obs', meta)
  const workspace = 'zr~12345678~#4~work'
  const session = 'zr~12345678~session'
  stub.requests[0].respond(snapshot([current]))
  await waitFor(() => collected.latest().phase === 'ready')
  const fallback = provider.resolve('a')
  const calls = []
  let decision = true
  const off = handle.adapters.register(target => ({ ...fallback, ref: target.ref,
    ownsWorkspace(id) { calls.push([this.ref.hostId, 'workspace', id]); return decision },
    ownsSession(id) { calls.push([this.ref.hostId, 'session', id]); return decision },
  }))
  for (const invalid of ['work', 'zr~11111111~#4~work', 'zr~12345678~#3~work', 'zr~12345678~#4~',
    'zr~12345678~#4~#4~work', 'zr~12345678~#4~zr~12345678~work']) {
    assert.equal(provider.hostForWorkspace(invalid), undefined)
  }
  for (const invalid of ['session', 'zr~12345678~', 'zr~12345678~zr~12345678~session']) {
    assert.equal(provider.hostForSession(invalid), undefined)
  }
  assert.deepEqual(calls, [])
  assert.equal(provider.hostForWorkspace(workspace), 'a')
  assert.equal(provider.hostForSession(session), 'a')
  assert.deepEqual(calls, [['a', 'workspace', workspace], ['a', 'session', session]])
  for (decision of [false, undefined, null, 1, 'true', Promise.resolve(true)]) {
    assert.equal(provider.hostForWorkspace(workspace), undefined)
    assert.equal(provider.hostForSession(session), undefined)
  }
  decision = true
  const before = calls.length
  collected.unsubscribe()
  collected = collect(provider)
  stub.requests.at(-1).respond(snapshot([current, host('b', 'other', meta)]))
  await waitFor(() => collected.latest().hosts?.length === 2)
  assert.equal(provider.hostForWorkspace(workspace), undefined)
  assert.equal(provider.hostForSession(session), undefined)
  assert.equal(calls.length, before)
  off()
  assert.equal(provider.hostForWorkspace(workspace), undefined)
})

test('missing ownership methods preserve legacy behavior, thrown checks and self-removal refuse ownership', async t => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const { provider } = handle
  const collected = collect(provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  stub.requests[0].respond(snapshot([host('a', 'obs', {
    serverId: '12345678', workspaceEpoch: 0, connectBlank: true, nativeCreate: true,
  })]))
  await waitFor(() => collected.latest().phase === 'ready')
  const legacy = provider.resolve('a')
  const workspace = 'zr~12345678~work'
  const session = 'zr~12345678~session'
  const remove = handle.adapters.register(target => ({ ...legacy, ref: target.ref,
    ownsWorkspace() { throw new Error('stale') },
  }))
  assert.equal(provider.hostForWorkspace(workspace), undefined)
  assert.equal(provider.hostForSession(session), 'a')
  remove()
  const off = handle.adapters.register(target => ({ ...legacy, ref: target.ref,
    ownsSession() { off(); return true },
  }))
  assert.equal(provider.hostForWorkspace(workspace), 'a')
  assert.equal(provider.hostForSession(session), undefined)
  assert.equal(provider.hostForSession(session), 'a')
})

test('factory rollback leaves the current adapter live and stale removal cannot displace a successor', async t => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  const collected = collect(handle.provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  const entry = host('node-a', 'obs-a', { serverId: '12345678', workspaceEpoch: 0, draftScope: 'device-a', connectBlank: true })
  stub.requests[0].respond(snapshot([entry]))
  await waitFor(() => collected.latest().phase === 'ready')
  const current = () => handle.provider.resolve('node-a')
  const first = current()
  let candidate
  assert.throws(() => handle.adapters.register(target => { candidate = target; throw new Error('broken factory') }), /broken factory/)
  assert.equal(candidate.signal.aborted, true)
  assert.equal(current(), first)
  const off = handle.adapters.register(target => ({ ...first, ref: target.ref }))
  assert.throws(() => handle.adapters.register(() => first), /unavailable/)
  off()
  const off2 = handle.adapters.register(target => ({ ...first, ref: target.ref }))
  const replacement = current()
  off()
  assert.equal(current(), replacement)
  off2()
  assert.notEqual(current(), replacement)
  assert.equal(stub.requests.length, 1)
})

test('failed factory during discovery restores built-in allocation and retires captured capabilities', async t => {
  const { createZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  let attempts = 0
  const handle = createZenSessionHostProvider({ fetchImpl: stub.fetchImpl, pollMs: 60_000,
    allocateBlank: async () => { attempts++; return 'zr~12345678~created' } })
  let failed
  handle.adapters.register(target => { failed = target; throw new Error('bad factory') })
  const collected = collect(handle.provider)
  t.after(() => { collected.unsubscribe(); handle.dispose() })
  stub.requests[0].respond(snapshot([host('node-a', 'obs', { serverId: '12345678', workspaceEpoch: 0, draftScope: 'device-a', connectBlank: true })]))
  await waitFor(() => collected.latest().phase === 'ready')
  const request = { workspaceId: 'zr~12345678~work', openRequestId: 'first' }
  const signal = new AbortController().signal
  assert.equal(failed.signal.aborted, true)
  await assert.rejects(failed.allocateBlank(request, signal))
  assert.equal(attempts, 0)
  assert.equal((await handle.provider.resolve('node-a').connectBlank(request, signal)).sessionId, 'zr~12345678~created')
  assert.equal(attempts, 1)
})

test('a gateway shell does not poll the local-owner route even when Core provides sessionHosts', async () => {
  const { registerZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const registry = createFakeRegistry()
  const fake = createFakeContext({ present: true, registry })
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { hasAttribute: (name) => name === 'data-lan-device' } },
  })
  try {
    registerZenSessionHostProvider(fake.ctx, { fetchImpl: stub.fetchImpl, pollMs: 1 })
    await flush()
    assert.equal(fake.injected.length, 0)
    assert.equal(registry.providers.size, 0)
    assert.equal(stub.requests.length, 0)
  } finally {
    if (descriptor === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', descriptor)
  }
})

test('registered Provider is unregistered and retired when its injected fiber effect unloads', async () => {
  const { registerZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const registry = createFakeRegistry()
  const fake = createFakeContext({ present: true, registry })
  registerZenSessionHostProvider(fake.ctx, { fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  try {
    assert.deepEqual(fake.injected, [['sessionHosts']])
    assert.equal(fake.effects.length, 1)
    assert.equal(registry.providers.size, 1)
    const provider = registry.providers.get(PROVIDER_ID)
    assert.ok(provider)

    await waitFor(() => stub.requests.length === 1, 'GET started by Registry subscription')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => provider.hosts.getSnapshot().phase === 'ready', 'ready through registry')
    const adapter = provider.resolve('node-a')
    assert.ok(adapter)

    fake.effects[0].cleanup()
    assert.equal(registry.providers.size, 0)
    assert.equal(provider.resolve('node-a'), undefined)
    await assert.rejects(adapter.readWorkspaces(new AbortController().signal), (error) => error.code === 'session-host/disposed')
  } finally {
    for (const effect of fake.effects) {
      try { effect.cleanup() } catch {}
    }
  }
})

test('registerProvider failure disposes the handle instead of leaking a Provider', async () => {
  const { registerZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const registry = {
    registerProvider() {
      throw new Error('duplicate provider')
    },
  }
  const fake = createFakeContext({ present: true, registry })
  assert.throws(() => registerZenSessionHostProvider(fake.ctx, { fetchImpl: stub.fetchImpl, pollMs: 1 }), /duplicate provider/)
  assert.equal(fake.effects.length, 0)
  await flush()
  assert.equal(stub.requests.length, 0)
})

for (const capable of [true, false]) test(`shared draft provider uses the registered Cordis sessions service (allocation available: ${capable})`, async t => {
  const { registerZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const registry = createFakeRegistry()
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const calls = []
  root.provide('sessions', capable ? {
    calls,
    async allocateBlank(request) { this.calls.push(request); return 'zr~12345678~S1' },
  } : {})
  root.provide('sessionHosts', registry)
  await root.plugin({ name: 'zen-provider-allocation', apply(ctx) {
    registerZenSessionHostProvider(ctx, { fetchImpl: stub.fetchImpl, pollMs: 60_000 })
  } }).await()
  await waitFor(() => stub.requests.length === 1)
  stub.requests[0].respond(snapshot([host('node-a', 'obs-a', {
    serverId: '12345678', workspaceEpoch: 0, draftScope: 'device-a', connectBlank: true,
  })]))
  const provider = registry.providers.get(PROVIDER_ID)
  await waitFor(() => provider.hosts.getSnapshot().phase === 'ready')
  assert.equal(provider.hosts.getSnapshot().hosts[0].capabilities.connectBlank, capable)
  const open = provider.resolve('node-a').connectBlank({ workspaceId: 'work', openRequestId: 'open-1' }, new AbortController().signal)
  if (capable) {
    assert.equal((await open).sessionId, 'zr~12345678~S1')
    assert.deepEqual(calls, [{ workspaceId: 'zr~12345678~work', hostObservation: 'obs-a', openRequestId: 'open-1' }])
  } else {
    await assert.rejects(open, { code: 'session-host/unsupported' })
    assert.deepEqual(calls, [])
  }
})

test('real Cordis: old Core starts no request, a late sessionHosts service mounts the Provider, and service removal unloads it', async (t) => {
  const { registerZenSessionHostProvider } = await load()
  const stub = createFetchStub()
  const registry = createFakeRegistry()
  const root = new Context()
  const fiber = root.plugin({
    name: 'zen-browser-provider-fixture',
    apply(ctx) {
      registerZenSessionHostProvider(ctx, { fetchImpl: stub.fetchImpl, pollMs: 60_000 })
    },
  })
  await fiber.await()
  try {
    await flush()
    assert.equal(stub.requests.length, 0, 'old Core has no sessionHosts and issues zero directory requests')
    assert.equal(registry.providers.size, 0)

    const removeService = root.provide('sessionHosts', registry)
    await flush()
    assert.equal(registry.providers.size, 1)
    assert.equal(registry.registerCalls[0].id, PROVIDER_ID)
    await waitFor(() => stub.requests.length === 1, 'GET after Registry appears')
    stub.requests[0].respond(snapshot([host('node-a', 'obs-a')]))
    await waitFor(() => registry.registerCalls[0].hosts.getSnapshot().phase === 'ready', 'ready via Cordis fiber')
    const provider = registry.providers.get(PROVIDER_ID)
    const adapter = provider.resolve('node-a')
    assert.ok(adapter)

    await removeService()
    await flush()
    assert.equal(registry.providers.size, 0, 'service removal unloads the injected fiber and unregisters the Provider')
    assert.equal(provider.resolve('node-a'), undefined)
    await assert.rejects(adapter.readWorkspaces(new AbortController().signal), (error) => error.code === 'session-host/disposed')
  } finally {
    await root.fiber.dispose()
  }
})
