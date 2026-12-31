'use strict'
// Z1 registration contract, exercised against a real Cordis 4.2.0 context tree and
// real Typert Remote prototype metadata. Every provider below is a live
// TypertRemoteService: its Remote markers come from the shipped decorator, its
// declaration is an own data property on the instance, and every register call
// travels through a traced zenSessionRpc proxy so Cordis supplies the caller
// context. The registry under test is the built artifact, so this file only
// passes after `pnpm build` emits lib/session-rpc.js.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')

// This file reads no host state; point DSH_HOME at a directory it never creates
// so no ambient user home can be observed while modules load.
if (!process.env.DSH_HOME) process.env.DSH_HOME = path.join(os.tmpdir(), 'zr-session-rpc-isolated-home')

const { Context } = require('@deepseek-ai/cordis')
const { Remote, TypertRemoteService, remoteMethods } = require('@deepseek-ai/dsh-typert-protocol')
const { createSessionRpcRegistry } = require('../lib/session-rpc.js')

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const CALLER = Symbol.for('cordis.caller')

const BOOKMARK_ENDPOINTS = ['bookmarks/list', 'bookmarks/edit', 'bookmarks/follow']
const VALIDITY_ENDPOINTS = ['bookmarkValidity/check']

const tick = () => new Promise(resolve => setImmediate(resolve))

async function settle(rounds = 16) {
  for (let index = 0; index < rounds; index += 1) await tick()
}

/** Run one register call and classify the outcome without failing the owning fiber. */
function attempt(call) {
  const record = { state: 'pending', value: undefined, error: undefined }
  try {
    const result = call()
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      record.state = 'async'
      record.settled = Promise.resolve(result).then(
        value => { record.state = 'ok'; record.value = value },
        error => { record.state = 'error'; record.error = error },
      )
      return record
    }
    record.state = 'ok'
    record.value = result
  } catch (error) {
    record.state = 'error'
    record.error = error
  }
  return record
}

function describeRecord(record) {
  if (record.state === 'error') return `error: ${record.error && record.error.message}`
  return `state: ${record.state}`
}

function assertAllowed(record, label = 'registration') {
  assert.equal(record.state, 'ok', `${label} must be accepted synchronously, got ${describeRecord(record)}`)
  assert.equal(typeof record.value, 'function', `${label} must return a disposer`)
  return record.value
}

function assertRefused(record, label = 'registration') {
  assert.equal(record.state, 'error', `${label} must be refused synchronously, got ${describeRecord(record)}`)
  assert.ok(record.error instanceof Error, `${label} must throw an Error`)
}

function assertNoRules(lookup, endpoints) {
  for (const endpoint of endpoints) {
    assert.equal(lookup(endpoint), undefined, `${endpoint} must not resolve`)
  }
}

const localRule = () => ({ kind: 'local' })
const sessionRule = () => ({ kind: 'session', field: 'request.sessionId' })

function freezeValue(value) {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
    ? Object.freeze(value)
    : value
}

function frozenManifest(entries) {
  const values = {}
  for (const [name, rule] of Object.entries(entries)) values[name] = freezeValue(rule)
  return Object.freeze(values)
}

function mutableManifest(entries) {
  const values = {}
  for (const [name, rule] of Object.entries(entries)) values[name] = rule
  return values
}

/** Apply the shipped Remote decorator to one prototype method and run its initializer. */
function applyRemote(prototype, method, options) {
  const initializers = []
  const context = {
    name: method,
    private: false,
    static: false,
    addInitializer(initializer) { initializers.push(initializer) },
  }
  const descriptor = Object.getOwnPropertyDescriptor(prototype, method)
  assert.equal(typeof descriptor?.value, 'function', `fixture method ${method} must exist on the prototype`)
  if (options === undefined) Remote(descriptor.value, context)
  else Remote(options)(descriptor.value, context)
  const carrier = Object.create(prototype)
  for (const initializer of initializers) initializer.call(carrier)
}

/** Install the declaration in the shape the contract requires, or in a shape it must refuse. */
function installDeclaration(instance, declaration) {
  if (!declaration || declaration.kind === 'none') return
  if (declaration.kind === 'prototype') {
    Object.defineProperty(Object.getPrototypeOf(instance), 'zenSessionRpcMethods', {
      value: declaration.values, writable: false, enumerable: true, configurable: false,
    })
    return
  }
  if (declaration.kind === 'own-accessor') {
    Object.defineProperty(instance, 'zenSessionRpcMethods', {
      get: () => declaration.values, enumerable: true, configurable: false,
    })
    return
  }
  const mutable = declaration.kind === 'own-mutable'
  Object.defineProperty(instance, 'zenSessionRpcMethods', {
    value: declaration.values,
    writable: mutable,
    enumerable: true,
    configurable: mutable,
  })
}

