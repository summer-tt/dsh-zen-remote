/**
 * Zen 的会话 RPC 声明注册表（Z1）。
 *
 * 独立插件把自己的 Typert Remote 服务声明给 Zen，Zen 才知道哪些端点可以转发、
 * 哪些按会话授权。这里是唯一的登记入口：`createSessionRpcRegistry(ctx, isReserved)`
 * 返回 `{ service, lookup }`，由 index.ts 在 apply() 内调用并
 * `ctx.provide('zenSessionRpc', registry.service)`。
 *
 * 归属不靠自报：注册时的调用方必须由 Cordis 追踪得到（`Symbol.for('cordis.caller')`），
 * 且其 fiber 必须是绑定该 wire namespace 的真实 provider 的 fiber 或其注入后代；
 * provider 必须自带冻结的 `typertRemote` binding，声明清单必须与 provider 实例自有
 * 只读数据属性 `zenSessionRpcMethods` 逐项一致；清单可以是 provider 原型上 Typert
 * Remote 方法的子集，但每个声明方法都必须有对应的 Remote 元数据。任一条不满足即抛出
 * {@link SessionRpcRegistrationError}，不产生任何登记。
 *
 * 每个注册表实例独立持有自己的登记，不与任何其他实例或 root context 共享状态。
 * 实例的 service 一旦不再被提供即永久退役：登记全部丢弃，`lookup` 此后一律返回
 * `undefined`，`register` 一律拒绝，因此旧 `lookup` 永远看不到替换者登记的规则。
 * 替换者由 Cordis 重新注入 provider 后自行登记，返回新的规则对象。
 *
 * 本模块不导入 Cordis 运行值：只用 `import type` 取类型，符号按 `Symbol.for` 绑定，
 * 避免构建产物在运行期依赖本包 dev 副本里的 Cordis。
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { isPlainObject } from './plain-object.js'

/** One declared endpoint rule: served locally, or forwarded for one authorized session. */
export type SessionRpcRule =
  | { readonly kind: 'local' }
  | { readonly kind: 'session'; readonly field: 'request.sessionId' }

/** Endpoint (`namespace/method`) → rule, or `undefined` when nothing valid is registered. */
export type SessionRpcLookup = (endpoint: string) => SessionRpcRule | undefined

/** What a provider passes to {@link SessionRpcService.register}. */
export interface SessionRpcDeclaration {
  /** Wire namespace the provider itself binds through Typert. */
  readonly namespace: string
  /** Endpoint methods keyed by method name; must equal the provider's own manifest. */
  readonly methods: Readonly<Record<string, SessionRpcRule>>
}

/** The `zenSessionRpc` service face. Cordis traces its callers through `this`. */
export interface SessionRpcService {
  /**
   * Register one provider's own RPC declarations.
   * @param declaration - namespace and the complete method manifest of that provider.
   * @returns an idempotent disposer that drops this registration.
   * @throws {SessionRpcRegistrationError} when the declaration is malformed, reserved,
   * undeclared by the real provider, registered by an outside caller, or duplicated.
   */
  register(declaration: SessionRpcDeclaration): () => void
}

/** The registry handed to index.ts: the providable service plus a `this`-free lookup. */
export interface SessionRpcRegistry {
  readonly service: SessionRpcService
  readonly lookup: SessionRpcLookup
}

/** Every refusal of {@link SessionRpcService.register}; `reason` is machine-readable. */
export class SessionRpcRegistrationError extends TypeError {
  /** Stable refusal reason, e.g. `'reserved-endpoint'`. */
  readonly reason: string

  /**
   * @param reason - stable machine-readable refusal reason.
   * @param detail - what was refused, with the endpoint or namespace named.
   */
  constructor(reason: string, detail: string) {
    super(`zen session RPC registration refused (${reason}): ${detail}`)
    this.name = 'SessionRpcRegistrationError'
    this.reason = reason
  }
}

