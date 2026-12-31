import { fromVirtual } from '../../virtual-id.ts'
import {
  formatDraftSessionMention, matchDraftCompletionSessions, type DraftCompletionSession, type ResolveDraftTitlePolicy,
} from './completion.ts'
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

/** Rank visible Sessions by selected workspace, then Host, then recency within each group. */
export function draftCompletionSessions(target: { hostId: string; workspaceId: string | undefined },
  workspaces: readonly { workspaceId: string; path?: string; sessionIds: readonly string[] }[],
  sessions: { readonly ids: readonly string[]; readonly byId: Readonly<Record<string, SessionRow | undefined>> },
  archivedIds: readonly string[],
) {
  const workspaceBySession = new Map<string, { sameWorkspace: boolean; path: string | undefined }>()
  for (const row of workspaces) {
    const workspace = hostWorkspace(row.workspaceId)
    if (workspace.hostId !== target.hostId) continue
    const membership = { sameWorkspace: workspace.workspaceId === target.workspaceId, path: row.path }
    for (const id of row.sessionIds) workspaceBySession.set(id, membership)
  }
  const archived = new Set(archivedIds)
  // A retained local summary can be useful before the Host list arrives.
  // A remote hint needs actual Host-list membership.
  const ids = target.hostId === LOCAL_HOST
    ? new Set([...Object.keys(sessions.byId).filter(id => fromVirtual(id) === undefined), ...sessions.ids])
    : new Set(sessions.ids)
  return [...ids].flatMap(id => {
    if (archived.has(id)) return []
    const row = sessions.byId[id]
    if (row === undefined || row.id !== id || row.blank === true || row.origin === 'subagent') return []
    const hostId = fromVirtual(id)?.serverId ?? LOCAL_HOST
    const workspace = hostId === target.hostId ? workspaceBySession.get(id) : undefined
    const sameWorkspace = workspace?.sameWorkspace ?? false
    const cwd = row.cwd || workspace?.path
    const title = row.title?.trim()
    return [{ id, hostId, sameWorkspace, label: row.displayTitle?.trim() || title || id,
      titled: title !== undefined && title !== '',
      ...(cwd === undefined ? {} : { cwd }), updatedAt: row.updatedAt }]
  }).sort((left, right) => Number(right.sameWorkspace) - Number(left.sameWorkspace)
    || Number(right.hostId === target.hostId) - Number(left.hostId === target.hostId)
    || right.updatedAt - left.updatedAt)
}

/** Only the draft Host can resolve a Session reference. Other Hosts supply delivery targets. */
export function draftSessionMenu(sessions: readonly DraftCompletionSession[], query: string, options: {
  hostId: string
  directory: HostDirectorySnapshot
  localHost: string
  formatAge: (at: number | undefined) => string | undefined
  resolvePolicy?: ResolveDraftTitlePolicy | undefined
}) {
  const { hostId, directory, localHost, formatAge } = options
  const availability = draftSessionReferenceAvailability(directory, hostId)
  const hosts = directory.phase === 'ready' ? directory.hosts : undefined
  const eligible = sessions.filter(session => {
    const source = session.hostId ?? LOCAL_HOST
    if (source === hostId) return availability === 'available'
    return source === LOCAL_HOST || hosts === undefined || hosts.some(host => host.hostId === source && host.status !== 'unpaired')
  })
  const rows = matchDraftCompletionSessions(eligible, query, hostId, options.resolvePolicy).map(session => {
    const source = session.hostId ?? LOCAL_HOST
    const foreign = source !== hostId
    const host = foreign ? source === LOCAL_HOST ? localHost : hosts?.find(row => row.hostId === source)?.label ?? source : undefined
    const cwd = session.sameWorkspace ? undefined : session.cwd
    const description = [host, cwd, formatAge(session.updatedAt)].filter(Boolean).join(' · ')
    const row = { id: `session:${session.id}`, section: 'sessions' as const, label: session.label,
      ...(description === '' ? {} : { description }) }
    return foreign ? { ...row, kind: 'session-target' as const, sessionId: session.id }
      : { ...row, kind: 'session' as const, mention: formatDraftSessionMention(session) }
  })
  return { availability, rows }
}
