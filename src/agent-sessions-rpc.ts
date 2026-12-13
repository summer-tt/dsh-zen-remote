import type { IncomingMessage, ServerResponse } from 'node:http'

import { MAX_AGENT_SESSIONS_RPC_BYTES } from './upload-limits.js'

// This path is dispatched only by PeerMux, after the authenticated frame ingress.
export const AGENT_SESSIONS_RPC_PATH = '/_dsh/zen-remote/relay/v1/agent-sessions'
const RPC_TIMEOUT_MS = 30_000
const MAX_INBOUND_REQUESTS = 16

export type AgentSessionOperation = 'create' | 'createWithModel' | 'send' | 'delivery' | 'list'

export interface AuthenticatedPeerIdentity {
  readonly peerNodeId: string
  readonly peerFingerprint: string
}

export interface AgentSessionPeer {
  readonly nodeId: string
  readonly displayName: string
  readonly peerFingerprint: string
  readonly online: boolean
}

export type AgentSessionHandler = (request: AuthenticatedPeerIdentity & {
  operation: AgentSessionOperation
  payload: unknown
  /** Local only. Stop pending work on disconnect, deadline or disposal. */
  readonly signal?: AbortSignal
}) => Record<string, unknown> | Promise<Record<string, unknown>>

export interface AgentSessionsService {
  readonly supportsCreateWithModel: true
  /** Return the unregister function to Cordis so it waits for accepted work. */
  register(handler: AgentSessionHandler): () => void | Promise<void>
  invoke(peerNodeId: string, operation: AgentSessionOperation, payload: unknown, signal?: AbortSignal): Promise<Record<string, unknown>>
  peers(): AgentSessionPeer[]
  identity(): { nodeId: string } | null
}

export type AgentSessionPeerRequest = (peer: AuthenticatedPeerIdentity, req: IncomingMessage, res: ServerResponse) => Promise<void>

interface PeerTransport {
  agentSessionPeers(): AgentSessionPeer[]
  agentSessionIdentity(): { nodeId: string }
  agentSessionFetch(peerNodeId: string): typeof fetch | undefined
}

const transportErrors = {
  'bad-request': 'Invalid agent session request',
  'payload-too-large': 'Agent session RPC exceeds the size limit',
  'peer-offline': 'Peer is offline',
  'peer-unavailable': 'Peer has no agent session RPC service',
  'peer-busy': 'Peer agent session RPC is at capacity',
  'peer-response-invalid': 'Invalid agent session RPC response',
  'peer-handler-error': 'Peer agent session handler failed',
  'peer-transport-error': 'Agent session RPC transport failed',
  'peer-timeout': 'Agent session RPC timed out',
  'aborted': 'Agent session RPC was aborted',
} as const

type TransportErrorCode = keyof typeof transportErrors

class TransportError extends Error {
  constructor(readonly code: TransportErrorCode) {
    super(transportErrors[code])
  }
}

function isOperation(value: unknown): value is AgentSessionOperation {
  return value === 'create' || value === 'createWithModel' || value === 'send' || value === 'delivery' || value === 'list'
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function send(res: ServerResponse, status: number, body?: string): void {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' })
  res.end(body)
}

async function readRequest(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  // An early 413 lets PeerMux reset the remaining upload after the response.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > MAX_AGENT_SESSIONS_RPC_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader()
  if (reader === undefined) throw new TransportError('peer-response-invalid')
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_AGENT_SESSIONS_RPC_BYTES) {
        await reader.cancel()
        throw new TransportError('payload-too-large')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    throw new TransportError('peer-response-invalid')
  }
  if (!isObject(body)) throw new TransportError('peer-response-invalid')
  return body
}

// The Host owns the budget even when two plugin rows overlap during reload.
const capacityKey = Symbol.for('dsh-zen-remote.agentSessions.capacity.v1')
function capacityFor(ctx?: object): { used: number, stalled: number } {
  const capacity = { used: 0, stalled: 0 }
  if (!ctx) return capacity
  // Use the Host's Context.root symbol without loading a second Cordis copy.
  const key = (ctx.constructor as { root?: symbol } | undefined)?.root
  const root: unknown = Reflect.get(ctx, typeof key === 'symbol' ? key : 'root')
  if (!root || typeof root !== 'object') return capacity
  const existing = Object.getOwnPropertyDescriptor(root, capacityKey)
  if (existing) return existing.value
  Object.defineProperty(root, capacityKey, { value: capacity })
  return capacity
}

