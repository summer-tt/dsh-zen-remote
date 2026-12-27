/**
 * Shared wire vocabulary for the versioned per-Host directory endpoints.
 *
 * Pure module: no Node imports, safe for both the Host and Client
 * compilation faces. Every parser is strict about key sets, the declared
 * version, and the exact value shapes so neither side can smuggle extra
 * fields through a route that means to expose one read-only operation.
 */

export const SESSION_HOST_DIRECTORY_VERSION = 1 as const
export const SESSION_HOST_DIRECTORY_NAMESPACE = 'zenSessionHostDirectory'
/** Absolute browser pathname of the Host-local directory route. */
export const SESSION_HOST_DIRECTORY_ROUTE = '/_dsh/zen-remote/client/session-host-directory'

export const SESSION_HOST_DIRECTORY_METHODS = ['describe', 'read'] as const
export type SessionHostDirectoryMethod = (typeof SESSION_HOST_DIRECTORY_METHODS)[number]

export const SESSION_HOST_DIRECTORY_OPERATIONS = [
  'describe',
  'workspaces',
  'agentPresets',
  'models',
  'permissions',
] as const
export type SessionHostDirectoryOperation = (typeof SESSION_HOST_DIRECTORY_OPERATIONS)[number]

export const SESSION_HOST_DIRECTORY_READ_OPERATIONS = [
  'workspaces',
  'agentPresets',
  'models',
  'permissions',
] as const
export type SessionHostDirectoryReadOperation = (typeof SESSION_HOST_DIRECTORY_READ_OPERATIONS)[number]

export const SESSION_HOST_DIRECTORY_PHASES = ['connecting', 'ready', 'offline', 'unavailable'] as const
export type SessionHostDirectoryPhase = (typeof SESSION_HOST_DIRECTORY_PHASES)[number]

export const SESSION_HOST_DIRECTORY_ERROR_CODES = {
  badRequest: 'bad-request',
  forbidden: 'forbidden',
  unsupported: 'remote-unsupported',
  workspaceNotFound: 'workspace-not-found',
  failed: 'directory-failed',
  revoked: 'directory-revoked',
  permissionDefaultUnavailable: 'permission-default-unavailable',
} as const
export type SessionHostDirectoryErrorCode =
  (typeof SESSION_HOST_DIRECTORY_ERROR_CODES)[keyof typeof SESSION_HOST_DIRECTORY_ERROR_CODES]

const MAX_HOST_ID_LENGTH = 256
const MAX_OBSERVATION_LENGTH = 512
const MAX_LABEL_LENGTH = 256
const MAX_WORKSPACE_ID_LENGTH = 256
/** Display-side virtual ids must never stand in for an authoritative local id. */
const VIRTUAL_ID_PREFIX = 'zr~'

export interface SessionHostDirectoryHost {
  readonly hostId: string
  readonly label: string
  readonly phase: SessionHostDirectoryPhase
  readonly observation: string
  readonly serverId?: string
  readonly workspaceEpoch?: number
  readonly draftScope?: string
  readonly nativeCreate?: true
  readonly connectBlank?: true
}

export interface SessionHostDirectorySnapshot {
  readonly version: 1
  readonly hosts: readonly SessionHostDirectoryHost[]
}

export interface SessionHostDirectoryCapabilities {
  readonly workspaces: boolean
  readonly agentPresets: boolean
  readonly models: boolean
  readonly permissions: boolean
  /** Managed blank creation is not part of stage 2. */
  readonly connectBlank: false
}

export interface SessionHostDirectoryDescribeArgs {
  readonly version: 1
}

export interface SessionHostDirectoryReadArgsNonPermissions {
  readonly version: 1
  readonly operation: 'workspaces' | 'agentPresets' | 'models'
}

export interface SessionHostDirectoryReadArgsPermissions {
  readonly version: 1
  readonly operation: 'permissions'
  readonly workspaceId: string
}

export type SessionHostDirectoryReadArgs =
  | SessionHostDirectoryReadArgsNonPermissions
  | SessionHostDirectoryReadArgsPermissions