/** Registered symbol under which a Cordis proxy answers with its caller's context. */
const CALLER = Symbol.for('cordis.caller')
/** Registered symbol under which a Cordis proxy answers with its raw instance. */
const ORIGINAL = Symbol.for('cordis.original')
/** Registered symbol of a context's service isolation map. */
const ISOLATE = Symbol.for('cordis.isolate')
/** Registered symbol of the tracker metadata that makes a value traceable. */
const TRACKER = Symbol.for('cordis.tracker')
/** Registered symbol branding a Cordis context across module copies. */
const CONTEXT_BRAND = Symbol.for('cordis.is')

/** Own prototype property Typert stores a service's Remote method descriptor under. */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
/** Own read-only data property a Typert service exposes its Gateway binding through. */
const BINDING_PROPERTY = 'typertRemote'
/** Own read-only data property through which a provider publishes its own manifest. */
const MANIFEST_PROPERTY = 'zenSessionRpcMethods'
/** Endpoint segment grammar of the shared RPC carrier. */
const SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/
/** Cordis service key index.ts provides this registry's service under. */
const SERVICE_NAME = 'zenSessionRpc'

/** One stored Remote marker as read off a provider prototype. */
interface RemoteMarker {
  readonly method?: unknown
  readonly exportName?: unknown
  readonly mode?: unknown
  readonly invocation?: unknown
  readonly resources?: unknown
}

/** The parts of a Cordis service implementation record this registry reads. */
interface ProviderImpl {
  readonly name: string
  readonly value?: unknown
  readonly ctx: Context
  readonly isolate: symbol
}

/** A provider's own frozen Typert Gateway binding. */
interface ProviderBinding {
  readonly service: object
  readonly serviceKey: string
  readonly namespace: string
}

/** One provider that binds the requested wire namespace in the caller's scope. */
interface Candidate {
  readonly impl: ProviderImpl
  readonly value: object
  readonly binding: ProviderBinding
}

/** One accepted registration, revalidated on every lookup. */
interface Registration {
  readonly namespace: string
  readonly impl: ProviderImpl
  readonly isolate: symbol
  readonly value: object
  readonly binding: ProviderBinding
  /** The context that called `register`; a disposed caller fiber invalidates the registration. */
  readonly caller: Context
  /** This context reading the provider's service key in the registration's own isolation scope. */
  readonly scoped: Context
  /** Endpoint methods this registration published, with the rules it published. */
  readonly manifest: ReadonlyMap<string, SessionRpcRule>
  /** Frozen rules handed out by `lookup`; one object per registration and endpoint. */
  readonly rules: ReadonlyMap<string, SessionRpcRule>
  disposed: boolean
}

/** Read one registered symbol off any object without assuming its type. */
function readSymbol(target: object, key: symbol): unknown {
  return (target as { [key: symbol]: unknown })[key]
}

/** Whether a value can carry properties and a prototype, i.e. an object or a function. */
function isObjectLike(value: unknown): value is object {
  return typeof value === 'function' || (typeof value === 'object' && value !== null)
}

/** Whether a value can name one endpoint segment on the shared RPC carrier. */
function isSegment(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && SEGMENT_PATTERN.test(value)
}

/** Own string keys of a record, or `undefined` when it carries a symbol or accessor member. */
function ownStringKeys(value: object): string[] | undefined {
  const keys: string[] = []
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) return undefined
    keys.push(key)
  }
  return keys
}

/** A fresh rule copy, or `undefined` when the value is not one supported rule. */
function readRule(value: unknown): SessionRpcRule | undefined {
  if (!isPlainObject(value)) return undefined
  const keys = ownStringKeys(value)
  if (!keys) return undefined
  const shape = [...keys].sort().join(',')
  if (shape === 'kind') return value.kind === 'local' ? { kind: 'local' } : undefined
  if (shape === 'field,kind' && value.kind === 'session' && value.field === 'request.sessionId') {
    return { kind: 'session', field: 'request.sessionId' }
  }
  return undefined
}

/** Whether two rules declare the same authorization. */
function sameRule(left: SessionRpcRule, right: SessionRpcRule): boolean {
  if (left.kind === 'local') return right.kind === 'local'
  return right.kind === 'session' && left.field === right.field
}

