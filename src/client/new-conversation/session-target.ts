import { fromVirtual, toVirtual } from '../../virtual-id.ts'
import { LOCAL_HOST } from './target.ts'

export interface SessionTargetHost {
  readonly hostId: string
  readonly peerNodeId?: string
}

/** One verified direct peer link suffices to address either end from the other. */
export function peerSessionTarget(hosts: readonly SessionTargetHost[], composerHost: string, sessionId: string): string | undefined {
  const virtual = fromVirtual(sessionId)
  const targetHost = virtual?.serverId ?? LOCAL_HOST
  if (composerHost === targetHost || (composerHost !== LOCAL_HOST && targetHost !== LOCAL_HOST)) return undefined
  const nodeFor = (host: string) => hosts.find(row => row.hostId === host)?.peerNodeId
  if (nodeFor(composerHost) === undefined || nodeFor(targetHost) === undefined) return undefined
  const node = nodeFor(targetHost)
  const nativeId = virtual?.id ?? sessionId
  if (node === undefined || !/^[0-9a-f]{8}$/u.test(node) || !/^[A-Za-z0-9][A-Za-z0-9._~-]*$/u.test(nativeId)) return undefined
  return toVirtual(node, nativeId)
}

/** Match Core ui-reference's plain-text fallback and agent target format. */
export function formatSessionTarget(label: string, locator?: string): string {
  const safeLabel = label.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ')
    .replaceAll('[', '［').replaceAll(']', '］').replaceAll('dsh-session:', 'dsh-session꞉').trim()
  const target = locator === undefined ? 'DSH session target unavailable from this Host' : `DSH session target: ${locator}`
  return `@${safeLabel} [${target}]`
}
