import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { draftKey } from '../src/client/new-conversation/target.ts'

const HOST = 'b9e78f8e'
const OTHER = 'aabbccdd'
const WORKSPACE = 'workspace'
const ID = `zr~${HOST}~zen-conversation-created`
const MODEL = { provider: 'provider', model: 'model' }
const DRAFT = `dsh.zen.newConversation.${draftKey(HOST, WORKSPACE)}`
const PENDING = `dsh.zen.newConversation.submit.${draftKey(HOST, WORKSPACE)}`
const CREATE = '/_dsh/zen-remote/new-conversation'
const tick = () => new Promise(resolve => setImmediate(resolve))

function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    set(next) { value = next; for (const listener of [...listeners]) listener() },
    count: () => listeners.size,
  }
}

// Run the shipped wiring with a real draft and controlled Host responses. The
// rest of the plugin's global UI effects are outside this fixture's scope.
const wrapped = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const entry = '__modules["client/index.js"](__localRequire, module, module.exports);'
assert.ok(wrapped.includes(entry))
const wiring = wrapped.replace(entry, 'module.exports = { ...__localRequire("./client/new-conversation-wiring.js"), ...__localRequire("./client/new-conversation/NewConversationPanel.js"), ...__localRequire("./client/new-conversation/DraftPermissionPicker.js") };')

