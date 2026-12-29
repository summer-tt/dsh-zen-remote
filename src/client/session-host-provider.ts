/**
 * Browser-side Zen Session Host Provider.
 *
 * Registers an optional Cordis child fiber that exposes Zen Relay Hosts to
 * Core's `sessionHosts` Registry only when that service exists. The provider
 * polls the local directory snapshot endpoint, publishes one generation and
 * Adapter per Host observation, and proxies the four native DTO reads through
 * the versioned POST operation. Only negotiated, authenticated routes can
 * bind virtual identities or allocate through the native Session service.
 *
 * Browser-import-free so Node tests drive it directly with a fake fetch.
 */
import {
  SESSION_HOST_DIRECTORY_ROUTE,
  SESSION_HOST_DIRECTORY_VERSION,
  parseSessionHostDirectoryReadResult,
  parseSessionHostDirectorySnapshot,
  type SessionHostDirectoryAgentPresetRoster,
  type SessionHostDirectoryHost,
  type SessionHostDirectoryModelCatalog,
  type SessionHostDirectoryPermissionCatalog,
  type SessionHostDirectoryPhase,
  type SessionHostDirectoryPostRequest,
  type SessionHostDirectoryReadOperation,
  type SessionHostDirectoryReadValueMap,
  type SessionHostDirectoryWorkspaceBaseline,
} from '../session-host-directory-wire.ts'
import { isPlainObject as isRecord } from '../plain-object.ts'
import { fromVirtual, toVirtual } from '../virtual-id.ts'

/** Provider id registered with Core's SessionHosts Registry. */
export const ZEN_SESSION_HOST_PROVIDER_ID = 'zen-remote'

const SESSION_HOST_DIRECTORY_POLL_MS = 5_000
const OBSERVATION_CHANGED_CODE = 'host-observation-changed'

export interface SessionHostRef {
  readonly providerId: string
  readonly hostId: string
}

export interface SessionHostCapabilities {
  readonly connectBlank: boolean
}

export interface SessionHostInfo {
  readonly ref: SessionHostRef
  readonly icon?: import('react').ReactNode
  readonly label: string
  readonly phase: SessionHostDirectoryPhase
  readonly generation: number
  readonly capabilities: SessionHostCapabilities
}

export type SessionHostDiscoveryPhase = 'loading' | 'ready' | 'error'

export interface SessionHostDiscovery {
  readonly phase: SessionHostDiscoveryPhase
  readonly hosts?: readonly SessionHostInfo[]
  readonly error?: string
}

export interface ObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface SessionHostConnectBlankRequest {
  readonly openRequestId: string
  readonly workspaceId: string
  readonly resumeSessionId?: string
  readonly agentPreset?: string
}

export interface SessionHostConnectBlankResult {
  readonly sessionId: string
}

export interface WorkspaceAdderProps {
  renderTarget(open?: () => void): import('react').ReactNode
  renderFactorySlot?: import('./new-conversation/register.ts').RenderNativeDirectoryBrowser | undefined
  onAdded(id: string): void
}

export interface SessionHostLike {
  readonly ref: SessionHostRef
  /** Optional synchronous vetoes on Zen-validated virtual IDs. Do not re-enter the Registry. */
  ownsWorkspace?(id: string): boolean
  ownsSession?(id: string): boolean
  renderWorkspaceAdder?(props: WorkspaceAdderProps): import('react').ReactNode
  readonly draftScope?: string
  readWorkspaces(signal: AbortSignal): Promise<SessionHostDirectoryWorkspaceBaseline>
  readAgentPresets(signal: AbortSignal): Promise<SessionHostDirectoryAgentPresetRoster>
  readModels(signal: AbortSignal): Promise<SessionHostDirectoryModelCatalog>
  readPermissions(workspaceId: string, signal: AbortSignal): Promise<SessionHostDirectoryPermissionCatalog>
  connectBlank(request: SessionHostConnectBlankRequest, signal: AbortSignal): Promise<SessionHostConnectBlankResult>
}

