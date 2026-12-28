import { CLIENT_CONFIG_CHANGED_EVENT } from './client-config.ts'
import { probeClientConfigRole, type ClientConfigProbe } from './remote-share-register.ts'

const ROUTE = '/_dsh/zen-remote/client/session-sync'
const CHECK_MS = 60_000
const PERIOD_MS = 5 * CHECK_MS
const forbidden = 'forbidden' as const
const states = ['pending', 'syncing', 'ready', 'stale', 'retrying', 'failed'] as const
export interface SyncServer {
  serverId: string
  displayName: string
  state: typeof states[number]
  transport?: 'online' | 'offline'
  readState?: typeof states[number]
  windows?: readonly { authorization: string, application: string }[]
  lastSuccessAt?: number
  lastError?: string
  failedSince?: number
  nextRetryAt?: number
  count?: number
}

type Reason = 'manual' | 'periodic' | 'visible' | 'online'

export function isStale(server: SyncServer, now: number): boolean {
  return server.state !== 'ready' && (server.failedSince !== undefined
    ? now - server.failedSince >= 30_000
    : server.state === 'stale' || server.state === 'failed')
}

// An older installation may answer unknown routes with either a 404 or the HTML shell.
async function request(signal: AbortSignal, body?: { reason: Reason, serverId?: string }) {
  const response = await fetch(ROUTE, {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (response.status === 403) return forbidden
  if ([401, 404, 405].includes(response.status) || response.headers.get('content-type')?.includes('text/html')) return null
  if (!response.ok) throw new Error('session-sync unavailable')
  const result = await response.json()
  if (result?.ok !== true) throw new Error('invalid session-sync result')
  return result as Record<string, unknown>
}

export async function readSessionSync(signal: AbortSignal): Promise<SyncServer[] | null> {
  const data = await request(signal)
  if (!data || data === forbidden) return null
  if (!Array.isArray(data.servers)) throw new Error('invalid session-sync servers')
  return data.servers.filter(row => row && typeof row.serverId === 'string' && row.serverId !== '' &&
    typeof row.displayName === 'string' && states.includes(row.state) &&
    [row.lastSuccessAt, row.failedSince, row.nextRetryAt, row.count].every(n => n === undefined || Number.isSafeInteger(n)) &&
    (row.lastError === undefined || typeof row.lastError === 'string') &&
    (row.readState === undefined || states.includes(row.readState)) &&
    (row.windows === undefined || (Array.isArray(row.windows) && row.windows.every((item: unknown) => item && typeof item === 'object'))))
}

export async function requestSessionSync(signal: AbortSignal, reason: Reason, serverId?: string): Promise<number | null | typeof forbidden> {
  const data = await request(signal, { reason, ...(serverId !== undefined && { serverId }) })
  if (!data || data === forbidden) return data
  if (typeof data.requested !== 'number' || !Number.isSafeInteger(data.requested) || data.requested < 0) {
    throw new Error('invalid session-sync receipt')
  }
  return data.requested
}

interface SessionCatalog {
  refresh(): Promise<void>
}

/** The Host filters lightweight checks by freshness. Only gateway pages need a local cutoff. */
export function startSessionSync(sessions: SessionCatalog, probeRole: ClientConfigProbe = probeClientConfigRole): () => void {
  let timer: number | undefined
  let active: AbortController | undefined
  let unsupported = false
  let pendingOnline = false
  let gateway = false
  let lastRefresh = Date.now()
  let refetch = false
  function stop() {
    window.clearInterval(timer)
    timer = undefined
    active?.abort()
    active = undefined
  }
  async function check(reason: Exclude<Reason, 'manual'>) {
    if (unsupported || document.hidden || navigator.onLine === false || active) return
    const controller = new AbortController()
    active = controller
    try {
      const role = await probeRole(refetch)
      if (controller.signal.aborted || !role) return
      refetch = false
      if (!gateway) {
        const result = role === 'host' ? null : await requestSessionSync(controller.signal, reason)
        if (controller.signal.aborted || typeof result === 'number') return
        if (result === null) {
          unsupported = true
          return stop()
        }
        gateway = true
      }
      // A gateway page can lose all remote rows. Gate on its role, not on the remaining list.
      const cutoff = reason === 'periodic' ? PERIOD_MS : reason === 'visible' ? CHECK_MS : 0
      const now = Date.now()
      if (now >= lastRefresh && now - lastRefresh < cutoff) return
      lastRefresh = now
      await sessions.refresh()
    } catch {
      // A transient fetch failure leaves the next visibility or timer check armed.
    } finally {
      if (active === controller) active = undefined
    }
  }
  function arm() {
    if (!document.hidden && !unsupported && timer === undefined) {
      timer = window.setInterval(() => { void check('periodic') }, CHECK_MS)
    }
  }
  function visibility() {
    if (document.hidden) return stop()
    arm()
    void check(pendingOnline ? 'online' : 'visible')
    pendingOnline = false
  }
  function online() {
    // Desktop and its Host share a network. A browser may be on a different one.
    // Wake the local gateway even while the window or catalog is inactive.
    if (window.location?.protocol === 'dsh-app:') {
      void fetch('/_dsh/zen-remote/client/gateway-online', {
        method: 'POST', signal: AbortSignal.timeout(3000),
      }).catch(() => { /* The Host keeps its normal retry timer if the hint is lost. */ })
    }
    if (document.hidden) pendingOnline = true
    else {
      arm()
      void check('online')
    }
  }
  function changed() {
    stop()
    unsupported = false
    gateway = false
    refetch = true
    arm()
    void check('visible')
  }
  document.addEventListener('visibilitychange', visibility)
  // Cancel a pending request on the old link so it cannot swallow the next online event.
  window.addEventListener('offline', stop)
  window.addEventListener('online', online)
  window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, changed)
  arm()
  return () => {
    stop()
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('offline', stop)
    window.removeEventListener('online', online)
    window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, changed)
  }
}
