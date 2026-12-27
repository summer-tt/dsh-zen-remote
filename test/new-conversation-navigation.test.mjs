import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { draftKey } from '../src/client/new-conversation/target.ts'

const HOST = 'b9e78f8e'
const OTHER = 'aabbccdd'
const WORKSPACE = 'workspace'
const ID = `zr~${HOST}~zen-conversation-created`
const MODEL = { provider: 'provider', model: 'model' }
const DRAFT = `dsh.zen.newConversation.${draftKey(HOST, WORKSPACE)}`
const PENDING = `dsh.zen.newConversation.submit.${draftKey(HOST, WORKSPACE)}`
const CREATE = '/_dsh/zen-remote/new-conversation'
const RECENT = 'dsh.zen.newConversation.recentTargets'
const tick = () => new Promise(resolve => setImmediate(resolve))

function memoryIndexedDb(entries = []) {
  const values = new Map(entries)
  return {
    open() {
      const request = {}
      queueMicrotask(() => {
        const db = {
          transaction() {
            const tx = { oncomplete: undefined, onabort: undefined }
            const complete = (result) => {
              const operation = { result }
              queueMicrotask(() => tx.oncomplete?.())
              return operation
            }
            tx.objectStore = () => ({
              get: key => complete(values.get(key)),
              put: (value, key) => { values.set(key, value); return complete(value) },
              delete: key => { values.delete(key); return complete(undefined) },
            })
            return tx
          },
          close() {},
        }
        request.result = db
        request.onsuccess?.()
      })
      return request
    },
  }
}

class TestFileReader {
  result = 'data:image/png;base64,AA=='
  onload
  onerror
  readAsDataURL() { queueMicrotask(() => this.onload?.()) }
}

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
const wiring = wrapped.replace(entry, 'module.exports = { ...__localRequire("./client/new-conversation-wiring.js"), ...__localRequire("./client/new-conversation/NewConversationPanel.js"), ...__localRequire("./client/new-conversation/DraftPermissionPicker.js"), ...__localRequire("./client/new-conversation/NativeRemoteWorkspaceDialog.js") };')

test('shared draft navigation leaves ordinary new-session registration to capable Core and preserves the old Core opener', async t => {
  const current = await bench(t, { nativeDesktopUi: true, registrationOnly: true, allocateBlank: async () => ID })
  assert.equal(current.nativeOpen, undefined)
  const previous = await bench(t, { nativeDesktopUi: true, registrationOnly: true })
  assert.equal(typeof previous.nativeOpen, 'function')
})

test('native allocateBlank keeps authenticated Zen session targets without mounting draft UI', async t => {
  const fingerprint = OTHER + '1'.repeat(56)
  const hosts = [
    { hostId: 'local', displayName: 'Local', state: 'online', peerNodeId: '00000001' },
    { hostId: HOST, displayName: 'Peer', state: 'online', peerNodeId: OTHER, peerFingerprint: fingerprint, supportsWorkspaceAdd: true },
  ]
  let now = Date.now()
  const { services, registrations, nativeOpen, open, dispose } = await bench(t, {
    nativeDesktopUi: true, registrationOnly: true, allocateBlank: async () => ID,
    readSessionHosts: () => [...hosts], clock: class extends Date { static now() { return now } },
  })
  assert.equal(nativeOpen, undefined)
  assert.equal(open, undefined)
  assert.equal(registrations.size, 0)
  const targets = services.get('zenSessionTargets')
  assert.ok(targets, 'native Core must still provide zenSessionTargets')
  await targets.refresh()
  assert.equal(targets.openAddress(OTHER, 'session', fingerprint), `zr~${HOST}~session`)
  assert.equal(targets.openAddress(OTHER, 'session', OTHER + '2'.repeat(56)), undefined)
  assert.equal(targets.locate('local-session', ID), `zr~${OTHER}~zen-conversation-created`)
  assert.equal(targets.hostLabel(ID), 'Peer')
  assert.equal(targets.workspaceHost(HOST)?.displayName, 'Peer')
  assert.equal(targets.workspaceHost(OTHER), undefined)
  assert.equal(targets.workspaceHost('local'), undefined)

  let changed = false
  const unsubscribe = targets.subscribe(() => { changed = true })
  hosts[1] = { ...hosts[1], state: 'revoked' }
  now += 2000 // Advance past the directory refresh throttle.
  await targets.refresh()
  assert.equal(changed, true)
  assert.equal(targets.workspaceHost(HOST), undefined)
  assert.equal(targets.openAddress(OTHER, 'session', fingerprint), undefined)
  unsubscribe()
  dispose()
  assert.equal(services.has('zenSessionTargets'), false)
})

test('native Zen targets follow late and replacement sessionHosts services in Cordis', async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  root.provide('sessions', { allocateBlank: async () => ID })
  let reads = 0
  await bench(t, { root, registrationOnly: true, readSessionHosts: () => { reads++; return [] } })
  const targets = root.get('zenSessionTargets')
  assert.ok(targets)
  assert.equal(reads, 1)
  for (const expected of [2, 3]) {
    const directory = observable([])
    const remove = root.provide('sessionHosts', { directory })
    await tick()
    assert.equal(reads, expected - 1, 'service registration alone must not duplicate a roster request')
    directory.set([])
    await tick()
    assert.equal(reads, expected, 'a directory change must refresh Zen targets')
    await remove()
    await tick()
    assert.equal(directory.count(), 0)
    assert.equal(root.get('zenSessionTargets'), targets)
  }
})

