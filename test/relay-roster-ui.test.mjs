import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../src/client/client-config.ts'
import { readSessionSync, requestSessionSync, isStale, startSessionSync } from '../src/client/session-sync.ts'
import { zh, en } from '../src/client/locales.ts'

const route = '/_dsh/zen-remote/client/session-sync'
const serverId = 'aabbccdd'
const minute = 60_000
function page(t, { role = 'peer', hidden = false, status = 200, ids = [`zr~${serverId}~one`], protocol = 'https:' } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100 })
  const window = Object.assign(new EventTarget(), { setInterval, clearInterval, location: { protocol } })
  const document = Object.assign(new EventTarget(), { hidden })
  const calls = []
  const refreshes = []
  const fixture = { role, status, ids, calls, refreshes }
  const fetch = async (url, init) => {
    calls.push({ url, body: init.body && JSON.parse(init.body), signal: init.signal, method: init.method })
    return fixture.response ?? Response.json({ ok: true, requested: 1 }, { status: fixture.status })
  }
  Object.assign(globalThis, { window, document })
  t.mock.method(globalThis, 'fetch', fetch)
  const stop = startSessionSync({ list: { getSnapshot: () => ({ ids: fixture.ids }) }, refresh: async () => { refreshes.push(Date.now()) } }, async () => fixture.role)
  t.after(() => {
    stop()
    delete globalThis.document
    delete globalThis.window
  })
  return Object.assign(fixture, {
    stop,
    async advance(ms) { t.mock.timers.tick(ms); await flush() },
    async hidden(value) {
      document.hidden = value
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
    },
    async event(name) { window.dispatchEvent(new Event(name)); await flush() },
  })
}

test('desktop sends gateway-online immediately even when hidden, independently of session sync', async t => {
  const p = page(t, { protocol: 'dsh-app:', hidden: true })
  const gateway = '/_dsh/zen-remote/client/gateway-online'
  await p.event('offline')
  await p.event('online')
  assert.deepEqual(p.calls.map(c => [c.method, c.url]), [['POST', gateway]])
  await p.hidden(false)
  assert.deepEqual(p.calls.map(c => c.url), [gateway, route])
  await p.event('online')
  assert.equal(p.calls.filter(c => c.url === gateway && c.method === 'POST').length, 2)
  p.stop()
  const count = p.calls.length
  await p.event('online')
  assert.equal(p.calls.length, count)
})

test('foreground checks use only the lightweight POST, pause in background and dispose all listeners', async t => {
  const p = page(t)
  await p.advance(minute - 1)
  assert.equal(p.calls.length, 0)
  await p.advance(1)
  await p.hidden(true)
  await p.advance(10 * minute)
  assert.equal(p.calls.length, 1)
  await p.hidden(false)
  await p.event('online')
  await p.advance(minute)
  p.stop()
  await p.event('online')
  await p.event(CLIENT_CONFIG_CHANGED_EVENT)
  await p.hidden(false)
  await p.advance(minute)
  assert.deepEqual(p.calls.map(c => c.body), ['periodic', 'visible', 'online', 'periodic'].map(reason => ({ reason })))
  assert.ok(p.calls.every(c => c.url === route))
  assert.deepEqual(p.refreshes, [])
})

test('a hidden client defers network recovery and cancels the pending check on disposal', async t => {
  const p = page(t, { hidden: true, role: 'client' })
  const pending = Promise.withResolvers()
  p.response = pending.promise
  await p.event('online')
  await p.advance(6 * minute)
  assert.equal(p.calls.length, 0)
  await p.hidden(false)
  await p.advance(minute)
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].body.reason, 'online')
  p.stop()
  assert.equal(p.calls[0].signal.aborted, true)
  pending.resolve(Response.json({}, { status: 403 }))
  await flush()
  assert.deepEqual(p.refreshes, [])
})

