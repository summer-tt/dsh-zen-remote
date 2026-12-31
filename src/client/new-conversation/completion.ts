import { formatSessionTarget } from './session-target.ts'
import { LOCAL_HOST } from './target.ts'

export interface DraftCompletionSession {
  readonly id: string
  readonly hostId?: string
  readonly sameWorkspace: boolean
  readonly label: string
  readonly cwd?: string
  readonly updatedAt?: number
  /** Only a durable title is eligible for enhanced scoring; cwd and id display fallbacks stay literal. */
  readonly titled?: boolean
}

export interface DraftFileCandidate {
  readonly path: string
  readonly kind: 'file' | 'directory'
  readonly browseOnly?: true
}

export interface DraftFileReference {
  readonly offset: number
  readonly length: number
  readonly label: string
  readonly clipboardText: string
  readonly appearance: 'file' | 'folder'
}

export function draftFileReference(offset: number, label: string, clipboardText: string, appearance: DraftFileReference['appearance']): DraftFileReference {
  return { offset, label, clipboardText, length: clipboardText.length, appearance }
}

export function replaceDraftFileReferences(references: readonly DraftFileReference[], start: number, end: number, insertedLength: number): DraftFileReference[] {
  const delta = insertedLength - (end - start)
  return references.flatMap(reference => reference.offset + reference.length <= start ? [reference]
    : reference.offset >= end ? [{ ...reference, offset: reference.offset + delta }] : [])
}

/** Preserve references outside an edit when the legacy textarea owns the draft. */
export function updateDraftFileReferences(references: readonly DraftFileReference[], before: string, after: string): readonly DraftFileReference[] {
  if (references.length === 0 || before === after) return references
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = before.length
  let newEnd = after.length
  while (end > start && newEnd > start && before[end - 1] === after[newEnd - 1]) { end--; newEnd-- }
  return replaceDraftFileReferences(references, start, end, newEnd - start)
}

export interface DraftCompletionToken {
  readonly trigger: '@' | '/'
  readonly query: string
  readonly quoted: boolean
  readonly position: 'leading' | 'inline'
  readonly span: { readonly start: number; readonly end: number }
}

const WORD_CHAR = /[\p{L}\p{N}_]/u
const WHITESPACE = /\s/u

/** These native actions require an open Session and never run in a draft. */
export const SESSION_ONLY_COMMANDS = [
  { name: 'compact', alias: '压缩' }, { name: 'export', alias: '导出' }, { name: 'rewind' }, { name: 'undo' },
] as const

export function bareSessionOnlyCommand(text: string): string | undefined {
  const token = /^\/([^\s]+)$/u.exec(text.trim())?.[1]
  return token !== undefined && SESSION_ONLY_COMMANDS.some(command => command.name === token || ('alias' in command && command.alias === token))
    ? token : undefined
}

/** Use the native @ grammar first, then the native slash word and URL boundaries. */
export function detectDraftCompletion(text: string, caret: number, files: readonly DraftFileReference[] = []): DraftCompletionToken | null {
  if (!Number.isInteger(caret) || caret < 1 || caret > text.length) return null
  if (files.some(file => caret > file.offset && caret <= file.offset + file.length)) return null
  const before = text.slice(0, caret)
  const leading = before.search(/\S/u)
  const quoted = /(?:^|\s)(@"([^"]*))$/u.exec(before)
  const at = quoted ?? /(?:^|\s)(@([^\s]*))$/u.exec(before)
  if (at?.[1] !== undefined && at[2] !== undefined) {
    // A completed quoted path or a canonical Session mention is already an
    // insertion, even when placed by paste instead of by this menu.
    const start = caret - at[1].length
    if (quoted === null && (at[2].startsWith('"') || /^@\[(?:\\.|[^\\\]])*\]\(dsh-session(?:-id)?:[A-Za-z0-9_-]+\)/u.test(text.slice(start)))) return null
    const tail = text.slice(caret)
    const suffix = quoted === null
      ? (/^\S*/u.exec(tail)?.[0] ?? '').replace(/[.,;:!?，。；：！？]+$/u, '').length
      : /^([^"\n]*")/u.exec(tail)?.[0].length ?? 0
    if (files.some(file => start < file.offset + file.length && file.offset < caret + suffix)) return null
    return { trigger: '@', query: at[2], quoted: quoted !== null, position: start === leading ? 'leading' : 'inline', span: { start, end: caret + suffix } }
  }
  for (let start = caret - 1; start >= 0; start--) {
    const char = before.charAt(start)
    if (WHITESPACE.test(char)) return null
    if (char !== '/') continue
    const prev = before.charAt(start - 1)
    if (WORD_CHAR.test(prev) || prev === '/') continue
    if (prev === ':' && start >= 2 && !WHITESPACE.test(before.charAt(start - 2))) continue
    const actionToken = /^\/(?:model|file)(?=$|\s)/u.exec(text.slice(start))?.[0]
    const end = actionToken === undefined ? caret : Math.max(caret, start + actionToken.length)
    return { trigger: '/', query: before.slice(start + 1), quoted: false, position: start === leading ? 'leading' : 'inline', span: { start, end } }
  }
  return null
}

