/**
 * Registration for the T34 sub-client status parts — the work that must run
 * BEFORE apply's desktop gate (a desktop app in the client role has remote
 * sessions too), extracted so the Node-side desktop-gate test can drive it
 * against a fake ctx (the components are .tsx; they arrive as parameters,
 * keeping this module JSX-free and importable under Node's type stripping —
 * the same trick register-settings.ts / remote-share-register.ts use).
 *
 * Registers the title-row connection icon on
 * `conversation.session.header.actions` (order 26, past the T33b share icon
 * at 25 so the two never tie) and the composer banner on
 * `conversation.input.dock` (order 15, between the official todo panel at 0
 * and the queue dock at 20), plus the one stylesheet both surfaces need.
 *
 * The dock component observes remote status and holds a session-scoped block
 * through `ctx.conversation.blocks`. Core renders the reason inside the card
 * when the registry advertises that capability. Older compositions keep the
 * dock banner, including those without a composer-block registry.
 *
 * No role wiring here, unlike the T33b parts: the store only polls while a
 * part is SUBSCRIBED, and both parts gate the subscription itself on the
 * virtual id (remote-status.ts's subscribeIfVirtual — a local session never
 * opens one) — so a host page never polls, without needing the settings
 * role to tell it apart.
 */
import type { ReactNode } from 'react'
import type { ClientContext, SessionId } from './compat/types.ts'
import { getRemoteStatusStore } from '../client-data/remote-status.ts'
import { NS } from './locales.ts'
import { REMOTE_STATUS_CSS } from './remote-status-css.ts'
import type { RemoteStatusIconProps } from './RemoteStatusIcon.tsx'
import type { RemoteComposerBannerProps } from './RemoteComposerBanner.tsx'

/** The icon component (a .tsx factory result; parameter for Node). */
export type RemoteStatusIconComponent = (props: RemoteStatusIconProps) => ReactNode
/** The composer banner component (a .tsx factory result; parameter for Node). */
export type RemoteComposerBannerComponent = (props: RemoteComposerBannerProps) => ReactNode

/**
 * The one face of `ctx.conversation.blocks` (dsh-client-ui-conversation,
 * `contract/composer-blocks.d.ts`) this plugin uses. A structural mirror:
 * the providing package is a peerDependency whose type-only merges the
 * tsconfig paths already pull in for slots, but the service itself is read
 * lazily through `ctx.get` — the mirror keeps this module honest without
 * hard-depending on the host's type layout.
 */
interface ComposerBlockLike {
  readonly reason: string
  readonly allowOfflineStaging?: true
  readonly presentation?: 'banner'
}

interface ComposerBlocksLike {
  readonly supportsBanner?: true
  set(sessionId: SessionId, block: ComposerBlockLike | undefined): void
}

/** Resolve the composer-block registry at CALL time, or undefined where the
 * conversation service never arrived (compositions without a composer — or a
 * context shape without the lazy getter at all). */
function composerBlocksOf(ctx: ClientContext): ComposerBlocksLike | undefined {
  if (typeof ctx.get !== 'function') return undefined
  const conversation = ctx.get('conversation') as { blocks?: ComposerBlocksLike } | undefined
  return conversation?.blocks
}

/**
 * Register the stylesheet and the two status parts. Gate-independent by
 * design — the caller (apply) places this before its desktop gate.
 * @param ctx - client root context.
 * @param icon - the title-row connection icon component.
 * @param banner - the composer banner component.
 */
export function registerRemoteStatusUi(
  ctx: ClientContext,
  icon: RemoteStatusIconComponent,
  banner: RemoteComposerBannerComponent,
): void {
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-remote-status'
    tag.textContent = REMOTE_STATUS_CSS
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dsh-zen-remote: remote-status styles')

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'remote-status-icon',
    order: 26,
    locale: NS,
    inject: () => ({ status: getRemoteStatusStore() }),
  }, icon))

  const blockHolders = new WeakMap<ComposerBlocksLike, Map<SessionId, number>>()
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'remote-status-banner',
    order: 15,
    locale: NS,
    inject: (sessionId: SessionId) => ({
      status: getRemoteStatusStore(),
      supportsComposerBanner: () => composerBlocksOf(ctx)?.supportsBanner === true,
      holdComposerBlock: (reason: string, allowOfflineStaging?: true) => {
        const registry = composerBlocksOf(ctx)
        if (registry === undefined) return
        registry.set(sessionId, {
          reason,
          ...(allowOfflineStaging === true ? { allowOfflineStaging } : {}),
          ...(registry.supportsBanner === true ? { presentation: 'banner' } : {}),
        })

        // Several mounted composers can observe the same session. Clear its
        // shared block only after the last occurrence releases it.
        let holders = blockHolders.get(registry)
        if (holders === undefined) {
          holders = new Map()
          blockHolders.set(registry, holders)
        }
        const sessions = holders
        sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + 1)
        return () => {
          const count = sessions.get(sessionId) ?? 0
          if (count > 1) {
            sessions.set(sessionId, count - 1)
          } else {
            sessions.delete(sessionId)
            registry.set(sessionId, undefined)
          }
        }
      },
    }),
  }, banner))
}