function resolvePayload(spec, provider) {
  return { namespace: spec.namespace, methods: provider.zenSessionRpcMethods }
}

/**
 * Build a provider class whose prototype carries only the Remote-marked methods,
 * so the declaration and the Remote metadata can be compared one to one.
 */
function defineProvider(spec) {
  class FixtureProvider extends TypertRemoteService {
    constructor(ctx) {
      // The Cordis service key may differ from the wire namespace the binding names.
      super(ctx, spec.serviceKey ?? spec.namespace, { namespace: spec.namespace })
      const fixture = {
        spec,
        attempts: [],
        captured: [],
        /** Register again through the proxy this provider's injected scope captured. */
        attemptAgain: (...args) => {
          const service = fixture.captured.at(-1)
          const payload = args.length === 0
            ? { namespace: spec.namespace, methods: this.zenSessionRpcMethods }
            : args[0]
          const record = attempt(() => service.register(payload))
          fixture.attempts.push(record)
          return record
        },
      }
      Object.defineProperty(this, 'fixture', { value: fixture, enumerable: false, writable: false, configurable: false })
      installDeclaration(this, spec.declaration)
      this.ctx.inject(['zenSessionRpc'], scope => {
        const service = scope.zenSessionRpc
        fixture.captured.push(service)
        if (spec.selfRegister === false) return
        const record = attempt(() => service.register(resolvePayload(spec, this)))
        fixture.attempts.push(record)
        return () => { if (record && typeof record.value === 'function') return record.value() }
      })
    }
  }
  for (const method of spec.remote) {
    Object.defineProperty(FixtureProvider.prototype, method.name, {
      value: function fixtureRemoteMethod() { return { ok: true, value: null } },
      writable: true,
      enumerable: false,
      configurable: true,
    })
    applyRemote(
      FixtureProvider.prototype,
      method.name,
      method.options ?? (method.mode === undefined ? undefined : { mode: method.mode }),
    )
  }
  return FixtureProvider
}

async function mountRegistry(root, options = {}) {
  const reserved = new Set(options.reserved ?? [])
  const consulted = []
  const isReserved = endpoint => {
    consulted.push(endpoint)
    return reserved.has(endpoint)
  }
  let registry
  let hostCtx
  let removeService
  const fiber = root.plugin({
    name: options.name ?? 'zen-session-rpc-fixture-host',
    apply(ctx) {
      hostCtx = ctx
      registry = createSessionRpcRegistry(ctx, isReserved)
      removeService = ctx.provide('zenSessionRpc', registry.service)
    },
  })
  await fiber.await()
  await settle()
  return {
    fiber,
    ctx: hostCtx,
    registry,
    consulted,
    isReserved,
    removeService: () => removeService(),
  }
}

async function mountProvider(root, spec) {
  const Provider = defineProvider(spec)
  let provider
  const fiber = root.plugin({
    name: spec.fiberName ?? 'fixture-provider',
    apply(ctx) { provider = new Provider(ctx) },
  })
  await fiber.await()
  await settle()
  assert.ok(provider.fixture.captured.length >= 1, 'the provider must capture the injected zenSessionRpc proxy')
  return { fiber, provider, spec }
}

/** Register once from a plugin started on `parent`, and release it when that fiber unloads. */
async function registerFrom(parent, options) {
  const records = []
  const fiber = parent.plugin({
    name: options.name,
    apply(ctx) {
      ctx.inject(['zenSessionRpc'], scope => {
        const record = attempt(() => scope.zenSessionRpc.register(options.payload))
        records.push(record)
        return () => { if (record && typeof record.value === 'function') return record.value() }
      })
    },
  })
  await fiber.await()
  await settle()
  return { fiber, records }
}

async function createHost(t, options = {}) {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const host = await mountRegistry(root, options)
  assert.equal(typeof host.registry.service?.register, 'function', 'the service must expose register')
  assert.equal(typeof host.registry.lookup, 'function', 'the registry must expose lookup')
  return { root, ...host }
}

function bookmarkSpec(overrides = {}) {
  return {
    fiberName: 'fixture-bookmarks-provider',
    namespace: 'bookmarks',
    remote: [{ name: 'list' }, { name: 'edit' }, { name: 'follow' }],
    declaration: {
      kind: 'own-readonly',
      values: frozenManifest({ list: localRule(), edit: localRule(), follow: localRule() }),
    },
    ...overrides,
  }
}

