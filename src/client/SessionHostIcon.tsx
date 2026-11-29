import { useMemo, useSyncExternalStore, type CSSProperties } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { getRemoteStatusStore } from '../client-data/remote-status.ts'
import { HOST_GLYPHS } from '../client-data/host-glyphs.ts'
import {
  hostColorHex, hostDisplayName, isHostPresetColor, visibleSessionHostId, resolveHostStyle,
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
  size: 14 | 16
  label: string
  surface?: 'sidebar' | 'header'
}) {
  const light = hostColorHex(color)
  const dark = isHostPresetColor(color) ? DARK_COLORS[color] : light
  return (
    <span
      data-zr-session-host={surface}
      role="img"
      aria-label={label}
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

function NamedHostGlyph({ hostId, config, surface, t }: {
  hostId: string
  config: HostAppearance
  surface: 'sidebar' | 'header'
  t: SessionHostIconProps['t']
}) {
  const host = useHostName(hostId, config, t)
  const style = resolveHostStyle(config, hostId)
  return <HostGlyph {...style} size={surface === 'sidebar' ? 14 : 16} surface={surface} label={t('hostAppearance.hostLabel', { host })} />
}

function SessionHostIcon({ appearance, sessionId, surface, t }: SessionHostIconProps & { surface: 'sidebar' | 'header' }) {
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const hostId = visibleSessionHostId(config, sessionId, surface)
  if (hostId === undefined) return null
  return <NamedHostGlyph hostId={hostId} config={config} surface={surface} t={t} />
}

export function SidebarSessionHostIcon(props: SessionHostIconProps) {
  return <SessionHostIcon {...props} surface="sidebar" />
}

export function HeaderSessionHostIcon(props: SessionHostIconProps) {
  return <SessionHostIcon {...props} surface="header" />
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
