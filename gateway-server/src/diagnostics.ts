import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { WebSocket } from 'ws';

const levels = { off: 0, error: 1, warn: 2, info: 3, debug: 4 };
type Level = Exclude<keyof typeof levels, 'off'>;
type Event = `gateway.${'started' | 'stopping' | 'stopped' | 'fatal' | 'health' | 'event_loop_lag' | 'suppressed'}`
  | `peer.${'connected' | 'authenticated' | 'auth_failed' | 'socket_error' | 'disconnected' | 'terminated' | 'replaced' | 'paused' | 'revoked' | 'offline' | 'heartbeat_timeout' | 'ping' | 'pong' | 'reconnect_grace_started' | 'reconnect_grace_recovered' | 'reconnect_grace_expired' | 'reconnect_grace_ended'}`
  | `relay.${'route_unavailable' | 'send_failed' | 'backpressure' | 'rate_limited' | 'quota_exceeded' | 'meter_unavailable' | 'path_changed' | 'authority_unavailable'}`;
const counters = ['closeCode', 'durationMs', 'pingIntervalMs', 'pongTimeoutMs', 'lastAliveAgoMs', 'eventLoopLagMs',
  'graceMs', 'bufferedBytes', 'rttMs', 'rssBytes', 'cpuMs', 'connections', 'count', 'pid'] as const;
const reasons = new Set(['shutdown', 'SIGINT', 'SIGTERM', 'IPC:zr-shutdown', 'auto-update', 'update-apply', 'main_failed',
  'uncaught_exception', 'unhandled_rejection', 'shutdown-failed', 'capacity', 'timeout', 'invalid-auth', 'version',
  'membership', 'storage', 'rejected', 'replaced', 'heartbeat-timeout', 'socket-error', 'idle', 'expired', 'revoked',
  'paused', 'offline', 'left', 'silent', 'authorization-ended', 'other']);
const codes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'ENETDOWN', 'EHOSTUNREACH', 'ENETUNREACH',
  'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH', 'WS_ERR_INVALID_UTF8']);
interface Fields extends Partial<Record<typeof counters[number], number>> {
  reason?: string;
  errorCode?: unknown;
  previous?: WebSocket;
  target?: WebSocket;
  path?: string;
  version?: string | null;
  role?: 'primary' | 'edge';
  purpose?: string;
  status?: string;
}
interface Context {
  connectionId: string;
  role: 'primary' | 'edge';
  nodeId?: string;
  networkId?: string;
  reason?: string;
  started: number;
  pingAt?: number;
}
const contexts = new WeakMap<WebSocket, Context>();
const instanceId = randomUUID();
let active = 0;
let lastLag = 0;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// Only project known fields. No messages, close text, raw identifiers or credentials reach stdout.
export function createDiagnostics(level: string | undefined, write: (line: string) => void, clock = () => performance.now(), debug = () => false) {
  const threshold = level !== undefined && Object.hasOwn(levels, level) ? levels[level as keyof typeof levels] : levels.info;
  let windowStart = clock();
  let emitted = 0;
  let suppressed = 0;
  const flood = new Map<Event, number>();
  const emit = (severity: Level, event: Event, fields: Fields = {}, ws?: WebSocket): void => {
    if (levels[severity] > threshold && !(threshold === levels.info && debug())) return;
    try {
      const now = clock();
      if (now - windowStart >= 1000) {
        windowStart = now;
        emitted = 0;
        flood.clear();
        const count = suppressed;
        suppressed = 0;
        if (count) emit('warn', 'gateway.suppressed', { count });
      }
      if (event.startsWith('relay.') || event === 'peer.auth_failed') {
        const n = flood.get(event) ?? 0;
        if (n >= 10) { suppressed++; return; }
        flood.set(event, n + 1);
      }
      if (severity !== 'error' && (emitted >= 300 || process.stdout.writableNeedDrain)) { suppressed++; return; }
      emitted++;
      const ctx = ws && contexts.get(ws);
      const role = ctx?.role ?? fields.role;
      const row: Record<string, unknown> = { ts: new Date().toISOString(), component: 'zen-gateway', instanceId, level: severity, event,
        role: role === 'primary' || role === 'edge' ? role : undefined, connectionId: ctx?.connectionId, nodeId: ctx?.nodeId, networkId: ctx?.networkId,
        previousConnectionId: fields.previous && contexts.get(fields.previous)?.connectionId,
        targetConnectionId: fields.target && contexts.get(fields.target)?.connectionId };
      for (const key of counters) if (Number.isFinite(fields[key])) row[key] = fields[key];
      if (fields.reason) row.reason = reasons.has(fields.reason) ? fields.reason : 'other';
      if (fields.errorCode !== undefined) row.errorCode = typeof fields.errorCode === 'string' && codes.has(fields.errorCode) ? fields.errorCode : 'other';
      if (fields.path && ['lan', 'p2p', 'relay', 'blocked', 'removed'].includes(fields.path)) row.path = fields.path;
      if (fields.status && ['authorized', 'pending', 'mismatch', 'paused', 'waiting', 'hanging'].includes(fields.status)) row.status = fields.status;
      if (fields.purpose === 'send' || fields.purpose === 'receive') row.purpose = fields.purpose;
      if (typeof fields.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]{1,40})?$/.test(fields.version)) row.version = fields.version;
      write(JSON.stringify(row));
    } catch { /* Diagnostics must never interrupt the connection. */ }
  };
  return emit;
}
const configuredLevel = process.env['ZEN_GATEWAY_LOG_LEVEL']?.trim().toLowerCase() ?? 'info';
let debugUntil = 0;
export const diagnostic = createDiagnostics(configuredLevel, line => console.log(line), undefined, () => Date.now() < debugUntil);