test('native Host changes invalidate Zen routes immediately and ignore stale or post-disposal replies', async t => {
  const directory = observable([])
  const peer = { hostId: HOST, displayName: 'Peer', state: 'online', peerNodeId: OTHER, peerFingerprint: OTHER + '1'.repeat(56) }
  const stale = Promise.withResolvers()
  const late = Promise.withResolvers()
  const replies = [[peer], stale.promise, [], [peer], late.promise]
  const { services, dispose } = await bench(t, {
    registrationOnly: true, allocateBlank: async () => ID, directory, readSessionHosts: () => replies.shift(),
  })
  const targets = services.get('zenSessionTargets')
  assert.ok(targets, 'native Core must still provide zenSessionTargets')
  const address = () => targets.openAddress(OTHER, 'session', peer.peerFingerprint)
  assert.equal(address(), `zr~${HOST}~session`)
  directory.set([])
  assert.equal(address(), undefined)
  directory.set([])
  await tick()
  stale.resolve([peer])
  await tick()
  assert.equal(address(), undefined)

  directory.set([peer])
  await tick()
  assert.equal(address(), `zr~${HOST}~session`)
  directory.set([])
  await tick()
  assert.equal(replies.length, 0)
  dispose()
  assert.equal(directory.count(), 0)
  late.resolve([peer])
  await tick()
  assert.equal(address(), undefined)
})