/** A provider's own frozen Gateway binding, or `undefined` when it exposes none in that form. */
function readBinding(value: object): ProviderBinding | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, BINDING_PROPERTY)
  if (!descriptor || !('value' in descriptor)) return undefined
  const binding: unknown = descriptor.value
  if (!isPlainObject(binding) || !Object.isFrozen(binding)) return undefined
  const keys = ownStringKeys(binding)
  if (!keys || [...keys].sort().join(',') !== 'namespace,service,serviceKey') return undefined
  const { service, serviceKey, namespace } = binding
  if (!isObjectLike(service) || typeof serviceKey !== 'string' || !isSegment(namespace)) return undefined
  return { service, serviceKey, namespace }
}

/**
 * The provider's own manifest, or `undefined` when it declares none in the required form:
 * an own, non-writable data property holding a frozen dictionary of frozen rules.
 */
function readManifest(value: object): Map<string, SessionRpcRule> | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, MANIFEST_PROPERTY)
  if (!descriptor || !('value' in descriptor) || descriptor.writable !== false) return undefined
  const manifest: unknown = descriptor.value
  if (!isPlainObject(manifest) || !Object.isFrozen(manifest)) return undefined
  const keys = ownStringKeys(manifest)
  if (!keys || keys.length === 0) return undefined
  const entries = new Map<string, SessionRpcRule>()
  for (const key of keys) {
    const stored: unknown = manifest[key]
    const rule = readRule(stored)
    if (!isSegment(key) || !rule || !Object.isFrozen(stored)) return undefined
    entries.set(key, rule)
  }
  return entries
}

/** The Remote markers stored on the provider's own prototype, or `undefined` when absent. */
function readMarkers(value: object): readonly RemoteMarker[] | undefined {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (!isObjectLike(prototype)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHOD_DESCRIPTOR)
  if (!descriptor || !('value' in descriptor)) return undefined
  const stored: unknown = descriptor.value
  if (!isPlainObject(stored) || stored.version !== 1 || !Array.isArray(stored.methods)) return undefined
  for (const marker of stored.methods) {
    if (!isPlainObject(marker)) return undefined
  }
  return stored.methods as readonly RemoteMarker[]
}

/** The endpoint method one marker exports, or `undefined` when the marker is malformed. */
function markerEndpoint(marker: RemoteMarker): string | undefined {
  if (typeof marker.method !== 'string') return undefined
  if (marker.exportName === undefined) return marker.method
  return typeof marker.exportName === 'string' ? marker.exportName : undefined
}

/**
 * Every endpoint the provider's markers export, or `undefined` when one marker is
 * malformed or two markers export the same endpoint.
 */
function markerEndpoints(markers: readonly RemoteMarker[]): Set<string> | undefined {
  const endpoints = new Set<string>()
  for (const marker of markers) {
    const endpoint = markerEndpoint(marker)
    if (endpoint === undefined || endpoints.has(endpoint)) return undefined
    endpoints.add(endpoint)
  }
  return endpoints
}

/** The single marker exporting `method`; `undefined` when none or more than one does. */
function findMarker(markers: readonly RemoteMarker[], method: string): RemoteMarker | undefined {
  let found: RemoteMarker | undefined
  for (const marker of markers) {
    if (markerEndpoint(marker) !== method) continue
    if (found !== undefined) return undefined
    found = marker
  }
  return found
}

/**
 * Whether one marker really declares `rule` for the provider's implementation member.
 * A `session` rule additionally requires a plain direct call: no stream mode and no
 * declared resource readers, which would leave the touched session ambiguous — this
 * registry authorizes `request.sessionId` alone and cannot verify a reader's identity.
 */
function markerAccepts(marker: RemoteMarker, rule: SessionRpcRule, value: object): boolean {
  if (typeof marker.method !== 'string') return false
  if (!isPlainObject(marker.invocation) || marker.invocation.kind !== 'direct') return false
  if (marker.mode !== undefined && marker.mode !== 'stream') return false
  if (rule.kind === 'session' && (marker.mode !== undefined || marker.resources !== undefined)) return false
  return typeof (value as Record<string, unknown>)[marker.method] === 'function'
}

/** Whether exactly one marker exports `method` and still declares `rule` for it. */
function markersAccept(markers: readonly RemoteMarker[], method: string, rule: SessionRpcRule, value: object): boolean {
  const marker = findMarker(markers, method)
  return marker !== undefined && markerAccepts(marker, rule, value)
}

