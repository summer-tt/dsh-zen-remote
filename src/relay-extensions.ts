import { randomUUID } from 'node:crypto'

// Each operation inherits both the client field map and the server ACL of its native route.
const operations = ['allocateBlank', 'readDraft', 'writeDraft', 'listDrafts', 'draftBlob', 'draftStash', 'followDraft'] as const
export type RelayOperation = typeof operations[number]
export interface RelayExtension {
  readonly plugin: string
  readonly version: number
  readonly operations: readonly RelayOperation[]
  /** Additional admission rule. Receives a detached copy with native IDs, never credentials. */
  accept(operation: RelayOperation, args: unknown, side: 'source' | 'target'): boolean
  /** Optional versioned wire representation. Both ends must use the same version.
   * Decoding runs before Zen checks the native request. This cannot select the Core method. */
  readonly codec?: {
    encode(operation: RelayOperation, nativeArgs: unknown): unknown
    decode(operation: RelayOperation, wireArgs: unknown): unknown
  }
}

interface Offer {
  readonly plugin: string
  readonly version: number
  readonly operation: RelayOperation
  readonly generation: string
}
export type RelayOffers = readonly Offer[]
const validName = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9@][a-z0-9@._/-]{0,127}$/.test(s)
const validVersion = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0
function isOperation(value: unknown): value is RelayOperation {
  return operations.some(op => op === value)
}

export function parseRelayOffers(value: unknown): RelayOffers | undefined {
  if (!Array.isArray(value) || !value.length || value.length > operations.length) return undefined
  const offers: Offer[] = []
  for (const item of value) {
    if (!item || !validName(item.plugin) || !validVersion(item.version) || !isOperation(item.operation) ||
        typeof item.generation !== 'string' || !/^[a-f0-9]{32}$/.test(item.generation) ||
        offers.some(o => o.operation === item.operation)) return undefined
    offers.push({ plugin: item.plugin, version: item.version, operation: item.operation, generation: item.generation })
  }
  return offers
}

interface Entry {
  offer: Offer
  signal: AbortSignal
  accept: RelayExtension['accept']
  codec?: RelayExtension['codec']
}

/** A negotiated method must resolve to its exact live registration, even after a reload. */
export class RelayExtensions {
  private readonly entries = new Map<RelayOperation, Entry>()
  private readonly disposers = new Set<() => void>()
  private closed = false

  register(extension: RelayExtension): () => void {
    const { plugin, version, operations: requested, accept, codec } = extension
    if (this.closed || !validName(plugin) || !validVersion(version) || typeof accept !== 'function' ||
        (codec !== undefined && (typeof codec?.encode !== 'function' || typeof codec?.decode !== 'function')) ||
        !Array.isArray(requested) || !requested.length || requested.length > operations.length) {
      throw new Error('Invalid or unavailable relay extension')
    }
    const keys = [...requested]
    if (new Set(keys).size !== keys.length || keys.some(key => !isOperation(key) || this.entries.has(key))) {
      throw new Error('Unknown or duplicate relay operation')
    }
    const lifetime = new AbortController()
    const validate = accept.bind(extension)
    const adapter = codec && { encode: codec.encode.bind(codec), decode: codec.decode.bind(codec) }
    for (const operation of keys) {
      const offer = Object.freeze({ plugin, version, operation, generation: randomUUID().replaceAll('-', '') })
      this.entries.set(operation, { offer, signal: lifetime.signal, accept: validate, codec: adapter })
    }
    const dispose = () => {
      if (!this.disposers.delete(dispose)) return
      for (const key of keys) this.entries.delete(key)
      lifetime.abort()
    }
    this.disposers.add(dispose)
    return dispose
  }

  dispose(): void {
    this.closed = true
    for (const dispose of this.disposers) dispose()
  }

  offers(): RelayOffers | undefined {
    return this.entries.size ? Array.from(this.entries.values(), entry => entry.offer) : undefined
  }

  source(namespace: string, method: string, args: unknown, offers?: RelayOffers) {
    if (namespace !== 'session' || !isOperation(method)) return undefined
    const entry = this.entries.get(method)
    const remote = offers?.find(o => o.operation === method)
    // One-sided installation keeps the existing, independently authorized native route.
    if (!entry || !remote) return undefined
    if (entry.offer.plugin !== remote.plugin || entry.offer.version !== remote.version ||
        !this.allowed(entry, args, 'source')) return false
    try {
      const wire = entry.codec ? entry.codec.encode(method, structuredClone(args)) : args
      if (!isArgs(wire) || entry.signal.aborted) return false
      return { method: `ext.${remote.generation}.${method}`, signal: entry.signal, args: wire }
    } catch {
      return false
    }
  }

  target(namespace: string, method: string, args: unknown, stream: boolean) {
    if (method.length > 64 || !isArgs(args)) return undefined
    const [, generation, operation, ...extra] = method.split('.')
    if (namespace !== 'session' || !method.startsWith('ext.') || extra.length || !isOperation(operation) ||
        stream !== (operation === 'followDraft')) return undefined
    const entry = this.entries.get(operation)
    if (!entry || entry.offer.generation !== generation) return undefined
    try {
      const native = entry.codec ? structuredClone(entry.codec.decode(operation, args)) : args
      if (!isArgs(native) || !this.allowed(entry, native, 'target')) return undefined
      return { method: operation, signal: entry.signal, args: native }
    } catch {
      return undefined
    }
  }

  private allowed(entry: Entry, args: unknown, side: 'source' | 'target'): boolean {
    try {
      return entry.accept(entry.offer.operation, structuredClone(args), side) === true && !entry.signal.aborted
    } catch {
      return false
    }
  }
}

function isArgs(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