async function bench(t, {
  legacy = false, permissionOptions = [], defaultPreset, noWorkspace = false, oldHost = false, secondary = false,
  nativeDesktopUi = false, desktop = true, preference, legacyLastHost = HOST, hostsGate, skipOpen = false,
  remoteWorkspaces = async () => [], localInput, remote, catalogRequests = [], locale,
  pendingSubmission, pendingFiles = [], imageSupport = false, controlRequests,
  lang = 'en', registrationOnly = false, allocateBlank, readSessionHosts, directory, clock = Date, root,
} = {}) {
  const posts = []
  const lookups = []
  const opens = []
  const starts = []
  const storage = new Map()
  if (pendingSubmission !== undefined) storage.set(PENDING, JSON.stringify(pendingSubmission))
  const registrations = new Map()
  const services = new Map()
  if (directory) services.set('sessionHosts', { directory })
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
  let nativeOpen
  if (preference !== undefined) storage.set(RECENT, JSON.stringify(preference))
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
    startSession(workspaceId) { starts.push(workspaceId) },
    ...legacy ? {} : {
      registerNewSessionDraft: open => { nativeOpen = open; return () => {} },
      openSessionDraft() {
        navigation?.abort()
        navigation = new AbortController()
        return navigation.signal
      },
    },
  }
  const localScope = {
    key: 'local-blank',
    get: name => name === 'conversation' ? { input: { for: () => ({ state: localInput }) } } : undefined,
  }
  const ctx = {
    locale,
    sessions: {
      list,
      ...(allocateBlank ? { allocateBlank } : {}),
      scope: id => localInput && id === localScope.key ? localScope : undefined,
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
    provide(name, value) { services.set(name, value); return () => services.delete(name) },
    inject(names, setup) {
      if (directory && names.includes('sessionHosts')) setup(ctx)
      if (controlRequests && names.includes('t3ModelPicker')) {
        setup({ effect: ctx.effect, get: () => ({ DraftPicker: () => null }) })
      }
    },
    get: name => name === 'remote' ? remote : name === 'uiWorkspace' ? workspace : name === 'uiSession' ? { current: { value: mainSession === undefined ? undefined : { key: mainSession } } } : services.get(name),
  }
  let timerId = 0
  const timeout = (callback) => { timers.set(++timerId, callback); return timerId }
  const clear = id => { timers.delete(id) }
  const browser = {
    ...(desktop ? { dshDesktop: { isSecondaryWindow: secondary } } : {}),
    __ModuleLoader__: { load({ factory }) {
      const element = (type, props, key) => ({ type, props, key })
      components = api = factory(() => ({ createElement: element, jsx: element, jsxs: element, useState: value => [value, () => {}], useRef: current => ({ current }), useCallback: fn => fn, useMemo: fn => fn(), useId: () => 'test-id', useEffect() {}, useLayoutEffect() {} }))
    } },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: timeout,
    clearTimeout: clear,
  }
  const browserUrl = class extends URL {}
  browserUrl.createObjectURL = file => `blob:${file.name}`
  browserUrl.revokeObjectURL = () => {}
  const response = value => ({ json: async () => ({ ok: true, value }) })
  runInNewContext(wiring, {
    AbortController, AbortSignal, crypto, Date: clock, URL: browserUrl, setTimeout: timeout, clearTimeout: clear,
    FileReader: TestFileReader,
    indexedDB: memoryIndexedDb(pendingFiles),
    window: browser,
    document: { documentElement: { lang }, createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    async fetch(url, init) {
      if (url.endsWith('/session-hosts')) {
        await hostsGate
        if (readSessionHosts) return response(await readSessionHosts())
        return response([HOST, OTHER].map(hostId => ({
          hostId, displayName: hostId, state: 'online', supportsCreateDraft: true,
          ...(imageSupport ? { supportsCreateDraftImages: true } : {}),
        })))
      }
      if (url === CREATE && init === undefined) return response({ lastHost: legacyLastHost })
      const body = JSON.parse(init.body)
      if (url === CREATE) {
        if (body.modelControls && controlRequests) {
          const reply = Promise.withResolvers()
          controlRequests.push({ body, signal: init.signal, reply })
          return response(await reply.promise)
        }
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
      if (body.operation === 'getFavorites') return response({ favorites: [] })
      if (body.operation === 'workspaces') return response(await remoteWorkspaces(body.hostId, init.signal))
      if (body.operation === 'modelCatalog') { catalogRequests.push(body.hostId); return response(catalog) }
      if (body.operation === 'agentPresets') return response({ presets: [] })
      throw new Error(`Unexpected fixture request: ${url}`)
    },
  })
  if (root) {
    await root.plugin({ name: 'zen-targets-fixture', inject: ['sessions'], apply(scope) {
      api.mountNewConversation(scope, nativeDesktopUi)
    } }).await()
    await tick()
    return
  }
  const open = api.mountNewConversation(ctx, nativeDesktopUi)
  const dispose = () => { for (const cleanup of effects.splice(0).reverse()) cleanup?.() }
  t.after(dispose)
  await tick()
  if (registrationOnly) return { nativeOpen, open, services, registrations, dispose }
  const openDraft = hostId => open(`zr~${hostId}~${WORKSPACE}`)
  // `skipOpen` leaves the draft closed: a case that drives the generic desktop
  // opener itself (or needs the roster to stay pending) opens it on its own.
  if (!skipOpen) {
    assert.equal(noWorkspace ? open(undefined, HOST) : openDraft(HOST), true)
    await tick()
  }
  const { actions, hooks: { view } } = registrations.get(legacy ? 'main' : 'conversation.hero.draftComposer').inject()
  const active = registrations.get('conversation.hero.draftTarget')?.inject().hooks.active
  const generation = () => view.getSnapshot().target.generation
  const target = () => view.getSnapshot().target
  return {
    list, workspaces, storage, posts, opens, starts, panels, openDraft, view, actions, generation, lookups, target,
    permissionPicker: props => components.DraftPermissionPicker(props),
    workspaceDialog: props => components.NativeRemoteWorkspaceDialog(props),
    setMain(id) { mainSession = id; list.set({ ...list.getSnapshot() }) },
    renderTarget(id, renderWorkspace, renderNativeTarget) {
      return components.NativeDraftTarget({ useView: select => select(view.getSnapshot()), useActive: select => select(active.getSnapshot()),
        draftAvailable: id === undefined, targetSessionId: id, actions, renderWorkspace, renderNativeTarget })
    },
    composer: () => components.NewConversationComposer({ useView: select => select(view.getSnapshot()), actions }),
    /** The callback handed to `registerNewSessionDraft`: the desktop generic New Conversation entry. */
    nativeOpen: workspaceId => nativeOpen(workspaceId),
    seed(items, archivedSessionIds = []) { workspaces.set({ items: items.map(row => ({ sessionIds: [], ...row })), archivedSessionIds }) },
    /** Publish session rows (`{ id, updatedAt?, blank? }`); remote ids must also be in `ids`, as the Host list reports them. */
    sessions(rows) {
      const byId = Object.fromEntries(rows.map(row => [row.id, { blank: false, updatedAt: 1, ...row }]))
      list.set({ ids: [...list.getSnapshot().ids, ...Object.keys(byId)].filter((id, index, all) => all.indexOf(id) === index), byId: { ...list.getSnapshot().byId, ...byId } })
    },
    recent: () => JSON.parse(storage.get(RECENT) ?? 'null'),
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

const fullControls = {
  speed: { options: ['standard', 'fast'], value: 'standard' },
  contextWindow: { options: [272000, 500000, 872000], value: 272000 },
  efforts: ['low', 'high'],
}

test('opening the draft picker keeps the controls and the selected window throughout catalog refresh', async t => {
  const controlRequests = []
  const { view, actions, target } = await bench(t, { controlRequests })
  const picker = () => view.getSnapshot().modelPicker.props
  controlRequests.at(-1).reply.resolve(fullControls)
  await tick()
  picker().onSelectModelControl('contextWindow', 500000)
  const current = picker()
  const snapshots = []
  const stop = view.subscribe(() => snapshots.push(picker()))
  current.onReload()
  await tick()
  const superseded = controlRequests.at(-1)
  picker().onReload()
  await tick()
  const refresh = controlRequests.at(-1)
  assert.notEqual(refresh, superseded)
  assert.ok(superseded.signal.aborted)
  superseded.reply.reject(new Error('old request failed'))
  await tick()
  assert.ok(snapshots.length > 0)
  for (const snapshot of snapshots) {
    assert.deepEqual(snapshot.modelControls, current.modelControls)
    assert.equal(snapshot.modelControlSelection.contextWindow, 500000)
    assert.equal(typeof snapshot.onSelectModelControl, 'function')
  }
  stop()
  picker().onSelectModelControl('speed', 'fast')
  refresh.reply.resolve(fullControls)
  await tick()
  assert.equal(picker().modelControlSelection.speed, 'fast')
  assert.equal(picker().modelControlSelection.contextWindow, 500000)

  picker().onReload()
  await tick()
  const stale = controlRequests.at(-1)
  actions.onSelectWorkspace('another', target())
  assert.ok(stale.signal.aborted)
  stale.reply.resolve(fullControls)
  await tick()
  assert.equal(picker().modelControls, undefined)
  assert.equal(picker().onSelectModelControl, undefined)
  controlRequests.at(-1).reply.resolve({ efforts: ['low'] })
  await tick()
  assert.equal(picker().modelControls.speed, undefined)
  assert.equal(picker().modelControlSelection, undefined)
})

test('a local catalog changing its default model does not reuse the previous controls', async t => {
  const controlRequests = []
  let model = MODEL
  const remote = { models: { async catalog() {
    return { ok: true, value: { default: model, groups: [{ id: model.provider, models: [{ id: model.model }] }] } }
  } } }
  const b = await bench(t, { controlRequests, remote })
  b.actions.onSelectHost('local')
  await tick()
  const picker = () => b.view.getSnapshot().modelPicker.props
  assert.equal(controlRequests.at(-1).body.hostId, 'local')
  controlRequests.at(-1).reply.resolve(fullControls)
  await tick()
  picker().onReload()
  await tick()
  assert.equal(picker().modelControls.speed.value, 'standard')
  model = { ...MODEL, model: 'another' }
  picker().onReload()
  await tick()
  assert.equal(picker().selection.model, 'another')
  assert.equal(picker().modelControls, undefined)
})

test('draft controls are withdrawn on capability removal, malformed replies, failed reads and submission rejection', async t => {
  const controlRequests = []
  const b = await bench(t, { controlRequests })
  const picker = () => b.view.getSnapshot().modelPicker.props
  for (const result of [{ efforts: ['low'] }, {}, { speed: 'fast' }, new Error('offline')]) {
    controlRequests.at(-1).reply.resolve(fullControls)
    await tick()
    const previous = picker()
    previous.onReload()
    await tick()
    const { reply } = controlRequests.at(-1)
    if (result instanceof Error) reply.reject(result)
    else reply.resolve(result)
    await tick()
    assert.equal(picker().modelControls?.speed, undefined)
    assert.equal(picker().modelControls?.contextWindow, undefined)
    assert.equal(picker().modelControls?.efforts?.[0], result.efforts?.[0])
    if (result.speed || result instanceof Error) assert.equal(picker().onSelectModelControl, undefined)
    previous.onSelectModelControl('speed', 'fast')
    picker().onReload()
    await tick()
  }
  controlRequests.at(-1).reply.resolve(fullControls)
  await tick()
  assert.equal(picker().modelControlSelection, undefined)
  picker().onSelectModelControl('speed', 'fast')
  const submitted = b.submit()
  b.reject('draft-model-controls-rejected')
  assert.equal((await submitted).ok, false)
  assert.equal(picker().modelControls, undefined)
})

test('an edit made during refresh is submitted only if the refreshed options still allow it', async t => {
  for (const next of [{ speed: fullControls.speed }, { ...fullControls, contextWindow: { value: 272000, options: [272000] } }, null]) {
    const controlRequests = []
    const b = await bench(t, { controlRequests })
    const picker = () => b.view.getSnapshot().modelPicker.props
    controlRequests.at(-1).reply.resolve(fullControls)
    await tick()
    picker().onReload()
    await tick()
    picker().onSelectModelControl('speed', 'fast')
    picker().onSelectModelControl('contextWindow', 500000)
    assert.equal(picker().modelControlSelection.contextWindow, 500000)
    if (next === null) controlRequests.at(-1).reply.reject(new Error('offline'))
    else controlRequests.at(-1).reply.resolve(next)
    await tick()
    const submitted = b.submit()
    b.reject('offline')
    await submitted
    assert.deepEqual(b.posts[0].request.modelControls, next === null ? undefined : { speed: 'fast' })
  }
})

test('a window chosen before the first workspace survives only when that workspace confirms it', async t => {
  for (const supported of [true, false]) {
    const controlRequests = []
    const b = await bench(t, { noWorkspace: true, controlRequests })
    const picker = () => b.view.getSnapshot().modelPicker.props
    controlRequests.at(-1).reply.resolve(fullControls)
    await tick()
    picker().onReload()
    await tick()
    picker().onSelectModelControl('contextWindow', 500000)
    b.actions.onSelectWorkspace(WORKSPACE)
    const { reply } = controlRequests.at(-1)
    if (supported) reply.resolve(fullControls)
    else reply.reject(new Error('offline'))
    await tick()
    const submitted = b.submit()
    b.reject('offline')
    await submitted
    assert.deepEqual(b.posts[0].request.modelControls, supported ? { contextWindow: 500000 } : undefined)
  }
})

test('a late controls rejection does not invalidate the next workspace picker', async t => {
  const controlRequests = []
  const b = await bench(t, { controlRequests })
  const picker = () => b.view.getSnapshot().modelPicker.props
  controlRequests.at(-1).reply.resolve(fullControls)
  await tick()
  picker().onSelectModelControl('speed', 'fast')
  const submitted = b.submit()
  b.actions.onSelectWorkspace('another', b.target())
  const latest = controlRequests.at(-1)
  latest.reply.resolve(fullControls)
  await tick()
  b.reject('draft-model-controls-rejected')
  await submitted
  assert.equal(latest.signal.aborted, false)
  assert.equal(picker().modelControls.speed.value, 'standard')
})

test('desktop draft can select a workspace when its merged inventory has no rows for that Host', async t => {
  const delayed = Promise.withResolvers()
  const requests = []
  const benchResult = await bench(t, { noWorkspace: true, nativeDesktopUi: true, remoteWorkspaces: (hostId, signal) => {
    requests.push({ hostId, signal })
    return hostId === HOST ? delayed.promise : [{ workspaceId: WORKSPACE, label: 'Other workspace', path: '/other/workspace' }]
  } })
  const { actions, target, view, workspaces } = benchResult
  assert.equal(workspaces.getSnapshot().items.length, 0)
  assert.equal(requests[0].hostId, HOST)
  actions.onSelectHost(OTHER)
  await tick()
  assert.equal(requests[0].signal.aborted, true)
  delayed.resolve([{ workspaceId: WORKSPACE, label: 'Stale workspace' }])
  await tick()
  assert.equal(view.getSnapshot().workspaces[0].label, 'Other workspace')
  actions.onSelectWorkspace(view.getSnapshot().workspaces[0].workspaceId, target())
  assert.equal(target().workspaceId, WORKSPACE)
  assert.equal(target().hostId, OTHER)
})

test('local rows and remote catalog fallback use the same localized workspace label', async t => {
  const locale = { bind: () => () => '默认工作区', subscribe: () => () => {} }
  const remote = { workspaceId: WORKSPACE, label: 'default-workspace', path: '/remote/default-workspace' }
  const b = await bench(t, { locale, nativeDesktopUi: true, remoteWorkspaces: async () => [remote] })
  assert.equal(b.view.getSnapshot().workspaces[0].label, '默认工作区')
  assert.equal(remote.label, 'default-workspace')
  const web = await bench(t, { locale, desktop: false })
  web.seed([{ workspaceId: 'mine', title: 'default-workspace', path: '/local/default-workspace' }])
  web.actions.onSelectHost('local')
  const [local] = web.view.getSnapshot().workspaces
  assert.equal(local.label, '默认工作区')
  assert.equal(local.path, '/local/default-workspace')
  assert.equal(local.workspaceId, 'mine')
})

test('workspace labels follow the Core locale across host prefixes, renames and live language changes', async t => {
  const name = observable('默认工作区')
  const locale = {
    bind: ns => key => {
      assert.equal(ns, 'common')
      assert.equal(key, 'workspace.defaultName')
      return name.getSnapshot()
    },
    subscribe: name.subscribe,
  }
  const b = await bench(t, { locale, secondary: true })
  const here = `zr~${HOST}~${WORKSPACE}`
  const row = { workspaceId: here, title: `${HOST} · default-workspace`, originalTitle: 'default-workspace' }
  b.seed([row, { workspaceId: `zr~${HOST}~other`, title: 'default-workspace-2' }])
  b.cancel()
  b.setMain(ID)
  const check = expected => {
    let menu
    b.renderTarget(ID, options => { menu = options; return null }, () => assert.fail('expected remote workspace menu'))
    const { target, workspaces } = b.view.getSnapshot()
    const selected = workspaces.find(workspace => workspace.workspaceId === target.workspaceId)
    assert.equal(selected.label, expected)
    assert.equal(menu.workspaceTitle(here, row.title), selected.label)
    assert.equal(selected.displayId, here)
  }
  check('默认工作区')
  assert.equal(b.view.getSnapshot().workspaces[1].label, 'default-workspace-2')
  name.set('Default workspace')
  check('Default workspace')
  b.seed([{ workspaceId: here, title: row.title }])
  check('Default workspace')
  b.seed([{ ...row, originalTitle: 'My project' }])
  check('My project')
  assert.equal(row.originalTitle, 'default-workspace')
})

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

test('a Host Core without first-prompt admission releases pending and keeps the draft for retry', async t => {
  for (const [lang, message] of [['en', /Upgrade DSH Core/], ['zh', /升级该 Host 的 DSH Core/]]) {
    const b = await bench(t, { lang })
    const submit = b.submit()
    b.reject('first-prompt-unsupported')
    const result = await submit
    assert.equal(result.ok, false)
    assert.match(result.message, message)
    assert.equal(b.storage.has(PENDING), false)
    assert.equal(b.storage.has(DRAFT), true)
    assert.equal((await b.resume()).ok, false)
    assert.equal(b.posts.length, 1)
    const again = b.submit()
    const retried = await again
    assert.equal(retried.ok, false)
    assert.equal(b.posts.length, 2)
    assert.notEqual(b.posts[1].request.creationRequestId, b.posts[0].request.creationRequestId)
    assert.equal(b.storage.has(DRAFT), true)
  }
})

for (const [code, en, zh] of [
  ['draft-model-controls-invalid', /model controls changed/i, /模型设置已变更/],
  ['draft-model-controls-unavailable', /could not confirm.*model controls/i, /无法确认.*模型设置/],
]) {
  test(`${code} keeps the frozen submission for a same-ID retry`, async t => {
    for (const [lang, message] of [['en', en], ['zh', zh]]) {
      const b = await bench(t, { lang })
      const submit = b.submit()
      b.reject(code)
      const result = await submit
      assert.equal(result.ok, false)
      assert.match(result.message, message)
      assert.equal(b.storage.has(PENDING), true)
      assert.equal(b.storage.has(DRAFT), true)
      const frozen = JSON.parse(b.storage.get(PENDING))
      const retry = b.resume()
      const second = await retry
      assert.equal(second.ok, false)
      assert.equal(b.posts.length, 2)
      assert.deepEqual(b.posts[1].request, b.posts[0].request)
      assert.equal(b.posts[1].request.creationRequestId, frozen.creationRequestId)
      assert.equal(b.posts[1].request.requestId, frozen.requestId)
      assert.equal(b.storage.has(PENDING), true)
    }
  })
}

test('releases a frozen image retry after the Host rejects image support', async t => {
  const imageId = 'pending-image'
  const file = new File(['image'], 'clipboard.png', { type: 'image/png' })
  const pending = {
    workspaceId: WORKSPACE, text: 'first message', model: MODEL,
    clientTimeZone: 'Asia/Singapore', creationRequestId: 'create-pending', requestId: 'request-pending',
    imageIds: [imageId],
  }
  const b = await bench(t, {
    pendingSubmission: pending,
    pendingFiles: [['create-pending', [{ id: imageId, name: file.name, mediaType: file.type, file }]]],
    imageSupport: true,
  })
  await tick()
  assert.equal(b.view.getSnapshot().pendingImages, true)
  b.actions.onRemoveImage(b.generation(), imageId)
  assert.equal(b.view.getSnapshot().images.length, 1)
  const retry = b.resume()
  b.reject('draft-images-unsupported')
  const retryResult = await retry
  assert.equal(retryResult.ok, false)
  assert.match(retryResult.message, /Check the session list first.*remove the images/)
  assert.equal(b.storage.has(PENDING), false)
  assert.equal(b.view.getSnapshot().pendingImages, false)
  assert.equal(b.view.getSnapshot().images.length, 1)
  b.actions.onRemoveImage(b.generation(), imageId)
  assert.equal(b.view.getSnapshot().images.length, 0)
})

test('the draft image rail and editor keep distinct keys so removing the only image preserves the draft text', async t => {
  const b = await bench(t, { imageSupport: true })
  const text = 'text beside the image'
  b.actions.onTextChange(text)
  b.actions.onPasteImages(b.generation(), [new File(['image'], 'clipboard.png', { type: 'image/png' })])
  const [image] = b.view.getSnapshot().images
  assert.ok(image)
  const parts = () => {
    const found = {}
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit)
      if (node === null || typeof node !== 'object') return
      if (typeof node.props?.onRemove === 'function') found.rail = node
      if (node.props?.className === 'zr-newc-editor') found.editor = node
      visit(node.props?.children)
    }
    visit(b.composer())
    return found
  }
  const mounted = parts()
  assert.ok(mounted.rail)
  assert.ok(mounted.editor)
  assert.notEqual(mounted.rail.key, mounted.editor.key)
  mounted.rail.props.onRemove(image.id)
  assert.equal(b.view.getSnapshot().images.length, 0)
  assert.equal(b.view.getSnapshot().text, text)
  assert.equal(JSON.parse(b.storage.get(DRAFT)).text, text)
  const removed = parts()
  assert.equal(removed.rail, undefined)
  assert.equal(removed.editor.props.children.props.value, text)
})

// The desktop generic opener resumes an unsent draft before falling back to
// the last successful target. Explicit workspace entries take precedence.
const ROW = (hostId, workspaceId, title = workspaceId) => ({ workspaceId: hostId === 'local' ? workspaceId : `zr~${hostId}~${workspaceId}`, title, sessionIds: [] })
const LAST_SENT = { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } }
const UNSENT = '  unfinished\nsecond line  '

async function leaveRemoteDraft(t, hostId = OTHER) {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: LAST_SENT })
  b.seed([ROW(HOST, WORKSPACE), ROW(hostId, 'draft-ws')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  if (hostId !== HOST) b.actions.onSelectHost(hostId)
  b.actions.onSelectWorkspace('draft-ws')
  assert.equal(b.actions.onTextChange(UNSENT), true)
  assert.deepEqual([b.target().hostId, b.target().workspaceId, b.view.getSnapshot().text], [hostId, 'draft-ws', UNSENT])
  b.cancel()
  assert.deepEqual(b.recent(), LAST_SENT)
  return b
}

for (const hostId of [OTHER, HOST]) {
  test(`desktop New resumes the unsent draft on ${hostId === HOST ? 'another workspace of the same Host' : 'another Host'}`, async t => {
    const b = await leaveRemoteDraft(t, hostId)
    assert.equal(b.nativeOpen(), true)
    await tick()
    assert.deepEqual([b.target().hostId, b.target().workspaceId, b.view.getSnapshot().text], [hostId, 'draft-ws', UNSENT])
    assert.deepEqual(b.recent(), LAST_SENT)
  })
}

test('explicit workspace wins over a draft and clearing the draft restores the last successful target', async t => {
  const b = await leaveRemoteDraft(t)
  assert.equal(b.nativeOpen(`zr~${HOST}~${WORKSPACE}`), true)
  await tick()
  assert.deepEqual([b.target().hostId, b.target().workspaceId, b.view.getSnapshot().text], [HOST, WORKSPACE, ''])
  assert.equal(b.nativeOpen(`zr~${OTHER}~draft-ws`), true)
  await tick()
  assert.equal(b.view.getSnapshot().text, UNSENT)
  b.actions.onTextChange('')
  b.cancel()
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.deepEqual([b.target().hostId, b.target().workspaceId, b.view.getSnapshot().text], [HOST, WORKSPACE, ''])
  assert.deepEqual(b.recent(), LAST_SENT)
})

test('a delayed workspace list restores the exact draft without exposing its text in another workspace', async t => {
  const b = await leaveRemoteDraft(t)
  b.seed([ROW(HOST, WORKSPACE), ROW(OTHER, 'unrelated')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.notEqual(b.target().workspaceId, 'unrelated')
  assert.equal(b.view.getSnapshot().text, '')
  b.seed([ROW(HOST, WORKSPACE), ROW(OTHER, 'unrelated'), ROW(OTHER, 'draft-ws')])
  await tick()
  assert.deepEqual([b.target().hostId, b.target().workspaceId, b.view.getSnapshot().text], [OTHER, 'draft-ws', UNSENT])
  assert.deepEqual(b.recent(), LAST_SENT)
})

for (const state of ['unsent', 'cleared', 'sent']) {
  test(`desktop New gives a local blank priority only while its draft is unsent (${state})`, async t => {
    const localInput = observable({ draft: '', attachmentIds: [] })
    const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: LAST_SENT, localInput })
    b.seed([ROW(HOST, WORKSPACE), ROW('local', 'other-local'), { ...ROW('local', 'lws'), sessionIds: ['local-blank'] }])
    b.sessions([{ id: 'local-blank', blank: true }, { id: ID }])
    b.setMain('local-blank')
    localInput.set({ draft: UNSENT, attachmentIds: [] })
    if (state === 'cleared') localInput.set({ draft: '', attachmentIds: [] })
    if (state === 'sent') {
      b.sessions([{ id: 'local-blank', blank: false }])
      // A later successful send in another window changes the fallback.
      b.storage.set(RECENT, JSON.stringify(LAST_SENT))
    }
    b.setMain(ID)
    assert.equal(b.nativeOpen(), true)
    await tick()
    assert.deepEqual(b.starts, state === 'unsent' ? ['lws'] : [])
    if (state !== 'unsent') assert.deepEqual([b.target().hostId, b.target().workspaceId], [HOST, WORKSPACE])
    assert.deepEqual(b.recent(), LAST_SENT)
  })
}

test('the desktop generic opener reuses the remembered remote Host and workspace', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } } })
  b.seed([ROW('local', 'lws', 'Local'), ROW(HOST, WORKSPACE, 'same'), ROW(HOST, 'second')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, WORKSPACE)
  assert.deepEqual(b.starts, [], 'a remembered remote target opens the draft, never the native local default')
})

