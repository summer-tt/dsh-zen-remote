/**
 * Target-side implementation of the versioned local Host directory reads.
 *
 * The relay only exposes this handler for the closed
 * `zenSessionHostDirectory` namespace; every read resolves a fixed native
 * endpoint, confirms its strict Typert descriptor and live Service instance,
 * calls it through the local-only gateway with the authenticated owner peer,
 * and filters the native DTO before it travels. Missing definitions never
 * fall back to legacy aggregated endpoints.
 */

import { isPlainObject } from './plain-object.js'
import { VIRTUAL_ID_PREFIX } from './virtual-id.js'
import { withPeer } from './owner-peer.js'
import { filterDraftAgentPresets, filterModelCatalogResult } from './relay-filter.js'
import type { DraftPermissionPolicy } from './new-conversation/draft-permissions.js'
import {
  parseSessionHostDirectoryReadResult,
  SESSION_HOST_DIRECTORY_VERSION,
  type SessionHostDirectoryAgentPreset,
  type SessionHostDirectoryAgentPresetRoster,
  type SessionHostDirectoryCapabilities,
  type SessionHostDirectoryDescribeResult,
  type SessionHostDirectoryErrorCode,
  type SessionHostDirectoryModelCatalog,
  type SessionHostDirectoryPermissionCatalog,
  type SessionHostDirectoryPresetOption,
  type SessionHostDirectoryReadArgs,
  type SessionHostDirectoryReadResult,
  type SessionHostDirectoryWorkspaceBaseline,
  type SessionHostDirectoryWorkspaceView,
} from './session-host-directory-wire.js'

type ReflectSource = () => { get(name: string): unknown } | undefined

interface NativeDirectoryMethod {
  readonly operation: 'workspaces' | 'agentPresets' | 'models' | 'permissions'
  readonly namespace: string
  readonly method: string
  readonly service: string
  readonly implementation: string
  readonly stream: boolean
}

const NATIVE_METHODS: Readonly<Record<NativeDirectoryMethod['operation'], NativeDirectoryMethod>> = {
  workspaces: {
    operation: 'workspaces',
    namespace: 'workspace',
    method: 'followLocal',
    service: 'workspaceController',
    implementation: 'followLocal',
    stream: true,
  },
  agentPresets: {
    operation: 'agentPresets',
    namespace: 'agentPresets',
    method: 'localList',
    service: 'agentPresets',
    implementation: 'remoteExportLocalList',
    stream: false,
  },
  models: {
    operation: 'models',
    namespace: 'models',
    method: 'localCatalog',
    service: 'modelController',
    implementation: 'localCatalog',
    stream: false,
  },
  permissions: {
    operation: 'permissions',
    namespace: 'permissionPresets',
    method: 'catalog',
    service: 'permissionPresets',
    implementation: 'catalog',
    stream: false,
  },
}

const ERROR_MESSAGES: Readonly<Record<SessionHostDirectoryErrorCode, string>> = {
  'bad-request': 'Invalid session host directory request',
  forbidden: 'An authenticated device is required',
  'remote-unsupported': 'The selected Host does not support this directory read',
  'workspace-not-found': 'The selected workspace does not belong to this Host',
  'directory-failed': 'The local directory read failed',
  'directory-revoked': 'The directory request is no longer authorized',
  'permission-default-unavailable': 'The selected Host has no usable default permission preset',
}

const ERROR_STATUS: Readonly<Record<SessionHostDirectoryErrorCode, number>> = {
  'bad-request': 400,
  forbidden: 403,
  'remote-unsupported': 501,
  'workspace-not-found': 404,
  'directory-failed': 502,
  'directory-revoked': 403,
  'permission-default-unavailable': 409,
}

export class SessionHostDirectoryTargetError extends Error {
  readonly code: SessionHostDirectoryErrorCode
  readonly status: number

  constructor(code: SessionHostDirectoryErrorCode, message?: string) {
    super(message ?? ERROR_MESSAGES[code])
    this.name = 'SessionHostDirectoryTargetError'
    this.code = code
    this.status = ERROR_STATUS[code]
  }
}

