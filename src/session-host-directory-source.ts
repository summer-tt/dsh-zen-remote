import { createHash, randomBytes } from 'node:crypto'
import { isHistoryServerId, isPairingEpoch } from './history-types.js'
import { RelayError } from './relay-client.js'
import type { RelayPool, RelayPoolEntryView } from './relay-pool.js'
import {
  parseSessionHostDirectoryDescribeResult,
  parseSessionHostDirectoryPostRequest,
  parseSessionHostDirectoryReadResult,
  SESSION_HOST_DIRECTORY_NAMESPACE,
  SESSION_HOST_DIRECTORY_VERSION,
  type SessionHostDirectoryPhase,
  type SessionHostDirectorySnapshot,
} from './session-host-directory-wire.js'

type SourcePool = Pick<RelayPool, 'entries' | 'getByEntryId' | 'isVirtual'>

export interface SessionHostDirectoryPeer {
  readonly session: symbol
  readonly fingerprint: string
}

interface RouteIdentity {
  readonly client: RelayPoolEntryView['client']
  readonly relayState: RelayPoolEntryView['client']['state']
  readonly phase: SessionHostDirectoryPhase
  readonly serverId: string | undefined
  readonly handshakeId: string | undefined
  readonly pairingEpoch: string
  readonly pairingPending: boolean
  readonly credentials: object | undefined
  readonly virtual: boolean
  readonly peer: SessionHostDirectoryPeer | undefined
  readonly workspaceEpoch: number
  readonly drafts: boolean
}

interface Observation {
  readonly id: string
  readonly identity: RouteIdentity
  readonly controller: AbortController
}

function sameRoute(a: RouteIdentity, b: RouteIdentity): boolean {
  return a.client === b.client && a.relayState === b.relayState && a.phase === b.phase &&
    a.serverId === b.serverId && a.handshakeId === b.handshakeId && a.pairingEpoch === b.pairingEpoch &&
    a.pairingPending === b.pairingPending && a.credentials === b.credentials && a.virtual === b.virtual &&
    a.peer?.session === b.peer?.session && a.peer?.fingerprint === b.peer?.fingerprint &&
    a.workspaceEpoch === b.workspaceEpoch && a.drafts === b.drafts
}

function parseAddress(body: unknown) {
  const request = parseSessionHostDirectoryPostRequest(body)
  if (request === undefined || request.hostId.includes('\0') || !/^[0-9a-f]{32}$/u.test(request.observation)) return undefined
  const { hostId, observation, ...args } = request
  if (args.operation === 'describe') {
    return { hostId, observation, method: 'describe' as const, args: { version: SESSION_HOST_DIRECTORY_VERSION } }
  }
  return { hostId, observation, method: 'read' as const, args: { ...args, operation: args.operation } }
}

function hostChanged(): RelayError {
  return new RelayError('host-observation-changed', 'The selected Host connection changed', 409)
}

