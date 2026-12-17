/**
 * Draft text for new conversations, keyed by {@link draftKey}. Text typed
 * before any Session exists has no other owner, so the panel persists it
 * here and hands it to the submit path. Pure of browser globals at import
 * time (the storage object is injected) so tests drive it with a Map.
 *
 * Copy rule from the design: text typed before a Workspace was selected
 * belongs to the Host. The first Workspace selection copies that text into
 * the Workspace draft only when the Workspace draft is empty, and keeps the
 * Host's record; an existing Workspace draft wins.
 */
import { draftNativeSessionReferenceSpans, type DraftFileReference } from './completion.ts'
import { draftKey, type HostId, type WorkspaceId } from './target.ts'

/** What one draft holds: its text, plus whether anything was ever stored for it. */
export interface DraftRecord {
  readonly text: string
  readonly fileReferences: readonly DraftFileReference[]
}

/** Storage face; `localStorage`-shaped, injected for tests. */
export interface DraftStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Reads and writes draft records under their opaque keys. */
export interface DraftStore {
  /** @param hostId - Host of the draft. @param workspaceId - original Workspace id, or absent for the Host's own draft. @returns the stored text, or '' when nothing is stored. */
  read(hostId: HostId, workspaceId: WorkspaceId | undefined): string
  readRecord(hostId: HostId, workspaceId: WorkspaceId | undefined): DraftRecord
  /** Store `text`; an empty string removes the record. */
  write(hostId: HostId, workspaceId: WorkspaceId | undefined, text: string, fileReferences?: readonly DraftFileReference[]): void
  /** Drop one record. */
  clear(hostId: HostId, workspaceId: WorkspaceId | undefined): void
  /**
   * The first-Workspace-selection copy: when the Workspace draft holds no
   * text, copy the Host's no-Workspace draft into it. The Host record stays.
   * @returns the Workspace draft's text after the copy.
   */
  adoptHostDraft(hostId: HostId, workspaceId: WorkspaceId): string
}

/** One stored value's JSON shape; a bare string is the earlier plain-text form. */
const PREFIX = 'dsh.zen.newConversation.'

/** Decode one stored value; malformed JSON or shape yields no record. */
export function validDraftFileReferences(text: string, value: unknown): readonly DraftFileReference[] {
  if (!Array.isArray(value)) return []
  const sessions = draftNativeSessionReferenceSpans(text)
  const references: DraftFileReference[] = []
  let end = 0
  for (const row of value) {
    if (row === null || typeof row !== 'object') continue
    const { offset, length, label, clipboardText, appearance } = row as DraftFileReference
    if (!Number.isSafeInteger(offset) || offset < end || typeof label !== 'string' || label === ''
      || typeof clipboardText !== 'string' || !clipboardText.startsWith('@') || length !== clipboardText.length
      || text.slice(offset, offset + length) !== clipboardText || (appearance !== 'file' && appearance !== 'folder')
      || sessions.some(session => offset < session.offset + session.length && session.offset < offset + length)) continue
    references.push({ offset, length, label, clipboardText, appearance })
    end = offset + length
  }
  return references
}

function decode(raw: string | null): DraftRecord {
  if (raw !== null) {
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value === 'string') return { text: value, fileReferences: [] }
      if (typeof value === 'object' && value !== null && 'text' in value && typeof value.text === 'string') {
        return { text: value.text, fileReferences: validDraftFileReferences(value.text, 'fileReferences' in value ? value.fileReferences : undefined) }
      }
    } catch (_error: unknown) {
      // Malformed JSON has no usable text.
    }
  }
  return { text: '', fileReferences: [] }
}

/**
 * Create the draft store over an injected storage.
 * @param storage - `localStorage`-shaped storage.
 * @returns the store.
 */
export function createDraftStore(storage: DraftStorage): DraftStore {
  const key = (hostId: HostId, workspaceId: WorkspaceId | undefined): string => PREFIX + draftKey(hostId, workspaceId)
  const readRecord: DraftStore['readRecord'] = (hostId, workspaceId) => decode(storage.getItem(key(hostId, workspaceId)))
  const write: DraftStore['write'] = (hostId, workspaceId, text, fileReferences = []) => {
    const name = key(hostId, workspaceId)
    if (text === '') storage.removeItem(name)
    else storage.setItem(name, JSON.stringify(fileReferences.length === 0 ? { text } : { text, fileReferences }))
  }
  return {
    read: (hostId, workspaceId) => readRecord(hostId, workspaceId).text,
    readRecord,
    write,
    clear(hostId, workspaceId) {
      storage.removeItem(key(hostId, workspaceId))
    },
    adoptHostDraft(hostId, workspaceId) {
      const hostText = readRecord(hostId, undefined)
      const own = readRecord(hostId, workspaceId)
      // An existing Workspace draft wins; the Host record is kept either way.
      if (own.text !== '' || hostText.text === '') return own.text
      write(hostId, workspaceId, hostText.text, hostText.fileReferences)
      return hostText.text
    },
  }
}

/** The browser storage, or undefined where none exists (Node tests, workers). */
export function browserDraftStorage(): DraftStorage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage
}