export interface SessionHostDirectoryNativeGateway {
  invoke(call: {
    namespace: string
    method: string
    args: unknown
    signal?: AbortSignal
    peer?: unknown
  }): Promise<unknown>
  stream(call: {
    namespace: string
    method: string
    args: unknown
    signal?: AbortSignal
    peer?: unknown
  }): Promise<AsyncIterable<unknown>>
}

/** Host wiring supplied by `index.ts` (real reflection + existing draft policy). */
export interface SessionHostDirectoryTargetHostOptions {
  readonly reflect: ReflectSource
  readonly describeDraftPermissions: DraftPermissionPolicy['catalog']
  readonly hasWorkspace: (workspaceId: string) => boolean
}

export interface SessionHostDirectoryTargetOptions extends SessionHostDirectoryTargetHostOptions {
  readonly gateway: SessionHostDirectoryNativeGateway
  readonly getPeer?: () => unknown
}

export interface SessionHostDirectoryTargetCall {
  /** Authenticated device marker for this request; peers are already verified by the relay gate. */
  readonly device: string
  readonly signal: AbortSignal
  /** Current share-table reachability for native Session ids. */
  readonly isAccessible: (sessionId: string) => boolean
  /** Throws when the caller's transport authentication or Host authorization is no longer current. */
  readonly assertCurrent: () => void
}

export interface SessionHostDirectoryTarget {
  describe(call: SessionHostDirectoryTargetCall): Promise<SessionHostDirectoryDescribeResult>
  read(
    call: SessionHostDirectoryTargetCall,
    args: SessionHostDirectoryReadArgs,
  ): Promise<SessionHostDirectoryReadResult>
}

function errorOf(code: SessionHostDirectoryErrorCode): SessionHostDirectoryTargetError {
  return new SessionHostDirectoryTargetError(code)
}

function assertCall(call: SessionHostDirectoryTargetCall): void {
  if (typeof call.device !== 'string' || call.device.trim() === '') throw errorOf('forbidden')
  if (typeof call.isAccessible !== 'function' || typeof call.assertCurrent !== 'function') throw errorOf('directory-failed')
  assertCurrent(call)
}

function assertCurrent(call: SessionHostDirectoryTargetCall): void {
  if (call.signal.aborted) throw errorOf('directory-revoked')
  try {
    call.assertCurrent()
  } catch (error) {
    if (error instanceof SessionHostDirectoryTargetError) throw error
    throw errorOf('directory-revoked')
  }
}

function safeAccessible(call: SessionHostDirectoryTargetCall, sessionId: string): boolean {
  try {
    return call.isAccessible(sessionId) === true
  } catch {
    return false
  }
}

function readLocalDescriptor(reflect: ReflectSource, endpoint: string): Record<string, unknown> | undefined {
  let typert: unknown
  try {
    typert = reflect()?.get('typert')
  } catch {
    return undefined
  }
  if (!isPlainObject(typert)) return undefined
  const local = typert.local
  if (!isPlainObject(local) || typeof local.get !== 'function') return undefined
  let descriptor: unknown
  try {
    descriptor = Reflect.apply(local.get as (...args: unknown[]) => unknown, local, [endpoint])
  } catch {
    return undefined
  }
  return isPlainObject(descriptor) ? descriptor : undefined
}

/**
 * Confirm a current strict descriptor AND a live Service instance exposing
 * its implementation method. `hasSeen`, handshake flags and client artifacts
 * deliberately play no part here.
 */
