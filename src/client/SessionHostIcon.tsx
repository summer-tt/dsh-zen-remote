import { useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { getRemoteStatusStore } from '../client-data/remote-status.ts'
import { HOST_GLYPHS } from '../client-data/host-glyphs.ts'
import {
  hostColorHex, hostDisplayName, isHostPresetColor, visibleSessionHostId, resolveHostStyle, workspaceBadgeHost,
  type HostAppearance, type HostAppearanceStore, type HostColor, type HostIcon, type HostPresetColor,
} from '../client-data/session-host-appearance.ts'
import { NS } from './locales.ts'

const DARK_COLORS: Record<HostPresetColor, string> = {
  gray: '#a9b0bc',
  blue: '#83baff',
  teal: '#66d5c4',
  violet: '#c7a5ff',
  amber: '#f8c277',
  rose: '#ffa0c7',
  indigo: '#a9afff',
  green: '#a7d983',
}

export function HostGlyph({ icon, color, size, label, surface }: {
  icon: HostIcon
  color: HostColor
  size: 8 | 14 | 16
  label?: string
  surface?: 'sidebar' | 'header'
}) {
  const light = hostColorHex(color)
  const dark = isHostPresetColor(color) ? DARK_COLORS[color] : light
  return (
    <span
      data-zr-session-host={surface}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      title={label}
      className="zr-session-host-glyph"
      style={{ '--zr-host-light': light, '--zr-host-dark': dark } as CSSProperties}
    >
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
        <path d={HOST_GLYPHS[icon]} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

export type SessionHostIconProps = PropsLocale<typeof NS> & {
  appearance: HostAppearanceStore
  sessionId: string
}

function useHostName(hostId: string, config: HostAppearance, t: SessionHostIconProps['t']): string {
  const status = getRemoteStatusStore()
  const store = useMemo(() => ({
    subscribe: hostId === 'local' ? () => () => {} : status.subscribe,
    getSnapshot: () => hostDisplayName(hostId, status.getSnapshot().view, t('hostAppearance.local'), config),
  }), [config, hostId, status, t])
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}

function useResolvedHostStyle(config: HostAppearance, hostId: string) {
  const store = getRemoteStatusStore()
  const icon = useSyncExternalStore(store.subscribe, () => resolveHostStyle(config, hostId, store.getSnapshot().view).icon)
  return { ...resolveHostStyle(config, hostId), icon }
}

function NamedHostGlyph({ hostId, config, surface, t }: {
  hostId: string
  config: HostAppearance
  surface: 'sidebar' | 'header'
  t: SessionHostIconProps['t']
}) {
  const host = useHostName(hostId, config, t)
  const style = useResolvedHostStyle(config, hostId)
  return <HostGlyph {...style} size={surface === 'sidebar' ? 14 : 16} surface={surface} label={t('hostAppearance.hostLabel', { host })} />
}

export type SidebarSessionHostIconProps = SessionHostIconProps & PropsRuntime<'sidebar.session.row.trailing'> & {
  workspaceIdentityActive?: { subscribe(listener: () => void): () => void; getSnapshot(): boolean }
}

const inactiveWorkspaceIdentity = { subscribe: () => () => {}, getSnapshot: () => false }

export function SidebarSessionHostIcon({ workspaceGroupId, workspaceIdentityActive = inactiveWorkspaceIdentity, appearance, sessionId, t }: SidebarSessionHostIconProps) {
  const active = useSyncExternalStore(workspaceIdentityActive.subscribe, workspaceIdentityActive.getSnapshot)
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const hostId = visibleSessionHostId(config, sessionId, 'sidebar')
  if (hostId === undefined) return null
  if (active && workspaceBadgeHost(config, workspaceGroupId) === hostId && workspaceBadgeHost(config, sessionId) === hostId) return null
  return <NamedHostGlyph hostId={hostId} config={config} surface="sidebar" t={t} />
}

export type WorkspaceHostIdentityProps = PropsLocale<typeof NS> & PropsRuntime<'sidebar.workspace.row.identity'> & {
  appearance: HostAppearanceStore
}

export function WorkspaceHostIdentity({ appearance, workspaceId, title, originalTitle, statusLabel, t }: WorkspaceHostIdentityProps) {
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const hostId = workspaceBadgeHost(config, workspaceId)
  if (hostId === undefined) return null
  return <WorkspaceHostLabel config={config} hostId={hostId} title={originalTitle ?? title} statusLabel={statusLabel} t={t} />
}

function WorkspaceHostLabel({ config, hostId, title, statusLabel, t }: {
  config: HostAppearance; hostId: string; title: string; statusLabel?: string | undefined; t: SessionHostIconProps['t']
}) {
  const name = useHostName(hostId, config, t)
  const style = useResolvedHostStyle(config, hostId)
  const host = t('hostAppearance.hostLabel', { host: name })
  const anchor = useRef<HTMLSpanElement>(null)
  const tooltip = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const target = anchor.current
    const tip = tooltip.current
    const row = target?.closest<HTMLElement>('[data-workspace-row-identity]')
    if (!target || !tip || !row || !tip.showPopover) return
    let hovered = false
    let focused = row.matches(':focus-visible')
    let dismissed = false
    const position = () => {
      if (!tip.matches(':popover-open')) return
      const area = target.getBoundingClientRect()
      const { width, height } = tip.getBoundingClientRect()
      const viewport = document.documentElement
      tip.style.left = `${Math.max(4, Math.min(area.left, viewport.clientWidth - width - 4))}px`
      tip.style.top = `${area.bottom + height + 8 <= viewport.clientHeight ? area.bottom + 4 : Math.max(4, area.top - height - 4)}px`
    }
    const close = () => {
      window.removeEventListener('scroll', position, true)
      window.removeEventListener('resize', position)
      if (tip.matches(':popover-open')) tip.hidePopover()
    }
    const update = () => {
      if ((!hovered && !focused) || dismissed) {
        close()
        return
      }
      if (!tip.matches(':popover-open')) {
        tip.showPopover()
        window.addEventListener('scroll', position, true)
        window.addEventListener('resize', position)
      }
      position()
    }
    const enter = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      hovered = true
      dismissed = false
      update()
    }
    const leave = () => { hovered = false; update() }
    const focus = () => { focused = row.matches(':focus-visible'); dismissed = false; update() }
    const blur = () => { focused = false; update() }
    const dismiss = () => { dismissed = true; update() }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) dismiss()
    }
    target.addEventListener('pointerenter', enter)
    target.addEventListener('pointerleave', leave)
    row.addEventListener('focus', focus)
    row.addEventListener('blur', blur)
    row.addEventListener('keydown', onKeyDown)
    row.addEventListener('contextmenu', dismiss, true)
    row.addEventListener('pointerdown', dismiss, true)
    update()
    return () => {
      target.removeEventListener('pointerenter', enter)
      target.removeEventListener('pointerleave', leave)
      row.removeEventListener('focus', focus)
      row.removeEventListener('blur', blur)
      row.removeEventListener('keydown', onKeyDown)
      row.removeEventListener('contextmenu', dismiss, true)
      row.removeEventListener('pointerdown', dismiss, true)
      close()
    }
  }, [host, statusLabel])
  return (
    <span ref={anchor} className="zr-workspace-host-identity" data-workspace-row-custom-identity="" title={typeof HTMLElement === 'undefined' || !HTMLElement.prototype.showPopover ? host : undefined}>
      <span className="zr-workspace-host-corner" aria-hidden="true"><HostGlyph {...style} size={8} /></span>
      <span className="zr-workspace-host-title">{title}</span>
      {statusLabel && <span className="zr-workspace-host-status">{statusLabel}</span>}
      <span className="zr-workspace-host-accessible">{host}</span>
      <span ref={tooltip} className="zr-workspace-host-tooltip" {...{ popover: 'manual' }} aria-hidden="true">
        {statusLabel ? `${host} · ${statusLabel}` : host}
      </span>
    </span>
  )
}

