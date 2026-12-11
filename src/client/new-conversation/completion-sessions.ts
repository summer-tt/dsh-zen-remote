import { fromVirtual } from '../../virtual-id.ts'
import { hostWorkspace, LOCAL_HOST, type HostDirectorySnapshot } from './target.ts'

export function draftSessionReferenceAvailability(directory: HostDirectorySnapshot, hostId: string): 'available' | 'offline' | 'unsupported' {
  if (hostId === LOCAL_HOST) return 'available'
  const host = directory.phase === 'ready' ? directory.hosts.find(row => row.hostId === hostId) : undefined
  if (host === undefined || host.status === 'unpaired') return 'offline'
  if (host.supportsDraftSessionReferences !== true) return 'unsupported'
  return host.status === 'paired' ? 'available' : 'offline'
}

interface SessionRow {
  readonly id: string
  readonly displayTitle?: string | undefined
  readonly title?: string | undefined
  readonly cwd?: string | undefined
  readonly blank?: boolean | undefined
  readonly origin?: string | undefined
  readonly updatedAt: number
}

/** List visible Sessions, favoring the draft's Host and narrowing its native rows to the selected workspace. */
export function draftCompletionSessions(target: { hostId: string; workspaceId: string | undefined },
  workspaces: readonly { workspaceId: string; sessionIds: readonly string[] }[],
  sessions: { readonly ids: readonly string[]; readonly byId: Readonly<Record<string, SessionRow | undefined>> },
  archivedIds: readonly string[],
) {
  const workspaceIds = target.workspaceId === undefined ? undefined : new Set(workspaces.find(row => {
    const workspace = hostWorkspace(row.workspaceId)
    return workspace.hostId === target.hostId && workspace.workspaceId === target.workspaceId
  })?.sessionIds ?? [])
  const archived = new Set(archivedIds)
  // A retained local summary can be useful before the Host list arrives.
  // A remote hint needs actual Host-list membership.
  const ids = target.hostId === LOCAL_HOST
    ? new Set([...Object.keys(sessions.byId).filter(id => fromVirtual(id) === undefined), ...sessions.ids])
    : new Set(sessions.ids)
  return [...ids].flatMap(id => {
    const hostId = fromVirtual(id)?.serverId ?? LOCAL_HOST
    if (archived.has(id) || (hostId === target.hostId && workspaceIds !== undefined && !workspaceIds.has(id))) return []
    const row = sessions.byId[id]
    if (row === undefined || row.id !== id || row.blank === true || row.origin === 'subagent') return []
    return [{ id, hostId, label: row.displayTitle?.trim() || row.title?.trim() || id,
      ...(row.cwd === undefined ? {} : { cwd: row.cwd }), updatedAt: row.updatedAt }]
  }).sort((left, right) => Number(right.hostId === target.hostId) - Number(left.hostId === target.hostId) || right.updatedAt - left.updatedAt)
}
