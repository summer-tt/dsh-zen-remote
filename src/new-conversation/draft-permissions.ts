import { NewConversationError } from './index.js'

export const DRAFT_PERMISSION_CATALOG = 'draftPermissionCatalog'

export interface DraftPermissionOption {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly fullAccess?: true
}

export function isDraftPermissionName(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(value)
}

export function parseDraftPermissionAddress(value: unknown): { workspaceId: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1
    || !('workspaceId' in value) || typeof value.workspaceId !== 'string'
    || value.workspaceId.length > 256 || value.workspaceId.trim() === '') {
    throw new NewConversationError(400, 'bad-request', 'Invalid draft permission catalog address')
  }
  return { workspaceId: value.workspaceId }
}

export function parseDraftPermissionOptions(value: unknown): readonly DraftPermissionOption[] {
  if (value === null || typeof value !== 'object' || !('options' in value) || !Array.isArray(value.options)) return []
  return value.options.slice(0, 64).flatMap((row: unknown) => {
    if (row === null || typeof row !== 'object' || !('value' in row) || !isDraftPermissionName(row.value)
      || !('name' in row) || typeof row.name !== 'string' || row.name.length > 256) return []
    const description = 'description' in row && typeof row.description === 'string' ? row.description.slice(0, 1000) : undefined
    return [{ value: row.value, name: row.name, ...(description === undefined ? {} : { description }),
      ...('fullAccess' in row && row.fullAccess === true ? { fullAccess: true as const } : {}) }]
  })
}

export function parseDraftPermissionCatalog(value: unknown) {
  const options = parseDraftPermissionOptions(value)
  const defaultPreset = value !== null && typeof value === 'object' && 'defaultPreset' in value && options.some(option => option.value === value.defaultPreset)
    ? value.defaultPreset as string : undefined
  return { options, ...(defaultPreset === undefined ? {} : { defaultPreset }) }
}

interface HostPresets {
  catalog(): unknown
  resolve(preset: string): { sandbox: string; approval: string }
  current(session: unknown): string
  set(session: unknown, preset: string): void
}

/** On a blank Session only the missing selection or the single default pinned by
 * agent/created may be initialized. A later edit, even back to the default, wins. */
async function preparePermission(session: unknown, service: HostPresets, preset: string, defaultPreset: string | undefined) {
  const log = session as { seq: number; readEvents(): Promise<readonly { type: string; data: { preset?: string } }[]> }
  const end = log.seq
  const events = await log.readEvents()
  const changes = events.filter(event => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type))
  const pinned = defaultPreset !== undefined && changes.length === 3 && changes[0].type === 'permission/preset'
    && changes[0].data.preset === defaultPreset && changes[1].type === 'sandbox/mode' && changes[2].type === 'approval/policy'
  return (phase: 'publish' | 'prompt') => {
    if (changes.length !== 0 && service.current(session) === preset) return
    const fresh = phase === 'publish' && changes.length === 0
    if (log.seq !== end || (!fresh && !(pinned && service.current(session) === defaultPreset))) {
      throw new NewConversationError(409, 'draft-permission-changed', 'The reserved session permission changed before the first message')
    }
    service.set(session, preset)
    if (service.current(session) !== preset) {
      throw new NewConversationError(409, 'draft-permission-changed', 'The Host did not apply the requested permission')
    }
  }
}

function isFullAccess(spec: ReturnType<HostPresets['resolve']>): boolean {
  return spec.sandbox === 'danger-full-access' && spec.approval === 'never'
}

export function createDraftPermissionPolicy(getPresets: () => unknown, hasWorkspace: (id: string) => boolean) {
  const discover = (device: string, workspaceId: string) => {
    if (!device) throw new NewConversationError(403, 'forbidden', 'An authenticated device is required')
    if (!hasWorkspace(workspaceId)) throw new NewConversationError(404, 'workspace-not-found', 'The selected workspace does not exist')
    const service = getPresets() as HostPresets | undefined
    if (typeof service?.catalog !== 'function' || typeof service.resolve !== 'function'
      || typeof service.current !== 'function' || typeof service.set !== 'function') {
      throw new NewConversationError(409, 'draft-permissions-unsupported', 'The selected Host does not support explicit draft permissions')
    }
    return { service, ...parseDraftPermissionCatalog(service.catalog()) }
  }
  return {
    async catalog(device: string, workspaceId: string) {
      const { service, options, defaultPreset } = discover(device, workspaceId)
      return { ...(defaultPreset === undefined ? {} : { defaultPreset }), options: options.map(option => option.value !== 'danger-full-access' && isFullAccess(service.resolve(option.value))
        ? { ...option, fullAccess: true as const } : option) }
    },
    async resolve(device: string, workspaceId: string, preset: string) {
      const result = discover(device, workspaceId)
      if (!result.options.some(option => option.value === preset)) throw new NewConversationError(403, 'draft-permission-denied', 'This permission preset is not available on the selected Host')
      const spec = result.service.resolve(preset)
      return {
        fullAccess: isFullAccess(spec),
        prepare(session: unknown) { return preparePermission(session, result.service, preset, result.defaultPreset) },
        matches(session: unknown) { return result.service.current(session) === preset },
      }
    },
  }
}

export type DraftPermissionPolicy = ReturnType<typeof createDraftPermissionPolicy>
export type ResolvedDraftPermission = Awaited<ReturnType<DraftPermissionPolicy['resolve']>>
