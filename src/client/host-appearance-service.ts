import { hostGlyph } from '../client-data/host-glyphs.ts'
import { getRemoteStatusStore, type RemoteStatusStore } from '../client-data/remote-status.ts'
import { hostDisplayName, isSessionHostId, resolveHostStyle, type HostAppearanceStore } from '../client-data/session-host-appearance.ts'
import type { ClientContext } from './compat/types.ts'
import { NS } from './locales.ts'

type HostSnapshot = Readonly<{ label: string; path: string; light: string; dark: string }>

/** Optional Client service `zenHostAppearance`. The path uses a 16 × 16 viewBox. */
export interface ZenHostAppearanceService {
  /** `local` or an eight-digit lowercase hex id. Unknown hosts and disabled appearance yield undefined. */
  getSnapshot(hostId: string): HostSnapshot | undefined
  subscribe(listener: () => void): () => void
}

/** Client-only projection of the Host glyph and display name for other plugins. */
export function registerHostAppearanceService(
  ctx: ClientContext,
  appearance: HostAppearanceStore,
  status: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> = getRemoteStatusStore(),
): void {
  const t = ctx.locale.bind(NS)
  const snapshots = new Map<string, HostSnapshot>()
  const listeners = new Set<() => void>()
  let offStatus: (() => void) | undefined
  let disposed = false

  function getSnapshot(hostId: string): HostSnapshot | undefined {
    if (disposed || typeof hostId !== 'string' || !isSessionHostId(hostId)) return undefined
    const config = appearance.getSnapshot()
    const view = status.getSnapshot().view
    if (!config.enabled || (hostId !== 'local' && !config.hosts[hostId] && !view?.servers[hostId])) {
      snapshots.delete(hostId)
      return undefined
    }
    const label = hostDisplayName(hostId, view, t('hostAppearance.local'), config)
    const { icon, color } = resolveHostStyle(config, hostId, view)
    const { path, light, dark } = hostGlyph(icon, color)
    // Status polls also publish connection and session changes unrelated to appearance.
    const previous = snapshots.get(hostId)
    if (previous?.label === label && previous.path === path && previous.light === light && previous.dark === dark) return previous
    const snapshot = Object.freeze({ label, path, light, dark })
    snapshots.set(hostId, snapshot)
    return snapshot
  }

  function notify(): void {
    for (const listener of [...listeners]) listener()
  }

  // The shared status store starts polling on its first subscription.
  function syncStatus(): void {
    if (listeners.size && appearance.getSnapshot().enabled) {
      offStatus ??= status.subscribe(notify)
    } else {
      offStatus?.()
      offStatus = undefined
    }
  }

  function subscribe(listener: () => void): () => void {
    if (disposed) return () => {}
    const callback = () => listener()
    listeners.add(callback)
    syncStatus()
    return () => {
      if (listeners.delete(callback)) syncStatus()
    }
  }

  ctx.effect(() => {
    const offAppearance = appearance.subscribe(() => { syncStatus(); notify() })
    const offLocale = ctx.locale.subscribe(notify)
    return () => {
      disposed = true
      offAppearance()
      offLocale()
      listeners.clear()
      syncStatus()
      snapshots.clear()
    }
  }, 'dsh-zen-remote: host appearance subscriptions')
  const service: ZenHostAppearanceService = Object.freeze({ getSnapshot, subscribe })
  ctx.provide('zenHostAppearance', service)
}
