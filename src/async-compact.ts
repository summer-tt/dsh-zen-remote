import { VIRTUAL_ID_PREFIX } from './virtual-id.js'

export const ASYNC_COMPACT_NAMESPACE = 'zenRemote'
export const SUBMIT_COMPACT = 'submitCompact'
export const COMPACT_STATUS = 'compactStatus'
export const CANCEL_COMPACT = 'cancelCompact'

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const REQUEST_ID_LENGTH = 36
const RECEIPT_TTL_MS = 30 * 60_000
const MAX_RECEIPTS = 1024
const MAX_ACTIVE = 16
const MAX_ACTIVE_PER_DEVICE = 4

export interface CompactRequest {
  agentId: string
  requestId: string
}

export function parseCompactRequest(value: unknown): CompactRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 2) return undefined
  if (!('agentId' in value) || typeof value.agentId !== 'string' || value.agentId.length === 0 ||
      value.agentId.length > 512 || value.agentId.startsWith(VIRTUAL_ID_PREFIX)) return undefined
  if (!('requestId' in value) || typeof value.requestId !== 'string' ||
      value.requestId.length !== REQUEST_ID_LENGTH || !REQUEST_ID.test(value.requestId)) return undefined
  return { agentId: value.agentId, requestId: value.requestId }
}

export interface CompactStatus {
  operationId: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  commandId?: string
  code?: string
}

interface Operation extends CompactRequest {
  device: string
  controller: AbortController
  result: CompactStatus
  expiresAt?: number
}

type CompactResponse =
  | { ok: true; value: { accepted: true; operationId: string } | CompactStatus }
  | { ok: false; status: number; code: string }

function inspectExecution(value: unknown, operationId: string): CompactStatus {
  if (typeof value === 'object' && value !== null && 'commandId' in value && typeof value.commandId === 'string' &&
      'result' in value && typeof value.result === 'object' && value.result !== null && 'kind' in value.result &&
      (value.result.kind === 'success' || value.result.kind === 'error')) {
    return { operationId, commandId: value.commandId, status: value.result.kind === 'success' ? 'succeeded' : 'failed' }
  }
  return { operationId, status: 'failed', code: 'compact-unavailable' }
}

/** One relay handler owns admitted requests independently of the HTTP response. */
export function createAsyncCompact(execute: (agentId: string, signal: AbortSignal) => Promise<unknown>, now = Date.now) {
  const receipts = new Map<string, Operation>()
  const activeBySession = new Map<string, Operation>()
  let closed = false

  function reapReceipts(): void {
    const time = now()
    for (const [key, operation] of receipts) {
      if (operation.expiresAt !== undefined && operation.expiresAt <= time) receipts.delete(key)
    }
  }

  async function run(operation: Operation): Promise<void> {
    const { agentId, requestId, controller } = operation
    try {
      const result = inspectExecution(await execute(agentId, controller.signal), requestId)
      operation.result = controller.signal.aborted && result.status === 'failed'
        ? { operationId: requestId, status: 'cancelled', ...(result.commandId === undefined ? {} : { commandId: result.commandId }) }
        : result
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      const missing = code === 'session/not-found' || code === 'gateway/lookup-not-found'
      operation.result = controller.signal.aborted
        ? { operationId: requestId, status: 'cancelled' }
        : { operationId: requestId, status: 'failed', code: missing ? 'compact-session-not-found' : 'compact-execution-failed' }
    } finally {
      operation.expiresAt = now() + RECEIPT_TTL_MS
      activeBySession.delete(agentId)
    }
  }

  return {
    invoke(method: string, request: CompactRequest, device: string): CompactResponse {
      if (closed) return { ok: false, status: 503, code: 'server-restart' }
      reapReceipts()
      const key = JSON.stringify([device, request.requestId])
      const existing = receipts.get(key)
      if (existing !== undefined && existing.agentId !== request.agentId) {
        return { ok: false, status: 409, code: 'compact-request-conflict' }
      }
      if (method !== SUBMIT_COMPACT) {
        if (existing === undefined) return { ok: false, status: 404, code: 'compact-operation-unknown' }
        if (method === CANCEL_COMPACT && existing.result.status === 'running') existing.controller.abort()
        return { ok: true, value: existing.result }
      }
      const accepted = { ok: true as const, value: { accepted: true as const, operationId: request.requestId } }
      if (existing !== undefined) return accepted
      if (activeBySession.has(request.agentId)) return { ok: false, status: 409, code: 'compact-already-running' }
      const deviceActive = [...activeBySession.values()].filter(operation => operation.device === device).length
      if (activeBySession.size >= MAX_ACTIVE || deviceActive >= MAX_ACTIVE_PER_DEVICE || receipts.size >= MAX_RECEIPTS) {
        return { ok: false, status: 429, code: 'too-many-compactions' }
      }
      const operation: Operation = {
        ...request, device, controller: new AbortController(),
        result: { operationId: request.requestId, status: 'running' },
      }
      receipts.set(key, operation)
      activeBySession.set(request.agentId, operation)
      void run(operation)
      return accepted
    },
    cancelUnshared(isAccessible: (agentId: string) => boolean): void {
      for (const operation of activeBySession.values()) {
        if (!isAccessible(operation.agentId)) operation.controller.abort()
      }
    },
    close(): void {
      closed = true
      for (const operation of activeBySession.values()) operation.controller.abort()
    },
  }
}