/** Whether every endpoint a manifest lists is one the provider's markers export. */
function manifestWithinMarkers(manifest: ReadonlyMap<string, SessionRpcRule>, endpoints: Set<string>): boolean {
  for (const method of manifest.keys()) {
    if (!endpoints.has(method)) return false
  }
  return true
}

/** Narrow an untrusted value to a Cordis context through the cross-copy brand. */
function asContext(value: unknown): Context | undefined {
  if (value === null || typeof value !== 'object') return undefined
  if (readSymbol(value, CONTEXT_BRAND) !== true) return undefined
  return value as Context
}

/** The isolation label a context resolves `name` under, or `undefined` when it resolves none. */
function isolateLabel(ctx: Context, name: string): symbol | undefined {
  const table: unknown = readSymbol(ctx, ISOLATE)
  if (table === null || typeof table !== 'object') return undefined
  const label: unknown = (table as Record<string, unknown>)[name]
  return typeof label === 'symbol' ? label : undefined
}

/** Whether `fiber` is `ancestor` itself or a fiber started below it. */
function fiberChainHas(fiber: Fiber | undefined, ancestor: Fiber): boolean {
  const seen = new Set<Fiber>()
  let current = fiber
  while (current && !seen.has(current)) {
    if (current === ancestor) return true
    seen.add(current)
    current = current.parent?.fiber
  }
  return false
}

/** Unwrap a traceable proxy to the instance it forwards to. */
function unwrapOriginal(value: unknown): unknown {
  if (!isObjectLike(value)) return value
  const original = readSymbol(value, ORIGINAL)
  return original === undefined ? value : original
}

/** The implementation record providing `name` in `ctx`'s scope, or `undefined`. */
function providedImpl(ctx: Context, name: string): ProviderImpl | undefined {
  const label = isolateLabel(ctx, name)
  if (label === undefined) return undefined
  const impl: ProviderImpl | undefined = ctx.reflect.store[label]
  if (!impl || impl.isolate !== label || impl.ctx.fiber.uid === null) return undefined
  return impl
}

/**
 * Create the session RPC declaration registry for one Zen plugin context.
 * @param ctx - the context index.ts provides `zenSessionRpc` from; its reflect store
 * decides which provider currently owns each service key.
 * @param isReserved - reports whether an endpoint is one of Zen's own built-in methods;
 * a declared endpoint that collides with one is refused.
 * @returns the providable {@link SessionRpcService} and the `this`-free {@link SessionRpcLookup}.
 * @throws {TypeError} when `isReserved` is not a function.
 */
