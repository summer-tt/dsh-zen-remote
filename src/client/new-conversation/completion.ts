export interface DraftCompletionSession {
  readonly id: string
  readonly hostId?: string
  readonly sameWorkspace: boolean
  readonly label: string
  readonly cwd?: string
  readonly updatedAt?: number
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
    if (quoted === null && (at[2].startsWith('"') || /^@\[(?:\\.|[^\\\]])*\]\(dsh-session:[A-Za-z0-9_-]+\)/u.test(text.slice(start)))) return null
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
export function formatDraftSessionMention({ id, label }: Pick<DraftCompletionSession, 'id' | 'label'>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(id))
  const payload = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  return `@[${label.replace(/[\\\]]/gu, '\\$&')}](dsh-session:${payload})`
}

/** Recover editable chips from stored draft text without changing its wire representation. */
export function draftSessionReferenceSpans(text: string) {
  return Array.from(text.matchAll(/@\[((?:\\[\\\]]|[^\\\]\n])*)\]\(dsh-session:([A-Za-z0-9_-]+)\)/gu)).flatMap(match => {
    const [clipboardText, encodedLabel, payload] = match
    if (encodedLabel === undefined || payload === undefined) return []
    try {
      const bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
      const id: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const label = encodedLabel.replace(/\\([\\\]])/gu, '$1')
      if (typeof id !== 'string' || id === '' || formatDraftSessionMention({ id, label }) !== clipboardText) return []
      return [{ offset: match.index, length: clipboardText.length, label, clipboardText }]
    } catch {
      return []
    }
  })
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

/** Keep workspace and Host priority when limiting the matching rows. */
export function matchDraftCompletionSessions(sessions: readonly DraftCompletionSession[], query: string): readonly DraftCompletionSession[] {
  const needle = query.toLocaleLowerCase()
  return sessions.filter(({ id, label, cwd }) => id.toLocaleLowerCase().includes(needle)
    || label.toLocaleLowerCase().includes(needle) || cwd?.toLocaleLowerCase().includes(needle) === true).slice(0, 50)
}