export interface SessionHostProviderLike {
  readonly id: string
  readonly hosts: ObservableSnapshot<SessionHostDiscovery>
  resolve(hostId: string): SessionHostLike | undefined
  hostForSession?(sessionId: string): string | undefined
  hostForWorkspace?(workspaceId: string): string | undefined
}

interface SessionHostsRegistryLike {
  registerProvider(provider: SessionHostProviderLike): () => void
}

interface SessionHostScopeLike {
  get(service: string): unknown
  provide?(service: 'zenSessionHostAdapters', value: ZenSessionHostAdapters): unknown
  effect(execute: () => () => void, label?: string): unknown
}

export interface SessionHostContextLike {
  inject(deps: string[], callback: (scope: SessionHostScopeLike) => void): unknown
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<ResponseLike>

export interface ResponseLike {
  readonly ok: boolean
  readonly status?: number
  json(): Promise<unknown>
}

/** Stable failure shape mirroring Core SessionHostRegistryError codes. */
export class ZenSessionHostError extends Error {
  override readonly name = 'ZenSessionHostError'
  readonly code: string

  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
  }
}

export interface ZenSessionHostProviderOptions {
  readonly renderWorkspaceAdder?: (serverId: string, signal: AbortSignal, props: WorkspaceAdderProps) => import('react').ReactNode
  readonly renderIcon?: (serverId: string) => import('react').ReactNode
  readonly fetchImpl?: FetchLike
  readonly pollMs?: number
  readonly allocateBlank?: (request: SessionHostConnectBlankRequest & { hostObservation: string }, signal: AbortSignal) => Promise<string>
}

export interface ZenSessionHostProviderHandle {
  readonly provider: SessionHostProviderLike
  readonly adapters: ZenSessionHostAdapters
  dispose(): void
}

type Identity = 'session' | 'workspace' | 'preset' | 'provider'
export interface ZenAdapterTarget {
  readonly ref: SessionHostRef
  readonly signal: AbortSignal
  readonly draftScope?: string
  readonly renderWorkspaceAdder?: SessionHostLike['renderWorkspaceAdder']
  read<K extends SessionHostDirectoryReadOperation>(kind: K, workspaceId: string | undefined, signal: AbortSignal): Promise<SessionHostDirectoryReadValueMap[K]>
  nativeId(kind: Identity, id: string): string
  virtualId(kind: Identity, id: string): string
  allocateBlank?(request: SessionHostConnectBlankRequest, signal: AbortSignal): Promise<string>
}
type AdapterFactory = (target: ZenAdapterTarget) => SessionHostLike
export interface ZenSessionHostAdapters {
  readonly version: 1
  register(factory: AdapterFactory): () => void
}

interface AdapterState {
  readonly renderWorkspaceAdder: ZenSessionHostProviderOptions['renderWorkspaceAdder']
  readonly icon: SessionHostInfo['icon']
  readonly directory: SessionHostDirectoryHost
  readonly allocateBlank: ZenSessionHostProviderOptions['allocateBlank']
  readonly hostId: string
  readonly generation: number
  readonly observation: string
  readonly ref: SessionHostRef
  readonly controller: AbortController
  readonly adapter: SessionHostLike
  label: string
  phase: SessionHostDirectoryPhase
  retired: boolean
  retireError: ZenSessionHostError | undefined
}

