'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Context } = require('@deepseek-ai/cordis')
const vm = require('node:vm')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const source = readFileSync(resolve(process.env.REMOTE_ENHANCE_ROOT, 'lib/client.js'), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))

function loadPlugin(root) {
  let plugin
  vm.runInNewContext(source, { AbortSignal, window: { __ModuleLoader__: { load(entry) {
    assert.equal(entry.id, 'remote-enhance')
    plugin = { name: entry.id, ...entry.factory() }
  } } } })
  return root.plugin(plugin)
}

for (const path of ['native', 'factory', 'plugin']) for (const first of ['caller', 'target']) {
  test(`${path} keeps cancellation priority when ${first} aborts first and allocation returns late`, async t => {
    const { createZenSessionHostProvider } = await import('../../src/client/session-host-provider.ts')
    const root = new Context()
    const pending = Promise.withResolvers()
    const calls = []
    const host = { hostId: 'node', label: 'node', observation: 'obs', phase: 'ready', serverId: '12345678',
      draftScope: 'paired', workspaceEpoch: 4, connectBlank: true }
    const handle = createZenSessionHostProvider({ pollMs: 60_000,
      allocateBlank(request, signal) { calls.push({ request, signal }); return pending.promise },
      fetchImpl: async () => Response.json({ ok: true, value: { version: 1, hosts: [host] } }),
    })
    const stop = handle.provider.hosts.subscribe(() => {})
    t.after(async () => { stop(); handle.dispose(); await root.fiber.dispose() })
    await tick()
    let target
    root.provide('zenSessionHostAdapters', { version: 1, register(factory) {
      return handle.adapters.register(value => { target = value; return factory(value) })
    } })
    const plugin = path === 'native' ? undefined : loadPlugin(root)
    if (plugin) await plugin.await()
    const adapter = handle.provider.resolve('node')
    const controller = new AbortController()
    const callerError = new DOMException('cancelled by waiter', 'AbortError')
    const req = { workspaceId: 'zr~12345678~#4~work', agentPreset: 'zr~12345678~preset', openRequestId: 'one' }
    const result = path === 'factory' ? target.allocateBlank(req, controller.signal) : adapter.connectBlank(req, controller.signal)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].request, { ...req, hostObservation: 'obs' })
    if (first === 'caller') controller.abort(callerError)
    if (plugin) await plugin.dispose()
    else await loadPlugin(root).await()
    assert.notEqual(handle.provider.resolve('node'), adapter)
    if (first === 'target') controller.abort(callerError)
    assert.equal(calls[0].signal.aborted, true)
    pending.resolve('zr~12345678~late')
    if (path === 'native' || first === 'target') await assert.rejects(result, { code: 'session-host/target-changed' })
    else await assert.rejects(result, error => error === callerError)
    assert.equal(calls.length, 1)
  })
}

for (const early of [true, false]) test(`real remote-enhance ${early ? 'before' : 'after'} Zen: stable provider, one subscription and no repeated writes`, { timeout: 5000 }, async t => {
  const { registerZenSessionHostProvider } = await import('../../src/client/session-host-provider.ts')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  let registrations = 0, subscriptions = 0, gets = 0, iconCalls = 0
  let provider, added, plugin
  const writes = []
  const wait = Promise.withResolvers()
  const icon = {}
  const signal = new AbortController().signal
  const req = { workspaceId: 'zr~12345678~#4~work', openRequestId: 'first', agentPreset: 'zr~12345678~preset' }
  root.provide('sessions', { async allocateBlank(request, lifetime) {
    writes.push({ request, lifetime })
    return writes.length === 1 ? wait.promise : 'zr~12345678~ready'
  } })
  root.provide('sessionHosts', { registerProvider(value) {
    assert.equal(value.id, 'zen-remote')
    provider = value
    registrations++
    subscriptions++
    const stop = value.hosts.subscribe(() => {})
    return () => { stop(); subscriptions-- }
  } })
  if (early) {
    plugin = loadPlugin(root)
    await plugin.await()
  }
  const zen = root.plugin({ name: 'zen-fixture', apply(ctx) {
    registerZenSessionHostProvider(ctx, {
      pollMs: 60_000,
      renderIcon() { iconCalls++; return icon },
      renderWorkspaceAdder(serverId, lifetime, props) {
        assert.equal(serverId, '12345678')
        assert.equal(lifetime.aborted, false)
        props.onAdded('new')
        return 'picker'
      },
      async fetchImpl(url, init) {
        if (init.method === 'POST') {
          const body = JSON.parse(init.body)
          assert.equal(body.observation, 'obs')
          assert.equal(body.operation, 'workspaces')
          return Response.json({ ok: true, value: { version: 1, value: {
            items: [{ workspaceId: 'work', title: 'work', path: '/work', sessionIds: ['s'], createdAt: '2026-01-01', updatedAt: '2026-01-02' }],
            archivedSessionIds: [], pinnedSessionIds: [],
          } } })
        }
        gets++
        return Response.json({ ok: true, value: { version: 1, hosts: [{ hostId: 'node', label: 'node',
          observation: 'obs', serverId: '12345678', workspaceEpoch: 4, draftScope: 'paired', phase: 'ready', connectBlank: true }] } })
      },
    })
  } })
  await zen.await()
  await tick()
  const info = () => provider.hosts.getSnapshot().hosts[0]
  const adapter = () => provider.resolve('node')
  const original = adapter()
  const firstGeneration = info().generation
  if (!early) {
    plugin = loadPlugin(root)
    await plugin.await()
    await tick()
    assert.notEqual(adapter(), original)
    assert.ok(info().generation > firstGeneration)
    await assert.rejects(original.connectBlank(req, signal))
  }
  const active = adapter()
  assert.equal(active.draftScope, 'paired')
  assert.equal(info().icon, icon)
  assert.equal(active.renderWorkspaceAdder({ onAdded: id => { added = id } }), 'picker')
  assert.equal(added, 'zr~12345678~#4~new')
  const rows = await active.readWorkspaces(signal)
  assert.equal(rows.items[0].workspaceId, req.workspaceId)
  assert.equal(rows.items[0].sessionIds[0], 'zr~12345678~s')
  await assert.rejects(active.connectBlank({ ...req, workspaceId: 'zr~12345678~#3~work' }, signal))
  const pending = active.connectBlank(req, signal)
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].request, { ...req, hostObservation: 'obs' })
  const generation = info().generation
  await plugin.dispose()
  await tick()
  assert.ok(info().generation > generation)
  assert.equal(writes[0].lifetime.aborted, true)
  wait.resolve('zr~12345678~late')
  await assert.rejects(pending)
  assert.equal(writes.length, 1)
  const fallback = adapter()
  assert.notEqual(fallback, active)
  assert.equal((await fallback.connectBlank({ ...req, openRequestId: 'second' }, signal)).sessionId, 'zr~12345678~ready')
  const reload = loadPlugin(root)
  await reload.await()
  await tick()
  assert.notEqual(adapter(), fallback)
  assert.equal(writes.length, 2)
  assert.equal(registrations, 1)
  assert.equal(subscriptions, 1)
  assert.equal(gets, 1)
  assert.equal(iconCalls, 1)
  await zen.dispose()
  assert.equal(subscriptions, 0)
  assert.equal(adapter(), undefined)
})