test('the remembered target is a desktop-shell feature: without the Electron marker the browser preference is neither restored nor written', async t => {
  const before = { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } }
  const b = await bench(t, { nativeDesktopUi: true, desktop: false, skipOpen: true, legacyLastHost: 'local', preference: before })
  b.seed([ROW('local', 'lws', 'Local'), ROW(HOST, WORKSPACE, 'same'), ROW(OTHER, 'other-ws')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, 'local', 'a plain browser page with a fine pointer keeps the plain default instead of restoring the browser preference')
  assert.deepEqual(b.recent(), before)
  b.openDraft(HOST)
  await tick()
  const submit = b.submit()
  b.settle()
  await tick()
  b.seed([ROW(HOST, WORKSPACE, '', [ID])])
  b.announce()
  assert.equal((await submit).ok, true)
  assert.deepEqual(b.recent(), before, 'and a successful submit from such a page does not write it either')
})

test('the desktop generic opener falls back to the legacy Host GET and completes it from the Host\'s most recent conversation', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, legacyLastHost: OTHER })
  const SESSION = (hostId, name) => `zr~${hostId}~${name}`
  b.seed([
    ROW(OTHER, 'first-listed', 'first-listed'),
    { ...ROW(OTHER, 'empty-ws', 'empty-ws'), sessionIds: [SESSION(OTHER, 'blank')] },
    { ...ROW(OTHER, 'archived-ws', 'archived-ws'), sessionIds: [SESSION(OTHER, 'archived')] },
    { ...ROW(OTHER, 'other-ws', 'other-ws'), sessionIds: [SESSION(OTHER, 'old'), SESSION(OTHER, 'recent')] },
    ROW(HOST, WORKSPACE),
  ], [SESSION(OTHER, 'archived')])
  b.sessions([
    { id: SESSION(OTHER, 'recent'), updatedAt: 30 },
    { id: SESSION(OTHER, 'old'), updatedAt: 10 },
    { id: SESSION(OTHER, 'blank'), blank: true, updatedAt: 40 },
    { id: SESSION(OTHER, 'archived'), updatedAt: 50 },
  ])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, OTHER)
  assert.equal(b.target().workspaceId, 'other-ws',
    'the legacy record names only the Host: its most recent non-blank, unarchived conversation decides the workspace, not the first listed one')
  assert.deepEqual(b.starts, [])
})