export function createSessionRpcRegistry(
  ctx: Context,
  isReserved: (endpoint: string) => boolean,
): SessionRpcRegistry {
  if (typeof isReserved !== 'function') throw new TypeError('zen session RPC registry requires an isReserved function')

  // This instance's own registrations. Nothing outside this closure can add to them,
  // so a replacement registry's rules are never reachable through this `lookup`.
  const registrations = new Map<string, Registration>()
  // The provision record this instance's service was first observed under. Cordis mints
  // a fresh record for every provide, so a removed-and-re-provided service object shows
  // up as a different record even though its value is identical.
  let provision: ProviderImpl | undefined
  let retired = false

  /** Retire for good: drop every registration and refuse all later calls. */
  function retire(): void {
    retired = true
    registrations.clear()
  }

  /**
   * Whether this instance's service is still provided under the record it was first seen
   * with. Once a record has been seen, a missing record, a different record, or a changed
   * value retires the instance permanently — re-providing the very same service object
   * must not revive it, and no call between the removal and the re-provision is needed to
   * notice.
   */
  function stillProvided(): boolean {
    if (retired) return false
    const current = providedImpl(ctx, SERVICE_NAME)
    if (current === undefined || current.value !== service) {
      if (provision !== undefined) retire()
      return false
    }
    if (provision === undefined) {
      provision = current
      return true
    }
    if (current !== provision) {
      retire()
      return false
    }
    return true
  }

  /**
   * Every provider that binds `namespace` in the caller's isolation scope. The wire
   * namespace is not a Cordis service key, so the store is scanned for a provider
   * whose own frozen binding names it.
   */
  function candidates(namespace: string, caller: Context): Candidate[] {
    const found: Candidate[] = []
    for (const label of Reflect.ownKeys(ctx.reflect.store)) {
      if (typeof label !== 'symbol') continue
      const impl: ProviderImpl | undefined = ctx.reflect.store[label]
      if (!impl || impl.isolate !== label || impl.ctx.fiber.uid === null) continue
      const value: unknown = impl.value
      if (!isObjectLike(value)) continue
      const binding = readBinding(value)
      if (!binding || binding.namespace !== namespace) continue
      if (binding.service !== value || binding.serviceKey !== impl.name) continue
      if (isolateLabel(caller, impl.name) !== label) continue
      found.push({ impl, value, binding })
    }
    return found
  }

  /** Whether a registration still describes the live provider and its unchanged declaration. */
  function isLive(registration: Registration): boolean {
    if (registration.disposed) return false
    if (!stillProvided()) return false
    if (registration.caller.fiber.uid === null) return false
    if (ctx.reflect.store[registration.isolate] !== registration.impl) return false
    if (registration.impl.ctx.fiber.uid === null) return false
    // Strict read in the registration's own scope: an inactive provider yields nothing.
    const live: unknown = registration.scoped.reflect.get(registration.impl.name, true)
    if (live === undefined || live === null) return false
    if (unwrapOriginal(live) !== registration.value) return false
    const binding = readBinding(registration.value)
    if (!binding || binding.service !== registration.binding.service
      || binding.serviceKey !== registration.binding.serviceKey
      || binding.namespace !== registration.binding.namespace) return false
    const manifest = readManifest(registration.value)
    if (!manifest || manifest.size !== registration.manifest.size) return false
    const markers = readMarkers(registration.value)
    if (!markers) return false
    const endpoints = markerEndpoints(markers)
    if (!endpoints || !manifestWithinMarkers(manifest, endpoints)) return false
    for (const [method, rule] of registration.manifest) {
      const current = manifest.get(method)
      if (!current || !sameRule(current, rule)) return false
      if (!markersAccept(markers, method, rule, registration.value)) return false
    }
    return true
  }

  const lookup: SessionRpcLookup = (endpoint) => {
    if (typeof endpoint !== 'string') return undefined
    const separator = endpoint.indexOf('/')
    if (separator <= 0) return undefined
    const registration = registrations.get(endpoint.slice(0, separator))
    if (!registration || !isLive(registration)) return undefined
    return registration.rules.get(endpoint.slice(separator + 1))
  }

  function register(this: unknown, declaration: SessionRpcDeclaration): () => void {
    if (!stillProvided()) {
      throw new SessionRpcRegistrationError('expired-service', `this ${SERVICE_NAME} instance is no longer provided`)
    }
    if (!isObjectLike(this)) {
      throw new SessionRpcRegistrationError('external-caller', 'register must be called through a Cordis context')
    }
    const caller = asContext(readSymbol(this, CALLER))
    if (!caller) {
      throw new SessionRpcRegistrationError('external-caller', 'register has no traceable Cordis caller')
    }
    if (caller.fiber.uid === null) {
      throw new SessionRpcRegistrationError('external-caller', 'caller fiber is already disposed')
    }

    if (!isPlainObject(declaration)) {
      throw new SessionRpcRegistrationError('malformed-declaration', 'declaration must be an object')
    }
    const declarationKeys = ownStringKeys(declaration)
    if (!declarationKeys || [...declarationKeys].sort().join(',') !== 'methods,namespace') {
      throw new SessionRpcRegistrationError('malformed-declaration', 'declaration carries exactly namespace and methods')
    }
    const { namespace, methods } = declaration
    if (!isSegment(namespace)) {
      throw new SessionRpcRegistrationError('malformed-declaration', 'namespace must be one endpoint segment')
    }
    if (!isPlainObject(methods)) {
      throw new SessionRpcRegistrationError('malformed-declaration', `${namespace} declares no methods object`)
    }
    const declaredKeys = ownStringKeys(methods)
    if (!declaredKeys || declaredKeys.length === 0) {
      throw new SessionRpcRegistrationError('malformed-declaration', `${namespace} declares no endpoint methods`)
    }

    const visible = candidates(namespace, caller)
    if (visible.length === 0) {
      throw new SessionRpcRegistrationError('unknown-provider', `no provider binds ${namespace} in the caller's scope`)
    }
    const owned = visible.filter(candidate => fiberChainHas(caller.fiber, candidate.impl.ctx.fiber))
    if (owned.length === 0) {
      throw new SessionRpcRegistrationError('external-caller', `caller is not ${namespace}'s provider or its injected descendant`)
    }
    if (owned.length > 1) {
      throw new SessionRpcRegistrationError('duplicate', `more than one provider of ${namespace} owns this caller`)
    }
    const { impl, value, binding } = owned[0]
    if (impl.ctx.fiber.runtime === null) {
      // Every context descends from the root fiber, so a root-provided service
      // cannot prove that this caller is its own provider.
      throw new SessionRpcRegistrationError('unprovable-provider', `${namespace} is provided by the root fiber, which proves no owner`)
    }
    // A provider registers from its own constructor, while its fiber is still
    // loading, so identity is confirmed through the non-strict read; `isLive`
    // requires an active provider before any rule is served.
    const scoped = ctx.isolate(impl.name, impl.isolate)
    const active: unknown = scoped.reflect.get(impl.name, false)
    if (active === undefined || active === null || unwrapOriginal(active) !== value) {
      throw new SessionRpcRegistrationError('unknown-provider', `${namespace} is not provided in the caller's scope`)
    }

    const manifest = readManifest(value)
    if (!manifest) {
      throw new SessionRpcRegistrationError('undeclared', `${namespace}'s provider exposes no own read-only ${MANIFEST_PROPERTY} of frozen rules`)
    }
    const markers = readMarkers(value)
    if (!markers) {
      throw new SessionRpcRegistrationError('unknown-method', `${namespace}'s provider carries no Typert Remote metadata`)
    }
    const endpoints = markerEndpoints(markers)
    if (!endpoints || !manifestWithinMarkers(manifest, endpoints)) {
      throw new SessionRpcRegistrationError('undeclared', `${namespace}'s manifest lists a method its Remote metadata does not export`)
    }
    if (declaredKeys.length !== manifest.size) {
      throw new SessionRpcRegistrationError('undeclared', `${namespace}'s declared methods differ from its own manifest`)
    }

    const rules = new Map<string, SessionRpcRule>()
    for (const method of declaredKeys) {
      const declared = readRule(methods[method])
      const own = manifest.get(method)
      if (!isSegment(method) || !declared || !own) {
        throw new SessionRpcRegistrationError('unknown-method', `${namespace} declares an unsupported method`)
      }
      if (!sameRule(declared, own)) {
        throw new SessionRpcRegistrationError('undeclared', `${namespace}/${method} differs from the provider's own rule`)
      }
      if (isReserved(`${namespace}/${method}`)) {
        throw new SessionRpcRegistrationError('reserved-endpoint', `${namespace}/${method} is a built-in Zen endpoint`)
      }
      if (!markersAccept(markers, method, own, value)) {
        throw new SessionRpcRegistrationError('unknown-method', `${namespace}/${method} has no matching Typert Remote method`)
      }
      rules.set(method, Object.freeze({ ...own }))
    }

    const existing = registrations.get(namespace)
    if (existing && isLive(existing)) {
      throw new SessionRpcRegistrationError('duplicate', `${namespace} is already registered`)
    }

    const registration: Registration = {
      namespace,
      impl,
      isolate: impl.isolate,
      value,
      binding,
      caller,
      scoped,
      manifest,
      rules,
      disposed: false,
    }
    registrations.set(namespace, registration)
    return () => {
      if (registration.disposed) return
      registration.disposed = true
      if (registrations.get(namespace) === registration) registrations.delete(namespace)
    }
  }

  const service: SessionRpcService = { register }
  // The tracker is what makes Cordis wrap this value so `register` sees its caller.
  Object.defineProperty(service, TRACKER, {
    value: Object.freeze({ property: 'ctx', noShadow: true }),
    writable: false,
    enumerable: false,
    configurable: false,
  })

  return { service: Object.freeze(service), lookup }
}