function probeNativeMethod(reflect: ReflectSource, spec: NativeDirectoryMethod): boolean {
  const endpoint = `${spec.namespace}/${spec.method}`
  const descriptor = readLocalDescriptor(reflect, endpoint)
  if (descriptor === undefined) return false
  if (descriptor.namespace !== spec.namespace || descriptor.method !== spec.method) return false
  if (typeof descriptor.service !== 'string' || descriptor.service !== spec.service) return false
  if (spec.stream) {
    if (descriptor.mode !== 'stream') return false
  } else if (Object.prototype.hasOwnProperty.call(descriptor, 'mode')) {
    // Unary descriptors omit `mode` entirely; a present key is not the strict shape.
    return false
  }
  if (!isPlainObject(descriptor.invocation) || descriptor.invocation.kind !== 'direct') return false
  if (!Array.isArray(descriptor.parameters) || descriptor.parameters.length !== 0) return false
  if (!isPlainObject(descriptor.result) || descriptor.result.mode !== 'strict') return false
  const implementation = typeof descriptor.implementation === 'string' && descriptor.implementation !== ''
    ? descriptor.implementation
    : descriptor.method
  if (implementation !== spec.implementation) return false
  let service: unknown
  try {
    service = reflect()?.get(descriptor.service)
  } catch {
    service = undefined
  }
  if (service === null || (typeof service !== 'object' && typeof service !== 'function')) return false
  let method: unknown
  try {
    method = Reflect.get(service as object, implementation)
  } catch {
    return false
  }
  return typeof method === 'function'
}

function mapNativeFailure(error: unknown, call: SessionHostDirectoryTargetCall): SessionHostDirectoryTargetError {
  if (error instanceof SessionHostDirectoryTargetError) return error
  if (call.signal.aborted) return errorOf('directory-revoked')
  const code = isPlainObject(error) && typeof error.code === 'string' ? error.code : ''
  if (code === 'gateway/invocation-unavailable'
    || code === 'gateway/definition-unavailable'
    || code === 'gateway/method-unavailable'
    || code === 'gateway/method-not-found'
    || code === 'gateway/service-unavailable') return errorOf('remote-unsupported')
  if (code === 'remote-access/denied' || code === 'gateway/unauthorized' || code === 'forbidden') {
    return errorOf('forbidden')
  }
  return errorOf('directory-failed')
}

function mapDraftFailure(error: unknown, call: SessionHostDirectoryTargetCall): SessionHostDirectoryTargetError {
  if (error instanceof SessionHostDirectoryTargetError) return error
  if (call.signal.aborted) return errorOf('directory-revoked')
  const code = isPlainObject(error) && typeof error.code === 'string' ? error.code : ''
  const status = isPlainObject(error) && typeof error.status === 'number' ? error.status : undefined
  if (code === 'workspace-not-found') return errorOf('workspace-not-found')
  if (code === 'draft-permissions-unsupported') return errorOf('remote-unsupported')
  if (code === 'forbidden' || status === 403) return errorOf('forbidden')
  if (status === 400) return errorOf('bad-request')
  return errorOf('directory-failed')
}

function accessibleSessionIds(value: unknown, call: SessionHostDirectoryTargetCall): string[] {
  if (!Array.isArray(value)) throw errorOf('directory-failed')
  const ids: string[] = []
  for (const id of value) {
    if (typeof id !== 'string' || id === '') throw errorOf('directory-failed')
    if (safeAccessible(call, id)) ids.push(id)
  }
  return ids
}