function validitySpec(overrides = {}) {
  return {
    fiberName: 'fixture-validity-provider',
    namespace: 'bookmarkValidity',
    remote: [{ name: 'check' }],
    declaration: { kind: 'own-readonly', values: frozenManifest({ check: sessionRule() }) },
    ...overrides,
  }
}

function assertRuleRecord(rule, label) {
  assert.equal(typeof rule, 'object', `${label} must resolve to a record`)
  assert.notEqual(rule, null, `${label} must resolve to a record`)
  for (const [key, value] of Object.entries(rule)) {
    assert.notEqual(typeof value, 'function', `${label} must not expose a predicate through ${key}`)
  }
}

function assertLocalRule(rule, label) {
  assert.ok(rule, `${label} must resolve to a rule`)
  assertRuleRecord(rule, label)
  assert.equal(rule.kind, 'local', `${label} must be a local rule`)
  assert.equal(rule.field, undefined, `${label} must not carry a session field`)
}

function assertSessionRule(rule, label) {
  assert.ok(rule, `${label} must resolve to a rule`)
  assertRuleRecord(rule, label)
  assert.equal(rule.kind, 'session', `${label} must be a session rule`)
  assert.equal(rule.field, 'request.sessionId', `${label} must be located by request.sessionId`)
}

async function captureFrom(parent, name) {
  let service
  const fiber = parent.plugin({
    name,
    apply(ctx) {
      ctx.inject(['zenSessionRpc'], scope => { service = scope.zenSessionRpc })
    },
  })
  await fiber.await()
  await settle()
  assert.ok(service, 'the capturing plugin must read the injected zenSessionRpc proxy')
  return { fiber, service }
}

// ---------------------------------------------------------------------------
// The fixture itself: a live TypertRemoteService whose prototype carries the
// shipped Remote markers, whose declaration is an own data property, and whose
// register call reaches the service through a traced Cordis proxy.
// ---------------------------------------------------------------------------

test('fixture: the provider carries exact Remote metadata and registers through a traced caller', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec())
  assert.equal(provider.typertRemote.serviceKey, 'bookmarks')
  assert.equal(provider.typertRemote.namespace, 'bookmarks')
  assert.deepEqual(remoteMethods(provider), [
    { method: 'list', invocation: { kind: 'direct' } },
    { method: 'edit', invocation: { kind: 'direct' } },
    { method: 'follow', invocation: { kind: 'direct' } },
  ])
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(provider), REMOTE_METHOD_DESCRIPTOR)
  assert.ok(descriptor, 'the shipped Remote decorator must leave its descriptor on the prototype')
  const service = provider.fixture.captured[0]
  assert.ok(service, 'the fixture must capture the injected service')
  assert.equal(Context.is(service[CALLER]), true, 'the injected proxy must carry a Cordis caller context')
  assert.equal(
    Object.getOwnPropertyDescriptor(provider, 'zenSessionRpcMethods').writable,
    false,
    'the declaration must be an own readonly data property',
  )
})

// ---------------------------------------------------------------------------
// Allowed registrations
// ---------------------------------------------------------------------------

test('allowed: a provider that declares its own frozen manifest registers from its own injected scope', async (t) => {
  const host = await createHost(t)
  const bookmarks = await mountProvider(host.root, bookmarkSpec())
  const validity = await mountProvider(host.root, validitySpec())
  assert.equal(bookmarks.provider.fixture.attempts.length, 1, 'the bookmarks provider registers exactly once')
  assert.equal(validity.provider.fixture.attempts.length, 1, 'the validity provider registers exactly once')
  assertAllowed(bookmarks.provider.fixture.attempts[0], 'bookmarks registration')
  assertAllowed(validity.provider.fixture.attempts[0], 'validity registration')

  const { lookup } = host.registry
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(lookup(endpoint), endpoint)
  for (const endpoint of VALIDITY_ENDPOINTS) assertSessionRule(lookup(endpoint), endpoint)
  assertNoRules(lookup, [
    'bookmarks/unknown',
    'bookmarks',
    'bookmarks/',
    'bookmarkValidity/list',
    'bookmarks/../session/prompt',
    'session/prompt',
    '',
  ])
})

test('allowed: lookup is independent of this and returns one stable rule object per registration', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec())
  assertAllowed(provider.fixture.attempts[0], 'bookmarks registration')
  const { lookup } = host.registry
  const first = lookup('bookmarks/list')
  assertLocalRule(first, 'bookmarks/list')
  assert.equal(lookup('bookmarks/list'), first, 'repeated lookups must return the same object')
  assert.equal(lookup.call(undefined, 'bookmarks/list'), first, 'lookup must not read this')
  assert.equal(lookup.call(null, 'bookmarks/edit'), lookup('bookmarks/edit'), 'lookup must not read this')
  assert.notEqual(lookup('bookmarks/list'), lookup('bookmarks/edit'), 'each endpoint resolves on its own')
})

