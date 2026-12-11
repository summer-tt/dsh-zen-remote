export const DEFAULT_SERVER_ICON = 'server'
export const DEFAULT_PAIRED_HOST_ICON = 'monitor'
export const COMMON_HOST_ICONS = [DEFAULT_PAIRED_HOST_ICON, 'cloud', DEFAULT_SERVER_ICON, 'laptop', 'cluster', 'terminal', 'database', 'chip'] as const
export const HOST_ICONS = [
  ...COMMON_HOST_ICONS, 'box', 'rack', 'hub', 'cabinet', 'gpu', 'flask', 'robot', 'board', 'tower', 'drive', 'usb',
  'memory', 'mobile', 'disk', 'fan', 'cube', 'tablet', 'keyboard', 'switcher', 'hexagon', 'triangle', 'diamond',
  'rings', 'minipc', 'orb',
] as const

export type SelectableHostIcon = (typeof HOST_ICONS)[number]

export function parseHostIcon(value: unknown): SelectableHostIcon | undefined {
  return HOST_ICONS.find((icon) => icon === value)
}