function readWorkspaceBaseline(
  value: Record<string, unknown>,
  call: SessionHostDirectoryTargetCall,
): SessionHostDirectoryWorkspaceBaseline {
  if (!Array.isArray(value.items)
    || !Array.isArray(value.archivedSessionIds)
    || !Array.isArray(value.pinnedSessionIds)) throw errorOf('directory-failed')
  const items: SessionHostDirectoryWorkspaceView[] = []
  for (const raw of value.items) {
    if (!isPlainObject(raw)) throw errorOf('directory-failed')
    const workingDirectory = raw.path
    const title = raw.title
    const createdAt = raw.createdAt
    const updatedAt = raw.updatedAt
    if (typeof raw.workspaceId !== 'string' || raw.workspaceId === '' || raw.workspaceId.startsWith(VIRTUAL_ID_PREFIX)
      || typeof workingDirectory !== 'string' || typeof title !== 'string'
      || typeof createdAt !== 'string' || typeof updatedAt !== 'string') throw errorOf('directory-failed')
    if (raw.originalTitle !== undefined && typeof raw.originalTitle !== 'string') throw errorOf('directory-failed')
    if (raw.statusLabel !== undefined && typeof raw.statusLabel !== 'string') throw errorOf('directory-failed')
    items.push({
      workspaceId: raw.workspaceId,
      path: workingDirectory,
      title,
      ...(typeof raw.originalTitle === 'string' ? { originalTitle: raw.originalTitle } : {}),
      ...(typeof raw.statusLabel === 'string' ? { statusLabel: raw.statusLabel } : {}),
      sessionIds: accessibleSessionIds(raw.sessionIds, call),
      createdAt,
      updatedAt,
    })
  }
  return {
    items,
    archivedSessionIds: accessibleSessionIds(value.archivedSessionIds, call),
    pinnedSessionIds: accessibleSessionIds(value.pinnedSessionIds, call),
  }
}

function readWorkspaceBaselineFrame(
  frame: unknown,
  call: SessionHostDirectoryTargetCall,
): SessionHostDirectoryWorkspaceBaseline {
  if (!isPlainObject(frame) || frame.type !== 'baseline' || !isPlainObject(frame.value)) {
    throw errorOf('directory-failed')
  }
  if (Object.prototype.hasOwnProperty.call(frame.value, 'deferredRelayServers')
    && frame.value.deferredRelayServers !== undefined) {
    // A composed Relay baseline is not the serving Host's own directory.
    throw errorOf('directory-failed')
  }
  return readWorkspaceBaseline(frame.value, call)
}

/**
 * Re-filter an already projected local Workspace baseline with the caller's
 * LATEST share reachability. Exported for the relay route's final check after
 * its `await read` microtask boundary.
 */
export function refilterSessionHostDirectoryWorkspaces(
  value: unknown,
  isAccessible: (sessionId: string) => boolean,
): SessionHostDirectoryWorkspaceBaseline | undefined {
  const accessible = (sessionId: string): boolean => {
    try {
      return isAccessible(sessionId) === true
    } catch {
      return false
    }
  }
  if (!isPlainObject(value) || !Array.isArray(value.items)
    || !Array.isArray(value.archivedSessionIds) || !Array.isArray(value.pinnedSessionIds)) return undefined
  const filterIds = (ids: unknown[]): string[] | undefined => {
    const out: string[] = []
    for (const id of ids) {
      if (typeof id !== 'string' || id === '') return undefined
      if (accessible(id)) out.push(id)
    }
    return out
  }
  const archived = filterIds(value.archivedSessionIds)
  const pinned = filterIds(value.pinnedSessionIds)
  if (archived === undefined || pinned === undefined) return undefined
  const items: SessionHostDirectoryWorkspaceView[] = []
  for (const raw of value.items) {
    if (!isPlainObject(raw) || typeof raw.workspaceId !== 'string' || raw.workspaceId === ''
      || raw.workspaceId.startsWith(VIRTUAL_ID_PREFIX)
      || typeof raw.path !== 'string' || typeof raw.title !== 'string'
      || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') return undefined
    if (raw.originalTitle !== undefined && typeof raw.originalTitle !== 'string') return undefined
    if (raw.statusLabel !== undefined && typeof raw.statusLabel !== 'string') return undefined
    const sessionIds = filterIds(Array.isArray(raw.sessionIds) ? raw.sessionIds : [])
    if (!Array.isArray(raw.sessionIds) || sessionIds === undefined) return undefined
    items.push({
      workspaceId: raw.workspaceId,
      path: raw.path,
      title: raw.title,
      ...(typeof raw.originalTitle === 'string' ? { originalTitle: raw.originalTitle } : {}),
      ...(typeof raw.statusLabel === 'string' ? { statusLabel: raw.statusLabel } : {}),
      sessionIds,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    })
  }
  return { items, archivedSessionIds: archived, pinnedSessionIds: pinned }
}

export function projectAgentPresetRoster(raw: unknown): SessionHostDirectoryAgentPresetRoster {
  if (!isPlainObject(raw) || !Array.isArray(raw.presets)) throw errorOf('directory-failed')
  const filtered = filterDraftAgentPresets(raw)
  const presets: SessionHostDirectoryAgentPreset[] = []
  for (const row of filtered.presets) {
    if (typeof row.id !== 'string' || row.id === '') continue
    presets.push({
      id: row.id,
      isDefault: row.isDefault === true,
      ...(typeof row.name === 'string' ? { name: row.name } : {}),
      ...(typeof row.description === 'string' ? { description: row.description } : {}),
    })
  }
  return { presets }
}

export function projectModelCatalog(raw: unknown): SessionHostDirectoryModelCatalog {
  if (!isPlainObject(raw)
    || !isPlainObject(raw.default)
    || !Array.isArray(raw.routableProviders)
    || !Array.isArray(raw.groups)
    || !Array.isArray(raw.failures)) throw errorOf('directory-failed')
  const filtered = filterModelCatalogResult(raw)
  if (!isPlainObject(filtered) || !Array.isArray(filtered.failures) || filtered.failures.length !== 0) {
    throw errorOf('directory-failed')
  }
  return filtered as unknown as SessionHostDirectoryModelCatalog
}

interface NativePermissionOption {
  readonly value: string
  readonly name: string
  readonly description?: string
}

function parseNativePermissionOptions(value: unknown): NativePermissionOption[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined
  const options: NativePermissionOption[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isPlainObject(raw)
      || typeof raw.value !== 'string' || raw.value === '' || raw.value.length > 128
      || typeof raw.name !== 'string' || raw.name.length > 256
      || (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 1000))
      || seen.has(raw.value)) return undefined
    seen.add(raw.value)
    options.push({
      value: raw.value,
      name: raw.name,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    })
  }
  return options
}