async function bench(t, { legacy = false, permissionOptions = [], defaultPreset, noWorkspace = false, oldHost = false, secondary = false } = {}) {
  const posts = []
  const lookups = []
  const opens = []
  const storage = new Map()
  const registrations = new Map()
  const effects = []
  const timers = new Map()
  const list = observable({ ids: [], byId: {} })
  const workspaces = observable({ items: [], archivedSessionIds: [] })
  const panels = observable({ activePanelId: null })
  const receipt = Promise.withResolvers()
  const catalog = { default: MODEL, groups: [{ id: MODEL.provider, models: [{ id: MODEL.model }] }] }
  let navigation
  let refreshes = 0
  let onRefresh
  let binding
  let openError
  let api
  let mainSession
  let components
  const workspace = {
    openSession(id) {
      if (openError !== undefined) throw openError
      if (list.getSnapshot().byId[id] === undefined && binding?.sessionId !== id) {
        throw new Error(`sessions.retain: unknown session ${id}`)
      }
      opens.push(id)
      navigation?.abort()
      panels.set({ activePanelId: null })
    },
    ...legacy ? {} : {
      registerNewSessionDraft: () => () => {},
      openSessionDraft() {
        navigation?.abort()
        navigation = new AbortController()
        return navigation.signal
      },
    },
  }
  const ctx = {
    sessions: {
      list,
      binding: id => binding?.sessionId === id ? binding : undefined,
      refresh: async () => { refreshes++; await onRefresh?.() },
    },
    workspaces: { list: workspaces },
    layout: { panelInfo: panels, selectPanel: id => panels.set({ activePanelId: id }) },
    slots: {
      inject: (_name, register) => register(),
      register(options) { registrations.set(options.name, options); return () => {} },
    },
    effect(register) { effects.push(register()) },
    inject() {},
    get: name => name === 'uiWorkspace' ? workspace : name === 'uiSession' ? { current: { value: mainSession === undefined ? undefined : { key: mainSession } } } : undefined,
  }
  let timerId = 0
  const timeout = (callback) => { timers.set(++timerId, callback); return timerId }
  const clear = id => { timers.delete(id) }
  const browser = {
    dshDesktop: { isSecondaryWindow: secondary },
    __ModuleLoader__: { load({ factory }) {
      const element = (type, props) => ({ type, props })
      components = api = factory(() => ({ createElement: element, jsx: element, jsxs: element, useState: value => [value, () => {}], useEffect() {} }))
    } },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: timeout,
    clearTimeout: clear,
  }
  const response = value => ({ json: async () => ({ ok: true, value }) })
  runInNewContext(wiring, {
    AbortController, AbortSignal, crypto, URL, setTimeout: timeout, clearTimeout: clear,
    window: browser,
    document: { documentElement: { lang: 'en' }, createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(url, init) {
      if (url.endsWith('/session-hosts')) return response([HOST, OTHER].map(hostId => ({ hostId, displayName: hostId, state: 'online', supportsCreateDraft: true })))
      if (url === CREATE && init === undefined) return response({ lastHost: HOST })
      const body = JSON.parse(init.body)
      if (url === CREATE) {
        if (body.permissionCatalog) {
          if (oldHost) return { json: async () => ({ ok: false, error: { code: 'draft-permissions-unsupported' } }) }
          return response({ options: body.hostId === HOST && body.permissionCatalog.workspaceId === WORKSPACE ? permissionOptions : [], ...(body.hostId === HOST && defaultPreset !== undefined ? { defaultPreset } : {}) })
        }
        if (body.fileCandidates) {
          const reply = Promise.withResolvers()
          lookups.push({ body, signal: init.signal, reply })
          return response(await reply.promise)
        }
        posts.push(body)
        return { json: () => receipt.promise }
      }
      if (body.operation === 'modelCatalog') return response(catalog)
      if (body.operation === 'agentPresets') return response({ presets: [] })
      throw new Error(`Unexpected fixture request: ${url}`)
    },
  })
  const open = api.mountNewConversation(ctx, false)
  t.after(() => { for (const dispose of effects.reverse()) dispose?.() })
  await tick()
  const openDraft = hostId => open(`zr~${hostId}~${WORKSPACE}`)
  assert.equal(noWorkspace ? open(undefined, HOST) : openDraft(HOST), true)
  await tick()
  const { actions, hooks: { view } } = registrations.get(legacy ? 'main' : 'conversation.hero.draftComposer').inject()
  const active = registrations.get('conversation.hero.draftTarget')?.inject().hooks.active
  const generation = () => view.getSnapshot().target.generation
  return {
    list, workspaces, storage, posts, opens, panels, openDraft, view, actions, generation, lookups,
    permissionPicker: props => components.DraftPermissionPicker(props),
    setMain(id) { mainSession = id; list.set({ ids: [], byId: {} }) },
    renderTarget(id, renderWorkspace, renderNativeTarget) {
      return components.NativeDraftTarget({ useView: select => select(view.getSnapshot()), useActive: select => select(active.getSnapshot()),
        draftAvailable: id === undefined, targetSessionId: id, actions, renderWorkspace, renderNativeTarget })
    },
    settle: () => receipt.resolve({ ok: true, value: { sessionId: ID, preferenceSaved: true } }),
    reject: code => receipt.resolve({ ok: false, error: { code } }),
    announce: (id = ID) => list.set({ ids: [id], byId: { [id]: { id, blank: false } } }),
    submit() {
      actions.onTextChange('first message')
      return actions.onSubmit({ generation: generation(), hostId: HOST, workspaceId: WORKSPACE, selection: MODEL })
    },
    resume: () => actions.onSubmit({ generation: generation(), resume: true }),
    cancel: () => navigation?.abort(),
    useBinding: () => { binding = { sessionId: ID, session: { getSnapshot: () => ({ removed: false }) } } },
    refreshes: () => refreshes,
    onRefresh: fn => { onRefresh = fn },
    failOpen: () => { openError = new Error('Fixture navigation failed') },
    expire: () => { for (const run of [...timers.values()]) run() },
    timerCount: () => timers.size,
  }
}

test('second window remote hero scopes the native workspace menu without changing the original draft', async t => {
  const full = 'danger-full-access'
  const permissionOptions = [{ value: full, name: 'Full access' }]
  const first = await bench(t, { permissionOptions })
  const second = await bench(t, { secondary: true, permissionOptions })
  first.actions.onSelectPermission(full, first.generation())
  const here = `zr~${HOST}~${WORKSPACE}`
  const there = `zr~${OTHER}~${WORKSPACE}`
  const rows = [
    { workspaceId: WORKSPACE, title: 'Local', sessionIds: [] },
    { workspaceId: here, title: 'cdev-x-v1.1 · same', originalTitle: 'same', sessionIds: [] },
    { workspaceId: there, title: 'Other · same', originalTitle: 'same', sessionIds: [] },
  ]
  for (const window of [first, second]) window.workspaces.set({ items: rows, archivedSessionIds: [] })
  second.cancel()
  second.setMain(ID)
  let menu
  second.renderTarget(ID, options => { menu = options; return null }, () => assert.fail('remote main hero must scope the native picker'))
  assert.deepEqual(rows.filter(row => menu.filterWorkspace(row.workspaceId)).map(row => menu.workspaceTitle(row.workspaceId, row.title)), ['same'])
  menu.onPick(there)
  assert.equal(second.view.getSnapshot().target.workspaceId, WORKSPACE)
  menu.onPick(here)
  await tick()
  second.actions.onSelectPermission(full, second.generation())
  assert.equal(second.view.getSnapshot().permissionPreset, full)
  const oldTarget = second.view.getSnapshot().target
  second.actions.onSelectHost(OTHER)
  second.actions.onSelectWorkspace('stale', oldTarget)
  assert.equal(second.view.getSnapshot().target.hostId, OTHER)
  assert.notEqual(second.view.getSnapshot().target.workspaceId, 'stale')
  assert.equal(first.view.getSnapshot().target.hostId, HOST)
  assert.equal(first.view.getSnapshot().permissionPreset, full)
  assert.equal(second.view.getSnapshot().permissionPreset, undefined)
  assert.equal(first.view.getSnapshot().target.workspaceId, WORKSPACE)
  assert.equal(first.view.getSnapshot().workspaces[0].label, 'same')
  assert.equal(second.view.getSnapshot().workspaces[0].displayId, there)
})

test('draft permission changes abort old lookups and are frozen into first-send retries', async t => {
  const full = 'danger-full-access'
  const b = await bench(t, { permissionOptions: [{ value: full, name: 'Full access' }] })
  assert.equal(b.view.getSnapshot().permissionOptions[0].value, full)
  const revision = () => b.view.getSnapshot().fileCandidatesRevision
  const previous = revision()
  const old = b.actions.loadFileCandidates(b.generation(), '/outside/', new AbortController().signal, previous)
  b.actions.onSelectPermission(full, b.generation())
  assert.notEqual(revision(), previous)
  assert.equal(b.lookups[0].signal.aborted, true)
  b.lookups[0].reply.resolve([])
  await assert.rejects(old, { name: 'AbortError' })
  const latest = b.actions.loadFileCandidates(b.generation(), '/outside/', new AbortController().signal, revision())
  assert.equal(b.lookups[1].body.fileCandidates.permissionPreset, full)
  b.lookups[1].reply.resolve([])
  await latest
  const sending = b.submit()
  b.reject('draft-permission-denied')
  assert.equal((await sending).ok, false)
  assert.equal(b.posts[0].request.permissionPreset, full)
  await tick()
  await b.resume()
  assert.deepEqual(b.posts[1], b.posts[0])
  b.openDraft(OTHER)
  await tick()
  assert.equal(b.view.getSnapshot().permissionPreset, undefined)
  assert.equal(b.view.getSnapshot().permissionState, 'ready')
  assert.equal(b.view.getSnapshot().permissionOptions.length, 0)
})

test('native options load after selecting a workspace and are rechecked on workspace changes', async t => {
  const full = 'danger-full-access'
  const b = await bench(t, { noWorkspace: true, permissionOptions: [{ value: full, name: 'Full access' }] })
  assert.equal(b.view.getSnapshot().permissionState, 'workspace-required')
  b.actions.onSelectPermission(full, b.generation())
  assert.equal(b.view.getSnapshot().permissionPreset, undefined)
  b.actions.onSelectWorkspace(WORKSPACE)
  await tick()
  b.actions.onSelectPermission(full, b.generation())
  assert.equal(b.view.getSnapshot().permissionPreset, full)
  assert.equal(b.view.getSnapshot().permissionState, 'ready')
  const lookup = () => b.actions.loadFileCandidates(b.generation(), '/data/code/', new AbortController().signal,
    b.view.getSnapshot().fileCandidatesRevision)
  const active = lookup()
  assert.equal(b.lookups[0].body.fileCandidates.permissionPreset, full)
  b.lookups[0].reply.resolve([{ path: '/data/code/README.md', external: true, kind: 'file' }])
  assert.equal((await active)[0].path, '/data/code/README.md')
  b.actions.onSelectWorkspace('adops')
  await tick()
  assert.equal(b.view.getSnapshot().permissionState, 'preset-unavailable')
  assert.equal((await lookup()).length, 0)
  assert.equal(b.posts.length, 0)
})

for (const oldHost of [false, true]) {
  test(`Host default submits without a preset field on ${oldHost ? 'an older' : 'the current'} Host`, async t => {
    const b = await bench(t, { oldHost })
    assert.equal(b.view.getSnapshot().permissionState, oldHost ? 'unsupported' : 'ready')
    b.actions.onSelectPermission('danger-full-access', b.generation())
    assert.equal(b.view.getSnapshot().permissionPreset, undefined)
    const options = [{ value: 'custom', name: 'Custom preset' }]
    const compact = b.permissionPicker({ options: oldHost ? [] : options, state: b.view.getSnapshot().permissionState,
      value: undefined, hostName: 'cdev-x-v1.1', disabled: false, zh: false, onSelect() {} })
    assert.equal(compact.props.children[0].props.items.length, oldHost ? 0 : 1)
    assert.equal(compact.props.children[0].props.footer, undefined)
    const sending = b.submit()
    b.announce()
    b.settle()
    assert.equal((await sending).ok, true)
    assert.equal('permissionPreset' in b.posts[0].request, false)
  })
}

test('the selected Host default is displayed and used for lookup and submission', async t => {
  const full = 'danger-full-access'
  const b = await bench(t, { noWorkspace: true, defaultPreset: full, permissionOptions: [{ value: full, name: 'Full access' }] })
  assert.equal(b.view.getSnapshot().permissionPreset, undefined)
  assert.equal((await b.actions.onSubmit({ generation: b.generation() })).ok, false)
  b.actions.onSelectWorkspace(WORKSPACE)
  await tick()
  assert.equal(b.view.getSnapshot().permissionPreset, full)
  const lookup = b.actions.loadFileCandidates(b.generation(), '/outside/', new AbortController().signal, b.view.getSnapshot().fileCandidatesRevision)
  assert.equal(b.lookups[0].body.fileCandidates.permissionPreset, full)
  b.lookups[0].reply.resolve([])
  await lookup
  const sending = b.submit()
  b.announce()
  b.settle()
  assert.equal((await sending).ok, true)
  assert.equal(b.posts[0].request.permissionPreset, full)
  b.openDraft(OTHER)
  await tick()
  assert.equal(b.view.getSnapshot().permissionPreset, undefined)
})

test('a durable receipt waits for the exact virtual summary before opening the conversation', async t => {
  const b = await bench(t)
  const submit = b.submit()
  b.settle()
  await tick()
  assert.deepEqual(b.opens, [])
  assert.equal(b.storage.has(PENDING), false)
  assert.equal(b.storage.has(DRAFT), false)
  b.workspaces.set({ items: [{ workspaceId: `zr~${HOST}~${WORKSPACE}`, title: '', sessionIds: [ID] }], archivedSessionIds: [] })
  b.announce(`zr~${OTHER}~zen-conversation-created`)
  await tick()
  assert.deepEqual(b.opens, [])
  b.announce()
  const accepted = await submit
  assert.equal(accepted.ok, true, accepted.message)
  assert.deepEqual(b.opens, [ID])
  assert.equal(b.posts.length, 1)
  assert.equal(b.timerCount(), 0)
  assert.equal(b.list.count(), 1)
})

test('a catalog refresh can publish the missing summary', async t => {
  const b = await bench(t)
  b.onRefresh(() => b.announce())
  const submit = b.submit()
  b.settle()
  assert.equal((await submit).ok, true)
  assert.deepEqual(b.opens, [ID])
  assert.equal(b.refreshes(), 1)
  assert.equal(b.posts.length, 1)
})

for (const source of ['row', 'binding']) {
  test(`an existing ${source} opens immediately without refreshing`, async t => {
    const b = await bench(t)
    if (source === 'row') b.announce()
    else b.useBinding()
    const submit = b.submit()
    b.settle()
    assert.equal((await submit).ok, true)
    assert.deepEqual(b.opens, [ID])
    assert.equal(b.refreshes(), 0)
  })
}

for (const departure of ['switch Host', 'leave draft', 'close and reopen legacy draft']) {
  test(`${departure} cancels only navigation after a durable receipt`, async t => {
    const b = await bench(t, { legacy: departure === 'close and reopen legacy draft' })
    const submit = b.submit()
    b.settle()
    await tick()
    if (departure === 'switch Host') assert.equal(b.openDraft(OTHER), true)
    else if (departure === 'leave draft') b.cancel()
    else {
      b.panels.set({ activePanelId: null })
      assert.equal(b.openDraft(HOST), true)
    }
    assert.equal((await submit).ok, true)
    b.announce()
    assert.deepEqual(b.opens, [])
    assert.equal(b.posts.length, 1)
    assert.equal(b.storage.has(PENDING), false)
    assert.equal(b.timerCount(), 0)
    assert.equal(b.list.count(), 1)
  })
}

test('archived workspace metadata does not prevent opening a listed session', async t => {
  const b = await bench(t)
  b.workspaces.set({ items: [], archivedSessionIds: [ID] })
  b.announce()
  const submit = b.submit()
  b.settle()
  assert.equal((await submit).ok, true)
  assert.deepEqual(b.opens, [ID])
})

for (const reason of ['timeout', 'navigation error']) {
  test(`${reason} reports accepted creation without permitting a send retry`, async t => {
    const b = await bench(t)
    const submit = b.submit()
    b.settle()
    await tick()
    if (reason === 'timeout') b.expire()
    else { b.failOpen(); b.announce() }
    const result = await submit
    assert.equal(result.ok, true)
    assert.match(result.navigationMessage, /sent/i)
    assert.deepEqual(b.opens, [])
    assert.equal(b.storage.has(PENDING), false)
    assert.equal(b.storage.has(DRAFT), false)
    assert.equal((await b.resume()).ok, false)
    assert.equal(b.posts.length, 1)
    assert.equal(b.timerCount(), 0)
  })
}

test('a definite create rejection reports failure without waiting for navigation', async t => {
  const b = await bench(t)
  const submit = b.submit()
  b.reject('workspace-not-found')
  const result = await submit
  assert.equal(result.ok, false)
  assert.equal(b.storage.has(PENDING), false)
  assert.equal(b.storage.has(DRAFT), true)
  assert.equal(b.posts.length, 1)
  assert.equal(b.refreshes(), 0)
  assert.equal(b.timerCount(), 0)
  b.announce()
  assert.deepEqual(b.opens, [])
})

test('an uncertain create failure still retains the frozen submission identity', async t => {
  const b = await bench(t)
  const submit = b.submit()
  b.reject('offline')
  assert.equal((await submit).ok, false)
  const frozen = JSON.parse(b.storage.get(PENDING))
  assert.equal((await b.resume()).ok, false)
  assert.equal(b.posts.length, 2)
  assert.equal(b.posts[0].request.creationRequestId, frozen.creationRequestId)
  assert.equal(b.posts[1].request.creationRequestId, frozen.creationRequestId)
  assert.equal(b.posts[1].request.requestId, frozen.requestId)
  assert.equal(b.refreshes(), 0)
})