test('allowed: re-registering after the disposer ran replaces the rule objects', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec())
  const dispose = assertAllowed(provider.fixture.attempts[0], 'first registration')
  const before = host.registry.lookup('bookmarks/list')
  assertLocalRule(before, 'bookmarks/list')

  dispose()
  await settle()
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)

  const again = provider.fixture.attemptAgain()
  assertAllowed(again, 'second registration')
  const after = host.registry.lookup('bookmarks/list')
  assertLocalRule(after, 'bookmarks/list')
  assert.notEqual(after, before, 'a new registration must not reuse the retired rule object')
})

test('allowed: a plugin started on the provider context may register the provider manifest', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({ selfRegister: false }))
  assert.deepEqual(provider.fixture.attempts, [], 'the provider itself stays silent in this case')

  const child = await registerFrom(provider.ctx, {
    name: 'fixture-provider-child',
    payload: { namespace: 'bookmarks', methods: provider.zenSessionRpcMethods },
  })
  assert.equal(child.records.length, 1)
  assertAllowed(child.records[0], 'child registration')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(host.registry.lookup(endpoint), endpoint)
})

test('allowed: isReserved is consulted with the exact endpoint of every declared method', async (t) => {
  const host = await createHost(t)
  await mountProvider(host.root, bookmarkSpec())
  await mountProvider(host.root, validitySpec())
  for (const endpoint of [...BOOKMARK_ENDPOINTS, ...VALIDITY_ENDPOINTS]) {
    assert.ok(host.consulted.includes(endpoint), `isReserved must be asked about ${endpoint}`)
  }
})

// ---------------------------------------------------------------------------
// Refused registrations: every case below must leave the namespace undeclared.
// ---------------------------------------------------------------------------

test('refused: a service without its own declaration cannot register', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({ declaration: { kind: 'none' } }))
  assert.equal(provider.zenSessionRpcMethods, undefined)
  assertRefused(provider.fixture.attempts[0], 'registration without a declaration')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
})

test('refused: a declaration that is not an own readonly data property is not a declaration', async (t) => {
  const variants = [
    { label: 'inherited from the prototype', declaration: { kind: 'prototype', values: frozenManifest({ list: localRule(), edit: localRule(), follow: localRule() }) } },
    { label: 'an own accessor', declaration: { kind: 'own-accessor', values: frozenManifest({ list: localRule(), edit: localRule(), follow: localRule() }) } },
    { label: 'an own writable property', declaration: { kind: 'own-mutable', values: mutableManifest({ list: localRule(), edit: localRule(), follow: localRule() }) } },
  ]
  for (const variant of variants) {
    const host = await createHost(t)
    const { provider } = await mountProvider(host.root, bookmarkSpec({ declaration: variant.declaration }))
    assertRefused(provider.fixture.attempts[0], `registration with ${variant.label}`)
    assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
  }
})

test('refused: a declaration whose values are not frozen plain records is not a manifest', async (t) => {
  const variants = [
    { label: 'a null declaration', values: null },
    { label: 'a frozen array', values: Object.freeze([{ kind: 'local' }]) },
    {
      label: 'a mutable manifest',
      values: mutableManifest({ list: localRule(), edit: localRule(), follow: localRule() }),
    },
    {
      label: 'a frozen manifest holding a mutable rule',
      values: Object.freeze({ list: { kind: 'local' }, edit: { kind: 'local' }, follow: { kind: 'local' } }),
    },
    {
      label: 'a frozen manifest holding a frozen rule with a rewritten field',
      values: frozenManifest({ list: localRule(), edit: localRule(), follow: Object.freeze({ kind: 'local', field: 'request.sessionId' }) }),
    },
  ]
  for (const variant of variants) {
    const host = await createHost(t)
    const { provider } = await mountProvider(host.root, bookmarkSpec({ declaration: { kind: 'own-readonly', values: variant.values } }))
    assertRefused(provider.fixture.attempts[0], `registration with ${variant.label}`)
    assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
  }
})

