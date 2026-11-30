import { fromVirtual, VIRTUAL_ID_PREFIX } from '../virtual-id.ts'
import type { RemoteStatusView } from './remote-status.ts'
import type { SettingsFormScope } from './settings-form.ts'

export const HOST_APPEARANCE_FIELD = 'sessionHostAppearance'
export const HOST_COLORS = ['gray', 'blue', 'teal', 'violet', 'amber', 'rose', 'indigo', 'green'] as const
export const DEFAULT_PAIRED_HOST_ICON = 'monitor'
export const COMMON_HOST_ICONS = [DEFAULT_PAIRED_HOST_ICON, 'cloud', 'server', 'laptop', 'cluster', 'terminal', 'database', 'chip'] as const
export const HOST_ICONS = [
  ...COMMON_HOST_ICONS, 'box', 'rack', 'hub', 'cabinet', 'gpu', 'flask', 'robot', 'board', 'tower', 'drive', 'usb',
  'memory', 'mobile', 'disk', 'fan', 'cube', 'tablet', 'keyboard', 'switcher', 'hexagon', 'triangle', 'diamond',
  'rings', 'minipc', 'orb',
] as const
export type HostPresetColor = (typeof HOST_COLORS)[number]
export type HostHexColor = `#${string}`
export type HostColor = HostPresetColor | HostHexColor
export type SelectableHostIcon = (typeof HOST_ICONS)[number]
export type HostIcon = SelectableHostIcon

const PRESET_HEX: Record<HostPresetColor, HostHexColor> = {
  gray: '#606875',
  blue: '#2465a8',
  teal: '#16776e',
  violet: '#744ab2',
  amber: '#925700',
  rose: '#a63564',
  indigo: '#4754ad',
  green: '#416f22',
}
const PRESET_HEX_VALUES = new Set(Object.values(PRESET_HEX))

export interface HostStyle {
  color?: HostColor
  icon?: HostIcon
  alias?: string
}

export interface HostAppearance {
  enabled: boolean
  sidebar: boolean
  header: boolean
  hosts: Readonly<Record<string, HostStyle>>
  customColors: readonly HostHexColor[]
}

const DEFAULTS: HostAppearance = { enabled: true, sidebar: true, header: true, hosts: {}, customColors: [] }

