/**
 * Title-row remote CONNECTION icon for the sub-client (T34) — one
 * `conversation.session.header.actions` entry beside the T33b share icon,
 * drawn entirely off the shared remote-status store: lit (brand colour) =
 * the relay is online, grey = the link is down (offline / connecting /
 * incompatible), dim grey = `revoked` / `unpaired` — states of their own
 * and yellow = online but the interface fingerprints differ. The native
 * `title` describes the current state. The indicator is read-only because
 * the Host that owns the session manages its sharing.
 *
 * Renders NOTHING on a local session (the id is not a virtual id), so the
 * two roles' icons never appear at once, and nothing before the store's
 * first answered GET. A local session also never SUBSCRIBES
 * (subscribeIfVirtual): the subscription is what keeps the store polling,
 * so a page showing only local sessions never sends a remote-status
 * request.
 *
 * On the phone shell no rule of its own is needed: the mobile stylesheet
 * blanket-hides every `conversation.session.header.actions` entry that is
 * not the phone header's own (styles/header.css.ts), so this icon is a
 * desktop(-browser) surface, exactly like the T33b share icon beside it.
 */

import { useCallback, useSyncExternalStore } from 'react'
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { describeRemoteStatus, subscribeIfVirtual } from '../client-data/remote-status.ts'
import type { RemoteStatusStore } from '../client-data/remote-status.ts'
import { isVirtual } from '../virtual-id.js'
import { NS } from './locales.ts'

export interface RemoteStatusIconProps extends PropsRuntime<'conversation.session.header.actions'>, PropsLocale<typeof NS> {
  /** The shared remote-status store, bound through the registration's inject
   * face. */
  status: RemoteStatusStore
}

export function RemoteStatusIcon({ sessionId, status, t }: RemoteStatusIconProps) {
  // The subscription is virtual-id gated (subscribeIfVirtual) — hooks stay
  // above the render gate; the indicator additionally waits for a remote
  // session and the store's first answered GET.
  const snap = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => subscribeIfVirtual(status, sessionId, onStoreChange),
      [status, sessionId],
    ),
    () => status.getSnapshot(),
  )
  // The explicit virtual-id gate stays: the page-wide store's snapshot can
  // still be ready from a PREVIOUS remote session when a local one opens.
  if (!isVirtual(sessionId) || !snap.ready) return null
  // MS-6: the session's virtual id picks its OWN server's entry — with
  // several servers paired, A online and B offline light and grey their own
  // sessions independently.
  const description = describeRemoteStatus(snap.view, t, sessionId)
  return (
    <span
      role="img"
      className="zr-remote-status"
      data-zen-remote="remote-status"
      data-state={description.state}
      title={description.hoverText}
      aria-label={description.hoverText}
    >
      <IconGlobeOutlineRegular size={16} />
    </span>
  )
}
