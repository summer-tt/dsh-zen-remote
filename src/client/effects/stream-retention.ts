import type { ClientContext } from '../compat/types.ts'
import { isVirtual } from '../../virtual-id.ts'

interface Retention {
  retainedBy: Readonly<Record<string, number>>
  connectedBy?: Readonly<Record<string, number>>
}

// Only named source counters, never arbitrary plugin keys, reach local diagnostics.
function counts(owners: Retention['retainedBy']): Record<string, number> {
  const summary: Record<string, number> = {}
  for (const [name, n] of Object.entries(owners)) {
    const key = ['sidechat', 'mainView', 'sidebarView', 'pendingHero', 'recentViews'].includes(name) ? name : 'other'
    if (n > 0) summary[key] = (summary[key] ?? 0) + n
  }
  return summary
}

/** Send changed counters only to this renderer's local Host. Older Core has no correlation ID. */
export function observeStreamRetention(ctx: ClientContext): () => void {
  const connection = ctx.get('connection') as { diagnosticConnectionId?: string; state?: { subscribe(f: () => void): () => void } } | undefined
  const sessions = ctx.sessions as { retainInfo?(id: string): { getSnapshot(): Retention } }
  if (!connection || !('diagnosticConnectionId' in connection) || !sessions.retainInfo) return () => {}
  const lifetime = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let sending = false
  let dirty = false
  const previous = new Map<string, string>()
  let previousId: string | undefined
  const send = async () => {
    timer = undefined
    dirty = false
    const connectionId = connection.diagnosticConnectionId
    if (!connectionId || lifetime.signal.aborted) return
    if (previousId !== connectionId) { previous.clear(); previousId = connectionId }
    const current = new Map<string, string>()
    const changed: Array<{ id: string; retainedBy: Retention['retainedBy']; connectedBy: Retention['connectedBy']; visible: boolean } | { id: string; removed: true }> = []
    for (const row of Object.values(ctx.sessions.list.getSnapshot().byId)) {
      if (!row || !isVirtual(row.id) || row.id.length > 256 || !row.retainedBy || !Object.keys(row.retainedBy).length) continue
      const info = sessions.retainInfo?.(row.id).getSnapshot()
      if (!info) continue
      const connectedBy = counts(info.connectedBy ?? {})
      const visible = document.visibilityState !== 'hidden' && !!(connectedBy.mainView || connectedBy.sidechat || connectedBy.pendingHero)
      const observation = { id: row.id, retainedBy: counts(info.retainedBy), connectedBy, visible }
      const value = JSON.stringify(observation)
      current.set(row.id, value)
      if (previous.get(row.id) !== value) changed.push(observation)
      if (current.size >= 256) break
    }
    for (const id of previous.keys()) if (!current.has(id)) changed.push({ id, removed: true })
    sending = true
    try {
      // Serialize batches so a delayed update cannot overwrite a newer selection.
      for (let i = 0; i < changed.length && !lifetime.signal.aborted; i += 8) {
        const batch = changed.slice(i, i + 8)
        const response = await fetch(new URL('_dsh/zen-remote/client/stream-retention', document.baseURI).href, {
          method: 'POST', mode: 'same-origin', redirect: 'error', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connectionId, rows: batch }),
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(3000)]),
        })
        if (!response.ok) return
        for (const item of batch) {
          if ('removed' in item) previous.delete(item.id)
          else previous.set(item.id, current.get(item.id)!)
        }
      }
    } catch {
      // Observations are optional and must never trigger a retry loop or affect the session.
    } finally {
      sending = false
      if (dirty) schedule()
    }
  }
  function schedule(): void {
    if (lifetime.signal.aborted) return
    dirty = true
    if (!timer && !sending) timer = setTimeout(() => { void send() }, 150)
  }
  const off = ctx.sessions.list.subscribe(schedule)
  const disconnect = connection.state?.subscribe(schedule)
  document.addEventListener('visibilitychange', schedule)
  schedule()
  return () => {
    lifetime.abort()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', schedule)
    disconnect?.()
    off()
  }
}