test('the legacy Host GET leaves a Host without any conversation history unselected', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, legacyLastHost: OTHER })
  b.seed([ROW(HOST, WORKSPACE), ROW(OTHER, 'never-used'), ROW(OTHER, 'also-unused')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, OTHER)
  assert.equal(b.target().workspaceId, undefined, 'a Host the user never worked in has no workspace to restore, and the first listed one is not picked in its place')
  assert.deepEqual(b.starts, [])
})

test('the desktop generic opener keeps the native local default when only local workspaces are remembered', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, legacyLastHost: 'local' })
  b.seed([
    { ...ROW('local', 'lws', 'Local'), createdAt: '2026-11-01T00:00:00Z' },
    { ...ROW('local', 'second', 'Second'), createdAt: '2026-11-02T00:00:00Z' },
  ])
  assert.equal(b.nativeOpen(), true)
  assert.deepEqual(b.starts, ['second'], 'the local default is the most recent local workspace, handed to the native startSession')
})

test('a late local workspace opens through native navigation and is remembered after its first message', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true,
    preference: { lastHost: 'local', workspaces: { local: 'lws', [HOST]: WORKSPACE } } })
  assert.equal(b.nativeOpen(), true)
  assert.deepEqual(b.starts, [])
  b.seed([ROW('local', 'lws')])
  assert.deepEqual(b.starts, ['lws'])
  b.sessions([{ id: 'local-session', blank: true }])
  b.setMain('local-session')
  b.sessions([{ id: 'local-session', blank: false }])
  b.seed([{ ...ROW('local', 'new-local'), sessionIds: ['local-session'] }])
  assert.deepEqual(b.recent(), { lastHost: 'local', workspaces: { local: 'new-local', [HOST]: WORKSPACE } })
  assert.equal(b.nativeOpen(), true)
  assert.deepEqual(b.starts, ['lws', 'new-local'])
})

