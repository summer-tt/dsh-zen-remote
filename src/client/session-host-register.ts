import type { ClientContext, SessionId } from './compat/types.ts'
import type { HostAppearanceStore } from '../client-data/session-host-appearance.ts'
import type { SessionHostIconProps, SidebarSessionHostHoverProps, SidebarSessionHostIconProps, WorkspaceHostIdentityProps } from './SessionHostIcon.tsx'
import { NS } from './locales.ts'

// Structural mirror of ui-workspace's public slot. Older hosts simply never
// declare it, so the lazy registration leaves the sidebar untouched there.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.session.row.trailing': {
      kind: 'list'
      scope: 'root'
      inline: true
      owner: { readonly sessionId: SessionId; readonly workspaceGroupId?: string }
    }
    'sidebar.workspace.row.identity': {
      kind: 'single'
      scope: 'root'
      owner: {
        readonly workspaceId: string
        readonly title: string
        readonly originalTitle?: string
        readonly statusLabel?: string
        readonly expanded: boolean
        readonly active: boolean
      }
    }
    'sidebar.session.row.hover': {
      kind: 'list'
      scope: 'root'
      owner: { readonly sessionId: SessionId }
    }
  }
}

type HostIconComponent = (props: SessionHostIconProps) => import('react').ReactNode

export function registerSessionHostIcons(
  ctx: ClientContext,
  appearance: HostAppearanceStore,
  sidebar: (props: SidebarSessionHostIconProps) => import('react').ReactNode,
  header: HostIconComponent,
  hover: (props: SidebarSessionHostHoverProps) => import('react').ReactNode,
  workspace: (props: WorkspaceHostIdentityProps) => import('react').ReactNode,
): void {
  const workspaceSlot = 'sidebar.workspace.row.identity'
  const workspaceIdentityActive = {
    subscribe: (listener: () => void) => ctx.slots.subscribe(workspaceSlot, listener),
    getSnapshot: () => ctx.slots.entriesOfSlot?.(workspaceSlot)[0]?.component === workspace,
  }
  ctx.slots.inject(workspaceSlot, () => ctx.slots.register({
    name: workspaceSlot,
    // A workspace presentation supplied by another plugin takes precedence.
    priority: 100,
    locale: NS,
    inject: () => ({ appearance }),
  }, workspace))

  ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing',
    id: 'zr-session-host',
    order: 10,
    locale: NS,
    inject: () => ({ appearance, workspaceIdentityActive }),
  }, sidebar))

  // Hovering the row hides the trailing strip, so the host's existing card
  // carries the readable name during hover.
  ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
    name: 'sidebar.session.row.hover',
    id: 'zr-session-host',
    order: 10,
    locale: NS,
    inject: () => ({ appearance }),
  }, hover))

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'zr-session-host',
    // Place the host before Better Session Topbar's breadcrumb (order -40).
    order: -41,
    locale: NS,
    inject: () => ({ appearance }),
  }, header))
}
