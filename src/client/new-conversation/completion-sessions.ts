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

/** List visible sessions on the draft's Host, narrowed to its workspace when selected. */
export function draftCompletionSessions(target: { hostId: string; workspaceId: string | undefined },
  workspaces: readonly { workspaceId: string; sessionIds: readonly string[] }[],
  sessions: { readonly ids: readonly string[]; readonly byId: Readonly<Record<string, SessionRow | undefined>> },
  archivedIds: readonly string[],
) {
  // A closed remote session can keep a sidebar row. Require Host-list
  // membership as well, and exclude the sidebar's archived tombstones below.
  const listed = target.hostId === LOCAL_HOST ? undefined : new Set(sessions.ids)
  const ids = target.workspaceId === undefined
    ? listed === undefined ? Object.keys(sessions.byId) : sessions.ids
    : workspaces.find(row => {
      const workspace = hostWorkspace(row.workspaceId)
      return workspace.hostId === target.hostId && workspace.workspaceId === target.workspaceId
    })?.sessionIds ?? []
  const archived = new Set(archivedIds)
  return ids.flatMap(id => {
    if ((fromVirtual(id)?.serverId ?? LOCAL_HOST) !== target.hostId || archived.has(id)) return []
    if (listed !== undefined && !listed.has(id)) return []
    const row = sessions.byId[id]
    if (row === undefined || row.id !== id || row.blank === true || row.origin === 'subagent') return []
    return [{ id, label: row.displayTitle?.trim() || row.title?.trim() || id, ...(row.cwd === undefined ? {} : { cwd: row.cwd }), updatedAt: row.updatedAt }]
  }).sort((left, right) => right.updatedAt - left.updatedAt)
}
