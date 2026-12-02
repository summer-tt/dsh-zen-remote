import type { DraftStorage } from './draft-store.ts'
import type { HostId, WorkspaceId } from './target.ts'

const KEY = 'dsh.zen.newConversation.recentTargets'
const HOST_ID = /^(?:local|[a-f0-9]{8})$/u

interface RecentTargets {
  lastHost: HostId
  workspaces: Readonly<Record<HostId, WorkspaceId>>
}

/** Read the desktop profile's last Host and last workspace per Host. */
export function readRecentTargets(storage: DraftStorage): RecentTargets | undefined {
  try {
    const value = JSON.parse(storage.getItem(KEY) ?? 'null')
    if (value === null || typeof value.lastHost !== 'string' || !HOST_ID.test(value.lastHost)
      || value.workspaces === null || typeof value.workspaces !== 'object' || Array.isArray(value.workspaces)) return undefined
    return {
      lastHost: value.lastHost,
      workspaces: Object.fromEntries(Object.entries(value.workspaces)
        .filter((entry): entry is [string, string] => HOST_ID.test(entry[0]) && typeof entry[1] === 'string' && entry[1].length > 0)),
    }
  } catch {
    return undefined
  }
}

/** Record a confirmed creation, retaining the last workspace on other Hosts. */
export function rememberTarget(storage: DraftStorage, hostId: HostId, workspaceId: WorkspaceId): void {
  const previous = readRecentTargets(storage)
  try {
    storage.setItem(KEY, JSON.stringify({ lastHost: hostId, workspaces: { ...previous?.workspaces, [hostId]: workspaceId } }))
  } catch (error) {
    console.warn('Could not save the new conversation target:', error)
  }
}