export type SessionHostDirectoryPostRequest =
  | {
    readonly version: 1
    readonly hostId: string
    readonly observation: string
    readonly operation: 'describe' | 'workspaces' | 'agentPresets' | 'models'
  }
  | {
    readonly version: 1
    readonly hostId: string
    readonly observation: string
    readonly operation: 'permissions'
    readonly workspaceId: string
  }

export interface SessionHostDirectoryDescribeResult {
  readonly version: 1
  readonly capabilities: SessionHostDirectoryCapabilities
}

export interface SessionHostDirectoryReadResult<T = unknown> {
  readonly version: 1
  readonly value: T
}

export interface SessionHostDirectoryError {
  readonly code: SessionHostDirectoryErrorCode
  readonly message?: string
}

export interface SessionHostDirectoryErrorEnvelope {
  readonly ok: false
  readonly error: SessionHostDirectoryError
}

/** One durable Workspace projected for directory consumers. */
export interface SessionHostDirectoryWorkspaceView {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly originalTitle?: string
  readonly statusLabel?: string
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** Local Workspace baseline with every Session list already visibility-filtered. */
export interface SessionHostDirectoryWorkspaceBaseline {
  readonly items: readonly SessionHostDirectoryWorkspaceView[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
}

/** One selectable preset row; unrelated configuration and failures stay out. */
export interface SessionHostDirectoryAgentPreset {
  readonly id: string
  readonly isDefault: boolean
  readonly name?: string
  readonly description?: string
}

export interface SessionHostDirectoryAgentPresetRoster {
  readonly presets: readonly SessionHostDirectoryAgentPreset[]
}

export interface SessionHostDirectoryModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface SessionHostDirectoryModelReasoning {
  readonly efforts: readonly SessionHostDirectoryModelReasoningEffort[]
  readonly defaultEffort?: string
}

export interface SessionHostDirectoryModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: SessionHostDirectoryModelReasoning
  readonly badge?: unknown
}

export interface SessionHostDirectoryModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly SessionHostDirectoryModelCatalogModel[]
}

export interface SessionHostDirectoryModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

export interface SessionHostDirectoryModelCatalogSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface SessionHostDirectoryModelCatalog {
  readonly default: SessionHostDirectoryModelCatalogSelection
  readonly routableProviders: readonly string[]
  readonly groups: readonly SessionHostDirectoryModelProviderGroup[]
  /** Always empty: native provider failure texts never cross this directory. */
  readonly failures: readonly SessionHostDirectoryModelCatalogFailure[]
}

export interface SessionHostDirectoryPresetOption {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly fullAccess?: true
}

export interface SessionHostDirectoryPermissionCatalog {
  readonly options: readonly SessionHostDirectoryPresetOption[]
  readonly defaultOptions: readonly SessionHostDirectoryPresetOption[]
  readonly defaultPreset: string
}

export interface SessionHostDirectoryReadValueMap {
  readonly workspaces: SessionHostDirectoryWorkspaceBaseline
  readonly agentPresets: SessionHostDirectoryAgentPresetRoster
  readonly models: SessionHostDirectoryModelCatalog
  readonly permissions: SessionHostDirectoryPermissionCatalog
}

function isObjectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function hasKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  if (!required.every(key => Object.prototype.hasOwnProperty.call(value, key))) return false
  return Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function isBoundedString(value: unknown, maxLength: number, nonBlank: boolean): value is string {
  return typeof value === 'string' && value.length <= maxLength && (!nonBlank || value.trim() !== '')
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function parseNonEmptyStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (!isNonEmptyString(item)) return undefined
    out.push(item)
  }
  return out
}

function parseStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    out.push(item)
  }
  return out
}

function isPhase(value: unknown): value is SessionHostDirectoryPhase {
  return typeof value === 'string' && (SESSION_HOST_DIRECTORY_PHASES as readonly string[]).includes(value)
}

function canonicalWorkspaceId(value: unknown): string | undefined {
  if (!isBoundedString(value, MAX_WORKSPACE_ID_LENGTH, true)) return undefined
  if (value.startsWith(VIRTUAL_ID_PREFIX)) return undefined
  return value
}