export function trackSocket(ws: WebSocket, role: Context['role']): string {
  const ctx: Context = { role, connectionId: randomUUID(), started: performance.now() };
  contexts.set(ws, ctx);
  active++;
  diagnostic('info', 'peer.connected', {}, ws);
  ws.once('close', (closeCode) => {
    active--;
    const normal = closeCode === 1000 || closeCode === 1001 || ctx.reason === 'shutdown' || ctx.reason === 'replaced';
    diagnostic(normal ? 'info' : 'warn', 'peer.disconnected', {
      closeCode, durationMs: Math.round(performance.now() - ctx.started), ...(ctx.reason ? { reason: ctx.reason } : {}),
    }, ws);
  });
  ws.on('error', (err: NodeJS.ErrnoException) => {
    ctx.reason ??= 'socket-error';
    diagnostic('warn', 'peer.socket_error', { errorCode: err.code ?? 'other' }, ws);
  });
  return ctx.connectionId;
}
export function socketId(ws: WebSocket): string | undefined { return contexts.get(ws)?.connectionId; }
export function authenticated(ws: WebSocket, identity: { nodeId: string; networkId: string }, fields: Fields): void {
  const ctx = contexts.get(ws);
  if (!ctx) return;
  ctx.nodeId = hash(identity.nodeId);
  ctx.networkId = hash(identity.networkId);
  diagnostic('info', 'peer.authenticated', { ...fields, durationMs: Math.round(performance.now() - ctx.started) }, ws);
}
export function closing(ws: WebSocket, reason: string, authFailed = false): void {
  const ctx = contexts.get(ws);
  if (!ctx || ctx.reason) return;
  ctx.reason = reason;
  diagnostic(authFailed || reason === 'heartbeat-timeout' ? 'warn' : 'info', authFailed ? 'peer.auth_failed' : 'peer.terminated', { reason }, ws);
}
export function heartbeat(ws: WebSocket, kind: 'ping' | 'pong'): void {
  const ctx = contexts.get(ws);
  if (!ctx) return;
  if (kind === 'ping') {
    ctx.pingAt = performance.now();
    diagnostic('debug', 'peer.ping', {}, ws);
  } else if (ctx.pingAt !== undefined) {
    diagnostic('debug', 'peer.pong', { rttMs: Math.round(performance.now() - ctx.pingAt) }, ws);
    delete ctx.pingAt;
  }
}
let latestSample: number | undefined;
export function eventLoopLag(): number {
  return latestSample === undefined ? lastLag : Math.max(lastLag, Math.round(performance.now() - latestSample - 1000));
}
export function startHealthMonitor(role: Context['role'], version: string | null,
  timing: Pick<Fields, 'pingIntervalMs' | 'pongTimeoutMs' | 'graceMs'> = {}): (reason: string) => void {
  const marker = process.env['ZEN_GATEWAY_DEBUG_FILE'];
  let checking = false;
  const refresh = () => {
    if (checking || !marker || !isAbsolute(marker) || configuredLevel !== 'info') return;
    checking = true;
    void lstat(marker).then(stat => {
      debugUntil = stat.isFile() && stat.mtimeMs <= Date.now() ? stat.mtimeMs + 1_800_000 : 0;
    }, () => { debugUntil = 0; }).finally(() => { checking = false; });
  };
  refresh();
  diagnostic('info', 'gateway.started', { role, version, pid: process.pid, ...timing });
  let previous = performance.now();
  latestSample = previous;
  let sample = previous;
  let cpu = process.cpuUsage();
  const timer = setInterval(() => {
    const now = performance.now();
    lastLag = Math.max(0, Math.round(now - previous - 1000));
    previous = now;
    latestSample = now;
    refresh();
    if (lastLag >= 2000) diagnostic('warn', 'gateway.event_loop_lag', { role, eventLoopLagMs: lastLag });
    if (now - sample >= 30000) {
      const usage = process.cpuUsage(cpu);
      diagnostic('debug', 'gateway.health', { role, connections: active, rssBytes: process.memoryUsage.rss(),
        cpuMs: Math.round((usage.user + usage.system) / 1000), durationMs: Math.round(now - sample), eventLoopLagMs: lastLag });
      sample = now;
      cpu = process.cpuUsage();
    }
  }, 1000);
  timer.unref();
  return (reason) => {
    diagnostic('info', 'gateway.stopping', { role, reason, connections: active });
    clearInterval(timer);
    latestSample = undefined;
    lastLag = 0;
  };
}