export type HeaderSessionHostIconProps = SessionHostIconProps & {
  fallback?: ReactNode
  workspaceIconActive?: { subscribe(listener: () => void): () => void; getSnapshot(): boolean }
}

export function HeaderSessionHostIcon({ appearance, sessionId, t, fallback, workspaceIconActive = inactiveWorkspaceIdentity }: HeaderSessionHostIconProps) {
  const embedded = useSyncExternalStore(workspaceIconActive.subscribe, workspaceIconActive.getSnapshot)
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const hostId = visibleSessionHostId(config, sessionId, 'header')
  if (embedded || hostId === undefined) return fallback ?? null
  return <NamedHostGlyph hostId={hostId} config={config} surface="header" t={t} />
}

function HostHoverLabel({ hostId, config, t }: { hostId: string, config: HostAppearance, t: SessionHostIconProps['t'] }) {
  const host = useHostName(hostId, config, t)
  return <div className="zr-session-host-hover">{t('hostAppearance.hostLabel', { host })}</div>
}

export type SidebarSessionHostHoverProps = SessionHostIconProps & PropsRuntime<'sidebar.session.row.hover'>

export function SidebarSessionHostHover({ appearance, sessionId, useSessions, t }: SidebarSessionHostHoverProps) {
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const blank = useSessions(sessions => sessions.byId[sessionId]?.blank !== false)
  // The trailing slot omits blank rows, but the host may still open their hover card.
  const hostId = visibleSessionHostId(config, sessionId, 'sidebar', blank)
  if (hostId === undefined) return null
  return <HostHoverLabel hostId={hostId} config={config} t={t} />
}