test('refused: a declared method must exist in the provider manifest and its Remote metadata', async (t) => {
  const full = { list: localRule(), edit: localRule(), follow: localRule() }
  const variants = [
    { label: 'a manifest with an unmarked method', values: frozenManifest({ ...full, purge: localRule() }) },
    { label: 'a manifest with a wildcard method', values: frozenManifest({ ...full, '*': localRule() }) },
    { label: 'a manifest renaming a marked method', values: frozenManifest({ List: localRule(), edit: localRule(), follow: localRule() }) },
    { label: 'an empty manifest', values: frozenManifest({}) },
  ]
  for (const variant of variants) {
    const host = await createHost(t)
    const { provider } = await mountProvider(host.root, bookmarkSpec({ declaration: { kind: 'own-readonly', values: variant.values } }))
    assertRefused(provider.fixture.attempts[0], `registration with ${variant.label}`)
    assertNoRules(host.registry.lookup, [...BOOKMARK_ENDPOINTS, 'bookmarks/purge', 'bookmarks/*', 'bookmarks/List'])
  }
})

test('allowed: a provider may declare a subset of its Remote-marked methods', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({
    declaration: { kind: 'own-readonly', values: frozenManifest({ list: localRule(), edit: localRule() }) },
  }))
  assertAllowed(provider.fixture.attempts[0], 'subset registration')
  assertLocalRule(host.registry.lookup('bookmarks/list'), 'bookmarks/list')
  assertLocalRule(host.registry.lookup('bookmarks/edit'), 'bookmarks/edit')
  assertNoRules(host.registry.lookup, ['bookmarks/follow'])
})

test('refused: a provider without Remote prototype metadata cannot declare anything', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({ remote: [] }))
  assert.deepEqual(remoteMethods(provider), [], 'the fixture carries no Remote markers')
  assertRefused(provider.fixture.attempts[0], 'registration without Remote metadata')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
})

test('refused: only the two frozen rule shapes are declarable', async (t) => {
  const base = { list: localRule(), edit: localRule(), follow: localRule() }
  const variants = [
    { label: 'an unknown rule kind', rule: { kind: 'remote' } },
    { label: 'a session rule without a field', rule: { kind: 'session' } },
    { label: 'a session rule on a top-level field', rule: { kind: 'session', field: 'sessionId' } },
    { label: 'a session rule on a nested field', rule: { kind: 'session', field: 'request.sessionIds' } },
    { label: 'a session rule on an arbitrary field', rule: { kind: 'session', field: 'request.workspaceId' } },
    { label: 'a local rule carrying a field', rule: { kind: 'local', field: 'request.sessionId' } },
    { label: 'a rule carrying a predicate', rule: { kind: 'local', check: () => true } },
    { label: 'a rule that is a function', rule: () => ({ kind: 'local' }) },
    { label: 'a rule that is a string', rule: 'local' },
    { label: 'a rule that is null', rule: null },
  ]
  for (const variant of variants) {
    const host = await createHost(t)
    const values = { ...base, follow: variant.rule }
    const { provider } = await mountProvider(host.root, bookmarkSpec({
      declaration: { kind: 'own-readonly', values: frozenManifest(values) },
    }))
    assertRefused(provider.fixture.attempts[0], `registration with ${variant.label}`)
    assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
  }
})

test('refused: the registered payload must be the provider declaration itself', async (t) => {
  const host = await createHost(t)
  const declared = frozenManifest({ list: localRule(), edit: localRule(), follow: localRule() })
  const { provider } = await mountProvider(host.root, bookmarkSpec({
    selfRegister: false,
    declaration: { kind: 'own-readonly', values: declared },
  }))
  const variants = [
    { label: 'a superset manifest', methods: frozenManifest({ list: localRule(), edit: localRule(), follow: localRule(), purge: localRule() }) },
    { label: 'a subset manifest', methods: frozenManifest({ list: localRule(), edit: localRule() }) },
    { label: 'a manifest that rewrites a rule', methods: frozenManifest({ list: localRule(), edit: localRule(), follow: sessionRule() }) },
    { label: 'an empty manifest', methods: frozenManifest({}) },
    { label: 'a manifest that is not an object', methods: 'bookmarks' },
  ]
  for (const variant of variants) {
    const record = provider.fixture.attemptAgain({ namespace: 'bookmarks', methods: variant.methods })
    assertRefused(record, `registration with ${variant.label}`)
    assertNoRules(host.registry.lookup, [...BOOKMARK_ENDPOINTS, 'bookmarks/purge'])
  }
  const accepted = provider.fixture.attemptAgain({ namespace: 'bookmarks', methods: declared })
  assertAllowed(accepted, 'registration with the declared manifest')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(host.registry.lookup(endpoint), endpoint)
})