/** An opaque per-entry observation, shared by all HTTP handler instances for this row. */
export function createSessionHostDirectorySource(
  pool: SourcePool,
  livePeer: (nodeId: string) => SessionHostDirectoryPeer | undefined,
  workspaceEpochOf: (serverId: string) => number = () => 0,
) {
  const observations = new Map<string, Observation>()
  let disposed = false

  function retire(entryId: string): void {
    const old = observations.get(entryId)
    observations.delete(entryId)
    old?.controller.abort(hostChanged())
  }

  function observe(entry: RelayPoolEntryView): Observation {
    const { entryId, client, serverId, pairingEpoch } = entry
    const virtual = pool.isVirtual(entryId)
    const relayState = client.state
    const handshakeId = client.handshakeInfo?.serverId
    const pairingPending = entry.identityPending === true || entry.historyPairingReplacing === true
    const credentials = client.authenticatedCredentialsIdentity
    const peer = virtual && relayState === 'online' ? livePeer(entryId) : undefined
    const handshakeMatches = serverId !== undefined && isHistoryServerId(handshakeId) &&
      (virtual ? entryId === serverId && peer !== undefined : serverId === handshakeId)
    const ready = relayState === 'online' && !pairingPending && credentials !== undefined &&
      isPairingEpoch(pairingEpoch) && client.pairingEpoch === pairingEpoch && handshakeMatches
    const phase: SessionHostDirectoryPhase = ready ? 'ready'
      : relayState === 'connecting' || pairingPending || (relayState === 'online' && handshakeId === undefined) ? 'connecting'
      : relayState === 'offline' || (relayState === 'online' && virtual && peer === undefined) ? 'offline'
      : 'unavailable'
    const drafts = ready && isHistoryServerId(serverId) && client.handshakeInfo?.sharedDraftsVersion === 1
    const workspaceEpoch = drafts ? workspaceEpochOf(serverId) : 0
    const identity = { client, relayState, phase, serverId, handshakeId, pairingEpoch, pairingPending, credentials, virtual, peer, drafts, workspaceEpoch }
    const before = observations.get(entryId)
    if (before !== undefined && sameRoute(before.identity, identity)) return before
    retire(entryId)
    const next = { id: randomBytes(16).toString('hex'), identity, controller: new AbortController() }
    observations.set(entryId, next)
    return next
  }

  function notePoolEvent(entryId: string): void {
    if (disposed || !observations.has(entryId)) return
    const entry = pool.getByEntryId(entryId)
    if (entry === undefined) retire(entryId)
    else observe(entry)
  }

  function readCurrent(hostId: string, observation: string): Observation {
    const entry = disposed ? undefined : pool.getByEntryId(hostId)
    if (entry === undefined) {
      retire(hostId)
      throw hostChanged()
    }
    const current = observe(entry)
    if (current.id !== observation) throw hostChanged()
    return current
  }

  return {
    draftRoute(serverId: string, client: RouteIdentity['client'], observation?: unknown): AbortSignal {
      const matches = pool.entries().filter(entry => entry.serverId === serverId)
      if (disposed || matches.length !== 1 || matches[0].client !== client) throw hostChanged()
      const current = observe(matches[0])
      if (!current.identity.drafts || (observation !== undefined && observation !== current.id)) throw hostChanged()
      return current.controller.signal
    },
    snapshot(): SessionHostDirectorySnapshot {
      if (disposed) return { version: SESSION_HOST_DIRECTORY_VERSION, hosts: [] }
      const entries = pool.entries()
      const present = new Set(entries.map(entry => entry.entryId))
      for (const id of observations.keys()) if (!present.has(id)) retire(id)
      const hosts = entries.map(entry => {
        const observed = observe(entry)
        const label = entry.serverName?.trim() ? entry.displayName : entry.serverId ?? entry.entryId
        const { serverId, workspaceEpoch, pairingEpoch, peer, drafts, phase } = observed.identity
        const base = { hostId: entry.entryId, label: label.slice(0, 256), phase, observation: observed.id }
        if (!drafts || !serverId) return base
        const draftScope = createHash('sha256').update(JSON.stringify([serverId, pairingEpoch, peer?.fingerprint])).digest('hex')
        return { ...base, serverId, workspaceEpoch, draftScope, connectBlank: true as const }
      })
      return { version: SESSION_HOST_DIRECTORY_VERSION, hosts }
    },

    async invoke(body: unknown, caller: AbortSignal, publish?: (value: unknown) => void): Promise<unknown> {
      const request = parseAddress(body)
      if (request === undefined) throw new RelayError('bad-request', 'Invalid selected Host directory request', 400)
      caller.throwIfAborted()
      const assertCurrent = () => readCurrent(request.hostId, request.observation)
      const current = assertCurrent()
      if (current.identity.phase !== 'ready') throw new RelayError('remote-offline', 'The selected Host is not ready', 503)
      const signal = AbortSignal.any([caller, current.controller.signal])
      try {
        signal.throwIfAborted()
        const reply = await current.identity.client.invoke(SESSION_HOST_DIRECTORY_NAMESPACE, request.method, request.args, signal)
        assertCurrent()
        signal.throwIfAborted()
        const value = request.method === 'describe'
          ? parseSessionHostDirectoryDescribeResult(reply)
          : parseSessionHostDirectoryReadResult(request.args.operation, reply)
        if (value === undefined) throw new RelayError('bad-response', 'Invalid selected Host directory response', 502)
        // Send the authenticated value in the same synchronous step as this check.
        publish?.(value)
        return value
      } catch (error) {
        // A stale route must not publish a result or report a new route's capabilities.
        assertCurrent()
        signal.throwIfAborted()
        if (error instanceof RelayError && error.code === 'forbidden-method') {
          throw new RelayError('remote-unsupported', 'The selected Host has no directory operation', 501)
        }
        throw error
      }
    },

    notePoolEvent,
    dispose() {
      disposed = true
      for (const id of observations.keys()) retire(id)
    },
  }
}

export type SessionHostDirectorySource = ReturnType<typeof createSessionHostDirectorySource>
