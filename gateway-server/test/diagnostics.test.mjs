import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { authenticated, closing, createDiagnostics, startHealthMonitor, trackSocket } from '../dist/diagnostics.js';

test('temporary debug respects explicit off and returns to info without restart', () => {
  let enabled = false;
  const rows = [];
  const log = createDiagnostics('info', line => rows.push(line), undefined, () => enabled);
  log('debug', 'gateway.health');
  enabled = true;
  log('debug', 'gateway.health');
  createDiagnostics('off', line => rows.push(line), undefined, () => enabled)('debug', 'gateway.health');
  enabled = false;
  log('debug', 'gateway.health');
  assert.equal(rows.length, 1);
});

test('gateway health monitor includes timing at startup and active sockets at shutdown', t => {
  const rows = [];
  t.mock.method(console, 'log', line => rows.push(JSON.parse(line)));
  const stop = startHealthMonitor('primary', '0.2.6', { pingIntervalMs: 642 });
  const ws = new EventEmitter();
  trackSocket(ws, 'primary');
  stop('SIGTERM');
  ws.emit('close', 1000);
  assert.equal(rows[0].event, 'gateway.started');
  assert.equal(rows[0].pingIntervalMs, 642);
  assert.equal(rows[2].event, 'gateway.stopping');
  assert.equal(rows[2].reason, 'SIGTERM');
  assert.equal(rows[2].connections, 1);
});

test('diagnostics default to info, respect level thresholds and isolate write failures', () => {
  for (const [level, count] of [[undefined, 3], ['unknown', 3], ['off', 0], ['error', 1], ['warn', 2], ['info', 3], ['debug', 4]]) {
    const rows = [];
    const log = createDiagnostics(level, line => rows.push(JSON.parse(line)));
    for (const severity of ['debug', 'info', 'warn', 'error']) log(severity, 'gateway.health');
    assert.equal(rows.length, count);
    assert.ok(rows.every(row => row.component === 'zen-gateway' && row.instanceId && Number.isFinite(Date.parse(row.ts))));
  }
  const broken = createDiagnostics('info', () => { throw new Error('disk full'); });
  assert.doesNotThrow(() => broken('info', 'gateway.started'));
});

test('diagnostics redact untrusted values and report suppression without serializing frames', () => {
  let clock = 0;
  const rows = [];
  const log = createDiagnostics('debug', line => rows.push(JSON.parse(line)), () => clock);
  for (let i = 0; i < 500; i++) log('warn', 'relay.backpressure', {
    reason: 'SENSITIVE', errorCode: 'SENSITIVE', path: 'SENSITIVE', closeCode: 'SENSITIVE',
    message: 'SENSITIVE', url: 'SENSITIVE', version: 'SENSITIVE', bufferedBytes: 42,
  });
  assert.equal(rows.length, 10);
  assert.equal(rows[0].bufferedBytes, 42);
  assert.ok(!JSON.stringify(rows).includes('SENSITIVE'));
  clock = 1001;
  log('warn', 'peer.socket_error', { errorCode: 'ECONNRESET' });
  assert.equal(rows[10].event, 'gateway.suppressed');
  assert.equal(rows[10].count, 490);
  assert.equal(rows[11].errorCode, 'ECONNRESET');
});

test('admission diagnostics distinguish pending from identity mismatch and omit unknown statuses', () => {
  const rows = [];
  const log = createDiagnostics('info', line => rows.push(JSON.parse(line)));
  for (const status of ['pending', 'mismatch', 'SENSITIVE']) log('info', 'peer.authenticated', { status });
  assert.deepEqual(rows.map(row => row.status), ['pending', 'mismatch', undefined]);
});

test('socket lifecycle correlates close with authentication without recording credentials or arbitrary text', t => {
  const rows = [];
  t.mock.method(console, 'log', line => rows.push(JSON.parse(line)));
  const socket = new EventEmitter();
  const connectionId = trackSocket(socket, 'primary');
  authenticated(socket, { nodeId: 'SENSITIVE-NODE', networkId: 'SENSITIVE-NET' }, { status: 'authorized' });
  closing(socket, 'replaced');
  socket.emit('error', Object.assign(new Error('SENSITIVE'), { code: 'ECONNRESET' }));
  socket.emit('close', 1006, Buffer.from('SENSITIVE'));
  assert.ok(!JSON.stringify(rows).includes('SENSITIVE'));
  assert.ok(rows.every(row => row.connectionId === connectionId));
  assert.equal(rows.at(-1).reason, 'replaced');
  assert.equal(rows.at(-1).closeCode, 1006);
  assert.match(rows.at(-1).nodeId, /^[0-9a-f]{16}$/);
  assert.equal(rows.at(-2).errorCode, 'ECONNRESET');
});
