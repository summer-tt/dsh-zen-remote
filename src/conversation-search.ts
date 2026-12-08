import { fromVirtual, toVirtual } from './virtual-id.js'

export const CONVERSATION_SEARCH_NAMESPACE = 'zenConversationSearch'

interface SearchOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  kinds?: string[]
  includeSubagents?: boolean
  limit?: number
}

export type ConversationSearchRequest =
  | { operation: 'search'; query: string; options?: SearchOptions }
  | { operation: 'sessionHits'; sessionId: string; query: string; options?: SearchOptions }
  | { operation: 'message'; sessionId: string; seq: number }

interface ConversationSearchService {
  search(query: string, options: SearchOptions | undefined, isAccessible: (id: string) => boolean): Promise<unknown>
  sessionHits(id: string, query: string, options: SearchOptions | undefined): Promise<unknown>
  message(id: string, seq: number): Promise<unknown>
}

export function isConversationSearchService(value: unknown): value is ConversationSearchService {
  return isRecord(value) && typeof value.search === 'function' &&
    typeof value.sessionHits === 'function' && typeof value.message === 'function'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).every(key => fields.includes(key))
}

const SEARCH_KINDS = ['user', 'assistant', 'tool', 'thinking']

function isSearchOptions(value: unknown, allowLimit: boolean): value is SearchOptions {
  if (!isRecord(value) || !hasOnlyFields(value, ['caseSensitive', 'wholeWord', 'includeSubagents', 'kinds', ...(allowLimit ? ['limit'] : [])])) return false
  const { caseSensitive, wholeWord, includeSubagents, kinds, limit } = value
  return [caseSensitive, wholeWord, includeSubagents].every(flag => flag === undefined || typeof flag === 'boolean') &&
    (kinds === undefined || (Array.isArray(kinds) && kinds.length > 0 && kinds.every(kind => SEARCH_KINDS.includes(kind)))) &&
    (limit === undefined || (typeof limit === 'number' && Number.isFinite(limit) && limit >= 1))
}

/** The operation is a separate field in the browser request and the method on the relay wire. */
export function parseConversationSearchRequest(operation: unknown, args: unknown): ConversationSearchRequest | undefined {
  if (!isRecord(args)) return undefined
  const { sessionId, query, options, seq } = args
  if (operation === 'message') {
    if (hasOnlyFields(args, ['sessionId', 'seq']) && typeof sessionId === 'string' && sessionId !== '' &&
        typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) return { operation, sessionId, seq }
    return undefined
  }
  if ((operation !== 'search' && operation !== 'sessionHits') || typeof query !== 'string' ||
      (options !== undefined && !isSearchOptions(options, operation === 'search'))) return undefined
  const queryArgs = { query, ...(options === undefined ? {} : { options }) }
  if (operation === 'search' && hasOnlyFields(args, ['query', 'options'])) return { operation, ...queryArgs }
  if (operation === 'sessionHits' && hasOnlyFields(args, ['sessionId', 'query', 'options']) &&
      typeof sessionId === 'string' && sessionId !== '') return { operation, sessionId, ...queryArgs }
  return undefined
}

export function resolveSearchSession(request: ConversationSearchRequest, hostId: string): ConversationSearchRequest | undefined {
  if (request.operation === 'search') return request
  const original = fromVirtual(request.sessionId)
  return original?.serverId === hostId && original.id !== '' ? { ...request, sessionId: original.id } : undefined
}

export function callConversationSearch(
  service: ConversationSearchService,
  request: ConversationSearchRequest,
  isAccessible: (id: string) => boolean,
): Promise<unknown> {
  switch (request.operation) {
    case 'search': return service.search(request.query, request.options, isAccessible)
    case 'sessionHits': return service.sessionHits(request.sessionId, request.query, request.options)
    case 'message': return service.message(request.sessionId, request.seq)
  }
}

function searchResults(value: unknown): (Record<string, unknown> & { sessionId: string })[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.results)) return undefined
  return value.results.every(row => isRecord(row) && typeof row.sessionId === 'string' && row.sessionId !== '')
    ? value.results : undefined
}

/** Reject the whole DTO whenever its ids cannot be attested. Totals and truncation describe rows outside the returned page. */
export function checkConversationSearchResult(
  request: ConversationSearchRequest,
  value: unknown,
  wasAllowed: (id: string) => boolean,
): 'not-shared' | 'bad-response' | undefined {
  if (request.operation === 'search') {
    const results = searchResults(value)
    if (results === undefined) return 'bad-response'
    return results.every(row => wasAllowed(row.sessionId)) ? undefined : 'not-shared'
  }
  if (!isRecord(value) || value.sessionId !== request.sessionId) return 'bad-response'
  if (request.operation === 'message' && (typeof value.found !== 'boolean' || value.seq !== request.seq)) return 'bad-response'
  return undefined
}

/** Rewrite the DTO's structured ids, leaving snippets and literal text untouched. */
export function virtualizeConversationSearchResult(request: ConversationSearchRequest, value: unknown, hostId: string): unknown {
  if (!isRecord(value)) return undefined
  if (request.operation === 'search') {
    const results = searchResults(value)
    if (results === undefined) return undefined
    return { ...value, results: results.map(row => ({ ...row, sessionId: toVirtual(hostId, row.sessionId) })) }
  }
  if (checkConversationSearchResult(request, value, () => true) !== undefined) return undefined
  return { ...value, sessionId: toVirtual(hostId, request.sessionId) }
}