function parseNativePermissionCatalog(value: unknown): {
  options: NativePermissionOption[]
  defaultOptions: NativePermissionOption[]
  defaultPreset: string
} | undefined {
  if (!isPlainObject(value)) return undefined
  const options = parseNativePermissionOptions(value.options)
  const defaultOptions = parseNativePermissionOptions(value.defaultOptions)
  if (options === undefined || defaultOptions === undefined) return undefined
  if (typeof value.defaultPreset !== 'string' || value.defaultPreset === '') return undefined
  return { options, defaultOptions, defaultPreset: value.defaultPreset }
}

function projectDraftPermissionCatalog(value: unknown): {
  options: SessionHostDirectoryPresetOption[]
  defaultPreset: string | undefined
} | undefined {
  if (!isPlainObject(value) || !Array.isArray(value.options)) return undefined
  const options: SessionHostDirectoryPresetOption[] = []
  const seen = new Set<string>()
  for (const raw of value.options) {
    if (!isPlainObject(raw)
      || typeof raw.value !== 'string' || raw.value === '' || raw.value.length > 128
      || typeof raw.name !== 'string' || raw.name.length > 256
      || (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 1000))
      || (raw.fullAccess !== undefined && raw.fullAccess !== true)
      || seen.has(raw.value)) return undefined
    seen.add(raw.value)
    options.push({
      value: raw.value,
      name: raw.name,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(raw.fullAccess === true ? { fullAccess: true as const } : {}),
    })
  }
  const defaultPreset = typeof value.defaultPreset === 'string' && seen.has(value.defaultPreset)
    ? value.defaultPreset
    : undefined
  return { options, defaultPreset }
}

