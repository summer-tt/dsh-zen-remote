import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { authenticated, closing, createDiagnostics, diagnosticSnapshot, identify, startHealthMonitor, trackSocket } from '../dist/diagnostics.js';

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

test('target and previous sockets carry complete hashed identity without raw identifiers', t => {
  const rows = [];
  t.mock.method(console, 'log', () => {});
  const source = new EventEmitter();
  const target = new EventEmitter();
  const previous = new EventEmitter();
  const sourceId = trackSocket(source, 'primary');
  const targetId = trackSocket(target, 'edge');
  const previousId = trackSocket(previous, 'primary');
  authenticated(target, { nodeId: 'SENSITIVE-TARGET-NODE', networkId: 'SENSITIVE-TARGET-NET' }, { status: 'authorized' });
  authenticated(previous, { nodeId: 'SENSITIVE-PREVIOUS-NODE', networkId: 'SENSITIVE-PREVIOUS-NET' }, { status: 'authorized' });
  authenticated(source, { nodeId: 'SENSITIVE-SOURCE-NODE', networkId: 'SENSITIVE-SOURCE-NET' }, { status: 'authorized' });
  const log = createDiagnostics('info', line => rows.push(JSON.parse(line)));
  log('warn', 'relay.path_changed', { path: 'relay', previousPath: 'p2p', target, previous, rttMs: 12 }, source);
  const row = rows[0];
  assert.equal(row.connectionId, sourceId);
  assert.match(row.nodeId, /^[0-9a-f]{16}$/);
  assert.match(row.networkId, /^[0-9a-f]{16}$/);
  assert.equal(row.role, 'primary');
  assert.equal(row.targetConnectionId, targetId);
  assert.match(row.targetNodeId, /^[0-9a-f]{16}$/);
  assert.match(row.targetNetworkId, /^[0-9a-f]{16}$/);
  assert.equal(row.targetRole, 'edge');
  assert.equal(row.previousConnectionId, previousId);
  assert.match(row.previousNodeId, /^[0-9a-f]{16}$/);
  assert.match(row.previousNetworkId, /^[0-9a-f]{16}$/);
  assert.equal(row.previousRole, 'primary');
  assert.equal(row.path, 'relay');
  assert.equal(row.previousPath, 'p2p');
  assert.equal(row.rttMs, 12);
  assert.ok(!JSON.stringify(row).includes('SENSITIVE'));
  source.emit('close', 1000);
  target.emit('close', 1000);
  previous.emit('close', 1000);
});

test('explicit target identity is hashed and route, path and queue fields stay allowlisted', () => {
  const rows = [];
  const log = createDiagnostics('info', line => rows.push(JSON.parse(line)));
  log('warn', 'relay.route_unavailable', {
    targetNodeId: 'SENSITIVE-RAW-NODE', targetNetworkId: 'SENSITIVE-RAW-NET', targetRole: 'edge',
    targetState: 'missing', targetConnections: 0, deferredFrames: 3, deferredBytes: 256,
    bufferedLimitBytes: 4096, bufferedBytes: 5120, previousPath: 'none', path: 'removed',
  });
  log('warn', 'relay.route_unavailable', {
    targetState: 'SENSITIVE', targetRole: 'SENSITIVE', previousPath: 'SENSITIVE', path: 'SENSITIVE', previousRttMs: 7,
  });
  const [first, second] = rows;
  assert.match(first.targetNodeId, /^[0-9a-f]{16}$/);
  assert.match(first.targetNetworkId, /^[0-9a-f]{16}$/);
  assert.equal(first.targetRole, 'edge');
  assert.equal(first.targetState, 'missing');
  assert.equal(first.targetConnections, 0);
  assert.equal(first.deferredFrames, 3);
  assert.equal(first.deferredBytes, 256);
  assert.equal(first.bufferedLimitBytes, 4096);
  assert.equal(first.bufferedBytes, 5120);
  assert.equal(first.previousPath, 'none');
  assert.equal(first.path, 'removed');
  assert.ok(!JSON.stringify(rows).includes('SENSITIVE'));
  assert.equal(second.targetState, undefined);
  assert.equal(second.targetRole, undefined);
  assert.equal(second.previousPath, undefined);
  assert.equal(second.path, undefined);
  assert.equal(second.previousRttMs, 7);
});

test('identify records hashed identity before authenticated events', t => {
  const rows = [];
  t.mock.method(console, 'log', () => {});
  const socket = new EventEmitter();
  trackSocket(socket, 'primary');
  identify(socket, { nodeId: 'SENSITIVE-NODE', networkId: 'SENSITIVE-NET' });
  const log = createDiagnostics('info', line => rows.push(JSON.parse(line)));
  log('info', 'relay.path_changed', { path: 'lan' }, socket);
  assert.match(rows[0].nodeId, /^[0-9a-f]{16}$/);
  assert.match(rows[0].networkId, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(rows[0]).includes('SENSITIVE'));
  socket.emit('close', 1000);
});

test('diagnostic snapshot summarizes active peers, buffers and provider resources', t => {
  t.mock.method(console, 'log', () => {});
  const primary = new EventEmitter();
  const edge = new EventEmitter();
  Object.defineProperty(primary, 'bufferedAmount', { configurable: true, value: 64 });
  Object.defineProperty(edge, 'bufferedAmount', { configurable: true, value: 0 });
  trackSocket(primary, 'primary');
  trackSocket(edge, 'edge');
  authenticated(primary, { nodeId: 'node-a', networkId: 'net-a' }, { status: 'authorized' });
  authenticated(edge, { nodeId: 'node-b', networkId: 'net-a' }, { status: 'authorized' });
  const snapshot = diagnosticSnapshot(() => ({
    onlinePeers: 2, hangingConnections: 1, pausedConnections: 0, reconnectingPeers: 0,
    preAuthConnections: 0, inFlightAuthentications: 0, pendingRelayBytes: 1024,
    deferredFrames: 2, deferredBytes: 512, deferredQueues: 1, relayLeases: 3, relayLeaseLoads: 0,
    relayLeaseWriteFailures: 0, message: 'SENSITIVE',
  }));
  assert.equal(snapshot.connections, 2);
  assert.equal(snapshot.primaryConnections, 1);
  assert.equal(snapshot.edgeConnections, 1);
  assert.equal(snapshot.authenticatedPeers, 2);
  assert.equal(snapshot.activeNetworks, 1);
  assert.equal(snapshot.socketBufferedBytes, 64);
  assert.equal(snapshot.maxSocketBufferedBytes, 64);
  assert.ok(Number.isFinite(snapshot.rssBytes) && snapshot.rssBytes > 0);
  assert.ok(Number.isFinite(snapshot.heapUsedBytes) && snapshot.heapUsedBytes > 0);
  assert.equal(snapshot.onlinePeers, 2);
  assert.equal(snapshot.deferredFrames, 2);
  assert.equal(snapshot.deferredBytes, 512);
  assert.equal(snapshot.pendingRelayBytes, 1024);
  assert.ok(!JSON.stringify(snapshot).includes('SENSITIVE'));
  primary.emit('close', 1000);
  edge.emit('close', 1000);
});
