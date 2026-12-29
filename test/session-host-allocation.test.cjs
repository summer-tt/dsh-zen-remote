'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate } = require('node:timers/promises')

for (const path of ['native', 'factory']) test(`${path} validates input before forwarding a blank allocation exactly once`, async t => {
  const { createZenSessionHostProvider } = await import('../src/client/session-host-provider.ts')
  const calls = []
  const host = { hostId: 'peer', label: 'Peer', phase: 'ready', serverId: '12345678', workspaceEpoch: 2,
    draftScope: 'device', observation: 'live', connectBlank: true }
  const expected = 'zr~12345678~created'
  let response = expected
  const handle = createZenSessionHostProvider({ pollMs: 60_000,
    fetchImpl: async () => Response.json({ ok: true, value: { version: 1, hosts: [host] } }),
    async allocateBlank(request) {
      calls.push(request)
      if (response instanceof Error) throw response
      return response
    },
  })
  const stop = handle.provider.hosts.subscribe(() => {})
  t.after(() => { stop(); handle.dispose() })
  await setImmediate()
  const native = handle.provider.resolve('peer')
  let invoke = native.connectBlank.bind(native)
  if (path === 'factory') handle.adapters.register(target => {
    invoke = target.allocateBlank.bind(target)
    return { ...native, ref: target.ref }
  })
  const req = { workspaceId: 'zr~12345678~#2~work', openRequestId: 'first' }
  const signal = new AbortController().signal
  const aborted = AbortSignal.abort()
  const invalid = { code: 'session-host/invalid-request' }
  await assert.rejects(invoke({ ...req, resumeSessionId: 'old' }, aborted), invalid)
  await assert.rejects(invoke({ ...req, openRequestId: '  ' }, aborted), invalid)
  await assert.rejects(invoke({ ...req, workspaceId: 'zr~12345678~#1~old' }, aborted),
    path === 'native' ? { name: 'AbortError' } : { code: 'session-host/target-changed' })
  await assert.rejects(invoke(req, aborted), { name: 'AbortError' })
  if (path === 'factory') {
    await assert.rejects(invoke({ ...req, workspaceId: 'work' }, signal), invalid)
    await assert.rejects(invoke({ ...req, agentPreset: 'preset' }, signal), invalid)
  }
  assert.equal(calls.length, 0)
  const workspaceId = path === 'native' ? 'work' : req.workspaceId
  const value = await invoke({ ...req, workspaceId, hostObservation: 'spoofed', extra: 1 }, signal)
  assert.deepEqual(value, path === 'native' ? { sessionId: expected } : expected)
  assert.deepEqual(calls, [{ ...req, hostObservation: 'live' }])
  for (response of ['zr~87654321~foreign', 'zr~12345678~', 'native']) {
    const before = calls.length
    await assert.rejects(invoke({ ...req, openRequestId: `bad-${before}` }, signal), { code: 'session-host/invalid-result' })
    assert.equal(calls.length, before + 1)
  }
  response = new Error('outcome unknown')
  const before = calls.length
  await assert.rejects(invoke({ ...req, openRequestId: 'failed' }, signal), error => error === response)
  assert.equal(calls.length, before + 1)
})
