import { fromVirtual, toVirtual } from '../../virtual-id.ts'
import { LOCAL_HOST } from './target.ts'

export interface SessionTargetHost {
  readonly hostId: string
  readonly peerNodeId?: string
  readonly peerFingerprint?: string
}

const peerNodePattern = /^[a-f0-9]{8}$/u
const nativeSessionPattern = /^(?!\.{1,2}$)[A-Za-z0-9_.:-]{1,255}$/u

/** The presentation Host's authenticated directory binds both endpoints to its Zen network. */
export function peerSessionTarget(hosts: readonly SessionTargetHost[], composerHost: string, sessionId: string): string | undefined {
  const virtual = fromVirtual(sessionId)
  const targetHost = virtual?.serverId ?? LOCAL_HOST
  if (composerHost === targetHost) return undefined
  const nodeFor = (host: string) => hosts.find(row => row.hostId === host)?.peerNodeId
  const sourceNode = nodeFor(composerHost)
  const targetNode = nodeFor(targetHost)
  const nativeId = virtual?.id ?? sessionId
  if (sourceNode === undefined || !peerNodePattern.test(sourceNode) || targetNode === undefined
    || sourceNode === targetNode || !peerNodePattern.test(targetNode)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/u.test(nativeId)) return undefined
  return toVirtual(targetNode, nativeId)
}

/** Map a delivery identity to a known presentation route. Callers still check Session visibility. */
export function peerSessionOpenAddress(
  hosts: readonly SessionTargetHost[], peerNodeId: string, nativeSessionId: string, peerFingerprint?: string,
): string | undefined {
  if (!peerNodePattern.test(peerNodeId) || !nativeSessionPattern.test(nativeSessionId)) return undefined
  const routes = hosts.filter(row => row.peerNodeId === peerNodeId
    && (peerFingerprint === undefined || row.peerFingerprint === peerFingerprint))
  const canonical = routes.find(row => row.hostId === LOCAL_HOST || row.hostId === peerNodeId)
  const target = canonical ?? (routes.length === 1 ? routes[0] : undefined)
  if (target === undefined) return undefined
  if (target.hostId === LOCAL_HOST) return nativeSessionId
  return peerNodePattern.test(target.hostId) ? toVirtual(target.hostId, nativeSessionId) : undefined
}

/** Match Core ui-reference's plain-text fallback and agent target format. */
export function formatSessionTarget(label: string, locator?: string): string {
  const safeLabel = label.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ')
    .replaceAll('[', '［').replaceAll(']', '］').replaceAll('dsh-session:', 'dsh-session꞉').trim()
  const target = locator === undefined ? 'DSH session target unavailable from this Host' : `DSH session target: ${locator}`
  return `@${safeLabel} [${target}]`
}