test('offline aborts the old check and reconnect rearms both an immediate and a scheduled check', async t => {
  const p = page(t)
  const pending = Promise.withResolvers()
  p.response = pending.promise
  await p.advance(minute)
  await p.event('offline')
  assert.equal(p.calls[0].signal.aborted, true)
  await p.advance(minute)
  assert.equal(p.calls.length, 1)
  delete p.response
  await p.event('online')
  pending.resolve(Response.json({}, { status: 404 }))
  await flush()
  await p.advance(minute)
  assert.deepEqual(p.calls.map(c => c.body.reason), ['periodic', 'online', 'periodic'])
})

test('the host role stays quiet and an old client route stops after one probe until reconfigured', async t => {
  const p = page(t, { role: 'host', status: 404 })
  await p.advance(minute)
  await p.event('online')
  assert.equal(p.calls.length, 0)
  p.role = 'client'
  await p.event(CLIENT_CONFIG_CHANGED_EVENT)
  await p.event('online')
  await p.advance(10 * minute)
  assert.equal(p.calls.length, 1)
  assert.deepEqual(p.refreshes, [])
  p.status = 200
  await p.event(CLIENT_CONFIG_CHANGED_EVENT)
  assert.equal(p.calls.length, 2)
})

test('a gateway refusal uses the public catalog at 5 min, 60 s on resume and on network recovery', async t => {
  const p = page(t, { status: 403 })
  for (let i = 0; i < 4; i++) await p.advance(minute)
  assert.equal(p.refreshes.length, 0)
  await p.advance(minute)
  assert.equal(p.refreshes.length, 1)
  await p.hidden(true)
  await p.advance(minute - 1)
  await p.hidden(false)
  assert.equal(p.refreshes.length, 1)
  await p.hidden(true)
  await p.advance(1)
  await p.hidden(false)
  await p.event('online')
  assert.equal(p.refreshes.length, 3)
  assert.equal(p.calls.length, 1)
})

test('a gateway can recover even when the catalog has lost every remote row', async t => {
  const p = page(t, { status: 403, ids: ['session-local'] })
  await p.event('online')
  assert.equal(p.refreshes.length, 1)
  await p.advance(5 * minute)
  assert.equal(p.refreshes.length, 2)
  assert.equal(p.calls.length, 1)
})

test('manual sync scopes, diagnostics, 30s stale threshold and unsupported routes', async t => {
  const row = { serverId, displayName: 'Host A', state: 'retrying', lastSuccessAt: 10, count: 0, failedSince: 100, lastError: 'offline', nextRetryAt: 5000 }
  const calls = []
  let response = () => Response.json({ ok: true, servers: [row, { state: 'bogus' }] })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, route)
    assert.equal(init.cache, 'no-store')
    if (init.method === 'POST') {
      assert.equal(init.headers['content-type'], 'application/json')
      calls.push(JSON.parse(init.body))
    }
    return response()
  })
  const { signal } = new AbortController()
  assert.deepEqual(await readSessionSync(signal), [row])
  assert.equal(isStale(row, 30_099), false)
  assert.equal(isStale(row, 30_100), true)
  assert.equal(isStale({ ...row, state: 'ready' }, 60_000), false)
  response = () => Response.json({ ok: true, requested: 0 })
  assert.equal(await requestSessionSync(signal, 'manual'), 0)
  response = () => Response.json({ ok: true, requested: 1 })
  assert.equal(await requestSessionSync(signal, 'manual', serverId), 1)
  assert.deepEqual(calls, [{ reason: 'manual' }, { reason: 'manual', serverId }])
  response = () => new Response('<html>', { headers: { 'content-type': 'text/html' } })
  assert.equal(await readSessionSync(signal), null)
  response = () => new Response(null, { status: 403 })
  assert.equal(await readSessionSync(signal), null)
  response = () => new Response(null, { status: 503 })
  await assert.rejects(requestSessionSync(signal, 'manual'))
  for (const key of Object.keys(zh).filter(key => key.startsWith('sync.'))) {
    assert.ok(en[key] && zh[key])
    assert.deepEqual(en[key].match(/\{\w+\}/g), zh[key].match(/\{\w+\}/g))
  }
})
