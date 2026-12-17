import { hostColorHex, isHostPresetColor, type HostColor, type HostHexColor, type HostIcon, type HostPresetColor } from './session-host-appearance.ts'

export const HOST_GLYPHS = {
  monitor: 'M6 14h4m-2-3v3M2.5 2.5h11a1 1 0 0 1 1 1V10a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z',
  cloud: 'M4.5 12.5a3 3 0 1 1 .3-6 3.5 3.5 0 0 1 6.8.6 2.7 2.7 0 1 1 .4 5.4Z',
  server: 'M3 2.5h10a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Zm0 6h10a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1ZM4.5 5h.25m-.25 6h.25',
  laptop: 'M3 11V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v7m-11.5 0h13v1a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-1Z',
  cluster: 'M5.5 2h5v4h-5zM1.5 9.5h5v4h-5zm8 0h5v4h-5zM8 6v2m-4 1.5V8h8v1.5',
  terminal: 'M2.5 2.5h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM4.5 6l2 2-2 2m4 0h3',
  database: 'M3 4c0-1.1 2.2-2 5-2s5 .9 5 2v8c0 1.1-2.2 2-5 2s-5-.9-5-2zM3 4c0 1.1 2.2 2 5 2s5-.9 5-2M3 8c0 1.1 2.2 2 5 2s5-.9 5-2',
  chip: 'M4 4h8v8H4zM6 6h4v4H6zM6 2v2m4-2v2M6 12v2m4-2v2M2 6h2m-2 4h2m8-4h2m-2 4h2',
  box: 'M1.5 4.5h13v7h-13zm3 1.5v4M7 6v4m2.5-4v4M12 6v4',
  rack: 'M2.5 3h11v10h-11zM2.5 6.5h11m-11 3h11M5 4.8h.2m-.2 3.1h.2m-.2 3.3h.2',
  hub: 'M2 6h10v6H2zM12 8h2V4m-9 5h.1m2 0h.1m2 0h.1',
  cabinet: 'M4 1.5h8v12H4zm2 2h4v6H6zm2 7.5h2M5 13.5V15m6-1.5V15',
  gpu: 'M1.5 4h13v7h-13zm3 7v2h6v-2M5 5.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm6 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  flask: 'M6 2h4M7 2v4l-4 6a1 1 0 0 0 .8 1.5h8.4A1 1 0 0 0 13 12L9 6V2M5 9h6',
  robot: 'M8 4V2m-5 3.5h10v7H3zM1.5 8H3m10 0h1.5M5.5 8h.5m4 0h.5M6 10.5h4',
  board: 'M2 2h12v12H2zM5 5h5v4H5zm2.5 4v2.5H4m6-4h2M4 4h.1m7.5 7.5h.1',
  tower: 'M5 2h6v12H5zM7 5h2M7 7h2m-1 4h.01',
  drive: 'M3 3h10l1 6v4H2V9zm-1 6h12m-3 2h1',
  usb: 'M5 6h6v8H5zm1.5 0V2h3v4m-2.2-2h.1m1.1 0h.1',
  memory: 'M1.5 4.5h13V10H9v1.5H1.5zm2 2h2v2h-2zm3.5 0h2v2H7zm3.5 0h2v2h-2zM4 11.5v1m3-1v1m4-2.5v1m2-1v1',
  mobile: 'M5 1.5h6v13H5zM7.5 12.5h1',
  disk: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Zm-4 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm1.5-3.5.6-.6',
  fan: 'M2 2h12v12H2zM9 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-1c.2-4.5 4.5-2.9 2.7-.6l-1.5 1M7 9c-.2 4.5-4.5 2.9-2.7.6l1.5-1',
  cube: 'm8 2 5 3v6l-5 3-5-3V5zm-5 3 5 3 5-3M8 8v6',
  tablet: 'M4 1.5h8v13H4zM6.5 12.5h3',
  keyboard: 'M1.5 4.5h13v7h-13zM4 7h.1m2.5 0h.1m2.5 0h.1m2.5 0h.1M5 9.5h6',
  switcher: 'M1 6h14v4H1zm2 1.5h1v1H3zm3 0h1v1H6zm3 0h1v1H9zm3 0h1v1h-1z',
  hexagon: 'M5 2.5h6L14 8l-3 5.5H5L2 8z',
  triangle: 'M8 2.5 14 13H2z',
  diamond: 'm8 1.5 6.5 6.5L8 14.5 1.5 8z',
  rings: 'M9 6.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM14 9.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  minipc: 'm2 8 2-4h8l2 4v4H2zm0 0h12m-9 2h.2m2 0h3',
  orb: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Zm-3.5 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
} as const satisfies Record<HostIcon, string>

const DARK_COLORS: Record<HostPresetColor, HostHexColor> = {
  gray: '#a9b0bc',
  blue: '#83baff',
  teal: '#66d5c4',
  violet: '#c7a5ff',
  amber: '#f8c277',
  rose: '#ffa0c7',
  indigo: '#a9afff',
  green: '#a7d983',
}

export function hostGlyph(icon: HostIcon, color: HostColor): { path: string; light: HostHexColor; dark: HostHexColor } {
  const light = hostColorHex(color)
  return { path: HOST_GLYPHS[icon], light, dark: isHostPresetColor(color) ? DARK_COLORS[color] : light }
}