test('a Host switch restores the workspace last used on that Host, and switching back restores the first', async t => {
  const b = await bench(t, { nativeDesktopUi: true, preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE, [OTHER]: 'other-ws' } } })
  b.seed([ROW(HOST, WORKSPACE), ROW(HOST, 'host-second'), ROW(OTHER, 'other-ws'), ROW(OTHER, 'other-second')])
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, WORKSPACE)
  b.actions.onSelectHost(OTHER)
  await tick()
  assert.equal(b.target().hostId, OTHER)
  assert.equal(b.target().workspaceId, 'other-ws')
  b.actions.onSelectHost(HOST)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, WORKSPACE)
})

test('switching to a Host without a remembered workspace does not guess one from its history', async t => {
  const b = await bench(t, { nativeDesktopUi: true, preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } } })
  const SESSION = `zr~${OTHER}~recent`
  b.seed([ROW(HOST, WORKSPACE), { ...ROW(OTHER, 'other-ws', 'other-ws'), sessionIds: [SESSION] }])
  b.sessions([{ id: SESSION, updatedAt: 30 }])
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, WORKSPACE)
  b.actions.onSelectHost(OTHER)
  await tick()
  assert.equal(b.target().hostId, OTHER)
  assert.equal(b.target().workspaceId, undefined,
    'history completes a Host only for the generic open; a Host switched to by hand without a stored workspace stays unselected')
  b.actions.onSelectHost(HOST)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, WORKSPACE, 'the Host the user came back to still restores its own stored workspace')
})