export function sessionHostDirectoryEndpoint(method: SessionHostDirectoryMethod): string {
  return `${SESSION_HOST_DIRECTORY_NAMESPACE}/${method}`
}

export function isSessionHostDirectoryEndpoint(namespace: string, method: string): boolean {
  return namespace === SESSION_HOST_DIRECTORY_NAMESPACE
    && (method === 'describe' || method === 'read')
}

export function parseSessionHostDirectoryDescribeArgs(value: unknown): SessionHostDirectoryDescribeArgs | undefined {
  if (!isObjectValue(value) || !hasExactKeys(value, ['version']) || value.version !== SESSION_HOST_DIRECTORY_VERSION) {
    return undefined
  }
  return { version: SESSION_HOST_DIRECTORY_VERSION }
}

export function parseSessionHostDirectoryReadArgs(value: unknown): SessionHostDirectoryReadArgs | undefined {
  if (!isObjectValue(value) || value.version !== SESSION_HOST_DIRECTORY_VERSION) return undefined
  const operation = value.operation
  if (operation === 'workspaces' || operation === 'agentPresets' || operation === 'models') {
    if (!hasExactKeys(value, ['version', 'operation'])) return undefined
    return { version: SESSION_HOST_DIRECTORY_VERSION, operation }
  }
  if (operation === 'permissions') {
    if (!hasExactKeys(value, ['version', 'operation', 'workspaceId'])) return undefined
    const workspaceId = canonicalWorkspaceId(value.workspaceId)
    if (workspaceId === undefined) return undefined
    return { version: SESSION_HOST_DIRECTORY_VERSION, operation, workspaceId }
  }
  return undefined
}

export function parseSessionHostDirectoryPostRequest(value: unknown): SessionHostDirectoryPostRequest | undefined {
  if (!isObjectValue(value) || value.version !== SESSION_HOST_DIRECTORY_VERSION) return undefined
  const hostId = value.hostId
  const observation = value.observation
  const operation = value.operation
  if (!isBoundedString(hostId, MAX_HOST_ID_LENGTH, true)
    || !isBoundedString(observation, MAX_OBSERVATION_LENGTH, true)) return undefined
  if (operation === 'describe' || operation === 'workspaces' || operation === 'agentPresets' || operation === 'models') {
    if (!hasExactKeys(value, ['version', 'hostId', 'observation', 'operation'])) return undefined
    return { version: SESSION_HOST_DIRECTORY_VERSION, hostId, observation, operation }
  }
  if (operation === 'permissions') {
    if (!hasExactKeys(value, ['version', 'hostId', 'observation', 'operation', 'workspaceId'])) return undefined
    const workspaceId = canonicalWorkspaceId(value.workspaceId)
    if (workspaceId === undefined) return undefined
    return { version: SESSION_HOST_DIRECTORY_VERSION, hostId, observation, operation, workspaceId }
  }
  return undefined
}

export function parseSessionHostDirectorySnapshot(value: unknown): SessionHostDirectorySnapshot | undefined {
  if (!isObjectValue(value) || !hasExactKeys(value, ['version', 'hosts'])
    || value.version !== SESSION_HOST_DIRECTORY_VERSION || !Array.isArray(value.hosts)) return undefined
  const hosts: SessionHostDirectoryHost[] = []
  const seen = new Set<string>()
  for (const raw of value.hosts) {
    if (!isObjectValue(raw) || !hasKeys(raw, ['hostId', 'label', 'phase', 'observation'],
      ['serverId', 'workspaceEpoch', 'draftScope', 'connectBlank', 'nativeCreate'])) return undefined
    const hostId = raw.hostId
    const label = raw.label
    const phase = raw.phase
    const observation = raw.observation
    if (!isBoundedString(hostId, MAX_HOST_ID_LENGTH, true)
      || typeof label !== 'string' || label.length > MAX_LABEL_LENGTH
      || !isPhase(phase)
      || !isBoundedString(observation, MAX_OBSERVATION_LENGTH, true)
      || seen.has(hostId)) return undefined
    seen.add(hostId)
    if (Object.keys(raw).length === 4) hosts.push({ hostId, label, phase, observation })
    else {
      const { serverId, workspaceEpoch, draftScope } = raw
      if (phase !== 'ready' || raw.connectBlank !== true || typeof serverId !== 'string' || !/^[a-f0-9]{8}$/u.test(serverId)
        || typeof workspaceEpoch !== 'number' || !Number.isSafeInteger(workspaceEpoch) || workspaceEpoch < 0) return undefined
      const host = { hostId, label, phase, observation, serverId, workspaceEpoch, connectBlank: true as const }
      if (raw.nativeCreate === true && !('draftScope' in raw)) hosts.push({ ...host, nativeCreate: true })
      else if (!('nativeCreate' in raw) && isBoundedString(draftScope, 256, true)) hosts.push({ ...host, draftScope })
      else return undefined
    }
  }
  return { version: SESSION_HOST_DIRECTORY_VERSION, hosts }
}