test('real adapter loses ownership and in-flight results on withdrawal and reconnects at the new epoch', async t => {
  const { createZenSessionHostProvider } = await import('../../src/client/session-host-provider.ts')
  const root = new Context()
  const pending = Promise.withResolvers()
  let hosts = []
  let failure = false
  const handle = createZenSessionHostProvider({ pollMs: 60_000, async fetchImpl(url, init) {
    if (init.method === 'POST') return pending.promise
    if (failure) throw new Error('offline')
    return Response.json({ ok: true, value: { version: 1, hosts } })
  } })
  const { provider } = handle
  const current = () => provider.resolve('node')
  let stop = () => {}
  t.after(async () => { stop(); await root.fiber.dispose(); handle.dispose() })
  root.provide('sessionHosts', {
    forWorkspace: id => provider.resolve(provider.hostForWorkspace(id)),
    forSession: id => provider.resolve(provider.hostForSession(id)),
  })
  root.provide('zenSessionHostAdapters', handle.adapters)
  const plugin = loadPlugin(root)
  await plugin.await()
  const peer = { hostId: 'node', label: 'node', phase: 'ready', observation: 'obs' }
  const remote = { ...peer, serverId: '12345678', workspaceEpoch: 4, draftScope: 'paired', connectBlank: true }
  const workspace = 'zr~12345678~#4~work'
  const session = 'zr~12345678~s'
  async function refresh(entries) {
    stop()
    hosts = entries
    stop = provider.hosts.subscribe(() => {})
    await tick()
  }
  await refresh([remote])
  const active = current()
  const enhanced = typeof active.ownsSession === 'function'
  assert.equal(typeof active.ownsWorkspace === 'function', enhanced)
  if (process.env.EXPECT_OWNERSHIP) assert.equal(enhanced, process.env.EXPECT_OWNERSHIP === 'yes')
  t.diagnostic(`adapter ownership methods: ${enhanced ? 'present' : 'absent'}`)
  assert.equal(provider.hostForWorkspace(workspace), 'node')
  assert.equal(provider.hostForSession(session), 'node')
  failure = true
  await refresh([remote])
  assert.equal(provider.hosts.getSnapshot().phase, 'error')
  assert.equal(provider.hostForSession(session), enhanced ? undefined : 'node')
  failure = false
  await refresh([remote])
  assert.equal(provider.hostForSession(session), 'node')
  const read = current().readWorkspaces(new AbortController().signal)
  await refresh([peer])
  assert.equal(provider.hostForWorkspace(workspace), undefined)
  assert.equal(provider.hostForSession(session), undefined)
  if (enhanced) assert.equal(active.ownsSession(session), false)
  pending.resolve(Response.json({ ok: true, value: { version: 1, value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } } }))
  await assert.rejects(read, { code: 'session-host/target-changed' })
  await refresh([{ ...remote, workspaceEpoch: 5, draftScope: 'repaired' }])
  assert.equal(provider.hostForWorkspace(workspace), undefined)
  assert.equal(provider.hostForWorkspace('zr~12345678~#5~work'), 'node')
  assert.equal(provider.hostForSession(session), 'node')
  assert.equal(current().draftScope, 'repaired')
  const repaired = current()
  await refresh([{ ...remote, workspaceEpoch: 5, draftScope: 'rotated' }])
  assert.equal(current().draftScope, 'rotated')
  assert.notEqual(current(), repaired)
  if (enhanced) assert.equal(repaired.ownsSession(session), false)
  const rotated = current()
  await refresh([{ ...remote, workspaceEpoch: 6, draftScope: 'rotated' }])
  assert.notEqual(current(), rotated)
  assert.equal(provider.hostForWorkspace('zr~12345678~#5~work'), undefined)
  const live = current()
  await plugin.dispose()
  if (enhanced) assert.equal(live.ownsWorkspace('zr~12345678~#6~work'), false)
  assert.equal(provider.hostForWorkspace('zr~12345678~#6~work'), 'node')
  await refresh([])
  assert.equal(provider.hostForSession(session), undefined)
})
