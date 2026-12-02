import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerAsyncCompact } from '../src/client/async-compact.ts'

const remote = { sessionId: 'zr~abcd1234~session-remote' }
const accepted = operationId => Response.json({ ok: true, value: { accepted: true, operationId } })
const status = (operationId, value) => Response.json({ ok: true, value: { operationId, ...value } })
const refused = (code, status) => Response.json({ ok: false, error: { code } }, { status })

function fixture(t, reply, { enabled = true } = {}) {
  const notices = []
  const calls = []
  const nativeCalls = []
  const disposers = []
  let attachments = []
  let decoration
  let dictionaries
  let stateShape = 'full'
  const input = {
    get state() {
      if (stateShape === 'missing') return undefined
      if (stateShape === 'partial') return { getSnapshot: () => ({}) }
      return { getSnapshot: () => ({ attachmentIds: attachments }) }
    },
    notify: (level, text) => notices.push([level, text]),
  }
  const services = {
    commandUi: { decorate: d => { decoration = d; return () => { decoration = undefined } } },
    sessions: { scope: id => id === remote.sessionId ? { get: () => ({ input: { for: () => input } }) } : undefined },
    remote: { commands: { execute: async (...args) => {
      nativeCalls.push(args)
      return { ok: true, value: { result: { kind: 'success' } } }
    } } },
  }
  const ctx = {
    inject: (_services, fn) => { if (enabled) fn(ctx) },
    effect: fn => disposers.push(fn()),
    get: name => services[name],
    locale: {
      register: (_ns, dict) => { dictionaries = dict; return () => {} },
      bind: () => (key, values) => dictionaries.en[key].replace('{code}', values?.code ?? ''),
    },
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/_dsh/zen-remote/client/compact')
    assert.equal(init.method, 'POST')
    const body = JSON.parse(init.body)
    calls.push(body)
    return reply(body)
  })
  t.after(() => { for (const dispose of disposers.reverse()) dispose() })
  registerAsyncCompact(ctx)
  return {
    notices,
    calls,
    nativeCalls,
    decoration,
    setAttachments(value) { attachments = value },
    breakInputState(shape = 'missing') { stateShape = shape },
  }
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve))
}

test('the optional decoration only handles remote bare compact without attachments', t => {
  const f = fixture(t, () => assert.fail('no request expected'))
  assert.equal(f.decoration.name, 'compact')
  assert.equal(f.decoration.ui.kind, 'action')
  assert.equal(f.decoration.available({ sessionId: 'session-local' }), false)
  assert.equal(f.decoration.available(remote), true)
  f.setAttachments(['attachment'])
  assert.equal(f.decoration.available(remote), false)
  f.setAttachments([])
  assert.equal(f.decoration.available(remote), true)
})

test('older Core can leave the optional child injection unmounted', t => {
  const f = fixture(t, () => assert.fail('no request expected'), { enabled: false })
  assert.equal(f.decoration, undefined)
})

test('an accepted remote operation gets an acknowledgement and only logs its final result through Core', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, ({ action, requestId }) => action === undefined
    ? accepted(requestId)
    : status(requestId, { status: 'failed', commandId: 'cmd-native' }))
  assert.equal(f.decoration.ui.run(remote), undefined)
  await flush()
  assert.deepEqual(f.notices, [['info', 'The Host accepted the compact request. Its result will appear in the conversation.']])
  assert.match(f.calls[0].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  t.mock.timers.tick(500)
  await flush()
  assert.deepEqual(f.calls[1], { ...f.calls[0], action: 'status' })
  assert.equal(f.notices.length, 1)
  assert.deepEqual(f.nativeCalls, [])
})

test('a known old Host uses the native command, while a generic refusal never falls back', async t => {
  let code = 'async-compact-unsupported'
  const f = fixture(t, () => refused(code, 409))
  f.decoration.ui.run(remote)
  await flush()
  assert.deepEqual(f.nativeCalls, [[remote.sessionId, '/compact', []]])
  code = 'compact-already-running'
  f.decoration.ui.run(remote)
  await flush()
  assert.equal(f.nativeCalls.length, 1)
  assert.deepEqual(f.notices, [['error', 'The Host did not accept the compact request (compact-already-running).']])
})

test('a lost receipt only reads the same operation ID and never resubmits or runs native compact', async t => {
  const f = fixture(t, ({ action }) => {
    if (action === undefined) throw new TypeError('network lost')
    return refused('async-compact-unsupported', 409)
  })
  f.decoration.ui.run(remote)
  await flush()
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[1], { ...f.calls[0], action: 'status' })
  assert.equal(f.nativeCalls.length, 0)
  assert.deepEqual(f.notices, [['error', 'Could not confirm whether the Host accepted the compact request. Check the conversation before trying again.']])
})

test('an admission failure without a native command is surfaced through the composer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, ({ action, requestId }) => action === undefined
    ? accepted(requestId)
    : status(requestId, { status: 'failed', code: 'compact-unavailable' }))
  f.decoration.ui.run(remote)
  await flush()
  t.mock.timers.tick(500)
  await flush()
  assert.deepEqual(f.notices.at(-1), ['error', 'Compaction could not start (compact-unavailable).'])
})

test('an older Core without a readable input state declines the decoration instead of claiming it', t => {
  const f = fixture(t, () => assert.fail('no request expected'))
  assert.equal(f.decoration.available(remote), true)
  // The shape an older Core publishes: the facade exists, its state store does not.
  f.breakInputState()
  assert.equal(f.decoration.available(remote), false, 'an unreadable attachment count must not claim the command')
  f.breakInputState('partial')
  assert.equal(f.decoration.available(remote), false, 'a store without attachmentIds is equally unreadable')
})
