import { randomUUID } from 'node:crypto'

const levels = { debug: 0, info: 1, warn: 2, error: 3, off: 4 }
const MAX_PENDING_IPC = 64
type Level = Exclude<keyof typeof levels, 'off'>
type Event = 'plugin.started' | 'plugin.stopped'
  | `${'gateway' | 'edge'}.${'handshake_timeout' | 'heartbeat_timeout'}`
  | `gateway.${'reconnect_requested' | 'opening' | 'error' | 'closed' | 'auth_timeout' | 'denied' | 'replaced' | 'retry' | 'recovered' | 'authorized' | 'pending' | 'paused' | 'mismatch'}`
  | `path.${'direct' | 'relay' | 'none'}`
  | `edge.${'send_ready' | 'receive_ready' | 'closed' | 'error' | 'timeout'}`
  | 'relay.history_handshake' | 'relay.events_ended'

const relayReasons = {
  'relay.history_handshake': ['history-service-pending', 'history-service-ready', 'history-unsupported'],
  'relay.events_ended': ['history-downgrade', 'local-events-ended', 'local-events-error'],
} as const
export type RelayReason<T extends keyof typeof relayReasons> = (typeof relayReasons)[T][number]

const numericFields = ['code', 'attempt', 'attempts', 'delayMs', 'timeoutMs', 'durationMs', 'lastAliveAgoMs'] as const
type Fields = Partial<Record<typeof numericFields[number], number>> & {
  reason?: RelayReason<keyof typeof relayReasons>
  connectionId?: string
  previousConnectionId?: string
  operationId?: string
  peerId?: string
}
export type ConnectionDiagnostic = (event: Event, level: Level, fields?: Fields) => void

export function diagnosticId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : undefined
}

export const reconnectContext = { source: 'dsh-zen-remote', reason: 'interceptor-installed' } as const

/** One instance per plugin activation. Never pass wire messages, close reasons or errors to a sink. */
export function createConnectionDiagnostic(
  logger: Partial<Record<Level, (message: string) => void>> | undefined,
  runtime: Pick<NodeJS.Process, 'env' | 'send' | 'stderr' | 'pid'> = process,
  liveLevel?: () => 'debug' | 'info' | 'warn',
): ConnectionDiagnostic {
  const instanceId = randomUUID()
  const setting = runtime.env.DSH_CONNECTION_LOG_LEVEL?.trim().toLowerCase() ?? 'info'
  const threshold = Object.hasOwn(levels, setting) ? levels[setting as keyof typeof levels] : levels.info
  let pending = 0
  return (event, level, fields = {}) => {
    const effective = liveLevel && runtime.env.DSH_CONNECTION_LOG_LEVEL === undefined ? levels[liveLevel()] : threshold
    if (levels[level] < effective) return
    const record = {
      component: 'zen-remote', instanceId, event, level, ts: Date.now(), pid: runtime.pid,
      ...(event === 'gateway.reconnect_requested' ? reconnectContext : {}),
    }
    if (event === 'relay.history_handshake' || event === 'relay.events_ended') {
      const reasons: readonly string[] = relayReasons[event]
      if (fields.reason === undefined || !reasons.includes(fields.reason)) return
      Object.assign(record, { reason: fields.reason })
      const connectionId = event === 'relay.events_ended' && diagnosticId(fields.connectionId)
      if (connectionId) Object.assign(record, { connectionId })
    } else {
      for (const key of ['connectionId', 'previousConnectionId', 'peerId', 'operationId'] as const) {
        const id = diagnosticId(fields[key])
        if (id !== undefined) Object.assign(record, { [key]: id })
      }
      for (const key of numericFields) {
        const value = fields[key]
        if (value !== undefined && Number.isSafeInteger(value) && value >= 0) Object.assign(record, { [key]: value })
      }
    }
    const line = JSON.stringify({ ...record, ts: new Date(record.ts).toISOString() })
    try { logger?.[level]?.(line) } catch {}
    try {
      if (runtime.env.DSH_DESKTOP_DIAGNOSTICS === '1' && typeof runtime.send === 'function') {
        if (pending >= MAX_PENDING_IPC) return
        pending++
        try { runtime.send({ type: 'connection-diagnostic', record }, () => { pending-- }) }
        catch { pending-- }
      } else if (!runtime.stderr.writableNeedDrain) {
        runtime.stderr.write(`${line}\n`, () => {})
      }
    } catch {}
  }
}