test('an explicit workspace entry takes precedence over the remembered target', async t => {
  const b = await bench(t, { nativeDesktopUi: true, preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } } })
  b.seed([ROW(HOST, WORKSPACE), ROW(HOST, 'picked'), ROW(OTHER, 'other-ws')])
  assert.equal(b.openDraft(HOST), true)
  assert.equal(b.target().workspaceId, WORKSPACE)
  assert.equal(b.nativeOpen(`zr~${HOST}~picked`), true)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, 'picked')
  assert.equal(b.nativeOpen(`zr~${OTHER}~other-ws`), true)
  await tick()
  assert.equal(b.target().hostId, OTHER)
  assert.equal(b.target().workspaceId, 'other-ws', 'an explicit remote workspace entry switches the Host too')
  assert.deepEqual(b.recent(), { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } },
    'explicit entries do not write the preference; only a successful submit does')
})

test('a remembered workspace missing from the inventory stays unselected instead of picking another', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: { lastHost: HOST, workspaces: { [HOST]: 'gone-ws' } } })
  b.seed([ROW(HOST, WORKSPACE), ROW(HOST, 'second')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, undefined)
  assert.equal(b.view.getSnapshot().workspaces.length, 2, 'the picker still lists what the Host has, for the user to choose')
  assert.deepEqual(b.starts, [])
})

test('a delayed workspace inventory preselects the remembered workspace when it arrives', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } } })
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, undefined, 'nothing to preselect from an empty inventory')
  b.seed([ROW(HOST, 'second'), ROW(HOST, WORKSPACE, 'same')])
  await tick()
  assert.equal(b.target().workspaceId, WORKSPACE)
})

test('a delayed workspace inventory never overrides a manual selection', async t => {
  const before = { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } }
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: before })
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().workspaceId, undefined)
  b.actions.onSelectWorkspace('picked')
  await tick()
  assert.equal(b.target().workspaceId, 'picked')
  b.seed([ROW(HOST, WORKSPACE), ROW(HOST, 'picked')])
  await tick()
  assert.equal(b.target().workspaceId, 'picked')
  assert.deepEqual(b.recent(), before, 'a manual pick is not a successful submit and leaves the preference as it was')
})