function envelopeError(value: unknown): { code?: string; message?: string } | undefined {
  if (!isRecord(value) || value.ok !== false) return undefined
  const error = value.error
  if (typeof error === 'string') return { message: error }
  if (!isRecord(error)) return {}
  return {
    ...(typeof error.code === 'string' && error.code.length > 0 ? { code: error.code } : {}),
    ...(typeof error.message === 'string' && error.message.length > 0 ? { message: error.message } : {}),
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  return typeof error === 'string' && error.length > 0 ? error : 'Session host directory request failed'
}

function abortReason(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason
  if (reason instanceof ZenSessionHostError) return reason
  const message = reason instanceof Error && reason.message.length > 0
    ? reason.message
    : typeof reason === 'string' && reason.length > 0
      ? reason
      : 'The Session host read was cancelled'
  return new ZenSessionHostError('session-host/aborted', message, reason)
}

function targetChangedError(hostId: string): ZenSessionHostError {
  return new ZenSessionHostError('session-host/target-changed', `Session host "${hostId}" changed or was removed`)
}

function disposedError(): ZenSessionHostError {
  return new ZenSessionHostError('session-host/disposed', 'Zen Session host provider was disposed')
}

function unsupportedBlankError(hostId: string): ZenSessionHostError {
  return new ZenSessionHostError('session-host/unsupported', `Session host "${hostId}" has not confirmed connectBlank`)
}

function invalidRequestError(message: string): ZenSessionHostError {
  return new ZenSessionHostError('session-host/invalid-request', message)
}

function invalidResultError(message: string): ZenSessionHostError {
  return new ZenSessionHostError('session-host/invalid-result', message)
}

async function readEnvelope(response: ResponseLike): Promise<unknown> {
  let data: unknown
  let parsed = true
  try {
    data = await response.json()
  } catch {
    parsed = false
  }
  if (response.ok === false) {
    const failure = parsed ? envelopeError(data) : undefined
    throw new ZenSessionHostError(
      failure?.code ?? 'session-host/unavailable',
      failure?.message ?? failure?.code ?? `Session host directory request failed (HTTP ${response.status ?? 'error'})`,
    )
  }
  if (!parsed || !isRecord(data) || data.ok !== true) {
    const failure = parsed ? envelopeError(data) : undefined
    throw new ZenSessionHostError(
      failure?.code ?? 'session-host/invalid-result',
      failure?.message ?? failure?.code ?? 'Session host directory returned an invalid response',
    )
  }
  return data.value
}

function buildOperationPayload(
  hostId: string,
  observation: string,
  operation: SessionHostDirectoryReadOperation,
  workspaceId: string | undefined,
): SessionHostDirectoryPostRequest {
  if (operation === 'permissions') {
    return {
      version: SESSION_HOST_DIRECTORY_VERSION,
      hostId,
      observation,
      operation,
      workspaceId: workspaceId ?? '',
    }
  }
  return { version: SESSION_HOST_DIRECTORY_VERSION, hostId, observation, operation }
}

function assertAdapterCurrent(state: AdapterState): void {
  if (state.retired || state.controller.signal.aborted) {
    throw state.retireError ?? targetChangedError(state.hostId)
  }
}

function retireAdapter(state: AdapterState, error: ZenSessionHostError): void {
  if (state.retired) return
  state.retired = true
  state.retireError = error
  state.controller.abort(error)
}

function workspacePrefix(host: SessionHostDirectoryHost): string {
  return host.workspaceEpoch ? `#${host.workspaceEpoch}~` : ''
}

function nativeId(host: SessionHostDirectoryHost, id: string, workspace = false): string {
  const parts = fromVirtual(id)
  if (!parts) {
    if (!id || id.startsWith('zr~') || (workspace && /^#\d+~/u.test(id))) throw invalidRequestError('Invalid Host identity')
    return id
  }
  const prefix = workspace ? workspacePrefix(host) : ''
  const native = parts.id.slice(prefix.length)
  if (parts.serverId !== host.serverId || !parts.id.startsWith(prefix) || !native || native.startsWith('zr~') ||
      (workspace && /^#\d+~/u.test(native))) throw targetChangedError(host.hostId)
  return native
}

function createAdapter(
  state: AdapterState,
  fetchImpl: FetchLike,
  invalidateObservation: (state: AdapterState) => void,
  factory?: AdapterFactory,
): SessionHostLike {
  async function requestRead<O extends SessionHostDirectoryReadOperation>(
    operation: O,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<SessionHostDirectoryReadValueMap[O]> {
    assertAdapterCurrent(state)
    if (signal?.aborted) throw abortReason(signal)

    const controller = new AbortController()
    const adapterSignal = state.controller.signal
    const onAdapterAbort = (): void => { controller.abort() }
    const onCallerAbort = (): void => { controller.abort() }
    adapterSignal.addEventListener('abort', onAdapterAbort, { once: true })
    signal?.addEventListener('abort', onCallerAbort, { once: true })
    if (adapterSignal.aborted) controller.abort()
    if (signal?.aborted) controller.abort()

    let responseStatus: number | undefined
    try {
      assertAdapterCurrent(state)
      if (signal?.aborted) throw abortReason(signal)
      const response = await fetchImpl(SESSION_HOST_DIRECTORY_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildOperationPayload(state.hostId, state.observation, operation, workspaceId)),
        signal: controller.signal,
      })
      responseStatus = response.status
      assertAdapterCurrent(state)
      if (signal?.aborted) throw abortReason(signal)
      const value = await readEnvelope(response)
      assertAdapterCurrent(state)
      if (signal?.aborted) throw abortReason(signal)
      const parsed = parseSessionHostDirectoryReadResult(operation, value)
      if (parsed === undefined) {
        throw invalidResultError(`Session host ${operation} returned an invalid versioned result`)
      }
      assertAdapterCurrent(state)
      if (signal?.aborted) throw abortReason(signal)
      return parsed.value
    } catch (error) {
      assertAdapterCurrent(state)
      if (signal?.aborted) throw abortReason(signal)
      if (responseStatus === 409 && error instanceof ZenSessionHostError && error.code === OBSERVATION_CHANGED_CODE) {
        invalidateObservation(state)
        throw error
      }
      if (error instanceof ZenSessionHostError) throw error
      throw new ZenSessionHostError('session-host/unavailable', errorMessage(error), error)
    } finally {
      adapterSignal.removeEventListener('abort', onAdapterAbort)
      signal?.removeEventListener('abort', onCallerAbort)
    }
  }

  const { serverId, draftScope } = state.directory
  const virtual = (id: string) => serverId ? toVirtual(serverId, id) : id
  const workspace = (id: string) => virtual(workspacePrefix(state.directory) + id)
  async function forwardBlank(
    allocate: NonNullable<AdapterState['allocateBlank']>,
    workspaceId: string, openRequestId: string, agentPreset: string | undefined,
    lifetime: AbortSignal, cancellation: 'target-first' | 'first-abort',
  ): Promise<string> {
    const id = await allocate({ workspaceId, openRequestId, hostObservation: state.observation,
      ...(agentPreset !== undefined && { agentPreset }) }, lifetime)
    if (cancellation === 'target-first') assertAdapterCurrent(state)
    lifetime.throwIfAborted()
    const parts = fromVirtual(id)
    if (!parts?.id || parts.serverId !== serverId) throw invalidResultError('Session belongs to another Host')
    return id
  }

  const renderAdder = state.renderWorkspaceAdder
  const base = {
    ref: state.ref,
    ...(serverId && renderAdder ? {
      renderWorkspaceAdder: (props: WorkspaceAdderProps) => renderAdder(serverId, state.controller.signal, {
        ...props,
        onAdded(id) {
          assertAdapterCurrent(state)
          props.onAdded(workspace(id))
        },
      }),
    } : {}),
    ...(draftScope ? { draftScope } : {}),
  }
  if (factory && serverId) {
    const allocate = state.allocateBlank
    const adapter = factory(Object.freeze({
      ...base, signal: state.controller.signal, read: requestRead,
      nativeId: (kind: Identity, id: string) => nativeId(state.directory, id, kind === 'workspace'),
      virtualId: (kind: Identity, id: string) => kind === 'workspace' ? workspace(id) : virtual(id),
      ...(allocate && { async allocateBlank(request: SessionHostConnectBlankRequest, signal: AbortSignal) {
        assertAdapterCurrent(state)
        if (state.phase !== 'ready') throw unsupportedBlankError(state.hostId)
        const { workspaceId, agentPreset, openRequestId } = request
        if (request.resumeSessionId !== undefined || !openRequestId?.trim() ||
            workspace(nativeId(state.directory, workspaceId, true)) !== workspaceId ||
            (agentPreset !== undefined && virtual(nativeId(state.directory, agentPreset)) !== agentPreset)) {
          throw invalidRequestError('Expected a target-scoped independent allocation')
        }
        const lifetime = AbortSignal.any([signal, state.controller.signal])
        lifetime.throwIfAborted()
        return forwardBlank(allocate, workspaceId, openRequestId, agentPreset, lifetime, 'first-abort')
      } }),
    }))
    if (adapter?.ref !== state.ref || adapter.draftScope !== base.draftScope ||
        adapter.renderWorkspaceAdder !== base.renderWorkspaceAdder ||
        typeof adapter.readWorkspaces !== 'function' || typeof adapter.readAgentPresets !== 'function' ||
        typeof adapter.readModels !== 'function' || typeof adapter.readPermissions !== 'function' ||
        typeof adapter.connectBlank !== 'function') throw invalidResultError('Invalid Zen Session Host adapter')
    return adapter
  }
  return Object.freeze({
    ...base,
    async readWorkspaces(signal: AbortSignal) {
      const rows = await requestRead('workspaces', undefined, signal)
      return !serverId ? rows : {
        items: rows.items.map(row => ({ ...row, workspaceId: workspace(row.workspaceId), sessionIds: row.sessionIds.map(virtual) })),
        archivedSessionIds: rows.archivedSessionIds.map(virtual), pinnedSessionIds: rows.pinnedSessionIds.map(virtual),
      }
    },
    async readAgentPresets(signal: AbortSignal) {
      const rows = await requestRead('agentPresets', undefined, signal)
      return !serverId ? rows : { presets: rows.presets.map(row => ({ ...row, id: virtual(row.id) })) }
    },
    async readModels(signal: AbortSignal) {
      const catalog = await requestRead('models', undefined, signal)
      return !serverId ? catalog : { ...catalog, default: { ...catalog.default, provider: virtual(catalog.default.provider) },
        groups: catalog.groups.map(group => ({ ...group, id: virtual(group.id) })), routableProviders: catalog.routableProviders.map(virtual) }
    },
    readPermissions: (workspaceId: string, signal: AbortSignal) => {
      if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
        return Promise.reject(invalidRequestError('Session host permissions read requires a Workspace id'))
      }
      return requestRead('permissions', serverId ? nativeId(state.directory, workspaceId, true) : workspaceId, signal)
    },
    async connectBlank(request: SessionHostConnectBlankRequest, signal: AbortSignal) {
      assertAdapterCurrent(state)
      if (!state.allocateBlank || !serverId || state.phase !== 'ready') throw unsupportedBlankError(state.hostId)
      if (request.resumeSessionId !== undefined || !request.openRequestId?.trim()) throw invalidRequestError('Expected an independent Session allocation')
      const lifetime = AbortSignal.any([signal, state.controller.signal])
      lifetime.throwIfAborted()
      const workspaceId = workspace(nativeId(state.directory, request.workspaceId, true))
      const agentPreset = request.agentPreset === undefined ? undefined : virtual(nativeId(state.directory, request.agentPreset))
      const sessionId = await forwardBlank(state.allocateBlank, workspaceId, request.openRequestId, agentPreset, lifetime, 'target-first')
      return { sessionId }
    },
  })
}

function infoOf(state: AdapterState): SessionHostInfo {
  return {
    ref: state.ref,
    ...(state.icon === undefined ? {} : { icon: state.icon }),
    label: state.label,
    phase: state.phase,
    generation: state.generation,
    capabilities: { connectBlank: state.phase === 'ready' && !!state.allocateBlank },
  }
}

function sameDiscovery(left: SessionHostDiscovery, right: SessionHostDiscovery): boolean {
  if (left.phase !== right.phase || left.error !== right.error) return false
  if ((left.hosts === undefined) !== (right.hosts === undefined)) return false
  if (left.hosts === undefined || right.hosts === undefined) return true
  return left.hosts.length === right.hosts.length
    && left.hosts.every((host, index) => {
      const other = right.hosts?.[index]
      return other !== undefined
        && other.ref.providerId === host.ref.providerId
        && other.ref.hostId === host.ref.hostId
        && other.label === host.label
        && other.phase === host.phase
        && other.generation === host.generation
        && other.capabilities.connectBlank === host.capabilities.connectBlank
    })
}

function unrefTimer(handle: unknown): void {
  if (typeof handle === 'object' && handle !== null) {
    const maybe = handle as { unref?: unknown }
    if (typeof maybe.unref === 'function') (maybe.unref as () => void)()
  }
}

/**
 * Create one Zen Session Host Provider plus its disposal hook.
 * Polling starts only while at least one subscriber observes the discovery
 * snapshot, and every Host observation change retires the previous Adapter.
 */
export function createZenSessionHostProvider(
  options: ZenSessionHostProviderOptions = {},
): ZenSessionHostProviderHandle {
  const fetchImpl: FetchLike = options.fetchImpl
    ?? ((input, init) => globalThis.fetch(input, init))
  const pollMs = options.pollMs ?? SESSION_HOST_DIRECTORY_POLL_MS

  let disposed = false
  let snapshot: SessionHostDiscovery = { phase: 'loading' }
  let currentHosts: readonly SessionHostInfo[] = []
  let hasLoaded = false
  const states = new Map<string, AdapterState>()
  const lastGeneration = new Map<string, number>()
  let registration: { factory: AdapterFactory } | undefined
  const invalidatedObservations = new Map<string, Set<string>>()
  const listeners = new Set<() => void>()
  let subscriberCount = 0
  let epoch = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: { readonly token: number; readonly controller: AbortController } | undefined

  function publish(next: SessionHostDiscovery): void {
    if (sameDiscovery(snapshot, next)) return
    snapshot = next
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
      }
    }
  }

  function publishError(message: string): void {
    publish({
      phase: 'error',
      error: message,
      ...(hasLoaded ? { hosts: currentHosts } : {}),
    })
  }

  function switchFactory(next: typeof registration): void {
    const replacements = new Map<string, AdapterState>()
    try {
      for (const [id, current] of states) {
        if (!current.directory.serverId || current.retired) continue
        const state = { ...current, generation: current.generation + 1, controller: new AbortController() }
        replacements.set(id, state)
        state.adapter = createAdapter(state, fetchImpl, invalidateObservation, next?.factory)
      }
    } catch (error) {
      for (const state of replacements.values()) retireAdapter(state, disposedError())
      throw error
    }
    registration = next
    if (!replacements.size) return
    const previous: AdapterState[] = []
    for (const [id, state] of replacements) {
      previous.push(states.get(id)!)
      states.set(id, state)
      lastGeneration.set(id, state.generation)
    }
    currentHosts = [...states.values()].map(infoOf)
    for (const state of previous) retireAdapter(state, targetChangedError(state.hostId))
    publish({ ...snapshot, hosts: currentHosts })
  }

  const adapters: ZenSessionHostAdapters = {
    version: 1,
    register(factory) {
      if (disposed || registration || typeof factory !== 'function') throw invalidRequestError('Session adapter registration unavailable')
      const owner = { factory }
      switchFactory(owner)
      return () => {
        if (!disposed && registration === owner) switchFactory(undefined)
      }
    },
  }

  function applySnapshot(entries: readonly SessionHostDirectoryHost[]): void {
    const nextStates = new Map<string, AdapterState>()
    for (const entry of entries) {
      if (invalidatedObservations.get(entry.hostId)?.has(entry.observation)) {
        const current = states.get(entry.hostId)
        if (current !== undefined && !current.retired && current.observation !== entry.observation) {
          nextStates.set(entry.hostId, current)
        }
        continue
      }
      const previous = states.get(entry.hostId)
      if (previous !== undefined && previous.retired && previous.observation === entry.observation) continue
      if (previous !== undefined && previous.observation === entry.observation
          && previous.directory.serverId === entry.serverId
          && previous.directory.workspaceEpoch === entry.workspaceEpoch
          && previous.directory.draftScope === entry.draftScope) {
        previous.label = entry.label
        previous.phase = entry.phase
        nextStates.set(entry.hostId, previous)
        continue
      }
      if (previous !== undefined) retireAdapter(previous, targetChangedError(entry.hostId))
      const generation = (lastGeneration.get(entry.hostId) ?? 0) + 1
      lastGeneration.set(entry.hostId, generation)
      let state = {
        directory: entry,
        renderWorkspaceAdder: options.renderWorkspaceAdder,
        icon: options.renderIcon?.(entry.serverId ?? entry.hostId),
        allocateBlank: entry.connectBlank ? options.allocateBlank : undefined,
        hostId: entry.hostId,
        generation,
        observation: entry.observation,
        ref: Object.freeze({ providerId: ZEN_SESSION_HOST_PROVIDER_ID, hostId: entry.hostId }),
        controller: new AbortController(),
        adapter: undefined as unknown as SessionHostLike,
        label: entry.label,
        phase: entry.phase,
        retired: false,
        retireError: undefined,
      }
      try {
        state.adapter = createAdapter(state, fetchImpl, invalidateObservation, registration?.factory)
      } catch (error) {
        if (!registration) throw error
        const failed = state
        state = { ...state, controller: new AbortController() }
        retireAdapter(failed, invalidResultError('Cannot create Session Host adapter'))
        state.adapter = createAdapter(state, fetchImpl, invalidateObservation)
      }
      nextStates.set(entry.hostId, state)
    }
    for (const [hostId, state] of states) {
      if (!nextStates.has(hostId)) retireAdapter(state, targetChangedError(hostId))
    }
    states.clear()
    for (const [hostId, state] of nextStates) states.set(hostId, state)
    currentHosts = [...nextStates.values()].map(infoOf)
    hasLoaded = true
    publish({ phase: 'ready', hosts: currentHosts })
  }

  function invalidateObservation(state: AdapterState): void {
    let invalidated = invalidatedObservations.get(state.hostId)
    if (invalidated === undefined) {
      invalidated = new Set()
      invalidatedObservations.set(state.hostId, invalidated)
    }
    invalidated.add(state.observation)
    const current = states.get(state.hostId)
    retireAdapter(state, targetChangedError(state.hostId))
    if (current !== state) return
    states.delete(state.hostId)
    currentHosts = currentHosts.filter(info => info.ref.hostId !== state.hostId)
    if (!hasLoaded) return
    if (snapshot.phase === 'error') {
      publish({ phase: 'error', error: snapshot.error ?? 'Session host directory failed', hosts: currentHosts })
    } else {
      publish({ phase: 'ready', hosts: currentHosts })
    }
  }

  function stopPolling(): void {
    epoch += 1
    if (timer !== undefined) {
      globalThis.clearTimeout(timer)
      timer = undefined
    }
    const active = inFlight
    inFlight = undefined
    active?.controller.abort()
  }

  function isCurrentPoll(token: number, controller: AbortController): boolean {
    return !disposed
      && token === epoch
      && subscriberCount > 0
      && !controller.signal.aborted
  }

  function scheduleNext(token: number): void {
    if (disposed || token !== epoch || subscriberCount === 0 || timer !== undefined) return
    const handle: unknown = globalThis.setTimeout(() => {
      timer = undefined
      if (disposed || token !== epoch || subscriberCount === 0) return
      startPolling()
    }, pollMs)
    unrefTimer(handle)
    timer = handle as ReturnType<typeof setTimeout>
  }

  function startPolling(): void {
    if (disposed || subscriberCount === 0 || inFlight !== undefined) return
    epoch += 1
    const token = epoch
    const controller = new AbortController()
    inFlight = { token, controller }
    void pollOnce(token, controller)
  }

  async function pollOnce(token: number, controller: AbortController): Promise<void> {
    let entries: readonly SessionHostDirectoryHost[] | undefined
    let failure: string | undefined
    try {
      const response = await fetchImpl(SESSION_HOST_DIRECTORY_ROUTE, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!isCurrentPoll(token, controller)) return
      const value = await readEnvelope(response)
      if (!isCurrentPoll(token, controller)) return
      const parsed = parseSessionHostDirectorySnapshot(value)
      if (parsed === undefined) {
        throw invalidResultError('Session host directory returned an invalid snapshot')
      }
      entries = parsed.hosts
    } catch (error) {
      if (!isCurrentPoll(token, controller)) return
      failure = errorMessage(error)
    }
    if (inFlight?.token === token) inFlight = undefined
    if (!isCurrentPoll(token, controller)) return
    if (entries !== undefined) {
      applySnapshot(entries)
    } else {
      publishError(failure ?? 'Session host directory request failed')
    }
    scheduleNext(token)
  }

  function subscribe(listener: () => void): () => void {
    if (disposed) return () => {}
    listeners.add(listener)
    subscriberCount = listeners.size
    if (subscriberCount === 1) startPolling()
    return () => {
      if (!listeners.delete(listener)) return
      subscriberCount = listeners.size
      if (subscriberCount === 0) stopPolling()
    }
  }

  function resolveHost(hostId: string): SessionHostLike | undefined {
    if (disposed || typeof hostId !== 'string') return undefined
    const state = states.get(hostId)
    if (state === undefined || state.retired) return undefined
    return state.adapter
  }

  function ownerOf(id: string, workspace: boolean): string | undefined {
    const parts = fromVirtual(id)
    if (!parts?.id) return undefined
    let owner: AdapterState | undefined
    for (const state of states.values()) {
      if (state.retired || state.directory.serverId !== parts.serverId) continue
      if (owner) return undefined
      owner = state
    }
    if (!owner) return undefined
    try {
      nativeId(owner.directory, id, workspace)
      const adapter = owner.adapter
      const check = workspace ? adapter.ownsWorkspace : adapter.ownsSession
      if (check !== undefined) {
        if (snapshot.phase !== 'ready' || owner.phase !== 'ready' || typeof check !== 'function') return undefined
        if (check.call(adapter, id) !== true) return undefined
      }
      // A synchronous callback can unregister its own factory before returning.
      if (owner.retired || states.get(owner.hostId) !== owner) return undefined
      return owner.hostId
    } catch {
      return undefined
    }
  }

  const provider: SessionHostProviderLike = {
    id: ZEN_SESSION_HOST_PROVIDER_ID,
    hosts: {
      getSnapshot: () => snapshot,
      subscribe,
    },
    resolve: resolveHost,
    hostForSession: sessionId => ownerOf(sessionId, false),
    hostForWorkspace: workspaceId => ownerOf(workspaceId, true),
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    stopPolling()
    const activeStates = [...states.values()]
    states.clear()
    for (const state of activeStates) retireAdapter(state, disposedError())
    listeners.clear()
    invalidatedObservations.clear()
    subscriberCount = 0
  }

  return { provider, adapters, dispose }
}

/**
 * Mount the optional Zen Provider inside its own Cordis child fiber.
 * On an older Core without `sessionHosts`, the injection never runs, so no
 * directory request or polling is started. The registration is an effect of
 * the injected fiber and is unregistered (and its adapters retired) on unload.
 */
export function registerZenSessionHostProvider(
  ctx: SessionHostContextLike,
  options?: ZenSessionHostProviderOptions,
): void {
  // Gateway shells cannot access this local-owner HTTP route. This marker only
  // avoids polling; admission is always checked on the Host.
  if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-lan-device')) return
  ctx.inject(['sessionHosts'], (scope) => {
    const registry = scope.get('sessionHosts') as Partial<SessionHostsRegistryLike> | undefined
    if (registry === undefined || typeof registry.registerProvider !== 'function') return
    const hosts = registry as SessionHostsRegistryLike
    const sessions = scope.get('sessions') as Pick<ZenSessionHostProviderOptions, 'allocateBlank'> | undefined
    const handle = createZenSessionHostProvider({
      ...(typeof sessions?.allocateBlank === 'function' ? { allocateBlank: sessions.allocateBlank.bind(sessions) } : {}),
      ...options,
    })
    scope.effect(() => {
      let unregister: (() => void) | undefined
      try {
        unregister = hosts.registerProvider(handle.provider)
      } catch (error) {
        handle.dispose()
        throw error
      }
      return () => {
        try {
          unregister?.()
        } finally {
          handle.dispose()
        }
      }
    }, 'dsh-zen-remote: session host provider')
    scope.provide?.('zenSessionHostAdapters', handle.adapters)
  })
}