/** Quote paths with spaces. A directory drill leaves any opening quote live. */
export function formatDraftFileMention(candidate: DraftFileCandidate, quoted: boolean, drill = false): string | undefined {
  const path = candidate.kind === 'directory' ? `${candidate.path}/` : candidate.path
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return undefined
  if (!quoted && !WHITESPACE.test(path)) return `@${path}`
  return drill && candidate.kind === 'directory' ? `@"${path}` : `@"${path}"`
}

/** Encode the same JSON string and base64url payload as DSH's session URI. */
function sessionPayload(id: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify(id))
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

export function formatDraftSessionMention({ id, label }: Pick<DraftCompletionSession, 'id' | 'label'>): string {
  return `@[${label.replace(/[\\\]]/gu, '\\$&')}](dsh-session:${sessionPayload(id)})`
}

/** Both native reference modes take precedence over stored file metadata. */
export function draftNativeSessionReferenceSpans(text: string) {
  return Array.from(text.matchAll(/@\[((?:\\[\\\]]|[^\\\]\n])*)\]\(dsh-session(?:-id)?:([A-Za-z0-9_-]+)\)/gu)).flatMap(match => {
    const [clipboardText, encodedLabel, payload] = match
    if (encodedLabel === undefined || payload === undefined) return []
    try {
      const bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
      const id: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const label = encodedLabel.replace(/\\([\\\]])/gu, '$1')
      if (typeof id !== 'string' || id === '' || sessionPayload(id) !== payload) return []
      return [{ offset: match.index, length: clipboardText.length, label, clipboardText }]
    } catch {
      return []
    }
  })
}

/** Only titles containing their own @ need help locating the start of a peer mention. */
export function draftPeerMentions(
  sessions: readonly DraftCompletionSession[], hostId: string, locate: (host: string, id: string) => string | undefined,
) {
  const mentions = new Map<string | undefined, string[]>()
  for (const session of sessions) {
    if (!session.label.includes('@') || (session.hostId ?? LOCAL_HOST) === hostId) continue
    const address = locate(hostId, session.id)
    const rows = mentions.get(address) ?? []
    rows.push(formatSessionTarget(session.label, address))
    mentions.set(address, rows)
  }
  // Multiple unavailable targets share the same suffix. Prefer the full title.
  for (const rows of mentions.values()) rows.sort((a, b) => b.length - a.length)
  return mentions
}

/** Recover session chips without changing the text copied or sent to the Host. */
export function draftSessionReferenceSpans(text: string, options: {
  unavailable?: string
  files?: readonly DraftFileReference[] | undefined
  peerMentions?: ReadonlyMap<string | undefined, readonly string[]>
} = {}) {
  const spans = draftNativeSessionReferenceSpans(text)
  const targets = / \[DSH session target(?:: (zr~[a-f0-9]{8}~[A-Za-z0-9][A-Za-z0-9._-]{0,254})| unavailable from this Host)\]/gu
  let from = 0
  for (const match of text.matchAll(targets)) {
    const [suffix, address] = match
    const end = match.index + suffix.length
    // Without a matching catalog entry, stop at the nearest @ so preceding
    // mentions stay separate even when pasting from an unknown Host.
    const known = options.peerMentions?.get(address)?.find(value => text.endsWith(value, end))
    const start = from
    from = end
    const offset = known === undefined ? start + text.slice(start, match.index).lastIndexOf('@') : end - known.length
    if (offset < start || options.files?.some(file => offset < file.offset + file.length && file.offset < end)) continue
    const title = text.slice(offset + 1, match.index)
    const clipboardText = text.slice(offset, end)
    if (!title || formatSessionTarget(title, address) !== clipboardText) continue
    const label = address === undefined ? `${options.unavailable ?? 'Address unavailable'} · ${title}` : title
    spans.push({ offset, length: clipboardText.length, label, clipboardText })
  }
  return spans.sort((a, b) => a.offset - b.offset)
}