test('refused: a caller that is neither the provider nor its injected child cannot register', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({ selfRegister: false }))
  const payload = { namespace: 'bookmarks', methods: provider.zenSessionRpcMethods }

  const external = await registerFrom(host.root, {
    name: 'fixture-external-caller',
    payload: { namespace: 'bookmarks', methods: provider.zenSessionRpcMethods },
  })
  assert.equal(external.records.length, 1)
  assertRefused(external.records[0], 'registration from an external caller')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)

  const foreign = await registerFrom(host.root, {
    name: 'fixture-foreign-caller',
    payload: { namespace: 'bookmarkValidity', methods: frozenManifest({ check: sessionRule() }) },
  })
  assertRefused(foreign.records[0], 'registration of a namespace nobody declares')
  assertNoRules(host.registry.lookup, VALIDITY_ENDPOINTS)

  const detached = attempt(() => host.registry.service.register(payload))
  assertRefused(detached, 'registration from a detached call with no Cordis caller')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)

  const fromRoot = attempt(() => host.root.get('zenSessionRpc').register(payload))
  assertRefused(fromRoot, 'registration from the root context')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
})

test('refused: an endpoint the host marks reserved can never be declared', async (t) => {
  const host = await createHost(t, { reserved: ['bookmarks/follow', 'session/prompt'] })
  const { provider } = await mountProvider(host.root, bookmarkSpec())
  assertRefused(provider.fixture.attempts[0], 'registration over a reserved endpoint')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
  assert.ok(host.consulted.includes('bookmarks/follow'), 'isReserved must be asked about the conflicting endpoint')

  const builtin = await mountProvider(host.root, {
    fiberName: 'fixture-builtin-collision',
    namespace: 'session',
    remote: [{ name: 'prompt' }],
    declaration: { kind: 'own-readonly', values: frozenManifest({ prompt: localRule() }) },
  })
  assertRefused(builtin.provider.fixture.attempts[0], 'registration over a built-in method')
  assertNoRules(host.registry.lookup, ['session/prompt'])
})

test('refused: a second registration of a live namespace is a duplicate', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec())
  assertAllowed(provider.fixture.attempts[0], 'first registration')
  const before = host.registry.lookup('bookmarks/list')

  const again = provider.fixture.attemptAgain()
  assertRefused(again, 'duplicate registration from the same provider')

  const child = await registerFrom(provider.ctx, {
    name: 'fixture-duplicate-child',
    payload: { namespace: 'bookmarks', methods: provider.zenSessionRpcMethods },
  })
  assert.equal(child.records.length, 1)
  assertRefused(child.records[0], 'duplicate registration from the provider child')

  const second = await mountProvider(host.root, bookmarkSpec({
    fiberName: 'fixture-bookmarks-second',
    serviceKey: 'zenFixtureBookmarksSecond',
  }))
  assert.equal(second.provider.fixture.attempts.length, 1)
  assertRefused(second.provider.fixture.attempts[0], 'duplicate namespace registration from a second provider')

  assert.equal(host.registry.lookup('bookmarks/list'), before, 'the live registration must stay untouched')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(host.registry.lookup(endpoint), endpoint)
})

test('refused: a registration through an expired caller context is not accepted', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({ selfRegister: false }))
  const payload = { namespace: 'bookmarks', methods: provider.zenSessionRpcMethods }
  const stale = await captureFrom(provider.ctx, 'fixture-stale-child')
  await stale.fiber.dispose()
  await settle()

  const record = attempt(() => stale.service.register(payload))
  assertRefused(record, 'registration from a disposed child context')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)

  const live = await registerFrom(provider.ctx, { name: 'fixture-live-child', payload })
  assert.equal(live.records.length, 1)
  assertAllowed(live.records[0], 'registration from a live child context')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(host.registry.lookup(endpoint), endpoint)
})

test('refused: a registry whose reserved-endpoint predicate is not a function cannot be created', async (t) => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  for (const broken of [undefined, null, 'session/prompt', 42]) {
    assert.throws(
      () => createSessionRpcRegistry(root, broken),
      error => error instanceof Error,
      `a ${typeof broken} reserved-endpoint predicate must be refused`,
    )
  }
})

test('refused: a stream Remote method cannot be declared for a session request', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, validitySpec({ remote: [{ name: 'check', mode: 'stream' }] }))
  assert.deepEqual(remoteMethods(provider), [{ method: 'check', mode: 'stream', invocation: { kind: 'direct' } }])
  assertRefused(provider.fixture.attempts[0], 'registration of a stream method')
  assertNoRules(host.registry.lookup, VALIDITY_ENDPOINTS)
})

test('refused: a session rule on a method that declares resource readers is ambiguous', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, validitySpec({
    remote: [{ name: 'check', options: { resources: { session: () => 'session-1' } } }],
  }))
  const [marker] = remoteMethods(provider)
  assert.equal(marker.method, 'check')
  assert.equal(marker.invocation.kind, 'direct')
  assert.ok(marker.resources, 'the marker must carry its declared resource readers')
  assertRefused(provider.fixture.attempts[0], 'registration of a method with resource readers')
  assertNoRules(host.registry.lookup, VALIDITY_ENDPOINTS)
})