export function parseSessionHostDirectoryCapabilities(value: unknown): SessionHostDirectoryCapabilities | undefined {
  if (!isObjectValue(value)
    || !hasExactKeys(value, ['workspaces', 'agentPresets', 'models', 'permissions', 'connectBlank'])) return undefined
  if (typeof value.workspaces !== 'boolean'
    || typeof value.agentPresets !== 'boolean'
    || typeof value.models !== 'boolean'
    || typeof value.permissions !== 'boolean'
    || value.connectBlank !== false) return undefined
  return {
    workspaces: value.workspaces,
    agentPresets: value.agentPresets,
    models: value.models,
    permissions: value.permissions,
    connectBlank: false,
  }
}

export function parseSessionHostDirectoryDescribeResult(value: unknown): SessionHostDirectoryDescribeResult | undefined {
  if (!isObjectValue(value) || !hasExactKeys(value, ['version', 'capabilities'])
    || value.version !== SESSION_HOST_DIRECTORY_VERSION) return undefined
  const capabilities = parseSessionHostDirectoryCapabilities(value.capabilities)
  return capabilities === undefined ? undefined : { version: SESSION_HOST_DIRECTORY_VERSION, capabilities }
}

function parseWorkspaceView(raw: unknown): SessionHostDirectoryWorkspaceView | undefined {
  if (!isObjectValue(raw)
    || !hasKeys(raw, ['workspaceId', 'path', 'title', 'sessionIds', 'createdAt', 'updatedAt'], ['originalTitle', 'statusLabel'])) {
    return undefined
  }
  const workspaceId = canonicalWorkspaceId(raw.workspaceId)
  const sessionIds = parseNonEmptyStrings(raw.sessionIds)
  if (workspaceId === undefined || sessionIds === undefined
    || typeof raw.path !== 'string' || typeof raw.title !== 'string'
    || !isOptionalString(raw.originalTitle) || !isOptionalString(raw.statusLabel)
    || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') return undefined
  return {
    workspaceId,
    path: raw.path,
    title: raw.title,
    ...(typeof raw.originalTitle === 'string' ? { originalTitle: raw.originalTitle } : {}),
    ...(typeof raw.statusLabel === 'string' ? { statusLabel: raw.statusLabel } : {}),
    sessionIds,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

function parseWorkspaceBaselineValue(value: Record<string, unknown>): SessionHostDirectoryWorkspaceBaseline | undefined {
  if (!hasExactKeys(value, ['items', 'archivedSessionIds', 'pinnedSessionIds']) || !Array.isArray(value.items)) {
    return undefined
  }
  const archivedSessionIds = parseNonEmptyStrings(value.archivedSessionIds)
  const pinnedSessionIds = parseNonEmptyStrings(value.pinnedSessionIds)
  if (archivedSessionIds === undefined || pinnedSessionIds === undefined) return undefined
  const items: SessionHostDirectoryWorkspaceView[] = []
  for (const raw of value.items) {
    const item = parseWorkspaceView(raw)
    if (item === undefined) return undefined
    items.push(item)
  }
  return { items, archivedSessionIds, pinnedSessionIds }
}

function parseAgentPresetRow(raw: unknown): SessionHostDirectoryAgentPreset | undefined {
  if (!isObjectValue(raw) || !hasKeys(raw, ['id', 'isDefault'], ['name', 'description'])) return undefined
  if (!isNonEmptyString(raw.id) || raw.id.startsWith(VIRTUAL_ID_PREFIX)
    || typeof raw.isDefault !== 'boolean'
    || !isOptionalString(raw.name) || !isOptionalString(raw.description)) return undefined
  return {
    id: raw.id,
    isDefault: raw.isDefault,
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
  }
}

function parseAgentPresetRosterValue(value: Record<string, unknown>): SessionHostDirectoryAgentPresetRoster | undefined {
  if (!hasExactKeys(value, ['presets']) || !Array.isArray(value.presets)) return undefined
  const presets: SessionHostDirectoryAgentPreset[] = []
  for (const raw of value.presets) {
    const row = parseAgentPresetRow(raw)
    if (row === undefined) return undefined
    presets.push(row)
  }
  return { presets }
}

const MODEL_BADGE_TONES = ['neutral', 'info', 'success', 'warning'] as const

function parseLocalizedText(raw: unknown): string | Record<string, string> | undefined {
  if (typeof raw === 'string') return raw
  if (!isObjectValue(raw) || typeof raw.en !== 'string') return undefined
  const entries: Array<[string, string]> = []
  for (const [key, text] of Object.entries(raw)) {
    if (typeof text !== 'string') return undefined
    entries.push([key, text])
  }
  return Object.fromEntries(entries)
}

function parseModelBadge(raw: unknown): { text: string | Record<string, string>; tone: string } | undefined {
  if (!isObjectValue(raw) || !Object.prototype.hasOwnProperty.call(raw, 'text')
    || !Object.prototype.hasOwnProperty.call(raw, 'tone')) return undefined
  const text = parseLocalizedText(raw.text)
  const tone = raw.tone
  if (text === undefined || typeof tone !== 'string'
    || !(MODEL_BADGE_TONES as readonly string[]).includes(tone)) return undefined
  // Badge is display-only provider data: keep the Core fields and ignore any
  // extension keys instead of rejecting a valid Core catalog.
  return { text, tone }
}

function parseModelReasoning(raw: unknown): SessionHostDirectoryModelReasoning | undefined {
  if (!isObjectValue(raw) || !hasKeys(raw, ['efforts'], ['defaultEffort'])
    || !Array.isArray(raw.efforts) || !isOptionalString(raw.defaultEffort)) return undefined
  const efforts: SessionHostDirectoryModelReasoningEffort[] = []
  for (const item of raw.efforts) {
    if (!isObjectValue(item) || !hasKeys(item, ['id', 'name'], ['description'])
      || typeof item.id !== 'string' || typeof item.name !== 'string' || !isOptionalString(item.description)) {
      return undefined
    }
    efforts.push({
      id: item.id,
      name: item.name,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    })
  }
  return {
    efforts,
    ...(typeof raw.defaultEffort === 'string' ? { defaultEffort: raw.defaultEffort } : {}),
  }
}

function parseModelCatalogModel(raw: unknown): SessionHostDirectoryModelCatalogModel | undefined {
  if (!isObjectValue(raw) || !hasKeys(raw, ['id', 'name'], ['description', 'reasoning', 'badge'])
    || typeof raw.id !== 'string' || typeof raw.name !== 'string' || !isOptionalString(raw.description)) {
    return undefined
  }
  let reasoning: SessionHostDirectoryModelReasoning | undefined
  if (raw.reasoning !== undefined) {
    reasoning = parseModelReasoning(raw.reasoning)
    if (reasoning === undefined) return undefined
  }
  let badge: unknown
  if (raw.badge !== undefined) {
    badge = parseModelBadge(raw.badge)
    if (badge === undefined) return undefined
  }
  return {
    id: raw.id,
    name: raw.name,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(badge === undefined ? {} : { badge }),
  }
}

function parseModelCatalogValue(value: Record<string, unknown>): SessionHostDirectoryModelCatalog | undefined {
  if (!hasExactKeys(value, ['default', 'routableProviders', 'groups', 'failures'])
    || !isObjectValue(value.default)
    || !hasKeys(value.default, ['provider', 'model'], ['reasoningEffort'])
    || typeof value.default.provider !== 'string' || typeof value.default.model !== 'string'
    || !isOptionalString(value.default.reasoningEffort)
    || !Array.isArray(value.groups)
    || !Array.isArray(value.failures) || value.failures.length !== 0) return undefined
  const routableProviders = parseStrings(value.routableProviders)
  if (routableProviders === undefined) return undefined
  const groups: SessionHostDirectoryModelProviderGroup[] = []
  for (const raw of value.groups) {
    if (!isObjectValue(raw) || !hasExactKeys(raw, ['id', 'name', 'models'])
      || typeof raw.id !== 'string' || typeof raw.name !== 'string' || !Array.isArray(raw.models)) return undefined
    const models: SessionHostDirectoryModelCatalogModel[] = []
    for (const rawModel of raw.models) {
      const model = parseModelCatalogModel(rawModel)
      if (model === undefined) return undefined
      models.push(model)
    }
    groups.push({ id: raw.id, name: raw.name, models })
  }
  return {
    default: {
      provider: value.default.provider,
      model: value.default.model,
      ...(typeof value.default.reasoningEffort === 'string' ? { reasoningEffort: value.default.reasoningEffort } : {}),
    },
    routableProviders,
    groups,
    failures: [],
  }
}

function parsePermissionOption(raw: unknown): SessionHostDirectoryPresetOption | undefined {
  if (!isObjectValue(raw) || !hasKeys(raw, ['value', 'name'], ['description', 'fullAccess'])
    || !isNonEmptyString(raw.value) || typeof raw.name !== 'string'
    || !isOptionalString(raw.description)
    || (raw.fullAccess !== undefined && raw.fullAccess !== true)) return undefined
  return {
    value: raw.value,
    name: raw.name,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(raw.fullAccess === true ? { fullAccess: true } : {}),
  }
}

function parsePermissionOptions(raw: unknown): SessionHostDirectoryPresetOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: SessionHostDirectoryPresetOption[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const option = parsePermissionOption(item)
    if (option === undefined || seen.has(option.value)) return undefined
    seen.add(option.value)
    options.push(option)
  }
  return options
}

function parsePermissionCatalogValue(value: Record<string, unknown>): SessionHostDirectoryPermissionCatalog | undefined {
  if (!hasExactKeys(value, ['options', 'defaultOptions', 'defaultPreset'])
    || typeof value.defaultPreset !== 'string' || value.defaultPreset === '') return undefined
  const options = parsePermissionOptions(value.options)
  const defaultOptions = parsePermissionOptions(value.defaultOptions)
  if (options === undefined || defaultOptions === undefined) return undefined
  const optionValues = new Set(options.map(option => option.value))
  if (defaultOptions.some(option => !optionValues.has(option.value))) return undefined
  if (!optionValues.has(value.defaultPreset)
    || !defaultOptions.some(option => option.value === value.defaultPreset)) return undefined
  return { options, defaultOptions, defaultPreset: value.defaultPreset }
}

export function parseSessionHostDirectoryReadResult<O extends SessionHostDirectoryReadOperation>(
  operation: O,
  raw: unknown,
): SessionHostDirectoryReadResult<SessionHostDirectoryReadValueMap[O]> | undefined {
  if (!isObjectValue(raw) || !hasExactKeys(raw, ['version', 'value'])
    || raw.version !== SESSION_HOST_DIRECTORY_VERSION || !isObjectValue(raw.value)) return undefined
  let value: unknown
  switch (operation) {
    case 'workspaces':
      value = parseWorkspaceBaselineValue(raw.value)
      break
    case 'agentPresets':
      value = parseAgentPresetRosterValue(raw.value)
      break
    case 'models':
      value = parseModelCatalogValue(raw.value)
      break
    case 'permissions':
      value = parsePermissionCatalogValue(raw.value)
      break
    default:
      return undefined
  }
  return value === undefined
    ? undefined
    : { version: SESSION_HOST_DIRECTORY_VERSION, value: value as SessionHostDirectoryReadValueMap[O] }
}