/** Make the selected skill match the Host's whitespace-bounded /name grammar. */
export function replaceDraftSkill(text: string, token: DraftCompletionToken, name: string) {
  const { start } = token.span
  const suffix = /^[a-z0-9-]*/iu.exec(text.slice(token.span.end))?.[0] ?? ''
  const end = token.span.end + suffix.length
  const prefix = start === 0 || WHITESPACE.test(text.charAt(start - 1)) ? '' : ' '
  const separator = WHITESPACE.test(text.charAt(end)) ? '' : ' '
  const next = replaceDraftCompletion(text, { ...token, span: { start, end } }, `${prefix}/${name}${separator}`)
  return { ...next, caret: next.caret + (text.charAt(end) === ' ' ? 1 : 0) }
}

export function isDraftSkillReserved(name: string): boolean {
  return name === 'file' || name === 'model' || SESSION_ONLY_COMMANDS.some(command => command.name === name)
}

/** Keep the suffix outside the native trigger span, including any existing separator. */
export function replaceDraftCompletion(text: string, token: DraftCompletionToken, replacement: string, separate = false) {
  const { start, end } = token.span
  const tail = text.slice(end)
  const insertion = separate && !/^[\s.,;:!?，。；：！？]/u.test(tail) ? `${replacement} ` : replacement
  return { text: text.slice(0, start) + insertion + tail, caret: start + insertion.length }
}

export interface DraftTitlePolicyRequest {
  readonly kind: 'draft-title'
  readonly query: string
  readonly owner: object
  readonly limit: number
}

export interface DraftTitlePolicy {
  score(label: string): number | undefined
}

export type ResolveDraftTitlePolicy = (request: DraftTitlePolicyRequest) => DraftTitlePolicy | undefined

const DRAFT_TITLE_POLICY_LIMIT = 1024
const draftTitleOwners = new WeakMap<object, object>()

function draftTitleOwner(resolvePolicy: ResolveDraftTitlePolicy): object {
  let owner = draftTitleOwners.get(resolvePolicy)
  if (owner === undefined) {
    owner = {}
    draftTitleOwners.set(resolvePolicy, owner)
  }
  return owner
}

/**
 * Keep workspace and Host priority, then rank literal matches ahead of policy
 * scores within each group. Equal tiers keep the input time order; the 50-row
 * limit applies after matching.
 */
export function matchDraftCompletionSessions(
  sessions: readonly DraftCompletionSession[],
  query: string,
  hostId?: string,
  resolvePolicy?: ResolveDraftTitlePolicy,
): readonly DraftCompletionSession[] {
  const needle = query.toLocaleLowerCase()
  const literals: { readonly session: DraftCompletionSession; readonly group: number; readonly order: number }[] = []
  const candidates: { readonly session: DraftCompletionSession; readonly group: number; readonly order: number }[] = []
  sessions.forEach((session, order) => {
    const source = session.hostId ?? LOCAL_HOST
    const group = session.sameWorkspace ? 0 : hostId !== undefined && source === hostId ? 1 : 2
    const literal = session.id.toLocaleLowerCase().includes(needle)
      || session.label.toLocaleLowerCase().includes(needle)
      || session.cwd?.toLocaleLowerCase().includes(needle) === true
    if (literal) {
      literals.push({ session, group, order })
      return
    }
    const titled = session.titled ?? (session.label !== session.id)
    if (titled) candidates.push({ session, group, order })
  })
  const scored: { readonly session: DraftCompletionSession; readonly group: number; readonly order: number; readonly score: number }[] = []
  if (candidates.length > 0 && typeof resolvePolicy === 'function') {
    try {
      const policy = resolvePolicy({
        kind: 'draft-title', query, owner: draftTitleOwner(resolvePolicy), limit: DRAFT_TITLE_POLICY_LIMIT,
      })
      const score = policy !== null && typeof policy === 'object' ? policy.score : undefined
      if (typeof score === 'function') {
        for (const entry of candidates) {
          const value = score.call(policy, entry.session.label)
          if (typeof value === 'number' && Number.isFinite(value)) scored.push({ ...entry, score: value })
        }
      }
    } catch {
      scored.length = 0
    }
  }
  const ranked = [
    ...literals.map(entry => ({ ...entry, tier: 0, score: 0 })),
    ...scored.map(entry => ({ ...entry, tier: 1 })),
  ]
  return ranked
    .sort((left, right) => left.group - right.group || left.tier - right.tier
      || right.score - left.score || left.order - right.order)
    .slice(0, 50)
    .map(entry => entry.session)
}