test('refused: the namespace must be one exact segment that the provider itself binds', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec({ selfRegister: false }))
  const methods = provider.zenSessionRpcMethods
  const variants = [
    { label: 'an empty namespace', namespace: '' },
    { label: 'a namespace holding a separator', namespace: 'bookmarks/list' },
    { label: 'a namespace with a space', namespace: 'book marks' },
    { label: 'a relative namespace', namespace: '..' },
    { label: 'a namespace the provider does not bind', namespace: 'bookmarkValidity' },
    { label: 'a namespace differing only by case', namespace: 'Bookmarks' },
  ]
  for (const variant of variants) {
    const record = provider.fixture.attemptAgain({ namespace: variant.namespace, methods })
    assertRefused(record, `registration with ${variant.label}`)
  }
  assertNoRules(host.registry.lookup, [
    ...BOOKMARK_ENDPOINTS,
    ...VALIDITY_ENDPOINTS,
    'bookmarks/list/list',
    'Bookmarks/list',
    'book marks/list',
    '../list',
  ])
})

test('refused: a provider cannot claim the namespace another provider binds', async (t) => {
  const host = await createHost(t)
  const bookmarks = await mountProvider(host.root, bookmarkSpec())
  assertAllowed(bookmarks.provider.fixture.attempts[0], 'bookmarks registration')
  const before = host.registry.lookup('bookmarks/list')

  const intruder = await mountProvider(host.root, {
    fiberName: 'fixture-intruder-provider',
    serviceKey: 'zenFixtureIntruder',
    namespace: 'intruder',
    remote: [{ name: 'list' }, { name: 'edit' }, { name: 'follow' }],
    declaration: { kind: 'own-readonly', values: frozenManifest({ list: localRule(), edit: localRule(), follow: localRule() }) },
    selfRegister: false,
  })
  const record = intruder.provider.fixture.attemptAgain({ namespace: 'bookmarks', methods: intruder.provider.zenSessionRpcMethods })
  assertRefused(record, 'cross-provider namespace replacement')
  assert.equal(host.registry.lookup('bookmarks/list'), before, 'the owning registration must stay untouched')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(host.registry.lookup(endpoint), endpoint)
  assertNoRules(host.registry.lookup, ['intruder/list', 'intruder/edit', 'intruder/follow'])
})

// ---------------------------------------------------------------------------
// Lifecycle: unloading, removing the service, replacing a provider and retired
// disposers must all leave the registry consistent.
// ---------------------------------------------------------------------------

test('lifecycle: unloading the provider fiber revokes its declaration', async (t) => {
  const host = await createHost(t)
  const bookmarks = await mountProvider(host.root, bookmarkSpec())
  assertAllowed(bookmarks.provider.fixture.attempts[0], 'bookmarks registration')
  const before = host.registry.lookup('bookmarks/list')

  await bookmarks.fiber.dispose()
  await settle()
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
  assert.equal(bookmarks.provider.ctx.fiber.uid, null, 'the provider fiber is disposed')

  const record = bookmarks.provider.fixture.attemptAgain()
  assertRefused(record, 'registration from a disposed provider')
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
  assert.equal(host.registry.lookup('bookmarks/list'), undefined, 'the retired rule object must not come back')
  assert.notEqual(before, undefined)
})

test('lifecycle: a replacement provider declares fresh rule objects', async (t) => {
  const host = await createHost(t)
  const first = await mountProvider(host.root, bookmarkSpec())
  assertAllowed(first.provider.fixture.attempts[0], 'first registration')
  const before = host.registry.lookup('bookmarks/list')

  await first.fiber.dispose()
  await settle()
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)

  const second = await mountProvider(host.root, bookmarkSpec({ fiberName: 'fixture-bookmarks-replacement' }))
  assertAllowed(second.provider.fixture.attempts[0], 'replacement registration')
  const after = host.registry.lookup('bookmarks/list')
  assertLocalRule(after, 'bookmarks/list')
  assert.notEqual(after, before, 'a replacement registration must not reuse the retired rule object')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(host.registry.lookup(endpoint), endpoint)
})

