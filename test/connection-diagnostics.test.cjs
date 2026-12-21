'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createConnectionDiagnostic } = require('../lib/connection-diagnostics.js')

test('plugin settings change the effective threshold without replacing the connection', () => {
  const lines = []
  const runtime = { env: {}, pid: 7, stderr: { write: line => lines.push(JSON.parse(line)) } }
  let level = 'info'
  const log = createConnectionDiagnostic(undefined, runtime, () => level)
  log('gateway.opening', 'debug')
  level = 'debug'
  log('gateway.opening', 'debug')
  level = 'warn'
  log('gateway.opening', 'debug')
  log('gateway.authorized', 'info')
  log('gateway.closed', 'warn')
  assert.deepEqual(lines.map(row => row.event), ['gateway.opening', 'gateway.closed'])
})

test('Web diagnostics default to info, filter fields and never use an unrelated IPC channel', () => {
  const lines = [], records = [], ipc = []
  const runtime = { env: {}, pid: 1, send: msg => ipc.push(msg), stderr: { write: line => lines.push(line) } }
  const diagnostic = createConnectionDiagnostic({ info: line => records.push(JSON.parse(line)) }, runtime)
  diagnostic('gateway.opening', 'debug')
  const id = randomUUID()
  diagnostic('gateway.retry', 'info', { previousConnectionId: id, connectionId: 'secret', token: 'secret', code: 'secret', attempt: 1 })
  assert.equal(lines.length, 1)
  assert.equal(ipc.length, 0)
  assert.deepEqual(JSON.parse(lines[0]), records[0])
  assert.equal(new Date(records[0].ts).toISOString(), records[0].ts)
  assert.equal(records[0].previousConnectionId, id)
  assert.equal(records[0].attempt, 1)
  assert.doesNotMatch(lines[0], /secret/)
})

test('Desktop uses opt-in IPC, handles logger failure and respects per-process thresholds', () => {
  const messages = []
  const runtime = { env: { DSH_DESKTOP_DIAGNOSTICS: '1', DSH_CONNECTION_LOG_LEVEL: 'debug' }, pid: 7, send: msg => messages.push(msg) }
  const diagnostic = createConnectionDiagnostic({ debug() { throw Error('logger stopped') } }, runtime)
  diagnostic('gateway.opening', 'debug')
  diagnostic('gateway.reconnect_requested', 'info')
  assert.equal(messages[0].type, 'connection-diagnostic')
  assert.equal(messages[0].record.component, 'zen-remote')
  assert.equal(typeof messages[0].record.ts, 'number')
  assert.equal(messages[1].record.instanceId, messages[0].record.instanceId)
  assert.equal(messages[1].record.source, 'dsh-zen-remote')
  assert.equal(messages[1].record.reason, 'interceptor-installed')
  runtime.env.DSH_CONNECTION_LOG_LEVEL = 'off'
  createConnectionDiagnostic(undefined, runtime)('gateway.error', 'error')
  assert.equal(messages.length, 2)
  runtime.send = () => { throw Error('IPC closed') }
  assert.doesNotThrow(() => diagnostic('plugin.stopped', 'info'))
})

test('relay diagnostics accept only event-specific reasons and the browser connection id', () => {
  const messages = []
  const diagnostic = createConnectionDiagnostic(undefined, {
    env: { DSH_DESKTOP_DIAGNOSTICS: '1' }, pid: 7, send: msg => messages.push(msg.record),
  })
  const connectionId = randomUUID()
  const noise = { connectionId, peerId: randomUUID(), deviceId: randomUUID(), sessionId: randomUUID(), token: 'private' }
  diagnostic('relay.history_handshake', 'info', { ...noise, reason: 'history-service-pending' })
  diagnostic('relay.events_ended', 'warn', { ...noise, reason: 'history-downgrade' })
  diagnostic('relay.history_handshake', 'info', { reason: 'history-downgrade' })
  diagnostic('relay.events_ended', 'warn', { reason: 'private' })
  assert.deepEqual(messages.map(({ component, pid, ts, level, instanceId, ...fields }) => fields), [
    { event: 'relay.history_handshake', reason: 'history-service-pending' },
    { event: 'relay.events_ended', reason: 'history-downgrade', connectionId },
  ])
})

test('history-route diagnostics project the closed route field set', () => {
  const messages = []
  const diagnostic = createConnectionDiagnostic(undefined, {
    env: { DSH_DESKTOP_DIAGNOSTICS: '1' }, pid: 7, send: msg => messages.push(msg.record),
  })
  const routeEpoch = randomUUID()
  const fields = {
    serverId: 'aaa11111', routeEpoch, available: false, suspended: true, triggerReason: 'leg-ended',
    transient: true, clientState: 'offline', historyEvents: true, slotControllerPresent: false,
  }
  diagnostic('relay.history_route', 'info', { ...fields, token: 'private', sessionId: 'private', reason: 'private' })
  for (const invalid of [
    { triggerReason: 'private' }, { clientState: 'private' }, { serverId: 'private' }, { routeEpoch: 'private' },
    { available: 'yes' }, { slotControllerPresent: 1 }, { historyEvents: undefined },
  ]) {
    diagnostic('relay.history_route', 'info', { ...fields, ...invalid })
  }
  assert.equal(messages.length, 1)
  const { component, pid, ts, level, instanceId, ...record } = messages[0]
  assert.deepEqual(record, { event: 'relay.history_route', ...fields })
  assert.ok(!JSON.stringify(messages).includes('private'))
})

test('Desktop drops excess IPC records while the channel is blocked and resumes after completion', () => {
  const callbacks = []
  const diagnostic = createConnectionDiagnostic(undefined, {
    env: { DSH_DESKTOP_DIAGNOSTICS: '1' }, pid: 7, send: (_, done) => callbacks.push(done),
  })
  for (let i = 0; i < 100; i++) diagnostic('gateway.error', 'warn')
  assert.equal(callbacks.length, 64)
  callbacks[0](new Error('IPC error'))
  diagnostic('gateway.error', 'warn')
  assert.equal(callbacks.length, 65)
})
