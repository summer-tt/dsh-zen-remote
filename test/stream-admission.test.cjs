'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createRelayClient, RelayError } = require('../lib/relay-client.js')
const { StreamAdmission, readStreamRefusal, streamFailureInfo, streamRetryDelay } = require('../lib/stream-admission.js')

const serverId = '1234abcd'
const device = 'private-device'
const minima = { '$zr/events': 6, 'session/control': 2, 'workspace/follow': 2, 'session/follow': 3 }

function admit(quota, endpoint, n, id = device) {
  return Array.from({ length: n }, () => {
    const ticket = quota.acquire(id, endpoint)
    assert.equal(ticket.ok, true, `expected a free slot for ${endpoint}`)
    return ticket
  })
}

test('35 ordinary streams still leave all 13 guaranteed openings available, including event reopen overlap', () => {
  let now = 0
  const refusals = []
  const quota = new StreamAdmission(serverId, () => 48, r => refusals.push(r), () => now)
  const first = admit(quota, 'job/list', 1)[0]
  now = 150
  admit(quota, 'job/list', 34)
  now = 300
  const { details } = quota.acquire(device, 'job/listMany')
  assert.deepEqual(details, {
    reason: 'reserved-capacity', activeStreams: 35, limit: 48, reserved: 13,
    serverId, deviceId: details.deviceId, oldestStreamAgeMs: 300,
    endpoint: 'job/listMany', streamsByEndpoint: { 'job/list': 35 },
  })
  assert.match(details.deviceId, /^[a-f0-9]{24}$/)
  assert.ok(!JSON.stringify(details).includes(device))
  for (const [endpoint, n] of Object.entries(minima)) admit(quota, endpoint, n)
  const full = quota.acquire(device, '$zr/events').details
  assert.deepEqual(full.streamsByEndpoint, { 'job/list': 35, ...minima })
  assert.equal(full.deviceId, details.deviceId)
  assert.equal(full.reserved, 0)
  assert.equal(full.reason, 'device-limit')
  first.release(); first.release()
  admit(quota, '$zr/events', 1)
  assert.equal(quota.acquire(device, 'session/control').details.oldestStreamAgeMs, 150)
  admit(quota, 'job/list', 35, 'other')
  assert.notEqual(quota.acquire('other', 'job/list').details.deviceId, full.deviceId)
  assert.equal(refusals.length, 4)
})

test('critical reads also use shared capacity but cannot displace another guarantee', () => {
  const quota = new StreamAdmission(serverId, () => 48)
  const history = admit(quota, 'session/follow', 38)
  const details = quota.acquire(device, 'session/follow').details
  assert.equal(details.reserved, 10)
  assert.equal(details.reason, 'reserved-capacity')
  admit(quota, '$zr/events', 6)
  admit(quota, 'session/control', 2)
  admit(quota, 'workspace/follow', 2)
  history[1].release()
  admit(quota, 'job/list', 1)
  assert.equal(quota.acquire(device, 'session/follow').details.reason, 'device-limit')
})

test('small limits retain shared capacity and a lowered limit never preempts existing tickets', () => {
  let limit = 48
  const quota = new StreamAdmission(serverId, () => limit)
  const live = admit(quota, 'job/list', 3)
  limit = 1
  assert.equal(quota.acquire(device, '$zr/events').details.activeStreams, 3)
  live.forEach(t => t.release())
  const replacement = admit(quota, 'job/list', 1)[0]
  live.forEach(t => t.release())
  assert.equal(quota.acquire(device, 'job/list').details.activeStreams, 1, 'stale release cannot delete a new device record')
  replacement.release()
  for (limit = 1; limit <= 128; limit++) {
    const shared = [admit(quota, 'job/list', 1)[0]]
    let result
    while ((result = quota.acquire(device, 'job/list')).ok) shared.push(result)
    assert.equal(result.details.activeStreams + result.details.reserved, limit)
    if (limit >= 14) assert.equal(result.details.reserved, 13)
    shared.forEach(t => t.release())
  }
  for (limit of [null, 0, '12', 3.75, 129, NaN, Infinity]) {
    const shared = admit(quota, 'job/list', 19)
    assert.equal(quota.acquire(device, 'job/list').details.limit, 32)
    shared.forEach(t => t.release())
  }
})

test('1, 3, 5 and 10 windows can reopen events with one task list per window and two shared reads', () => {
  for (const windows of [1, 3, 5, 10]) {
    const quota = new StreamAdmission(serverId, () => 48)
    const previous = admit(quota, '$zr/events', windows)
    admit(quota, 'session/control', 1)
    admit(quota, 'workspace/follow', 1)
    admit(quota, 'session/follow', windows)
    admit(quota, 'job/listMany', windows)
    admit(quota, '$zr/events', windows)
    previous.forEach(t => t.release())
  }
})