export function createAgentSessionsRpc(
  transport: () => PeerTransport | undefined,
  ctx?: object,
  warn: (message: string) => void = console.warn,
): {
  service: AgentSessionsService
  handlePeerRequest: AgentSessionPeerRequest
  dispose(): Promise<void>
} {
  interface Registration {
    handler: AgentSessionHandler
    active: Set<() => void>
    drained?: Promise<void>
    finish?: () => void
  }
  let registration: Registration | undefined
  const capacity = capacityFor(ctx)
  const lifetime = new AbortController()
  const busy = new Set<Registration>()
  let finishDispose: () => void
  const disposed = new Promise<void>(resolve => { finishDispose = resolve })

  // Cordis unloads injected consumers before their provider and logs rejected
  // disposers as errors before continuing. Both effects must wait for the same
  // work. A timeout reports the stall but cannot safely end that wait.
  function drain(owner: Registration): Promise<void> {
    if (owner.drained) return owner.drained
    if (!owner.active.size) return Promise.resolve()
    let stalled = false
    const timer = setTimeout(() => {
      stalled = true
      capacity.stalled++
      warn(`dsh-zen-remote: agent session RPC drain timed out after ${RPC_TIMEOUT_MS} ms, ${owner.active.size} pending, reload blocked until completion`)
    }, RPC_TIMEOUT_MS)
    owner.drained = new Promise<void>(resolve => {
      owner.finish = () => {
        clearTimeout(timer)
        if (stalled) capacity.stalled--
        resolve()
      }
    })
    for (const cancel of owner.active) cancel()
    return owner.drained
  }

  const service: AgentSessionsService = {
    supportsCreateWithModel: true,
    register(handler) {
      if (lifetime.signal.aborted) throw new Error('Agent session RPC service was disposed')
      if (typeof handler !== 'function') throw new TypeError('Agent session RPC handler must be a function')
      const current = { handler, active: new Set<() => void>() }
      registration = current
      return () => {
        if (registration === current) registration = undefined
        return drain(current)
      }
    },
    async invoke(peerNodeId, operation, payload, signal) {
      if (signal?.aborted) throw new TransportError('aborted')
      if (!isOperation(operation) || payload === undefined) throw new TransportError('bad-request')
      const fetchPeer = lifetime.signal.aborted ? undefined : transport()?.agentSessionFetch(peerNodeId)
      if (fetchPeer === undefined) throw new TransportError('peer-offline')
      let body: string
      try {
        body = JSON.stringify({ operation, payload })
      } catch {
        throw new TransportError('bad-request')
      }
      if (Buffer.byteLength(body) > MAX_AGENT_SESSIONS_RPC_BYTES) throw new TransportError('payload-too-large')
      const timeout = AbortSignal.timeout(RPC_TIMEOUT_MS)
      const requestSignal = AbortSignal.any(signal ? [timeout, lifetime.signal, signal] : [timeout, lifetime.signal])
      try {
        const response = await fetchPeer(`http://peer${AGENT_SESSIONS_RPC_PATH}`, {
          method: 'POST', body, signal: requestSignal,
        })
        if (response.status === 200) return await readResponse(response)
        await response.body?.cancel()
        if (response.status === 400) throw new TransportError('bad-request')
        if (response.status === 413) throw new TransportError('payload-too-large')
        if (response.status === 429) throw new TransportError('peer-busy')
        if (response.status === 504) throw new TransportError('peer-timeout')
        if (response.status === 500) throw new TransportError('peer-handler-error')
        if ([404, 501, 503].includes(response.status)) throw new TransportError('peer-unavailable')
        throw new TransportError('peer-transport-error')
      } catch (error) {
        if (signal?.aborted || lifetime.signal.aborted) throw new TransportError('aborted')
        if (timeout.aborted) throw new TransportError('peer-timeout')
        if (error instanceof TransportError) throw error
        throw new TransportError('peer-transport-error')
      }
    },
    peers: () => lifetime.signal.aborted ? [] : (transport()?.agentSessionPeers() ?? []),
    identity: () => lifetime.signal.aborted ? null : (transport()?.agentSessionIdentity() ?? null),
  }

  const handlePeerRequest: AgentSessionPeerRequest = async (peer, req, res) => {
    if (req.method !== 'POST') return send(res, 405)
    const current = registration
    if (current === undefined) return send(res, 503)
    if (capacity.stalled || capacity.used >= MAX_INBOUND_REQUESTS) return send(res, 429)
    if (res.destroyed) return
    const controller = new AbortController()
    const { signal } = controller
    // One deadline covers both upload and business work. A normal mux request
    // closes its readable side at EOF, so watch the response for disconnects.
    const cancel = (status?: number) => {
      if (signal.aborted) return
      clearTimeout(timer)
      controller.abort()
      if (status !== undefined) send(res, status)
      if (!req.readableEnded) req.destroy()
    }
    const onClose = () => cancel()
    const onDispose = () => cancel(503)
    const timer = setTimeout(() => cancel(504), RPC_TIMEOUT_MS)
    timer.unref()
    capacity.used++
    busy.add(current)
    current.active.add(onDispose)
    res.once('close', onClose)
    try {
      const bytes = await readRequest(req)
      if (signal.aborted || res.destroyed) return
      if (bytes === undefined) return send(res, 413)
      let body: unknown
      try {
        body = JSON.parse(bytes.toString('utf8'))
      } catch {
        return send(res, 400)
      }
      if (!isObject(body) || !isOperation(body.operation) || !Object.hasOwn(body, 'payload')) return send(res, 400)
      if (registration !== current) return send(res, 503)
      // Legacy handlers may spread the entire request into a response.
      const request = { ...peer, operation: body.operation, payload: body.payload }
      Object.defineProperty(request, 'signal', { value: signal })
      const result = await current.handler(request)
      if (signal.aborted || res.destroyed) return
      if (!isObject(result)) return send(res, 500)
      const encoded = JSON.stringify(result)
      if (Buffer.byteLength(encoded) > MAX_AGENT_SESSIONS_RPC_BYTES) return send(res, 413)
      send(res, 200, encoded)
    } catch {
      if (!signal.aborted) send(res, 500)
    } finally {
      clearTimeout(timer)
      res.off('close', onClose)
      // Keep charging legacy handlers until they settle, even after abort.
      capacity.used--
      current.active.delete(onDispose)
      if (!current.active.size) {
        busy.delete(current)
        current.finish?.()
        if (lifetime.signal.aborted && !busy.size) finishDispose()
      }
    }
  }

  return {
    service, handlePeerRequest,
    dispose() {
      if (lifetime.signal.aborted) return disposed
      registration = undefined
      lifetime.abort()
      for (const owner of busy) drain(owner)
      if (!busy.size) finishDispose()
      return disposed
    },
  }
}
