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