export function createSessionHostDirectoryTarget(options: SessionHostDirectoryTargetOptions): SessionHostDirectoryTarget {
  const invokeNative = async (spec: NativeDirectoryMethod, call: SessionHostDirectoryTargetCall): Promise<unknown> => {
    try {
      return await options.gateway.invoke(withPeer({
        namespace: spec.namespace,
        method: spec.method,
        args: {},
        signal: call.signal,
      }, options.getPeer))
    } catch (error) {
      throw mapNativeFailure(error, call)
    }
  }

  const openNativeStream = async (
    spec: NativeDirectoryMethod,
    call: SessionHostDirectoryTargetCall,
  ): Promise<AsyncIterable<unknown>> => {
    try {
      return await options.gateway.stream(withPeer({
        namespace: spec.namespace,
        method: spec.method,
        args: {},
        signal: call.signal,
      }, options.getPeer))
    } catch (error) {
      throw mapNativeFailure(error, call)
    }
  }

  const workspaceIsNative = (workspaceId: string): boolean => {
    if (workspaceId.startsWith(VIRTUAL_ID_PREFIX)) return false
    if (typeof options.hasWorkspace !== 'function') return false
    try {
      return options.hasWorkspace(workspaceId) === true
    } catch {
      return false
    }
  }

  const workspaceRegistryLive = (): boolean => {
    let registry: unknown
    try {
      registry = options.reflect()?.get('workspaceRegistry')
    } catch {
      return false
    }
    return registry !== null && typeof registry === 'object'
      && typeof (registry as { get?: unknown }).get === 'function'
  }

  const capabilities = (): SessionHostDirectoryCapabilities => ({
    workspaces: probeNativeMethod(options.reflect, NATIVE_METHODS.workspaces),
    agentPresets: probeNativeMethod(options.reflect, NATIVE_METHODS.agentPresets),
    models: probeNativeMethod(options.reflect, NATIVE_METHODS.models),
    permissions: probeNativeMethod(options.reflect, NATIVE_METHODS.permissions)
      && typeof options.describeDraftPermissions === 'function'
      && typeof options.hasWorkspace === 'function'
      && workspaceRegistryLive(),
    connectBlank: false,
  })

  const assertSupported = (spec: NativeDirectoryMethod): void => {
    if (!probeNativeMethod(options.reflect, spec)) {
      throw errorOf('remote-unsupported')
    }
    if (spec.operation === 'permissions'
      && (typeof options.describeDraftPermissions !== 'function' || typeof options.hasWorkspace !== 'function')) {
      throw errorOf('remote-unsupported')
    }
    if (spec.operation === 'permissions' && !workspaceRegistryLive()) {
      throw errorOf('remote-unsupported')
    }
  }

  const readWorkspaces = async (
    call: SessionHostDirectoryTargetCall,
    spec: NativeDirectoryMethod,
  ): Promise<SessionHostDirectoryWorkspaceBaseline> => {
    let iterator: AsyncIterator<unknown> | undefined
    let provisional: SessionHostDirectoryWorkspaceBaseline | undefined
    try {
      const iterable = await openNativeStream(spec, call)
      iterator = iterable[Symbol.asyncIterator]()
      const first = await iterator.next()
      assertCurrent(call)
      if (first.done === true) throw errorOf('directory-failed')
      provisional = readWorkspaceBaselineFrame(first.value, call)
      assertCurrent(call)
    } catch (error) {
      if (error instanceof SessionHostDirectoryTargetError) throw error
      throw mapNativeFailure(error, call)
    } finally {
      if (iterator !== undefined) await Promise.resolve(iterator.return?.()).catch(() => {})
    }
    assertCurrent(call)
    if (provisional === undefined) throw errorOf('directory-failed')
    // Share authorization may have changed while the stream was closing.
    const value = refilterSessionHostDirectoryWorkspaces(
      provisional,
      sessionId => safeAccessible(call, sessionId),
    )
    if (value === undefined) throw errorOf('directory-failed')
    assertCurrent(call)
    return value
  }

  const readAgentPresets = async (
    call: SessionHostDirectoryTargetCall,
    spec: NativeDirectoryMethod,
  ): Promise<SessionHostDirectoryAgentPresetRoster> => {
    const raw = await invokeNative(spec, call)
    assertCurrent(call)
    const roster = projectAgentPresetRoster(raw)
    assertCurrent(call)
    return roster
  }

  const readModels = async (
    call: SessionHostDirectoryTargetCall,
    spec: NativeDirectoryMethod,
  ): Promise<SessionHostDirectoryModelCatalog> => {
    const raw = await invokeNative(spec, call)
    assertCurrent(call)
    const catalog = projectModelCatalog(raw)
    assertCurrent(call)
    return catalog
  }

  const readPermissions = async (
    call: SessionHostDirectoryTargetCall,
    spec: NativeDirectoryMethod,
    workspaceId: string,
  ): Promise<SessionHostDirectoryPermissionCatalog> => {
    if (!workspaceIsNative(workspaceId)) throw errorOf('workspace-not-found')
    const nativeRaw = await invokeNative(spec, call)
    assertCurrent(call)
    const native = parseNativePermissionCatalog(nativeRaw)
    if (native === undefined) throw errorOf('directory-failed')
    let draftRaw: unknown
    try {
      draftRaw = await options.describeDraftPermissions(call.device, workspaceId)
    } catch (error) {
      throw mapDraftFailure(error, call)
    }
    assertCurrent(call)
    if (!workspaceRegistryLive()) throw errorOf('remote-unsupported')
    if (!workspaceIsNative(workspaceId)) throw errorOf('workspace-not-found')
    const draft = projectDraftPermissionCatalog(draftRaw)
    if (draft === undefined) throw errorOf('directory-failed')
    // Only options present in the native catalog AND projected by the draft
    // policy may leave the target; each side can hide options the other keeps.
    const nativeOptionValues = new Set(native.options.map(option => option.value))
    const projectedOptions = draft.options
      .filter(option => nativeOptionValues.has(option.value))
      .map(option => ({ ...option }))
    const projectedByValue = new Map(projectedOptions.map(option => [option.value, option]))
    const defaultOptions: SessionHostDirectoryPresetOption[] = []
    const seenDefaults = new Set<string>()
    for (const option of native.defaultOptions) {
      const projected = projectedByValue.get(option.value)
      if (projected === undefined || seenDefaults.has(option.value)) continue
      seenDefaults.add(option.value)
      defaultOptions.push({ ...projected })
    }
    const defaultPreset = draft.defaultPreset
    if (defaultPreset === undefined
      || native.defaultPreset !== defaultPreset
      || !projectedByValue.has(defaultPreset)
      || !seenDefaults.has(defaultPreset)) {
      throw errorOf('permission-default-unavailable')
    }
    assertCurrent(call)
    return { options: projectedOptions, defaultOptions, defaultPreset }
  }

  return {
    async describe(call) {
      assertCall(call)
      const result: SessionHostDirectoryDescribeResult = {
        version: SESSION_HOST_DIRECTORY_VERSION,
        capabilities: capabilities(),
      }
      assertCurrent(call)
      return result
    },
    async read(call, args) {
      assertCall(call)
      if (typeof args !== 'object' || args === null) throw errorOf('bad-request')
      const spec = NATIVE_METHODS[args.operation]
      if (spec === undefined) throw errorOf('bad-request')
      assertSupported(spec)
      let value: unknown
      switch (args.operation) {
        case 'workspaces':
          value = await readWorkspaces(call, spec)
          break
        case 'agentPresets':
          value = await readAgentPresets(call, spec)
          break
        case 'models':
          value = await readModels(call, spec)
          break
        case 'permissions':
          value = await readPermissions(call, spec, args.workspaceId)
          break
      }
      assertCurrent(call)
      // One shared strict projection at the target exit: a fake or future
      // native gateway cannot return a malformed/mis-typed operation DTO.
      const result = parseSessionHostDirectoryReadResult(args.operation, {
        version: SESSION_HOST_DIRECTORY_VERSION,
        value,
      })
      if (result === undefined) throw errorOf('directory-failed')
      return result
    },
  }
}