export function normalizeHostHexColor(value: unknown): HostHexColor | undefined {
  if (typeof value !== 'string') return undefined
  const digits = value.trim().toLowerCase().replace(/^#/u, '')
  return /^[0-9a-f]{6}$/u.test(digits) ? `#${digits}` : undefined
}

export function isHostPresetColor(value: unknown): value is HostPresetColor {
  return typeof value === 'string' && Object.hasOwn(PRESET_HEX, value)
}

export function hostColorHex(color: HostColor): HostHexColor {
  return isHostPresetColor(color) ? PRESET_HEX[color] : color
}

function parseCustomColors(values: readonly unknown[]): HostHexColor[] {
  const colors = new Set<HostHexColor>()
  for (const value of values) {
    const hex = normalizeHostHexColor(value)
    if (hex !== undefined && !PRESET_HEX_VALUES.has(hex)) colors.add(hex)
  }
  return [...colors]
}

export function allocateHostColor(
  icon: HostIcon,
  used: Iterable<HostStyle>,
  customColors: readonly HostHexColor[] = [],
  random = Math.random,
): HostColor {
  const taken = new Set<HostHexColor>()
  for (const style of used) {
    if (style.icon !== icon || style.color === undefined) continue
    const hex = normalizeHostHexColor(hostColorHex(style.color))
    if (hex !== undefined) taken.add(hex)
  }
  const palette: HostColor[] = [...HOST_COLORS, ...parseCustomColors(customColors)]
  const available = palette.filter(color => !taken.has(hostColorHex(color)))
  if (available.length > 0) {
    return available[Math.floor(random() * available.length)]!
  }
  // An odd step visits each 24-bit color once. At most taken.size + 1 candidates are needed.
  const rgbCount = 0x1000000
  for (let i = 0, rgb = 0xba5890; i < Math.min(taken.size + 1, rgbCount); i++, rgb = (rgb + 0x9e3779) % rgbCount) {
    const color: HostHexColor = `#${rgb.toString(16).padStart(6, '0')}`
    if (!taken.has(color)) return color
  }
  throw new RangeError('All 24-bit colors for this icon are in use')
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function isSessionHostId(id: string): boolean {
  return id === 'local' || /^[0-9a-f]{8}$/u.test(id)
}

export function parseHostAppearance(value: unknown): HostAppearance {
  const config = asRecord(value)
  const hosts: Record<string, HostStyle> = {}
  for (const [key, entry] of Object.entries(asRecord(config.hosts))) {
    if (!isSessionHostId(key)) continue
    const { color, icon, alias } = asRecord(entry)
    const style: HostStyle = {}
    const validColor = isHostPresetColor(color) ? color : normalizeHostHexColor(color)
    const validAlias = typeof alias === 'string' ? alias.trim() : ''
    if (validColor !== undefined) style.color = validColor
    if (HOST_ICONS.includes(icon as HostIcon)) style.icon = icon as HostIcon
    if (validAlias) style.alias = validAlias
    if (Object.keys(style).length > 0) hosts[key] = style
  }
  const customColors = Array.isArray(config.customColors) ? parseCustomColors(config.customColors) : []
  return { enabled: config.enabled !== false, sidebar: config.sidebar !== false, header: config.header !== false, hosts, customColors }
}

/** Share the heading and Session row's decision about which Host is represented. */
export function workspaceBadgeHost(config: HostAppearance, workspaceId: string | undefined): string | undefined {
  if (!config.enabled || !config.sidebar || !workspaceId) return undefined
  const remote = fromVirtual(workspaceId)
  if (remote !== undefined) return remote.id ? remote.serverId : undefined
  return workspaceId.startsWith(VIRTUAL_ID_PREFIX) ? undefined : 'local'
}

export function visibleSessionHostId(
  config: HostAppearance,
  sessionId: string,
  surface: 'sidebar' | 'header',
  blank = false,
): string | undefined {
  if (blank || !config.enabled || !config[surface]) return undefined
  return fromVirtual(sessionId)?.serverId ?? (surface === 'sidebar' ? 'local' : undefined)
}

export function resolveHostStyle(config: HostAppearance, hostId: string): Required<Pick<HostStyle, 'color' | 'icon'>> {
  const style = config.hosts[hostId]
  // The complete 32-bit id, including its upper bits, contributes to the palette.
  const id = Number.parseInt(hostId, 16)
  const hash = Math.imul(id ^ (id >>> 16), 0x45d9f3b) >>> 0
  return {
    color: style?.color ?? (hostId === 'local' ? 'gray' : HOST_COLORS[1 + hash % (HOST_COLORS.length - 1)]!),
    icon: style?.icon ?? (hostId === 'local' ? 'monitor' : 'server'),
  }
}

export function hostDisplayName(
  hostId: string,
  status: RemoteStatusView | undefined,
  localName: string,
  config?: HostAppearance,
): string {
  const local = config?.hosts.local?.alias || localName
  if (hostId === 'local') return local
  const servers = status?.servers ?? {}
  const nameFor = (id: string): string => {
    const server = servers[id]
    return config?.hosts[id]?.alias || server?.displayName?.trim() || server?.serverName.trim() || id
  }
  const name = nameFor(hostId)
  const duplicate = name === local || Object.keys(servers).some(id => id !== hostId && nameFor(id) === name)
  return duplicate ? `${name} (${hostId})` : name
}

export type HostAppearanceStore = ReturnType<typeof createHostAppearanceStore>

/** One profile settings source shared by both slots, also in compositions with no settings UI. */
export function createHostAppearanceStore() {
  let config = DEFAULTS
  let scope: SettingsFormScope | undefined
  let raw: unknown
  const listeners = new Set<() => void>()

  const update = (value: unknown): void => {
    if (value === raw) return
    raw = value
    config = value === undefined ? DEFAULTS : parseHostAppearance(value)
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot: () => config,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    attach(form: SettingsFormScope): () => void {
      scope = form
      const read = () => {
        const snapshot = form.getSnapshot()
        if (snapshot.status !== 'loading') update(snapshot.value?.[HOST_APPEARANCE_FIELD])
      }
      const unsubscribe = form.subscribe(read)
      read()
      return () => {
        unsubscribe()
        if (scope !== form) return
        scope = undefined
        update(undefined)
      }
    },
  }
}