test('diagnostics reject malformed counters and exclude arbitrary details, endpoint labels and credentials', () => {
  const quota = new StreamAdmission(serverId, () => 1, () => { throw new Error('broken sink') })
  admit(quota, 'private title', 1)
  const { details } = quota.acquire(device, 'private title')
  assert.equal(details.endpoint, 'other')
  assert.deepEqual(details.streamsByEndpoint, { other: 1 })
  assert.equal(readStreamRefusal({ ...details, deviceId: device }), undefined)
  assert.equal(readStreamRefusal({ ...details, streamsByEndpoint: { 'job/list': 2 } }), undefined)
  assert.equal(readStreamRefusal({ ...details, reason: 'private body' }), undefined)
  assert.equal(readStreamRefusal({ ...details, oldestStreamAgeMs: -1 }), undefined)
  const error = new RelayError('too-many-streams', 'private', 429, undefined, {
    ...details, token: 'private', serverId: 'ffffffff', streamsByEndpoint: { 'private title': 1 },
  })
  const windowId = randomUUID()
  const context = { serverId, windowId, endpoint: 'job/list', retryDelayMs: 750 }
  const refusal = streamFailureInfo(error, context)
  assert.equal(refusal.serverId, serverId)
  assert.equal(refusal.windowId, windowId)
  assert.equal(refusal.retryDelayMs, 750)
  assert.equal(refusal.deviceId, details.deviceId)
  assert.deepEqual(refusal.streamsByEndpoint, { other: 1 })
  assert.ok(!JSON.stringify(refusal).includes('private'))
  assert.equal(streamFailureInfo(error, { ...context, shared: true }).windowId, undefined)
  assert.equal(streamFailureInfo(error, { ...context, windowId: 'private' }).windowId, undefined)
  assert.deepEqual(streamFailureInfo(new Error('private'), context), {})
})

test('only stream HTTP 429 changes retry delay, with a shorter wait for guaranteed reads', () => {
  const error = new RelayError('too-many-streams', undefined, 429)
  const delay = (endpoint, rnd) => streamRetryDelay(error, endpoint, 1000, () => rnd)
  assert.equal(delay('session/control', 0), 600)
  assert.equal(delay('$zr/events', 1), 800)
  assert.equal(delay('sessionStatus/follow', 0), 800)
  assert.equal(delay('job/listMany', 1), 1000)
  for (const other of [new RelayError('too-many-streams'), new RelayError('not-shared', undefined, 403), undefined]) {
    assert.equal(streamRetryDelay(other, 'job/list', 1000, () => assert.fail('no jitter')), 1000)
  }
})

test('wire 429 keeps the Host online and carries only sanitized details, including for old peers', async t => {
  const quota = new StreamAdmission(serverId, () => 1)
  admit(quota, 'job/list', 1)
  let details = { ...quota.acquire(device, '$zr/events').details, text: 'private' }
  let connects = 0
  let truncated = false
  let proxy = false
  const client = createRelayClient({
    getServerUrl: () => 'http://relay.invalid', getToken: () => 'test', infoRefreshMs: 0,
    async fetchImpl(url) {
      if (url.endsWith('/handshake')) {
        connects++
        return Response.json({ ok: true, relayProtocol: 1, serverId, supportsJobListMany: true })
      }
      if (proxy) return Response.json({ error: { code: 'remote-unsupported', message: 'private' } }, { status: 429 })
      if (truncated) return new Response(new ReadableStream({ start(controller) { controller.error(new Error('truncated')) } }), { status: 429 })
      return Response.json({ ok: false, error: { code: 'too-many-streams', message: 'private', details } }, { status: 429 })
    },
  })
  t.after(() => client.stop())
  await client.connect()
  assert.equal(client.handshakeInfo.supportsJobListMany, true)
  for (const reason of ['device-limit', 'unknown-limit', 'unknown-limit', 'unknown-limit']) {
    const open = client.openStream('$zr', 'events', {})
    await assert.rejects(open[Symbol.asyncIterator]().next(), error => {
      assert.equal(error.code, 'too-many-streams')
      assert.equal(error.status, 429)
      assert.equal(error.message, 'too-many-streams')
      assert.equal(error.details?.text, undefined)
      const report = streamFailureInfo(error, { serverId, endpoint: '$zr/events' })
      assert.equal(report.reason, reason)
      if (details) assert.deepEqual(report.streamsByEndpoint, { 'job/list': 1 })
      return true
    })
    assert.equal(client.state, 'online')
    assert.equal(client.nextRetryAt, null)
    proxy = truncated
    truncated = details === undefined
    details = undefined
  }
  assert.equal(connects, 1)
})

test('only explicit job/listMany support survives the initial handshake and periodic capability refresh', async t => {
  let refresh
  let advertised = 'true'
  const clock = {
    now: () => 0, random: () => 0,
    setTimeout(callback) { refresh = callback; return callback },
    clearTimeout() { refresh = undefined },
  }
  const client = createRelayClient({
    getServerUrl: () => 'http://relay.invalid', getToken: () => 'test', clock,
    async fetchImpl() { return Response.json({ ok: true, relayProtocol: 1, serverId, supportsJobListMany: advertised }) },
  })
  t.after(() => client.stop())
  await client.connect()
  assert.equal(client.handshakeInfo.supportsJobListMany, undefined)
  const identity = client.authenticatedCredentialsIdentity
  for (const next of [true, false, true, undefined]) {
    advertised = next
    refresh()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(client.handshakeInfo.supportsJobListMany, next === true ? true : undefined)
    assert.equal(client.authenticatedCredentialsIdentity, identity)
  }
})
