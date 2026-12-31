import { isPlainObject as isRecord } from '../plain-object.js'
import { isDraftPermissionName, type DraftPermissionPolicy } from './draft-permissions.js'
import { lstat, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { NewConversationError } from './index.js'

export const DRAFT_FILE_CANDIDATES_METHOD = 'draftFileCandidates'

const MAX_RESULTS = 20
const MAX_PATH_BYTES = 4096
const UNINSERTABLE_MENTION_CHARACTERS = /[\u0000-\u001f\u007f-\u009f"]/u

export interface DraftFileCandidatesRequest {
  readonly workspaceId: string
  readonly query: string
  readonly permissionPreset?: string
}

export interface DraftFileCandidate {
  readonly path: string
  readonly kind: 'file' | 'directory'
  readonly external?: true
  readonly browseOnly?: true
}

export type ListDraftFileCandidates = (request: DraftFileCandidatesRequest, signal: AbortSignal, device?: string) => Promise<readonly DraftFileCandidate[]>

export interface DraftSearchPolicyRequest {
  readonly kind: 'workspace' | 'directory' | 'external' | 'session' | 'draft-title'
  readonly query: string
  readonly owner: object
  readonly limit: number
}

export type ResolveDraftSearchPolicy = (request: DraftSearchPolicyRequest) => unknown

interface DraftExternalFileReferences {
  list(query: string, signal: AbortSignal, workspace?: { readonly root: string; readonly excludedDirectories: readonly string[] }): Promise<readonly DraftFileCandidate[] | undefined>
}

function isExternalQuery(query: string): boolean {
  return query === '~' || query.startsWith('~/') || query.startsWith('/')
}

interface WorkspaceRegistry {
  get(id: string): { readonly path: string } | undefined
}

interface SearchConfig {
  readonly maxResults: number
  readonly maxEntries: number
  readonly excludedDirectories: readonly string[]
}

interface FileSearch {
  list(query: string, signal: AbortSignal): Promise<readonly DraftFileCandidate[]>
  dispose(): void
}

export function draftFileCandidatesUnsupported(cause?: unknown): NewConversationError {
  return new NewConversationError(409, 'draft-file-candidates-unsupported', 'The selected Host does not support draft file candidates', { cause })
}

function isWorkspaceRelative(path: string): boolean {
  const normalized = path.replaceAll('\\', '/')
  return !normalized.startsWith('/') && !/^[a-z]:/iu.test(normalized) && !normalized.split('/').includes('..') && !path.includes('\0')
}

export function parseDraftFileCandidatesRequest(input: unknown): DraftFileCandidatesRequest {
  if (!isRecord(input) || Object.keys(input).some(key => key !== 'workspaceId' && key !== 'query' && key !== 'permissionPreset')
    || typeof input.workspaceId !== 'string' || input.workspaceId.trim() === '' || input.workspaceId.length > 256
    || (input.permissionPreset !== undefined && !isDraftPermissionName(input.permissionPreset))
    || typeof input.query !== 'string' || Buffer.byteLength(input.query, 'utf8') > 4096 || input.query.includes('\0')) {
    throw new NewConversationError(400, 'bad-request', 'Invalid draft file candidate request')
  }
  return { workspaceId: input.workspaceId, query: input.query, ...(input.permissionPreset === undefined ? {} : { permissionPreset: input.permissionPreset }) }
}

export function draftFileCandidateRows(input: unknown, query = ''): readonly DraftFileCandidate[] {
  if (!Array.isArray(input)) throw new NewConversationError(502, 'invalid-reply', 'The selected Host returned invalid draft file candidates')
  const rows: DraftFileCandidate[] = []
  for (const row of input as readonly unknown[]) {
    if (!isRecord(row) || typeof row.path !== 'string' || (row.kind !== 'file' && row.kind !== 'directory')) {
      throw new NewConversationError(502, 'invalid-reply', 'The selected Host returned an invalid draft file candidate')
    }
    if (row.path === '' || Buffer.byteLength(row.path, 'utf8') > MAX_PATH_BYTES
      || UNINSERTABLE_MENTION_CHARACTERS.test(row.path)) continue
    const absolute = row.path.startsWith('/') && !row.path.startsWith('//') && !row.path.endsWith('/') && !row.path.includes('\\')
      && !row.path.split('/').some(segment => segment === '.' || segment === '..')
    if (!isWorkspaceRelative(row.path) && !(absolute && row.external === true && isExternalQuery(query))) continue
    if (row.browseOnly === true && (!absolute || row.kind !== 'directory')) continue
    rows.push({ path: row.path, kind: row.kind, ...(absolute ? { external: true } : {}), ...(row.browseOnly === true ? { browseOnly: true } : {}) })
    if (rows.length === MAX_RESULTS) break
  }
  return rows
}

/** Resolve the public search exports from the launched DSH. */
async function loadWorkspaceFileSearch(entrypoint: string | undefined): Promise<{
  makeSearch(root: string, resolvePolicy?: ResolveDraftSearchPolicy): FileSearch
  excludedDirectories: readonly string[]
}> {
  try {
    if (!entrypoint) throw new Error('DSH entry point is unavailable')
    const anchor = createRequire(pathToFileURL(await realpath(entrypoint)))
    const specifier = '@deepseek-ai/dsh-file-reference-local'
    let entry: string
    try {
      entry = anchor.resolve(specifier)
    } catch {
      // Strict installs expose the file-reference dependency to the DSH Web bundle.
      const webApp = anchor.resolve('@deepseek-ai/dsh-web-app/package.json')
      entry = createRequire(webApp).resolve(specifier)
    }
    const api = await import(pathToFileURL(entry).href) as {
      default?: { createWorkspaceSearch?: (root: string, resolvePolicy?: ResolveDraftSearchPolicy) => FileSearch; defaultExcludedDirectories?: unknown }
      WorkspaceFileSearch?: new (root: string, config: SearchConfig) => FileSearch
      DEFAULT_FILE_SEARCH_MAX_RESULTS?: unknown
      DEFAULT_FILE_SEARCH_MAX_ENTRIES?: unknown
      DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES?: unknown
    }
    // rc.2 exposes draft search on the service class. Keep the same Host's
    // exclusions for external references even when no search index is needed.
    const service = api.default
    const createSearch = service?.createWorkspaceSearch
    const excludedDirectories = createSearch === undefined
      ? api.DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES : service?.defaultExcludedDirectories
    if (!Array.isArray(excludedDirectories) || excludedDirectories.some(name => typeof name !== 'string')) {
      throw new Error('The active DSH does not expose valid workspace search exclusions')
    }
    if (createSearch !== undefined) {
      if (typeof createSearch !== 'function') throw new Error('Invalid workspace search factory')
      return {
        makeSearch: (root, resolvePolicy) => resolvePolicy === undefined
          ? createSearch.call(service, root)
          : createSearch.call(service, root, resolvePolicy),
        excludedDirectories,
      }
    }
    // Older Hosts expose the constructor and its default limits separately.
    const { WorkspaceFileSearch, DEFAULT_FILE_SEARCH_MAX_RESULTS: maxResults, DEFAULT_FILE_SEARCH_MAX_ENTRIES: maxEntries } = api
    if (typeof WorkspaceFileSearch !== 'function' || typeof WorkspaceFileSearch.prototype.list !== 'function'
      || typeof WorkspaceFileSearch.prototype.dispose !== 'function'
      || typeof maxResults !== 'number' || !Number.isSafeInteger(maxResults) || maxResults <= 0
      || typeof maxEntries !== 'number' || !Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new Error('The active DSH does not expose the workspace file search API')
    }
    return { makeSearch: root => new WorkspaceFileSearch(root, { maxResults, maxEntries, excludedDirectories }), excludedDirectories }
  } catch (cause) {
    throw draftFileCandidatesUnsupported(cause)
  }
}

async function canonicalDirectory(path: string) {
  try {
    if (await realpath(path) !== path) return undefined
    const info = await lstat(path)
    return info.isDirectory() ? info : undefined
  } catch {
    return undefined
  }
}

export function createDraftFileCandidates(
  getRegistry: () => WorkspaceRegistry | undefined,
  entrypoint = process.argv[1],
  getExternal?: () => unknown,
  remote = false,
  getGrantedRoots?: (device: string, workspaceId: string) => Promise<readonly string[]>,
  resolvePermission?: DraftPermissionPolicy['resolve'],
  resolvePolicy?: ResolveDraftSearchPolicy,
): ListDraftFileCandidates {
  let implementation: ReturnType<typeof loadWorkspaceFileSearch> | undefined
  return async ({ workspaceId, query, permissionPreset }, signal, device) => {
    signal.throwIfAborted()
    const registry = getRegistry()
    if (typeof registry?.get !== 'function') throw draftFileCandidatesUnsupported()
    const root = registry.get(workspaceId)?.path
    const missing = () => new NewConversationError(404, 'workspace-not-found', 'The selected workspace does not exist')
    if (typeof root !== 'string' || !isAbsolute(root)) throw missing()
    const stillRegistered = async () => {
      // WorkspaceRegistry stores fs.realpath's canonical spelling, including on macOS.
      return await realpath(root).catch(() => undefined) === root && getRegistry()?.get(workspaceId)?.path === root
    }
    const resolveSelected = permissionPreset === undefined ? undefined : async () => {
      if (!device || resolvePermission === undefined) throw new NewConversationError(403, 'draft-permission-denied', 'Explicit draft permission is unavailable')
      return resolvePermission(device, workspaceId, permissionPreset)
    }
    const selected = await resolveSelected?.()
    const external = isExternalQuery(query) ? getExternal?.() as DraftExternalFileReferences | undefined : undefined
    if (typeof external?.list === 'function') {
      const workspace = remote && selected?.fullAccess !== true ? { root, excludedDirectories: (await (implementation ??= loadWorkspaceFileSearch(entrypoint))).excludedDirectories } : undefined
      if (!await stillRegistered()) throw missing()
      signal.throwIfAborted()
      const rows = await external.list(query, signal, workspace)
      signal.throwIfAborted()
      if (!await stillRegistered()) throw missing()
      const candidates = (found: NonNullable<typeof rows>) => draftFileCandidateRows(found.map(row => ({ ...row, external: true })), query)
      if (selected?.fullAccess === true && rows?.length) {
        if ((await resolveSelected?.())?.fullAccess !== true) throw new NewConversationError(403, 'draft-permission-denied', 'Full access is no longer available on the selected Host')
        signal.throwIfAborted()
        return candidates(rows)
      }
      if (workspace === undefined) {
        if (rows?.length) return candidates(rows)
      } else if (rows !== undefined) {
        const within = (row: DraftFileCandidate, scope: string) => row.browseOnly === true
          ? scope === row.path || scope.startsWith(`${row.path}/`)
          : isAbsolute(row.path) && isWorkspaceRelative(relative(scope, row.path))
        const base = candidates(rows).filter(row => within(row, root))
        const additional: DraftFileCandidate[] = []
        if (device && getGrantedRoots !== undefined) {
          const used = new Map<string, NonNullable<Awaited<ReturnType<typeof canonicalDirectory>>>>()
          for (const granted of await getGrantedRoots(device, workspaceId)) {
            signal.throwIfAborted()
            if (granted === root) continue
            const status = await canonicalDirectory(granted)
            if (status === undefined) continue
            const rows = await external.list(query, signal, { ...workspace, root: granted })
            if (!rows?.length) continue
            used.set(granted, status)
            for (const row of candidates(rows).filter(row => within(row, granted))) {
              // The granted directory itself can be cited. Its ancestors only open the next level.
              additional.push(row.browseOnly && row.path === granted
                ? { path: row.path, kind: row.kind, external: true }
                : row)
            }
          }
          if (additional.length > 0) {
            for (const [granted, before] of used) {
              const after = await canonicalDirectory(granted)
              if (after?.ino !== before.ino || after.dev !== before.dev) {
                additional.length = 0
                break
              }
            }
            if (!await stillRegistered()) throw missing()
            const current = await getGrantedRoots(device, workspaceId)
            if ([...used.keys()].some(granted => !current.includes(granted))) additional.length = 0
          } else if (!await stillRegistered()) throw missing()
        }
        signal.throwIfAborted()
        const byPath = new Map(base.map(row => [row.path, row]))
        for (const row of additional) {
          const prior = byPath.get(row.path)
          if (prior === undefined || (prior.browseOnly && !row.browseOnly)) byPath.set(row.path, row)
        }
        if (byPath.size > 0) return [...byPath.values()].slice(0, MAX_RESULTS)
      }
    }
    const normalized = query.replaceAll('\\', '/')
    const absolute = isAbsolute(normalized)
    let searchQuery = query
    if (absolute) {
      if (normalized.split('/').includes('..')) return []
      const within = relative(root, normalized).replaceAll('\\', '/')
      if (!isWorkspaceRelative(within)) return []
      // A fragment directly under the absolute root is a directory listing,
      // not a fuzzy search of the whole Workspace. Keep its relative wire rows.
      const prefix = within === '' ? './' : `./${within}/`
      searchQuery = normalized.endsWith('/.') ? `${prefix}.`
        : within === '' ? '' : normalized.endsWith('/') ? prefix : `./${within}`
    } else if (!isWorkspaceRelative(query)) return []

    const { makeSearch } = await (implementation ??= loadWorkspaceFileSearch(entrypoint))
    signal.throwIfAborted()
    if (!await stillRegistered()) throw missing()
    signal.throwIfAborted()
    let search: FileSearch | undefined
    try {
      search = makeSearch(root, resolvePolicy)
      if (typeof search?.list !== 'function' || typeof search.dispose !== 'function') throw draftFileCandidatesUnsupported()
      const rows = await search.list(searchQuery, signal)
      signal.throwIfAborted()
      if (!await stillRegistered()) throw missing()
      signal.throwIfAborted()
      return draftFileCandidateRows(absolute ? rows.map(row => ({ ...row, path: row.path.replace(/^\.\//u, '') })) : rows)
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof NewConversationError) throw cause
      throw new NewConversationError(503, 'draft-file-candidates-failed', 'The selected workspace could not be searched', { cause })
    } finally {
      // A bare fuzzy query owns this index. Disposing also cancels its scan
      // when the call stops waiting because the browser disconnected.
      if (typeof search?.dispose === 'function') search.dispose()
    }
  }
}