test('lifecycle: removing the zenSessionRpc service revokes declarations and providing it again re-registers', async (t) => {
  const host = await createHost(t)
  const bookmarks = await mountProvider(host.root, bookmarkSpec())
  const validity = await mountProvider(host.root, validitySpec())
  assertAllowed(bookmarks.provider.fixture.attempts[0], 'bookmarks registration')
  assertAllowed(validity.provider.fixture.attempts[0], 'validity registration')
  const before = host.registry.lookup('bookmarks/list')
  assertLocalRule(before, 'bookmarks/list')

  await host.removeService()
  await settle()
  assertNoRules(host.registry.lookup, [...BOOKMARK_ENDPOINTS, ...VALIDITY_ENDPOINTS])

  const replacement = await mountRegistry(host.root, { name: 'zen-session-rpc-fixture-host-replacement' })
  await settle()
  assert.equal(bookmarks.provider.fixture.attempts.length, 2, 'the provider registers again against the new service')
  assert.equal(validity.provider.fixture.attempts.length, 2, 'the validity provider registers again too')
  assertAllowed(bookmarks.provider.fixture.attempts[1], 'bookmarks re-registration')
  assertAllowed(validity.provider.fixture.attempts[1], 'validity re-registration')

  const after = replacement.registry.lookup('bookmarks/list')
  assertLocalRule(after, 'bookmarks/list')
  assert.notEqual(after, before, 'a re-registration must not reuse the retired rule object')
  for (const endpoint of BOOKMARK_ENDPOINTS) assertLocalRule(replacement.registry.lookup(endpoint), endpoint)
  for (const endpoint of VALIDITY_ENDPOINTS) assertSessionRule(replacement.registry.lookup(endpoint), endpoint)

  // The retired instance stays retired: it must never serve the replacement's rules.
  assertNoRules(host.registry.lookup, [...BOOKMARK_ENDPOINTS, ...VALIDITY_ENDPOINTS])
  const retired = attempt(() => host.registry.service.register({
    namespace: 'bookmarks',
    methods: bookmarks.provider.zenSessionRpcMethods,
  }))
  assertRefused(retired, 'registration against a removed zenSessionRpc instance')
})

test('lifecycle: a retired disposer is idempotent and never revokes a newer registration', async (t) => {
  const host = await createHost(t)
  const { provider } = await mountProvider(host.root, bookmarkSpec())
  const dispose = assertAllowed(provider.fixture.attempts[0], 'first registration')
  const before = host.registry.lookup('bookmarks/list')

  dispose()
  dispose()
  await settle()
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)

  const again = assertAllowed(provider.fixture.attemptAgain(), 'second registration')
  const after = host.registry.lookup('bookmarks/list')
  assertLocalRule(after, 'bookmarks/list')
  assert.notEqual(after, before)

  dispose()
  await settle()
  assert.equal(host.registry.lookup('bookmarks/list'), after, 'the retired disposer must not revoke the newer registration')

  again()
  await settle()
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
})

test('lifecycle: two providers keep independent registrations', async (t) => {
  const host = await createHost(t)
  const bookmarks = await mountProvider(host.root, bookmarkSpec())
  const validity = await mountProvider(host.root, validitySpec())
  assertAllowed(bookmarks.provider.fixture.attempts[0], 'bookmarks registration')
  assertAllowed(validity.provider.fixture.attempts[0], 'validity registration')

  await validity.fiber.dispose()
  await settle()
  assertNoRules(host.registry.lookup, VALIDITY_ENDPOINTS)
  for (const endpoint of BOOKMARK_ENDPOINTS) {
    assertLocalRule(host.registry.lookup(endpoint), `${endpoint} after the other provider unloaded`)
  }

  const bookmarksDisposer = bookmarks.provider.fixture.attempts[0].value
  bookmarksDisposer()
  await settle()
  assertNoRules(host.registry.lookup, [...BOOKMARK_ENDPOINTS, ...VALIDITY_ENDPOINTS])
})

test('lifecycle: re-providing the same service object must not resurrect the retired registry instance', async (t) => {
  const host = await createHost(t)
  const bookmarks = await mountProvider(host.root, bookmarkSpec())
  assertAllowed(bookmarks.provider.fixture.attempts[0], 'bookmarks registration')
  const service = host.registry.service

  // Dispose this instance's provision and provide the very same service object
  // again from another fiber, touching neither lookup nor register in between.
  await host.removeService()
  const reprovided = host.root.plugin({
    name: 'zen-session-rpc-fixture-reprovider',
    apply(ctx) { ctx.provide('zenSessionRpc', service) },
  })
  await reprovided.await()
  await settle()

  assert.equal(
    bookmarks.provider.fixture.attempts.length,
    2,
    'the provider must attempt to register again against the re-provided object',
  )
  assertRefused(
    bookmarks.provider.fixture.attempts[1],
    'registration against a registry instance whose own provision was disposed',
  )
  assertNoRules(host.registry.lookup, BOOKMARK_ENDPOINTS)
})
