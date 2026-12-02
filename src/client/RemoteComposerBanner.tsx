/**
 * The composer dock entry observes remote session status and sets a block
 * for outages, revoked tokens, unpaired devices and closed remote access.
 * A banner-capable Core renders the reason in its own composer card. Older
 * Core versions use the dock's visible status and the legacy block contract.
 * Local sessions do not subscribe to remote status or mount a banner.
 */

import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { bannerText, resolveServerStatusView, subscribeIfVirtual } from '../client-data/remote-status.ts'
import type { RemoteStatusStore } from '../client-data/remote-status.ts'
import { isVirtual } from '../virtual-id.js'
import { NS } from './locales.ts'

export interface RemoteComposerBannerProps extends PropsRuntime<'conversation.input.dock'>, PropsLocale<typeof NS> {
  /** The shared remote-status store, bound through the registration's inject
   * face. */
  status: RemoteStatusStore
  supportsComposerBanner: () => boolean
  /** Raise this session's composer block and return this occurrence's cleanup. */
  holdComposerBlock: (reason: string, allowOfflineStaging?: true) => (() => void) | undefined
}

export function RemoteComposerBanner({ sessionId, status, t, supportsComposerBanner, holdComposerBlock }: RemoteComposerBannerProps) {
  // The subscription is virtual-id gated (subscribeIfVirtual) — hooks stay
  // above the render gate.
  const snap = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => subscribeIfVirtual(status, sessionId, onStoreChange),
      [status, sessionId],
    ),
    () => status.getSnapshot(),
  )
  const virtual = isVirtual(sessionId)
  const nativeBanner = virtual && supportsComposerBanner()
  const text = virtual && snap.ready ? bannerText(snap.view, sessionId, t, nativeBanner) : undefined
  const transient = snap.view?.closed[sessionId] === undefined && resolveServerStatusView(snap.view, sessionId)?.state === 'offline'
  // Set the block before paint. Recovery and unmount release this occurrence's hold.
  useLayoutEffect(() => {
    if (text === undefined) return
    return holdComposerBlock(text, transient ? true : undefined)
  }, [text, transient, nativeBanner, holdComposerBlock])
  if (nativeBanner || text === undefined) return null
  return (
    <div className="zr-remote-banner" data-zen-remote="remote-banner" role="status">
      {text}
    </div>
  )
}