test('a late workspace does not replace text entered while the workspace was loading', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true,
    preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } } })
  assert.equal(b.nativeOpen(), true)
  await tick()
  b.actions.onTextChange('text typed while loading')
  b.seed([ROW(HOST, WORKSPACE)])
  assert.equal(b.target().workspaceId, undefined)
  assert.equal(b.view.getSnapshot().text, 'text typed while loading')
  b.actions.onSelectWorkspace(WORKSPACE)
  assert.equal(b.view.getSnapshot().text, 'text typed while loading')
  const sending = b.submit()
  b.announce()
  b.settle()
  assert.equal((await sending).ok, true)
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().workspaceId, WORKSPACE)
  assert.equal(b.view.getSnapshot().text, '')
})

test('a delayed Host roster still restores the remembered remote target', async t => {
  const gate = Promise.withResolvers()
  const b = await bench(t, { nativeDesktopUi: true, hostsGate: gate.promise, skipOpen: true, preference: { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } } })
  b.seed([ROW('local', 'lws', 'Local'), ROW(HOST, WORKSPACE)])
  assert.equal(b.nativeOpen(), true)
  assert.equal(b.view.getSnapshot().directory.phase, 'pending')
  gate.resolve()
  await tick()
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, WORKSPACE)
  assert.deepEqual(b.starts, [])
})

test('a successful remote submit persists the preference even when navigation was superseded', async t => {
  const b = await bench(t, { nativeDesktopUi: true })
  const submit = b.submit()
  b.settle()
  assert.equal(b.openDraft(OTHER), true, 'the user switched Host before the receipt could open the conversation')
  await tick()
  assert.equal((await submit).ok, true)
  assert.deepEqual(b.opens, [])
  assert.deepEqual(b.recent(), { lastHost: HOST, workspaces: { [HOST]: WORKSPACE } })
})

test('a successful remote submit merges the new Host into the existing per-Host workspace records', async t => {
  const b = await bench(t, { nativeDesktopUi: true, preference: { lastHost: OTHER, workspaces: { [OTHER]: 'other-ws', [HOST]: 'stale-ws' } } })
  const submit = b.submit()
  b.settle()
  await tick()
  b.seed([ROW(HOST, WORKSPACE, '', [ID])])
  b.announce()
  assert.equal((await submit).ok, true)
  assert.deepEqual(b.recent(), { lastHost: HOST, workspaces: { [OTHER]: 'other-ws', [HOST]: WORKSPACE } })
})

test('a rejected remote submit does not touch the preference', async t => {
  const before = { lastHost: OTHER, workspaces: { [OTHER]: 'other-ws' } }
  const b = await bench(t, { nativeDesktopUi: true, preference: before })
  const submit = b.submit()
  b.reject('workspace-not-found')
  assert.equal((await submit).ok, false)
  assert.deepEqual(b.recent(), before)
})

test('a preference naming a Host without a workspace record stays unselected whatever the inventory holds', async t => {
  const b = await bench(t, { nativeDesktopUi: true, skipOpen: true, preference: { lastHost: HOST, workspaces: {} } })
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.equal(b.target().hostId, HOST)
  assert.equal(b.target().workspaceId, undefined)
  b.seed([ROW(HOST, WORKSPACE), ROW(HOST, 'second')])
  await tick()
  assert.equal(b.target().workspaceId, undefined, 'no stored record for the Host means nothing to restore; the first listed workspace is not chosen in its place')
  assert.equal(b.view.getSnapshot().workspaces.length, 2, 'the picker still offers the Host\'s workspaces for a manual choice')
})


test('rc.2 draft reads models.catalog for local choices and requests a remote catalog by Host ID', async t => {
  let localReads = 0
  const catalogRequests = []
  const local = { provider: 'local-provider', model: 'local-model' }
  const remote = { models: { async catalog() {
    localReads++
    return { ok: true, value: { default: local, groups: [{ id: local.provider, models: [{ id: local.model }] }] } }
  } } }
  const b = await bench(t, { nativeDesktopUi: true, desktop: false, skipOpen: true, legacyLastHost: 'local', remote, catalogRequests })
  b.seed([ROW('local', 'lws', 'Local'), ROW(HOST, WORKSPACE, 'remote')])
  assert.equal(b.nativeOpen(), true)
  await tick()
  assert.ok(localReads > 0)
  assert.deepEqual(catalogRequests, [])
  assert.deepEqual(b.view.getSnapshot().selection, local)
  const reads = localReads
  b.openDraft(HOST)
  await tick()
  assert.deepEqual([...new Set(catalogRequests)], [HOST])
  assert.equal(localReads, reads)
  assert.deepEqual(b.view.getSnapshot().selection, MODEL)
})

test('rc.2 remote workspace uses the directory.browser.dialog Factory and its supplied actions', async t => {
  const b = await bench(t, { skipOpen: true })
  const signal = new AbortController().signal
  const calls = []
  let props
  b.workspaceDialog({
    host: HOST, zh: false, available: true, onClose: () => calls.push('closed'),
    actions: {
      async list(path, abort) { calls.push(['list', path, abort]) },
      async createDirectory(path, name) { calls.push(['create', path, name]) },
      async add(path) { calls.push(['add', path]) },
    },
    renderFactorySlot(name, input, options) {
      assert.equal(name, 'directory.browser.dialog')
      props = input
      assert.ok(options.fallback)
    },
  })
  assert.equal(props.open, true)
  assert.equal(props.busy, false)
  await props.listDirectory('/remote', signal)
  await props.createDirectory('/remote', 'new')
  props.onOpen('/remote/new')
  props.onOpen('/remote/duplicate')
  await tick()
  assert.deepEqual(calls, [['list', '/remote', signal], ['create', '/remote', 'new'], ['add', '/remote/new'], 'closed'])
})
