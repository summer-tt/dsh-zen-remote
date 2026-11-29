import { allocateCloudStyle, hostColorHex, isSessionHostId, normalizeHostHexColor, parseHostAppearance, resolveHostStyle, type HostHexColor, type HostStyle } from './session-host-appearance.ts'
import type { ClientServerView, SettingsFormOp } from './settings-form.ts'

export interface PairedHostAppearance {
  entryId: string
  pairingId: string
  serverUrl: string
  profile?: string
  style: HostStyle
  existingHostIds?: readonly string[]
}

export function confirmedAppearanceHost(
  pending: PairedHostAppearance,
  servers: readonly ClientServerView[],
  profile?: string,
): string | undefined {
  if (pending.profile !== profile) return undefined
  const server = servers.find(row => row.entryId === pending.entryId && row.confirmedPairingId === pending.pairingId)
  return server && server.serverId !== 'local' && isSessionHostId(server.serverId) ? server.serverId : undefined
}

export function hostStyleOps(hostId: string, style: HostStyle, current: HostStyle = {}): SettingsFormOp[] {
  return (['color', 'icon', 'alias'] as const).flatMap<SettingsFormOp>(field => {
    const value = field === 'alias' ? style.alias?.trim() || undefined : style[field]
    if (value === current[field]) return []
    const path = ['hosts', hostId, field]
    return value === undefined ? [{ op: 'unset', path }] : [{ op: 'set', path, value }]
  })
}

/** Plan from the same settings revision that will fence the write. */
export function pairedHostStyleOps(
  hostId: string,
  draft: HostStyle,
  rawAppearance: unknown,
  existingHostIds: readonly string[],
): SettingsFormOp[] {
  const appearance = parseHostAppearance(rawAppearance)
  const current = appearance.hosts[hostId] ?? {}
  const { alias, ...overrides } = draft
  const explicitStyle = alias?.trim() ? { ...overrides, alias: alias.trim() } : overrides
  const existing = existingHostIds.includes(hostId) || Object.hasOwn(appearance.hosts, hostId)
  if (existing) return hostStyleOps(hostId, { ...current, ...explicitStyle }, current)

  // Keep automatic assignments unique even when an earlier host is removed.
  const record = rawAppearance as { allocatedCloudColors?: unknown } | undefined
  const usedColors = Array.isArray(record?.allocatedCloudColors)
    ? record.allocatedCloudColors.map(normalizeHostHexColor).filter((color): color is HostHexColor => color !== undefined)
    : []
  const used = [
    ...new Set([...Object.keys(appearance.hosts), ...existingHostIds]),
  ].filter(id => id !== hostId).map(id => resolveHostStyle(appearance, id))
  used.push(...usedColors.map(color => ({ icon: 'cloud' as const, color })))
  const automatic = allocateCloudStyle(used, appearance.customColors)
  const style = { ...automatic, ...explicitStyle }
  const ops = hostStyleOps(hostId, style, current)
  if (style.icon === 'cloud') {
    const color = hostColorHex(style.color)
    if (!usedColors.includes(color)) ops.push({ op: 'set', path: ['allocatedCloudColors'], value: [...usedColors, color] })
  }
  return ops
}

const PENDING_KEY = 'zr:paired-host-appearance'

function parsePendingHostAppearance(raw: unknown): PairedHostAppearance | undefined {
  const value = raw as Partial<PairedHostAppearance> | null
  if (typeof value?.entryId !== 'string' || value.entryId === '' ||
    typeof value.pairingId !== 'string' || value.pairingId === '' || typeof value.serverUrl !== 'string' || typeof value.profile !== 'string') return undefined
  if (value.style === null || typeof value.style !== 'object' || Array.isArray(value.style)) return undefined
  const style = parseHostAppearance({ hosts: { local: value.style } }).hosts.local ?? {}
  const existingHostIds = Array.isArray(value.existingHostIds)
    ? value.existingHostIds.filter(id => typeof id === 'string' && isSessionHostId(id)) : undefined
  return { entryId: value.entryId, pairingId: value.pairingId, serverUrl: value.serverUrl, profile: value.profile, style,
    ...(existingHostIds === undefined ? {} : { existingHostIds }) }
}

export function readPendingHostAppearances(): PairedHostAppearance[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null') as unknown
    return (Array.isArray(raw) ? raw : [raw]).flatMap(value => {
      const pending = parsePendingHostAppearance(value)
      return pending ? [pending] : []
    })
  } catch {
    return []
  }
}

export function storePendingHostAppearances(values: readonly PairedHostAppearance[]): void {
  try {
    const persisted = values.filter(value => value.profile !== undefined)
    if (persisted.length === 0) sessionStorage.removeItem(PENDING_KEY)
    else sessionStorage.setItem(PENDING_KEY, JSON.stringify(persisted))
  } catch {
    // In-memory state still covers environments that deny browser storage.
  }
}

// Feedback only. This marker cannot trigger a write after the client activation reload.
const NOTICE_KEY = 'zr:host-appearance-notice'

export function storeHostAppearanceNotice(): void {
  try { sessionStorage.setItem(NOTICE_KEY, 'unsupported') } catch { /* storage unavailable */ }
}

export function takeHostAppearanceNotice(): boolean {
  try {
    const notice = sessionStorage.getItem(NOTICE_KEY)
    sessionStorage.removeItem(NOTICE_KEY)
    return notice === 'unsupported'
  } catch {
    return false
  }
}
