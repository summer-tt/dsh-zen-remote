const assert = require('node:assert/strict')
const { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { test } = require('node:test')
const { createServer } = require('node:http')
const { createRelayHandler } = require('../lib/relay-server.js')
const { installIntercept } = require('../lib/intercept.js')
const { createNewConversationRoute, NEW_CONVERSATION_ROUTE } = require('../lib/new-conversation-routes.js')
const { createDraftSkillCandidates } = require('../lib/new-conversation/draft-skill-candidates.js')
const { createDraftFileCandidates } = require('../lib/new-conversation/draft-file-candidates.js')
const { RelayError } = require('../lib/relay-client.js')
const { toVirtual } = require('../lib/virtual-id.js')
const { createShareStore } = require('../lib/share-store.js')
const { encodeSessionReferenceUri } = require('../lib/session-reference.js')
const { SERVER_ID, READY, createControllableRelay, createMergeGateway, flushAsync, readSome, waitUntil } = require('./helpers/intercept-harness.cjs')

const modulePromise = import('../lib/new-conversation/index.js')
const selection = { provider: 'test', model: 'picked', reasoningEffort: 'high' }
const request = {
  workspaceId: 'workspace-1', creationRequestId: 'create-1', requestId: 'prompt-1',
  model: selection, text: '  First message  ',
}

const screenshot = {
  type: 'image', mediaType: 'image/png', name: 'screenshot.png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWOQlJQEAACaAEy6nTjCAAAAAElFTkSuQmCC',
}

async function fixture(t, { journalSubdir = '' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'zr-conversation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const journalDirectory = join(directory, journalSubdir)
  const { NewConversationHost } = await modulePromise
  const log = []
  const stored = new Map()
  const live = new Map()
  const admitted = []
  const prompts = []
  const chains = new Map()
  const modelControlsValues = {
    speed: { options: ['standard', 'fast'], value: 'fast' },
    contextWindow: { options: [272000, 500000], value: 500000 },
  }
  const currentModel = { provider: 'other', model: 'default' }
  const workspace = {
    path: directory,
    sessionIds: [],
    attachSession: async (id) => { workspace.sessionIds.push(id); log.push(['attach', id]) },
  }
  function remoteError(code, details, cause) {
    return Object.assign(new Error(code), {
      isDSHRemoteError: true,
      code,
      ...(details === undefined ? {} : { details }),
      ...(cause === undefined ? {} : { cause }),
    })
  }

  function sessionFor(input) {
    let model = input.initialModelSelection
    const session = {
      header: {
        id: input.sessionId,
        cwd: workspace.path,
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      },
      events: [{ type: 'model/selection', data: model }],
      get seq() { return session.events.length },
      async readEvents() { return session.events },
      model: {
        current: () => model,
        select(value) {
          model = value
          session.events.push({ type: 'model/selection', data: value })
        },
      },
    }
    return session
  }
  function inOrder(id, operation) {
    const prior = chains.get(id) ?? Promise.resolve()
    const result = prior.then(operation)
    const settled = result.then(() => undefined, () => undefined)
    chains.set(id, settled)
    settled.then(() => { if (chains.get(id) === settled) chains.delete(id) })
    return result
  }
  async function admitFirstPrompt(input, hooks = {}) {
    return inOrder(input.sessionId, async () => {
      admitted.push(input)
      log.push(['admit', input])
      await hooks.authorize?.()
      if (prompts.some(prompt => prompt.sessionId === input.sessionId && prompt.requestId === input.prompt.requestId)) {
        if (!workspace.sessionIds.includes(input.sessionId)) throw remoteError('session/reuse-conflict')
        await hooks.authorize?.()
        log.push(['replayed', input.sessionId])
        return { sessionId: input.sessionId, accepted: true, replayed: true }
      }
      let session = stored.get(input.sessionId)
      if (session !== undefined && (session.header.cwd !== workspace.path || session.header.agentPreset !== input.agentPreset)) {
        throw remoteError('session/reuse-conflict')
      }
      if (session === undefined) session = sessionFor(input)
      if (!live.has(input.sessionId)) {
        await hooks.beforePublish?.(session)
        stored.set(input.sessionId, session)
        live.set(input.sessionId, session)
        log.push(['publish', input.sessionId])
      }
      await hooks.authorize?.()
      if (!workspace.sessionIds.includes(input.sessionId)) {
        try { await workspace.attachSession(input.sessionId) } catch (cause) {
          throw remoteError('session/workspace-attach-failed', { sessionId: input.sessionId, workspaceId: input.workspaceId }, cause)
        }
      }
      await hooks.authorize?.()
      await hooks.beforePrompt?.(session)
      await hooks.authorize?.()
      const prompt = {
        sessionId: input.sessionId, requestId: input.prompt.requestId, content: input.prompt.content,
        ...(input.prompt.clientTimeZone === undefined ? {} : { clientTimeZone: input.prompt.clientTimeZone }),
      }
      prompts.push(prompt)
      session.events.push({ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: input.prompt.requestId } }] } })
      log.push(['prompt', input.initialModelSelection, prompt])
      return { sessionId: input.sessionId, accepted: true, replayed: false }
    })
  }
  const connectionService = {
    createSharedFetchHandler(channel) {
      assert.equal(channel, '/api')
      return {
        fetch: async (request) => {
          const url = new URL(request.url)
          assert.equal(request.method, 'GET')
          assert.equal(url.pathname, '/api/magpie-session-controls')
          assert.ok(url.searchParams.get('sessionId'))
          assert.equal(url.searchParams.get('provider'), selection.provider)
          assert.equal(url.searchParams.get('model'), selection.model)
          return Response.json({ ok: true, value: modelControlsValues })
        },
      }
    },
  }
  const services = {
    workspaceRegistry: { get: (id) => (id === request.workspaceId ? workspace : undefined), archivedSessionIds: [] },
    fs: { resolve: async (path) => path, processPath: (target) => target },
    llm: {
      listModels: async (provider) => (provider === selection.provider ? [{ id: selection.model }] : []),
      resolveCallConfig: async (model) => assert.deepEqual(model, selection),
    },
    sessionPersistence: { stat: async (id) => stored.get(id) },
    agentPresets: { resolve: async (id) => ({ id: id ?? 'default-preset' }) },
    agentDefaultModel: { currentSelection: () => currentModel, saveSelection: () => assert.fail('updated Host default') },
    sessionController: { admitFirstPrompt },
    connection: connectionService,
  }
  const newHost = () => new NewConversationHost({
    get: (key) => services[key], journalDirectory,
  })
  return {
    directory, journalDirectory, log, stored, live, admitted, prompts, currentModel, workspace, services, newHost, remoteError,
    modelControlsValues, connectionService,
  }
}

test('draft controls describe defaults without a Session and initialize explicit values before the first prompt', async (t) => {
  const { newHost, log, services, live, admitted } = await fixture(t)
  const selected = { contextWindow: 500000, speed: 'fast' }
  const defaults = { contextWindow: { options: [272000, 500000], value: 272000 }, speed: { options: ['standard', 'fast'], value: 'standard' } }
  const applied = new Map()
  services.magpieDraftModelControls = {
    describe(address) { assert.deepEqual(address, { provider: selection.provider, model: selection.model }); return defaults },
    validate({ controls }) { assert.deepEqual(controls, selected); log.push(['validate controls']) },
    initialize({ sessionId, controls }) {
      log.push(['initialize controls', sessionId]); assert.equal(live.has(sessionId), false)
      applied.set(sessionId, controls)
    },
  }
  const host = newHost()
  const address = { provider: selection.provider, model: selection.model, agentPreset: 'chosen' }
  assert.deepEqual(await host.describeModelControls(address), defaults)
  assert.deepEqual(await host.describeModelControls({ ...address, workspaceId: request.workspaceId }), defaults)
  await assert.rejects(host.describeModelControls({ ...address, workspaceId: 'missing' }), { code: 'workspace-not-found' })
  assert.deepEqual(log, [])
  const payload = { ...request, agentPreset: 'chosen', modelControls: selected }
  const first = await host.submit('owner', payload)
  const id = first.sessionId
  assert.deepEqual(await newHost().submit('owner', { ...payload, modelControls: { speed: 'fast', contextWindow: 500000 } }), first)
  await assert.rejects(newHost().submit('owner', { ...payload, modelControls: { speed: 'standard' } }), { code: 'creation-conflict' })
  const names = log.map(([name]) => name)
  assert.equal(names.filter(name => name === 'initialize controls').length, 1)
  assert.equal(names.filter(name => name === 'prompt').length, 1)
  assert.deepEqual(applied.get(id), selected)
  assert.deepEqual(live.get(id).model.current(), selection)
  assert.deepEqual(admitted.map(input => input.initialModelSelection), [selection])
  assert.ok(names.indexOf('validate controls') < names.indexOf('initialize controls'))
  assert.ok(names.indexOf('initialize controls') < names.indexOf('publish'))
  assert.ok(names.indexOf('publish') < names.indexOf('prompt'))
})

test('a failed controls seed keeps the reservation and retries before publishing or prompting', async (t) => {
  const { newHost, log, services, admitted } = await fixture(t)
  let writes = 0
  services.magpieDraftModelControls = {
    describe() { return {} }, validate() {},
    initialize() { if (++writes === 1) throw new Error('write failed') },
  }
  const payload = { ...request, modelControls: { speed: 'fast' } }
  await assert.rejects(newHost().submit('owner', payload), /write failed/)
  assert.equal(log.some(([name]) => name === 'prompt' || name === 'attach' || name === 'publish'), false)
  const { sessionId } = await newHost().submit('owner', payload)
  assert.equal(admitted.length, 2)
  assert.deepEqual(log.filter(([name]) => name === 'publish'), [['publish', sessionId]])
  assert.equal(log.filter(([name]) => name === 'prompt').length, 1)
  assert.equal(writes, 2)
})

test('invalid draft settings and older Magpie installs cannot enqueue a prompt with silently discarded settings', async (t) => {
  const { newHost, log, services, directory } = await fixture(t)
  const payload = { ...request, modelControls: { speed: 'fast' } }
  assert.deepEqual(await newHost().describeModelControls({ provider: selection.provider, model: selection.model }), {})
  await assert.rejects(newHost().submit('owner', payload), { code: 'draft-model-controls-unsupported' })
  services.magpieDraftModelControls = {
    describe() { return {} },
    validate() { throw Object.assign(new Error('invalid choices'), { code: 'draft-model-controls-invalid' }) },
    initialize() { assert.fail('cannot initialize') },
  }
  await assert.rejects(newHost().submit('owner', payload), { code: 'draft-model-controls-rejected' })
  assert.deepEqual(await readdir(directory), [])
  assert.deepEqual(log, [])
  assert.match((await newHost().submit('owner', request)).sessionId, /^zen-conversation-/u)
})

test('an explicit permission is validated and applied before the first prompt, including retries', async (t) => {
  const { services, newHost, log, live, admitted } = await fixture(t)
  const { createDraftPermissionPolicy } = require('../lib/new-conversation/draft-permissions.js')
  const presets = new WeakMap()
  const alias = 'custom-full'
  const known = ['read-only', 'workspace-write', 'danger-full-access', alias]
  const hostPresets = {
    catalog: () => ({ options: known.map(value => ({ value, name: value })) }),
    resolve: value => {
      const sandbox = value === alias ? 'danger-full-access' : value
      return { sandbox, approval: sandbox === 'danger-full-access' ? 'never' : 'ask' }
    },
    set(session, preset) { presets.set(session, preset); log.push(['permission', preset]) },
    current: session => presets.get(session) ?? 'danger-full-access',
  }
  const policy = createDraftPermissionPolicy(() => hostPresets, id => services.workspaceRegistry.get(id) !== undefined)
  const mode = 'read-only'
  const input = { ...request, permissionPreset: mode }
  const host = newHost()
  const opts = { resolvePermission: (workspaceId, preset) => policy.resolve('device-1', workspaceId, preset) }
  await assert.rejects(host.submit('device-1', { ...input, permissionPreset: 'unknown' }, opts), { code: 'draft-permission-denied' })
  assert.deepEqual(log, [])
  const catalog = { options: known.map(value => ({ value, name: value, ...(value === alias ? { fullAccess: true } : {}) })) }
  assert.equal((await policy.resolve('device-1', request.workspaceId, alias)).fullAccess, true)
  assert.deepEqual(await policy.catalog('device-1', request.workspaceId), catalog)
  assert.deepEqual(await policy.catalog('device-2', request.workspaceId), catalog)
  await assert.rejects(policy.catalog('device-1', 'other-workspace'), { code: 'workspace-not-found' })
  await assert.rejects(policy.resolve('', request.workspaceId, mode), { code: 'forbidden' })
  const admit = services.sessionController.admitFirstPrompt
  const reviewed = []
  services.sessionController.admitFirstPrompt = (input, hooks) => admit(input, {
    authorize: () => hooks.authorize(),
    beforePublish: async session => {
      await hooks.beforePublish(session)
      assert.equal(hostPresets.current(session), mode)
      reviewed.push('beforePublish')
    },
    beforePrompt: async session => {
      assert.equal(hostPresets.current(session), mode)
      await hooks.beforePrompt(session)
      assert.equal(hostPresets.current(session), mode)
      reviewed.push('beforePrompt')
    },
  })
  const result = await host.submit('device-1', input, opts)
  assert.equal(result.sessionId, admitted[0].sessionId)
  assert.deepEqual(reviewed, ['beforePublish', 'beforePrompt'])
  assert.equal(hostPresets.current(live.get(result.sessionId)), mode)
  assert.deepEqual(await host.submit('device-1', input, opts), result)
  assert.deepEqual(reviewed, ['beforePublish', 'beforePrompt'])
  assert.ok(log.findIndex(([op]) => op === 'permission') < log.findIndex(([op]) => op === 'publish'))
  assert.ok(log.findIndex(([op]) => op === 'permission') < log.findIndex(([op]) => op === 'prompt'))
  assert.equal(log.filter(([op]) => op === 'prompt').length, 1)
  assert.equal(log.filter(([op]) => op === 'permission').length, 1)
  await assert.rejects(host.submit('device-1', request, opts), { code: 'creation-conflict' })
  services.sessionController.admitFirstPrompt = admit
  const legacy = await host.submit('device-1', { ...request, creationRequestId: 'legacy' }, opts)
  assert.equal(hostPresets.current(live.get(legacy.sessionId)), 'danger-full-access')
  assert.equal(log.filter(([op]) => op === 'permission').length, 1)
  assert.equal(log.filter(([op]) => op === 'prompt').length, 2)
})

test('validates wire fields, including non-empty text and no caller-selected Session ID', async () => {
  const { parseNewConversationRequest, isManagedConversation } = await modulePromise
  assert.deepEqual(parseNewConversationRequest(request), request)
  for (const extra of [{ sessionId: 'user-selected' }, { text: '   ' }, { clientTimeZone: '+02:00' }, { clientTimeZone: 'Mars/Olympus' }, { model: { ...selection, injected: true } }]) {
    assert.throws(() => parseNewConversationRequest({ ...request, ...extra }), { code: 'bad-request' })
  }
  assert.equal(isManagedConversation('zen-conversation-11111111-1111-4111-8111-111111111111'), true)
  assert.equal(isManagedConversation('zen-conversation-11111111-1111-4111-8111-111111111111\n'), false)
  assert.equal(isManagedConversation('zen-conversation-11111111-1111-1111-1111-111111111111'), false)
})

test('validates draft images without accepting caller-supplied attachment references', async () => {
  const { parseNewConversationRequest } = await modulePromise
  const imageOnly = { ...request, text: '', images: [screenshot] }
  assert.deepEqual(parseNewConversationRequest(imageOnly), imageOnly)
  assert.deepEqual(parseNewConversationRequest({ ...request, images: [] }), request)
  for (const images of [null, [null], [{ ...screenshot, data: '' }], [{ ...screenshot, data: 'ab==' }],
    [{ ...screenshot, mediaType: 'image/svg+xml' }], [{ ...screenshot, receiptId: 'foreign' }], Array(21).fill(screenshot)]) {
    assert.throws(() => parseNewConversationRequest({ ...request, images }), { code: 'bad-request' })
  }
})

test('a model that rejects images is detected before reserving a Session', async (t) => {
  const { services, stored, admitted, newHost } = await fixture(t)
  services.llm.resolveModelInfo = async () => ({ inputModalities: ['text'] })
  await assert.rejects(newHost().submit('owner', { ...request, images: [screenshot] }), { code: 'draft-model-no-images' })
  assert.equal(stored.size, 0)
  assert.equal(admitted.length, 0)
  await newHost().submit('owner', request)
  assert.equal(stored.size, 1)
})

test('submits only through Host-only admission with the reserved identity, model, preset, and prompt, then shares after acceptance', async (t) => {
  const { directory, log, stored, live, admitted, currentModel, workspace, newHost, services } = await fixture(t)
  for (const unavailable of ['agents', 'sessions', 'sessionQuery']) assert.equal(services[unavailable], undefined)
  const host = newHost()
  const options = { confirmShare: (sessionId, state) => { log.push(['share', sessionId, state]) } }
  const payload = { ...request, agentPreset: 'custom', clientTimeZone: 'Asia/Shanghai' }
  const [first, duplicate] = await Promise.all([host.submit('device-1', payload, options), host.submit('device-1', payload, options)])
  assert.deepEqual(first, duplicate)
  const id = first.sessionId
  assert.equal(host.isManaged(id), true)
  assert.equal(stored.get(id).header.agentPreset, 'custom')
  assert.equal(stored.get(id).header.cwd, directory)
  assert.deepEqual(admitted.map(({ sessionId, workspaceId, agentPreset, initialModelSelection, prompt }) => ({
    sessionId, workspaceId, agentPreset, initialModelSelection, prompt,
  })), [{
    sessionId: id, workspaceId: request.workspaceId, agentPreset: 'custom', initialModelSelection: selection,
    prompt: { requestId: request.requestId, content: [{ type: 'text', text: request.text }], clientTimeZone: 'Asia/Shanghai' },
  }])
  assert.deepEqual(log.map(event => event[0]), ['admit', 'publish', 'attach', 'prompt', 'share', 'share'])
  assert.deepEqual(log.find(event => event[0] === 'prompt'), ['prompt', selection, {
    sessionId: id, requestId: request.requestId, content: [{ type: 'text', text: request.text }], clientTimeZone: 'Asia/Shanghai',
  }])
  assert.deepEqual(log.slice(-2), [['share', id, 'initial'], ['share', id, 'confirmed']])
  assert.deepEqual(currentModel, { provider: 'other', model: 'default' })
  assert.deepEqual(live.get(id).model.current(), selection)
  assert.deepEqual(workspace.sessionIds, [id])
  const journalFile = (await readdir(directory)).find(file => file.endsWith('.json'))
  assert.ok(journalFile)
  const manifest = await readFile(join(directory, journalFile), 'utf8')
  assert.ok(!manifest.includes(request.text) && !manifest.includes('device-1') && !manifest.includes('Asia/Shanghai'))
  await assert.rejects(host.submit('device-1', { ...payload, text: 'different' }), { code: 'creation-conflict' })
  const other = await host.submit('device-2', payload)
  assert.notEqual(other.sessionId, id)
  assert.equal(admitted.length, 2)
})

test('rejects unauthorized or unavailable input before reserving a Session', async (t) => {
  const { directory, stored, admitted, newHost, services } = await fixture(t)
  const host = newHost()
  await assert.rejects(host.submit('device-1', request, { authorize: () => { throw new Error('no longer authorized') } }), /no longer authorized/)
  await assert.rejects(host.submit('device-1', { ...request, workspaceId: 'missing' }), { code: 'workspace-not-found' })
  await assert.rejects(host.submit('device-1', { ...request, model: { ...selection, model: 'missing' } }), { code: 'model-unavailable' })
  const resolveCallConfig = services.llm.resolveCallConfig
  services.llm.resolveCallConfig = async () => { throw new Error('adapter refused the model') }
  await assert.rejects(host.submit('device-1', { ...request, creationRequestId: 'bad-config' }), { code: 'model-unavailable' })
  services.llm.resolveCallConfig = resolveCallConfig
  services.agentPresets.resolve = async () => { throw new Error('missing preset') }
  await assert.rejects(host.submit('device-1', { ...request, creationRequestId: 'bad-preset', agentPreset: 'gone' }), { code: 'preset-unavailable' })
  services.agentPresets.resolve = async () => ({ id: 'broken-preset', broken: 'missing files' })
  await assert.rejects(host.submit('device-1', { ...request, creationRequestId: 'broken-preset', agentPreset: 'broken' }), { code: 'preset-unavailable' })
  assert.equal(stored.size, 0)
  assert.equal(admitted.length, 0)
  assert.deepEqual(await readdir(directory), [])
})

test('resumes the same reservation after a partial publish and attachment failure without a duplicate prompt', async (t) => {
  const { directory, log, live, stored, admitted, prompts, workspace, services, newHost } = await fixture(t)
  let beforePublish = 0
  let beforePrompt = 0
  const admit = services.sessionController.admitFirstPrompt
  services.sessionController.admitFirstPrompt = (input, hooks) => admit(input, {
    authorize: hooks.authorize,
    beforePublish: async session => { beforePublish++; await hooks.beforePublish(session) },
    beforePrompt: async session => { beforePrompt++; await hooks.beforePrompt(session) },
  })
  const attach = workspace.attachSession
  workspace.attachSession = async () => { throw new Error('attach failed') }
  const host = newHost()
  await assert.rejects(host.submit('device-1', request), { status: 503, code: 'persistence-unavailable' })
  const [id] = stored.keys()
  assert.equal(live.has(id), true)
  assert.deepEqual(workspace.sessionIds, [])
  assert.deepEqual([beforePublish, beforePrompt, prompts.length], [1, 0, 0])
  const files = await readdir(directory)
  assert.ok(files.some(file => file.endsWith('.json')))
  assert.equal(files.some(file => file.endsWith('.prompt')), false)
  workspace.attachSession = attach
  assert.deepEqual(await host.submit('device-1', request), { sessionId: id })
  assert.equal(admitted.length, 2)
  assert.deepEqual([beforePublish, beforePrompt, prompts.length], [1, 1, 1])
  assert.deepEqual(log.filter(([name]) => name === 'publish'), [['publish', id]])
  assert.equal(stored.size, 1)
  assert.deepEqual(workspace.sessionIds, [id])
})

test('recovers a durable Core receipt after losing the response and uses the recorded share state', async (t) => {
  const { log, stored, live, admitted, prompts, workspace, services, newHost } = await fixture(t)
  const base = services.sessionController.admitFirstPrompt
  let calls = 0
  services.sessionController.admitFirstPrompt = async (input, hooks) => {
    calls++
    if (calls === 1) {
      await base(input, hooks)
      throw new Error('Lost response')
    }
    return base(input, hooks)
  }
  const host = newHost()
  await assert.rejects(host.submit('device-1', request), /Lost response/)
  const [id] = stored.keys()
  assert.deepEqual([prompts.length, admitted.length], [1, 1])
  assert.equal(live.has(id), true)
  let shareState
  await assert.rejects(host.submit('device-1', request, { confirmShare: (sessionId, state) => {
    assert.equal(sessionId, id)
    shareState = state
    throw new Error('Unsure whether share landed')
  } }), /Unsure whether share landed/)
  assert.equal(shareState, 'initial')
  assert.deepEqual([calls, prompts.length], [2, 1])
  assert.deepEqual(log.filter(([event]) => event === 'replayed'), [['replayed', id]])
  assert.deepEqual(await host.submit('device-1', request, { confirmShare: (sessionId, state) => {
    assert.equal(sessionId, id)
    assert.equal(state, 'recovering')
  } }), { sessionId: id })
  await assert.rejects(host.submit('device-1', request, { confirmShare: (_sessionId, state) => {
    assert.equal(state, 'confirmed')
    throw new Error('Share revoked')
  } }), /Share revoked/)
  assert.equal(calls, 2)
  assert.equal(prompts.length, 1)
  assert.deepEqual(workspace.sessionIds, [id])
  assert.deepEqual(log.filter(event => event[0] === 'prompt').map(([, , prompt]) => prompt), [
    { sessionId: id, requestId: request.requestId, content: [{ type: 'text', text: request.text }] },
  ])
})

test('image-only submission reuses the accepted request ID after a lost response', async (t) => {
  const { log, stored, admitted, prompts, services, newHost } = await fixture(t)
  const payload = { ...request, text: '', images: [screenshot] }
  const base = services.sessionController.admitFirstPrompt
  let calls = 0
  services.sessionController.admitFirstPrompt = async (input, hooks) => {
    calls++
    if (calls === 1) {
      await base(input, hooks)
      throw new Error('Lost response')
    }
    return base(input, hooks)
  }
  const host = newHost()
  await assert.rejects(host.submit('owner', payload), /Lost response/)
  const [sessionId] = stored.keys()
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0], { sessionId, requestId: request.requestId, content: [screenshot] })
  assert.deepEqual(await host.submit('owner', payload), { sessionId })
  assert.equal(calls, 2)
  assert.equal(prompts.length, 1)
  assert.deepEqual(log.filter(([event]) => event === 'replayed'), [['replayed', sessionId]])
  assert.deepEqual(log.filter(([event]) => event === 'prompt').map(([, , prompt]) => prompt), [
    { sessionId, requestId: request.requestId, content: [screenshot] },
  ])
  await assert.rejects(host.submit('owner', { ...payload, images: [{ ...screenshot, data: 'QQ==' }] }), { code: 'creation-conflict' })
  assert.equal(admitted.length, 2)
  assert.equal(prompts.length, 1)
})

test('requires a Core durability acknowledgement before marking the prompt or sharing', async (t) => {
  const { directory, stored, admitted, prompts, services, newHost, remoteError } = await fixture(t)
  const base = services.sessionController.admitFirstPrompt
  let attempts = 0
  services.sessionController.admitFirstPrompt = async (input, hooks) => {
    attempts++
    await base(input, hooks)
    if (attempts === 1) throw remoteError('session/prompt-persistence-uncertain', { sessionId: input.sessionId })
    return { sessionId: input.sessionId, accepted: true, replayed: true }
  }
  const host = newHost()
  const shared = []
  await assert.rejects(host.submit('device-1', request, { confirmShare: (sessionId, state) => { shared.push([sessionId, state]) } }), {
    status: 503, code: 'persistence-unavailable',
  })
  const [id] = stored.keys()
  assert.deepEqual([attempts, admitted.length, prompts.length, shared.length], [1, 1, 1, 0])
  const files = await readdir(directory)
  assert.equal(files.some(file => file.endsWith('.prompt')), false)
  assert.deepEqual(await host.submit('device-1', request, { confirmShare: (sessionId, state) => { shared.push([sessionId, state]) } }), { sessionId: id })
  assert.deepEqual([attempts, prompts.length, shared], [2, 1, [[id, 'initial']]])
})

test('keeps a Core rejection replayable under the same reservation IDs without duplicating the prompt', async (t) => {
  const { directory, stored, admitted, prompts, services, newHost, remoteError } = await fixture(t)
  const base = services.sessionController.admitFirstPrompt
  let calls = 0
  services.sessionController.admitFirstPrompt = async (input, hooks) => {
    calls++
    if (calls === 1) throw remoteError('session/model-unavailable', { provider: selection.provider, model: selection.model })
    return base(input, hooks)
  }
  const host = newHost()
  await assert.rejects(host.submit('owner', request), { status: 409, code: 'model-unavailable' })
  assert.deepEqual([stored.size, prompts.length], [0, 0])
  const files = await readdir(directory)
  const reservationFile = files.find(file => file.endsWith('.json'))
  assert.ok(reservationFile)
  assert.equal(files.some(file => file.endsWith('.prompt')), false)
  const result = await host.submit('owner', request)
  assert.equal(calls, 2)
  assert.equal(admitted.length, 1)
  assert.equal(admitted[0].sessionId, result.sessionId)
  assert.equal(admitted[0].prompt.requestId, request.requestId)
  assert.equal(JSON.parse(await readFile(join(directory, reservationFile), 'utf8')).sessionId, result.sessionId)
  assert.equal(prompts.length, 1)
  assert.equal(stored.size, 1)
})

test('reports an upgrade requirement when the Host Core has no first-prompt admission', async (t) => {
  const { directory, stored, admitted, newHost, services } = await fixture(t)
  services.sessionController = { prompt: () => assert.fail('legacy prompt path must not be used') }
  await assert.rejects(newHost().submit('owner', request), error => {
    assert.equal(error.status, 503)
    assert.equal(error.code, 'first-prompt-unsupported')
    assert.match(error.message, /admitFirstPrompt/u)
    return true
  })
  delete services.sessionController
  await assert.rejects(newHost().submit('owner', request), { status: 503, code: 'first-prompt-unsupported' })
  assert.equal(stored.size, 0)
  assert.equal(admitted.length, 0)
  assert.deepEqual(await readdir(directory), [])
  // An already accepted conversation remains readable without the new Core capability.
  const { digest } = require('../lib/new-conversation/journal.js')
  const legacyId = 'zen-conversation-33333333-3333-4333-8333-333333333333'
  const key = digest(['owner', request.creationRequestId])
  const fingerprint = digest([request.workspaceId, request.requestId, selection.provider, selection.model,
    selection.reasoningEffort, request.text, undefined, undefined])
  await writeFile(join(directory, `${key}.json`), JSON.stringify({ sessionId: legacyId, fingerprint }))
  await writeFile(join(directory, `${key}.prompt`), '1')
  stored.set(legacyId, { header: { id: legacyId, cwd: directory }, events: [] })
  const previous = await readdir(directory)
  assert.ok(previous.includes(`${key}.json`))
  services.workspaceRegistry.get = id => id === request.workspaceId
    ? { path: directory, sessionIds: [legacyId] }
    : undefined
  assert.deepEqual(await newHost().submit('owner', request), { sessionId: legacyId })
})

test('an inactive Host generation refuses admission and share confirmation', async (t) => {
  const { directory, services, admitted, prompts } = await fixture(t)
  const { NewConversationHost } = await modulePromise
  let active = false
  const host = new NewConversationHost({
    get: name => services[name], isActive: () => active, journalDirectory: directory,
  })
  await assert.rejects(host.submit('owner', request), { status: 503, code: 'host-unavailable' })
  assert.deepEqual([admitted.length, prompts.length], [0, 0])
  active = true
  let confirmations = 0
  const created = await host.submit('owner', request, { confirmShare: () => { confirmations++ } })
  assert.equal(confirmations, 1)
  assert.equal(admitted.length, 1)
  assert.equal(prompts.length, 1)
  active = false
  await assert.rejects(host.submit('owner', request, { confirmShare: () => { confirmations++ } }), {
    status: 503, code: 'host-unavailable',
  })
  assert.equal(confirmations, 1)
  assert.equal(admitted.length, 1)
  assert.equal(created.sessionId.length, 53)
})

test('disposal before publish interrupts admission and a new Host generation finishes the reservation once', async (t) => {
  const { directory, stored, live, admitted, prompts, workspace, services, newHost } = await fixture(t)
  const base = services.sessionController.admitFirstPrompt
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
    authorize: hooks.authorize,
    beforePublish: async session => {
      entered.resolve()
      await release.promise
      await hooks.beforePublish(session)
    },
    beforePrompt: hooks.beforePrompt,
  })
  const host = newHost()
  const pending = host.submit('device-1', request)
  await entered.promise
  host.dispose()
  release.resolve()
  await assert.rejects(pending, { status: 503, code: 'host-unavailable' })
  assert.deepEqual([stored.size, live.size, prompts.length], [0, 0, 0])
  const files = await readdir(directory)
  assert.ok(files.some(file => file.endsWith('.json')))
  assert.equal(files.some(file => file.endsWith('.prompt')), false)
  await assert.rejects(host.submit('device-1', request), { status: 503, code: 'host-unavailable' })
  services.sessionController.admitFirstPrompt = base
  const created = await newHost().submit('device-1', request)
  assert.equal(admitted.length, 2)
  assert.equal(prompts.length, 1)
  assert.equal(stored.size, 1)
  assert.deepEqual(workspace.sessionIds, [created.sessionId])
})

test('disposal after publish but before the prompt review lets a new Host generation prompt the same blank Session once', async (t) => {
  const { directory, stored, live, admitted, prompts, workspace, services, newHost, log } = await fixture(t)
  const base = services.sessionController.admitFirstPrompt
  let beforePublish = 0
  let beforePrompt = 0
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
    authorize: hooks.authorize,
    beforePublish: async session => { beforePublish++; await hooks.beforePublish(session) },
    beforePrompt: async session => {
      beforePrompt++
      if (beforePrompt === 1) {
        entered.resolve()
        await release.promise
      }
      await hooks.beforePrompt(session)
    },
  })
  const host = newHost()
  const pending = host.submit('device-1', request)
  await entered.promise
  const [id] = stored.keys()
  assert.equal(live.has(id), true)
  assert.deepEqual(workspace.sessionIds, [id])
  host.dispose()
  release.resolve()
  await assert.rejects(pending, { status: 503, code: 'host-unavailable' })
  assert.equal(prompts.length, 0)
  const files = await readdir(directory)
  assert.equal(files.some(file => file.endsWith('.prompt')), false)
  assert.deepEqual(await newHost().submit('device-1', request), { sessionId: id })
  assert.deepEqual([admitted.length, beforePublish, beforePrompt], [2, 1, 2])
  assert.equal(prompts.length, 1)
  assert.equal(log.filter(([event]) => event === 'publish').length, 1)
})

test('a reloaded Host generation confirms the recorded share state without re-admitting or duplicating the prompt', async (t) => {
  const { stored, admitted, prompts, services, newHost } = await fixture(t)
  const host = newHost()
  const shares = []
  const first = await host.submit('device-1', request, { confirmShare: (_id, state) => { shares.push(state) } })
  host.dispose()
  const second = await newHost().submit('device-1', request, { confirmShare: (_id, state) => { shares.push(state) } })
  assert.deepEqual(second, first)
  assert.deepEqual(shares, ['initial', 'confirmed'])
  assert.equal(admitted.length, 1)
  assert.equal(prompts.length, 1)
  assert.equal(stored.size, 1)
})

for (const stage of ['beforePublish', 'beforePrompt']) {
  test(`device revocation at ${stage} interrupts admission and a later retry prompts once`, async (t) => {
    const { directory, stored, admitted, prompts, workspace, services, newHost } = await fixture(t)
    const base = services.sessionController.admitFirstPrompt
    let revoked = false
    let trip = true
    services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
      authorize: () => hooks.authorize(),
      beforePublish: async session => {
        if (stage === 'beforePublish' && trip) { trip = false; revoked = true }
        await hooks.beforePublish(session)
      },
      beforePrompt: async session => {
        if (stage === 'beforePrompt' && trip) { trip = false; revoked = true }
        await hooks.beforePrompt(session)
      },
    })
    const host = newHost()
    const authorize = phase => {
      assert.equal(phase, 'admission')
      if (revoked) throw new Error('device revoked')
    }
    await assert.rejects(host.submit('device-1', request, { authorize }), /device revoked/)
    if (stage === 'beforePublish') {
      assert.equal(stored.size, 0)
      assert.deepEqual(workspace.sessionIds, [])
    } else {
      assert.equal(stored.size, 1)
      assert.equal(workspace.sessionIds.length, 1)
    }
    assert.equal(prompts.length, 0)
    const files = await readdir(directory)
    assert.ok(files.some(file => file.endsWith('.json')))
    assert.equal(files.some(file => file.endsWith('.prompt')), false)
    revoked = false
    const created = await host.submit('device-1', request, { authorize })
    assert.equal(admitted.length, 2)
    assert.equal(prompts.length, 1)
    assert.equal(stored.size, 1)
    assert.deepEqual(workspace.sessionIds, [created.sessionId])
  })
}

test('re-authorizes sharing after the prompt and recovers an interrupted share as recovering', async (t) => {
  const { directory, stored, admitted, prompts, newHost } = await fixture(t)
  const host = newHost()
  let allowShare = false
  const states = []
  const options = {
    authorize: phase => { if (phase === 'share' && !allowShare) throw new Error('not shared') },
    confirmShare: (_sessionId, state) => { states.push(state) },
  }
  await assert.rejects(host.submit('device-1', request, options), /not shared/)
  assert.equal(prompts.length, 1)
  assert.equal(admitted.length, 1)
  assert.deepEqual(states, [])
  const files = await readdir(directory)
  assert.ok(files.some(file => file.endsWith('.sharing')))
  assert.equal(files.some(file => file.endsWith('.shared')), false)
  const [id] = stored.keys()
  allowShare = true
  assert.deepEqual(await host.submit('device-1', request, options), { sessionId: id })
  assert.deepEqual(states, ['recovering'])
  assert.equal(prompts.length, 1)
  assert.equal(admitted.length, 1)
})

test('rejects incomplete or mismatched Core receipts without marking the prompt as accepted', async (t) => {
  for (const receipt of [
    input => ({ sessionId: input.sessionId, accepted: false, replayed: false }),
    input => ({ sessionId: 'zen-conversation-00000000-0000-4000-8000-000000000000', accepted: true, replayed: false }),
    input => ({ sessionId: input.sessionId, accepted: true }),
    input => ({ sessionId: input.sessionId, accepted: true, replayed: 'false' }),
  ]) {
    const { directory, stored, admitted, prompts, services, newHost } = await fixture(t)
    const base = services.sessionController.admitFirstPrompt
    services.sessionController.admitFirstPrompt = async input => receipt(input)
    const host = newHost()
    await assert.rejects(host.submit('device-1', request), { status: 502, code: 'prompt-unconfirmed' })
    assert.deepEqual([stored.size, prompts.length], [0, 0])
    const files = await readdir(directory)
    assert.equal(files.some(file => file.endsWith('.prompt')), false)
    services.sessionController.admitFirstPrompt = base
    const created = await host.submit('device-1', request)
    assert.equal(admitted.length, 1)
    assert.equal(admitted[0].sessionId, created.sessionId)
    assert.equal(prompts.length, 1)
  }
})

test('maps Core admission errors to stable draft errors and preserves unknown errors', async (t) => {
  const cases = [
    ['session/attachment-invalid', { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' }, true, 422, 'draft-model-no-images'],
    ['session/attachment-invalid', { reason: 'INVALID_IMAGE' }, true, 422, 'draft-image-invalid'],
    ['session/model-unavailable', undefined, false, 409, 'model-unavailable'],
    ['workspace/not-found', { workspaceId: 'workspace-1' }, false, 404, 'workspace-not-found'],
    ['session/not-found', undefined, false, 409, 'session-unavailable'],
    ['session/agent-busy', undefined, false, 409, 'session-in-use'],
    ['session/writer-held', undefined, false, 409, 'session-in-use'],
    ['session/prompt-receipt-not-found', undefined, false, 502, 'prompt-unconfirmed'],
    ['agent-preset/invalid', undefined, false, 409, 'preset-unavailable'],
    ['agent-preset/no-default', undefined, false, 409, 'preset-unavailable'],
    ['agent-preset/not-found', undefined, false, 409, 'preset-unavailable'],
    ['session/conflict', undefined, false, 409, 'session-conflict'],
    ['agent-preset/conflict', undefined, false, 409, 'session-conflict'],
    ['session/reuse-conflict', undefined, false, 409, 'session-conflict'],
    ['session/workspace-attach-failed', undefined, false, 503, 'persistence-unavailable'],
    ['session/prompt-persistence-uncertain', undefined, false, 503, 'persistence-unavailable'],
  ]
  for (const [code, details, images, status, mapped] of cases) {
    const { services, newHost, prompts, remoteError } = await fixture(t)
    services.sessionController.admitFirstPrompt = async () => { throw remoteError(code, details) }
    await assert.rejects(newHost().submit('owner', images ? { ...request, images: [screenshot] } : request), { status, code: mapped })
    assert.equal(prompts.length, 0)
  }
  const { services, newHost, remoteError } = await fixture(t)
  services.sessionController.admitFirstPrompt = async () => { throw remoteError('session/attachment-invalid', { reason: 'INVALID_IMAGE' }) }
  await assert.rejects(newHost().submit('owner', request), error => {
    assert.equal(error.isDSHRemoteError, true)
    assert.equal(error.code, 'session/attachment-invalid')
    return true
  })
  services.sessionController.admitFirstPrompt = async () => { throw remoteError('gateway/internal', {}) }
  await assert.rejects(newHost().submit('owner', { ...request, creationRequestId: 'unknown-remote' }), error => {
    assert.equal(error.isDSHRemoteError, true)
    assert.equal(error.code, 'gateway/internal')
    return true
  })
  services.sessionController.admitFirstPrompt = async () => { throw new Error('socket closed') }
  await assert.rejects(newHost().submit('owner', { ...request, creationRequestId: 'generic' }), /socket closed/)
})

test('requires Magpie to confirm the explicit session controls before the first prompt', async (t) => {
  const payload = { ...request, modelControls: { speed: 'fast', contextWindow: 500000 } }
  const make = async () => {
    const state = await fixture(t)
    let initialized = 0
    state.services.magpieDraftModelControls = {
      describe() { return {} }, validate() {}, initialize() { initialized++ },
    }
    return { ...state, initialized: () => initialized }
  }
  const responseWith = (init) => async () => new Response(init.body, init)
  const unavailable = [
    ['missing connection', state => { delete state.services.connection }],
    ['throwing fetch', state => {
      state.services.connection = { createSharedFetchHandler: () => ({ fetch: async () => { throw new Error('offline') } }) }
    }],
    ['non-2xx reply', state => {
      state.services.connection = { createSharedFetchHandler: () => ({ fetch: async () => new Response('no', { status: 500 }) }) }
    }],
    ['ok:false reply', state => {
      state.services.connection = { createSharedFetchHandler: () => ({ fetch: async () => Response.json({ ok: false, error: { code: 'x' } }) }) }
    }],
    ['malformed value', state => {
      state.services.connection = { createSharedFetchHandler: () => ({ fetch: async () => Response.json({ ok: true, value: { speed: 'fast' } }) }) }
    }],
    ['non-JSON content type', state => {
      state.services.connection = { createSharedFetchHandler: () => ({ fetch: responseWith({
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ ok: true, value: { speed: { options: ['standard', 'fast'], value: 'fast' } } }),
      }) }) }
    }],
  ]
  for (const [name, configure] of unavailable) {
    const state = await make()
    configure(state)
    await assert.rejects(state.newHost().submit('device-1', payload), { status: 503, code: 'draft-model-controls-unavailable' }, name)
    assert.equal(state.prompts.length, 0, name)
    assert.equal(state.stored.size, 1, name)
    assert.equal(state.workspace.sessionIds.length, 1, name)
    const files = await readdir(state.directory)
    assert.equal(files.some(file => file.endsWith('.prompt')), false, name)
  }
  const recovered = await make()
  delete recovered.services.connection
  await assert.rejects(recovered.newHost().submit('device-1', payload), { status: 503, code: 'draft-model-controls-unavailable' })
  recovered.services.connection = recovered.connectionService
  const [id] = recovered.stored.keys()
  assert.deepEqual(await recovered.newHost().submit('device-1', payload), { sessionId: id })
  assert.deepEqual([recovered.initialized(), recovered.prompts.length], [2, 1])

  for (const [name, value] of [
    ['changed speed', { speed: { options: ['standard', 'fast'], value: 'standard' }, contextWindow: { options: [272000, 500000], value: 500000 } }],
    ['missing speed', { contextWindow: { options: [272000, 500000], value: 500000 } }],
    ['changed context window', { speed: { options: ['standard', 'fast'], value: 'fast' }, contextWindow: { options: [272000, 500000], value: 272000 } }],
  ]) {
    const state = await make()
    let url
    state.services.connection = {
      createSharedFetchHandler: () => ({
        fetch: async request => { url = new URL(request.url); return Response.json({ ok: true, value }) },
      }),
    }
    await assert.rejects(state.newHost().submit('device-1', payload), { status: 409, code: 'draft-model-controls-invalid' }, name)
    assert.equal(state.prompts.length, 0, name)
    const [sessionId] = state.stored.keys()
    assert.equal(url.pathname, '/api/magpie-session-controls', name)
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      sessionId, provider: selection.provider, model: selection.model,
    }, name)
  }
})

test('maps Magpie initialization failures without accepting a prompt', async (t) => {
  const rejected = await fixture(t)
  rejected.services.magpieDraftModelControls = {
    describe() { return {} }, validate() {},
    initialize() { throw Object.assign(new Error('stale choices'), { code: 'draft-model-controls-invalid' }) },
  }
  await assert.rejects(rejected.newHost().submit('owner', { ...request, modelControls: { speed: 'fast' } }), {
    status: 409, code: 'draft-model-controls-invalid',
  })
  assert.deepEqual([rejected.stored.size, rejected.prompts.length], [0, 0])
  const missing = await fixture(t)
  const base = missing.services.sessionController.admitFirstPrompt
  missing.services.magpieDraftModelControls = { describe() { return {} }, validate() {}, initialize() {} }
  missing.services.sessionController.admitFirstPrompt = (input, hooks) => {
    delete missing.services.magpieDraftModelControls
    return base(input, hooks)
  }
  await assert.rejects(missing.newHost().submit('owner', { ...request, modelControls: { speed: 'fast' } }), {
    status: 409, code: 'draft-model-controls-unavailable',
  })
  assert.deepEqual([missing.stored.size, missing.prompts.length], [0, 0])
})

test('a published blank retry reinitializes and verifies explicit controls before the first prompt', async (t) => {
  const { services, newHost, stored, prompts, workspace, log } = await fixture(t)
  let initializes = 0
  let fetched = 0
  services.magpieDraftModelControls = {
    describe() { return {} }, validate() {},
    initialize() { initializes++ },
  }
  const connection = services.connection
  services.connection = {
    createSharedFetchHandler(channel) {
      const handler = connection.createSharedFetchHandler(channel)
      return { fetch: async request => { fetched++; return handler.fetch(request) } }
    },
  }
  const attach = workspace.attachSession
  workspace.attachSession = async () => { throw new Error('attach failed') }
  const host = newHost()
  const payload = { ...request, modelControls: { speed: 'fast' } }
  await assert.rejects(host.submit('device-1', payload), { status: 503, code: 'persistence-unavailable' })
  assert.deepEqual([initializes, fetched, prompts.length], [1, 0, 0])
  const [id] = stored.keys()
  workspace.attachSession = attach
  assert.deepEqual(await host.submit('device-1', payload), { sessionId: id })
  assert.deepEqual([initializes, fetched, prompts.length], [2, 1, 1])
  assert.equal(log.filter(([name]) => name === 'publish').length, 1)
})

test('reviews explicit permission before enqueue and repairs only an untouched default pin', async (t) => {
  const requested = 'read-only'
  const fallback = 'danger-full-access'
  const scenarios = [
    ['repair', fallback, 'initial', true],
    ['non-default', 'workspace-write', 'initial', false],
    ['edited history', fallback, 'edited', false],
    ['seq changed', fallback, 'mutated', false],
  ]
  for (const [name, pinnedPreset, history, succeeds] of scenarios) {
    const { services, newHost, prompts, live } = await fixture(t)
    const { createDraftPermissionPolicy } = require('../lib/new-conversation/draft-permissions.js')
    const states = new WeakMap()
    const hostPresets = {
      catalog: () => ({ defaultPreset: fallback, options: [requested, fallback].map(value => ({ value, name: value })) }),
      resolve: value => ({ sandbox: value === fallback ? 'danger-full-access' : value, approval: value === fallback ? 'never' : 'ask' }),
      current: session => states.get(session) ?? requested,
      set(session, preset) { states.set(session, preset) },
    }
    const policy = createDraftPermissionPolicy(() => hostPresets, id => services.workspaceRegistry.get(id) !== undefined)
    const base = services.sessionController.admitFirstPrompt
    let first = true
    services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
      authorize: () => hooks.authorize(),
      beforePublish: hooks.beforePublish,
      beforePrompt: async session => {
        if (first) {
          first = false
          states.set(session, pinnedPreset)
          const initial = [
            { type: 'permission/preset', data: { preset: fallback } },
            { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
            { type: 'approval/policy', data: { policy: 'never' } },
          ]
          if (history === 'edited') {
            session.events = [
              ...session.events.filter(event => event.type === 'model/selection'),
              ...initial,
              { type: 'permission/preset', data: { preset: requested } },
            ]
          } else {
            session.events = [...session.events.filter(event => event.type === 'model/selection'), ...initial]
          }
          if (history === 'mutated') {
            session.readEvents = async () => {
              const snapshot = [...session.events]
              session.events.push({ type: 'turn/start', data: {} })
              return snapshot
            }
          }
        }
        await hooks.beforePrompt(session)
      },
    })
    const submit = newHost().submit('owner', { ...request, permissionPreset: requested }, {
      resolvePermission: (workspaceId, preset) => policy.resolve('device-1', workspaceId, preset),
    })
    if (succeeds) {
      const created = await submit
      assert.equal(prompts.length, 1, name)
      assert.equal(hostPresets.current(live.get(created.sessionId)), requested, name)
    } else {
      await assert.rejects(submit, { status: 409, code: 'draft-permission-changed' }, name)
      assert.equal(prompts.length, 0, name)
    }
  }
})

test('an attached retry does not overwrite a permission changed after publication', async (t) => {
  const { services, newHost, prompts, workspace, stored } = await fixture(t)
  const { createDraftPermissionPolicy } = require('../lib/new-conversation/draft-permissions.js')
  const requested = 'read-only'
  const states = new WeakMap()
  const hostPresets = {
    catalog: () => ({ options: [requested, 'workspace-write'].map(value => ({ value, name: value })) }),
    resolve: value => ({ sandbox: value, approval: 'ask' }),
    current: session => states.get(session) ?? requested,
    set(session, preset) { states.set(session, preset) },
  }
  const policy = createDraftPermissionPolicy(() => hostPresets, id => services.workspaceRegistry.get(id) !== undefined)
  const base = services.sessionController.admitFirstPrompt
  let interrupt = true
  services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
    authorize: hooks.authorize,
    beforePublish: hooks.beforePublish,
    beforePrompt: async session => {
      await hooks.beforePrompt(session)
      if (interrupt) { interrupt = false; throw new Error('interrupted after review') }
    },
  })
  const options = { resolvePermission: (workspaceId, preset) => policy.resolve('device-1', workspaceId, preset) }
  const host = newHost()
  await assert.rejects(host.submit('owner', { ...request, permissionPreset: requested }, options), /interrupted after review/)
  const [id] = stored.keys()
  assert.deepEqual(workspace.sessionIds, [id])
  assert.equal(prompts.length, 0)
  const [session] = [...stored.values()]
  states.set(session, 'workspace-write')
  session.events = [
    ...session.events.filter(event => event.type === 'model/selection'),
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ]
  await assert.rejects(host.submit('owner', { ...request, permissionPreset: requested }, options), {
    status: 409, code: 'draft-permission-changed',
  })
  assert.equal(prompts.length, 0)
  assert.equal(hostPresets.current(session), 'workspace-write')
})

test('an interrupted post-publish retry repairs a unique default pin even after attachment', async (t) => {
  const { services, newHost, prompts, workspace, stored, live } = await fixture(t)
  const { createDraftPermissionPolicy } = require('../lib/new-conversation/draft-permissions.js')
  const requested = 'read-only'
  const fallback = 'danger-full-access'
  const states = new WeakMap()
  const hostPresets = {
    catalog: () => ({ defaultPreset: fallback, options: [requested, fallback].map(value => ({ value, name: value })) }),
    resolve: value => ({ sandbox: value === fallback ? 'danger-full-access' : value, approval: value === fallback ? 'never' : 'ask' }),
    current: session => states.get(session) ?? requested,
    set(session, preset) { states.set(session, preset) },
  }
  const policy = createDraftPermissionPolicy(() => hostPresets, id => services.workspaceRegistry.get(id) !== undefined)
  const base = services.sessionController.admitFirstPrompt
  let beforePublish = 0
  let first = true
  services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
    authorize: hooks.authorize,
    beforePublish: async session => { beforePublish++; await hooks.beforePublish(session) },
    beforePrompt: async session => {
      if (first) {
        first = false
        states.set(session, fallback)
        session.events = [
          ...session.events.filter(event => event.type === 'model/selection'),
          { type: 'permission/preset', data: { preset: fallback } },
          { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
          { type: 'approval/policy', data: { policy: 'never' } },
        ]
        throw new Error('unloaded before review')
      }
      await hooks.beforePrompt(session)
    },
  })
  const options = { resolvePermission: (workspaceId, preset) => policy.resolve('device-1', workspaceId, preset) }
  const host = newHost()
  const payload = { ...request, permissionPreset: requested }
  await assert.rejects(host.submit('owner', payload, options), /unloaded before review/)
  const [id] = stored.keys()
  assert.equal(live.has(id), true)
  assert.deepEqual(workspace.sessionIds, [id])
  assert.equal(prompts.length, 0)
  assert.deepEqual(await host.submit('owner', payload, options), { sessionId: id })
  assert.equal(beforePublish, 1)
  assert.equal(prompts.length, 1)
  const [session] = [...live.values()]
  assert.equal(hostPresets.current(session), requested)
})

test('cold resume does not overwrite a user-downgraded permission before publish', async (t) => {
  const { services, newHost, prompts, workspace, stored, live } = await fixture(t)
  const { createDraftPermissionPolicy } = require('../lib/new-conversation/draft-permissions.js')
  const full = 'danger-full-access'
  const downgraded = 'read-only'
  const states = new WeakMap()
  const hostPresets = {
    catalog: () => ({ defaultPreset: full, options: [downgraded, full].map(value => ({ value, name: value })) }),
    resolve: value => ({ sandbox: value, approval: value === full ? 'never' : 'ask' }),
    current: session => states.get(session) ?? full,
    set(session, preset) { states.set(session, preset) },
  }
  const policy = createDraftPermissionPolicy(() => hostPresets, id => services.workspaceRegistry.get(id) !== undefined)
  const base = services.sessionController.admitFirstPrompt
  let first = true
  services.sessionController.admitFirstPrompt = (input, hooks) => base(input, {
    authorize: hooks.authorize,
    beforePublish: hooks.beforePublish,
    beforePrompt: async session => {
      if (first) { first = false; throw new Error('interrupted before review') }
      await hooks.beforePrompt(session)
    },
  })
  const options = { resolvePermission: (workspaceId, preset) => policy.resolve('device-1', workspaceId, preset) }
  const host = newHost()
  const payload = { ...request, permissionPreset: full }
  await assert.rejects(host.submit('owner', payload, options), /interrupted before review/)
  const [session] = [...stored.values()]
  const [id] = stored.keys()
  assert.equal(live.has(id), true)
  states.set(session, downgraded)
  session.events = [
    ...session.events.filter(event => event.type === 'model/selection'),
    { type: 'permission/preset', data: { preset: downgraded } },
    { type: 'sandbox/mode', data: { mode: downgraded } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ]
  live.clear()
  await assert.rejects(host.submit('owner', payload, options), { status: 409, code: 'draft-permission-changed' })
  assert.equal(prompts.length, 0)
  assert.equal(hostPresets.current(session), downgraded)
  assert.deepEqual(workspace.sessionIds, [id])
})

test('reuses a legacy journal reservation and validates persisted sessions on recorded-prompt retries', async (t) => {
  const { directory, workspace, stored, admitted, prompts, services, newHost } = await fixture(t)
  const { digest } = require('../lib/new-conversation/journal.js')
  const scope = 'device-1'
  const legacy = {
    workspaceId: request.workspaceId, creationRequestId: 'legacy-create', requestId: 'legacy-prompt',
    model: selection, text: 'legacy text',
  }
  const key = digest([scope, legacy.creationRequestId])
  const legacySessionId = 'zen-conversation-44444444-4444-4444-8444-444444444444'
  const fingerprint = digest([legacy.workspaceId, legacy.requestId, selection.provider, selection.model,
    selection.reasoningEffort, legacy.text, undefined, undefined])
  await writeFile(join(directory, `${key}.json`), JSON.stringify({ sessionId: legacySessionId, fingerprint }))
  const host = newHost()
  await assert.rejects(host.submit(scope, { ...legacy, text: 'different' }), { status: 409, code: 'creation-conflict' })
  assert.equal(admitted.length, 0)
  assert.deepEqual(await host.submit(scope, legacy), { sessionId: legacySessionId })
  assert.equal(admitted.length, 1)
  assert.equal(admitted[0].sessionId, legacySessionId)
  assert.equal(admitted[0].agentPreset, undefined)
  assert.equal(prompts.length, 1)
  assert.deepEqual(JSON.parse(await readFile(join(directory, `${key}.json`), 'utf8')), { sessionId: legacySessionId, fingerprint })
  const session = stored.get(legacySessionId)
  const original = { ...session.header }
  const restore = () => { session.header = { ...original }; workspace.sessionIds = [legacySessionId]; services.workspaceRegistry.archivedSessionIds = [] }
  assert.deepEqual(await host.submit(scope, legacy), { sessionId: legacySessionId })
  assert.equal(admitted.length, 1)
  const stat = services.sessionPersistence.stat
  services.sessionPersistence.stat = async () => undefined
  await assert.rejects(host.submit(scope, legacy), { status: 409, code: 'session-unavailable' })
  services.sessionPersistence.stat = stat
  workspace.sessionIds = []
  await assert.rejects(host.submit(scope, legacy), { status: 409, code: 'session-unavailable' })
  restore()
  for (const patch of [
    { id: 'zen-conversation-55555555-5555-4555-8555-555555555555' },
    { agentPreset: 'other' },
    { origin: 'subagent' },
    { parentSession: 'parent-session' },
    { isSeeded: true },
    { cwd: join(directory, 'other') },
  ]) {
    session.header = { ...original, ...patch }
    await assert.rejects(host.submit(scope, legacy), { status: 409, code: 'session-conflict' })
    restore()
  }
  services.workspaceRegistry.archivedSessionIds = [legacySessionId]
  await assert.rejects(host.submit(scope, legacy), { status: 409, code: 'session-unavailable' })
  restore()
  const canonical = join(directory, 'canonical-workspace')
  const fs = services.fs
  services.fs = { resolve: async () => canonical, processPath: target => target }
  workspace.path = join(directory, 'linked-workspace')
  session.header = { ...original, cwd: canonical }
  assert.deepEqual(await host.submit(scope, legacy), { sessionId: legacySessionId })
  services.fs = fs
  workspace.path = directory
  restore()
  assert.equal(admitted.length, 1)
  assert.equal(prompts.length, 1)
})

test('concurrent Host instances converge on one reservation and replay the accepted prompt', async (t) => {
  const { directory, stored, admitted, prompts, services, newHost, log } = await fixture(t)
  const base = services.sessionController.admitFirstPrompt
  const both = Promise.withResolvers()
  let calls = 0
  services.sessionController.admitFirstPrompt = async (input, hooks) => {
    if (++calls === 2) both.resolve()
    await both.promise
    return base(input, hooks)
  }
  const [first, second] = await Promise.all([newHost().submit('device-1', request), newHost().submit('device-1', request)])
  assert.deepEqual(first, second)
  assert.equal(calls, 2)
  assert.equal(admitted.length, 2)
  assert.equal(admitted[0].sessionId, admitted[1].sessionId)
  assert.equal(prompts.length, 1)
  assert.equal(stored.size, 1)
  assert.deepEqual(log.filter(([event]) => event === 'publish'), [['publish', first.sessionId]])
  assert.deepEqual(log.filter(([event]) => event === 'replayed'), [['replayed', first.sessionId]])
  const files = (await readdir(directory)).filter(file => file.endsWith('.json'))
  assert.equal(files.length, 1)
  assert.equal(JSON.parse(await readFile(join(directory, files[0]), 'utf8')).sessionId, first.sessionId)
  assert.deepEqual(await newHost().submit('device-1', request), first)
  assert.equal(admitted.length, 2)
  assert.equal(prompts.length, 1)
})

test('enabling automatic sharing after completion does not restore a manually revoked conversation share', async (t) => {
  const { createShareStore } = require('../lib/share-store.js')
  const { NewConversationError } = await modulePromise
  const { directory, admitted, prompts, newHost } = await fixture(t)
  const shareFile = join(directory, 'conversation-shares.json')
  let shares = createShareStore({ file: shareFile, idleHours: 48 })
  const host = newHost()
  const confirmShare = (sessionId, state) => {
    const shared = state === 'confirmed'
      ? shares.confirmConversationShare(sessionId) : shares.shareNewConversation(sessionId)
    if (!shared) throw new NewConversationError(409, 'share-unconfirmed', 'The Session share could not be confirmed')
  }

  // Automatic sharing was disabled when the new conversation completed.
  const payload = { ...request, creationRequestId: 'manual-revoke', requestId: 'manual-revoke-prompt' }
  const created = await host.submit('device-1', payload)
  const id = created.sessionId
  assert.match(id, /^zen-conversation-[0-9a-f-]{36}$/u)
  assert.equal(shares.isShared(id), false)
  assert.equal(shares.share(id), true, 'manual share succeeds')
  assert.equal(shares.unshare(id, 'manual'), true, 'manual unshare succeeds')
  shares = createShareStore({ file: shareFile, idleHours: 48 })

  // Automatic sharing is enabled and the same receipt is retried.
  await assert.rejects(host.submit('device-1', payload, { confirmShare }), { status: 409, code: 'share-unconfirmed' })
  assert.equal(shares.isShared(id), false)
  assert.deepEqual(shares.list(), [])
  await assert.rejects(host.submit('device-1', payload, { confirmShare }), { status: 409, code: 'share-unconfirmed' })
  assert.equal(shares.isShared(id), false)
  assert.equal(admitted.length, 1)
  assert.equal(prompts.length, 1)

  // Control: the same retry confirms a manual share that was not revoked.
  const livePayload = { ...request, creationRequestId: 'manual-live', requestId: 'manual-live-prompt' }
  const live = await host.submit('device-1', livePayload)
  assert.equal(shares.share(live.sessionId), true)
  shares = createShareStore({ file: shareFile, idleHours: 48 })
  assert.deepEqual(await host.submit('device-1', livePayload, { confirmShare }), live)
  assert.equal(shares.isShared(live.sessionId), true)
  assert.equal(admitted.length, 2)
  assert.equal(prompts.length, 2)
})

test('the Cordis plugin resolves live draft services and submits once through its paired Host relay', async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const root = new Context()
  const { directory, services, workspace, log } = await fixture(t, { journalSubdir: 'zen-remote-new-conversations' })
  const home = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  t.after(() => {
    if (home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = home
  })
  t.after(() => root.fiber.dispose())
  const { apply: applyZen } = await import('../lib/index.js')
  const routes = []
  root.provide('webServer', { register(route) { routes.push(route); return () => {} } })
  root.provide('typertGateway', { invoke() { assert.fail('unexpected gateway forwarding') } })
  root.provide('sessionProjections', { register: async () => ({}) })
  for (const [name, service] of Object.entries(services)) {
    root.provide(name, service)
  }
  let secret
  await root.plugin({ name: 'zen-draft-test', apply(ctx) {
    // Retain Cordis property access checks while suppressing the gateway and push processes.
    applyZen(ctx.extend({ plugin(module, config) {
      if (module.name === 'dsh-zen-remote-gateway') secret = config.relaySecret
    } }), { role: 'host' })
  } })
  const route = routes.find(row => row.path === '/_dsh/zen-remote/relay')
  const origin = await listenForDraftRequests(t, route.handler)
  const invoke = async (method, input) => (await postDraftLookup(`${origin}${route.path}/v1/invoke`,
    { namespace: 'session', method, args: { request: input } }, {
      'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'draft-device',
    })).body

  const { workspaceId } = request
  const address = { workspaceId, provider: selection.provider, model: selection.model }
  assert.deepEqual(await invoke('draftModelControls', address), { ok: true, value: {} })
  assert.deepEqual(await invoke('createWithFirstMessage', { ...request, workspaceId: 'missing' }),
    { ok: false, error: { code: 'workspace-not-found' } })
  const controls = {
    speed: { options: ['standard', 'fast'], value: 'standard' },
    contextWindow: { options: [272000, 500000], value: 272000 },
  }
  root.provide('magpieDraftModelControls', {
    describe: () => controls, validate() {}, initialize: ({ controls }) => log.push(['controls', controls]),
  })
  const permissionPreset = 'danger-full-access'
  const catalog = { defaultPreset: permissionPreset, options: [{ value: permissionPreset, name: 'Full' }] }
  root.provide('permissionPresets', {
    catalog: () => catalog, resolve: () => ({ sandbox: permissionPreset, approval: 'never' }),
    current: session => session.preset, set(session, preset) { session.preset = preset; log.push(['permission', preset]) },
  })
  assert.deepEqual(await invoke('draftModelControls', address), { ok: true, value: controls })
  assert.deepEqual(await invoke('draftPermissionCatalog', { workspaceId }), { ok: true, value: catalog })
  workspace.path = await realpath(directory)
  const query = join(workspace.path, 'example.txt')
  root.provide('draftExternalFileReferences', { list: async path => [{ path, kind: 'file' }] })
  assert.deepEqual(await invoke('draftFileCandidates', { workspaceId, query, permissionPreset }),
    { ok: true, value: [{ path: query, kind: 'file', external: true }] })
  assert.deepEqual(log, [])

  const modelControls = { speed: 'fast', contextWindow: 500000 }
  const payload = { ...request, permissionPreset, modelControls }
  const created = await invoke('createWithFirstMessage', payload)
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.deepEqual(await invoke('createWithFirstMessage', payload), created)
  assert.deepEqual(workspace.sessionIds, [created.value.sessionId])
  assert.deepEqual(log.filter(([event]) => ['permission', 'controls', 'prompt'].includes(event)).map(row => row.slice(0, 2)),
    [['permission', permissionPreset], ['controls', modelControls], ['prompt', selection]])
  const skills = [{ name: 'example', scope: 'project' }]
  root.provide('sessionSkillCatalog', { previewDraft: async () => ({ skills }) })
  assert.deepEqual(await invoke('draftSkillCandidates', { workspaceId }), { ok: true, value: skills })
  await root.fiber.dispose()
  assert.deepEqual(await invoke('createWithFirstMessage', {
    ...request, creationRequestId: 'after-unload', requestId: 'after-unload',
  }), { ok: false, error: { code: 'submission-interrupted' } })
})

test('relay creation authenticates the device, enforces reference access, and preserves revocation across a restart', async (t) => {
  const { directory, log, newHost, workspace } = await fixture(t)
  const { NewConversationError, parseNewConversationRequest } = await modulePromise
  const secret = 'a'.repeat(64)
  const headers = {
    'content-type': 'application/json', 'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'device-1',
  }
  const shareFile = join(directory, 'shares.json')
  let store = createShareStore({ file: shareFile, idleHours: 48 })
  let host = newHost()
  function createHandler() {
    return createRelayHandler({
      secret, store, serverInfo: { serverId: '0123abcd', serverName: () => 'test', dshVersion: 'test' },
      gateway: { invoke() { assert.fail('forwarded the specialized request to the native gateway') } },
      createWithFirstMessage: (device, incoming, authorize) => host.submit(`paired-device:${device}`, parseNewConversationRequest(incoming), {
        authorize,
        confirmShare(sessionId, state) {
          if (!(state === 'confirmed' ? store.isShared(sessionId) : store.shareNewConversation(sessionId))) {
            throw new NewConversationError(409, 'share-unconfirmed', 'Shared Session was revoked')
          }
        },
      }),
    })
  }
  let handler = createHandler()
  const server = createServer((req, res) => { void handler(req, res).catch(error => res.destroy(error)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const invoke = async (payload, auth = headers) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/_dsh/zen-remote/relay/v1/invoke`, {
      method: 'POST', headers: auth, body: JSON.stringify({ namespace: 'session', method: 'createWithFirstMessage', args: { request: payload } }),
    })
    return { status: res.status, body: await res.json() }
  }
  assert.equal((await invoke(request, { ...headers, 'x-zen-remote-secret': 'wrong' })).status, 401)
  const linked = { ...request, text: `Link to ${encodeSessionReferenceUri('private-session')}` }
  assert.deepEqual(await invoke(linked), { status: 403, body: { ok: false, error: { code: 'draft-reference-not-shared' } } })
  assert.equal(log.length, 0)
  store.share('private-session')
  const attach = workspace.attachSession
  workspace.attachSession = async (id) => {
    await attach(id)
    store.unshare('private-session', 'manual')
  }
  assert.deepEqual(await invoke(linked), { status: 403, body: { ok: false, error: { code: 'draft-reference-not-shared' } } })
  assert.equal(log.some(([event]) => event === 'prompt'), false)
  workspace.attachSession = attach
  store.share('private-session')
  const payload = { ...linked, images: [screenshot], creationRequestId: 'linked-with-image', requestId: 'linked-prompt' }
  const created = await invoke(payload)
  assert.equal(created.status, 200)
  assert.equal(store.isShared(created.body.value.sessionId), true)
  assert.deepEqual(await invoke(payload), created)
  assert.equal(store.unshare(created.body.value.sessionId, 'manual'), true)
  store = createShareStore({ file: shareFile, idleHours: 48 })
  host = newHost()
  handler = createHandler()
  assert.deepEqual(await invoke(payload), { status: 409, body: { ok: false, error: { code: 'share-unconfirmed' } } })
  assert.equal(store.isShared(created.body.value.sessionId), false)
  assert.deepEqual(await invoke(payload), { status: 409, body: { ok: false, error: { code: 'share-unconfirmed' } } })
  assert.equal(store.isShared(created.body.value.sessionId), false)
  assert.deepEqual(log.filter(([event]) => event === 'prompt').map(([, , prompt]) => prompt.content), [
    [{ type: 'text', text: linked.text }, screenshot],
  ])
})

for (const mode of ['single relay', 'relay pool']) {
  test(`a new remote conversation survives an older complete list in ${mode}`, async (t) => {
    const { directory, newHost, stored, log, workspace } = await fixture(t)
    const host = newHost()
    const shares = createShareStore({ file: join(directory, 'shares.json'), idleHours: 48 })
    const controller = new AbortController()
    const { gateway, localGate } = createMergeGateway(controller.signal)
    const relay = createControllableRelay({ state: 'offline' })
    relay.handshakeInfo.supportsCreateDraft = true
    gateway.spec.rpc = { 'session/list': { ok: true, value: { items: [] } } }
    const pendingLists = []
    const text = '比较 @./ext-src/ 和 @"/data/design notes.md"'
    relay.invoke = async (namespace, method, args) => {
      if (namespace !== 'session') return {}
      if (method === 'createWithFirstMessage') {
        return host.submit('paired-device:fixture', args.request, {
          confirmShare: id => assert.equal(shares.shareNewConversation(id), true),
        })
      }
      assert.equal(method, 'list')
      const items = [...stored.keys()].filter(id => shares.isShared(id)).map(sessionId => ({
        sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
        projections: { kind: 'cached', values: { title: text } },
      }))
      const response = Promise.withResolvers()
      pendingLists.push(() => response.resolve({ items }))
      return response.promise
    }
    const entry = { entryId: 'paired-host', serverId: SERVER_ID, displayName: 'Shared Host', client: relay }
    const pool = {
      entries: () => [entry],
      getByServerId: id => id === SERVER_ID ? entry : undefined,
      isVirtual: () => false,
    }
    const handle = installIntercept({ raw: gateway, prewarm: false,
      ...(mode === 'relay pool' ? { pool } : { relay, getServerId: () => SERVER_ID }),
    })
    const events = await gateway.wireStream.open('$events', { args: {} }, undefined, gateway.operatorPeer(), controller.signal)
    const iterator = events[Symbol.asyncIterator]()
    t.after(async () => {
      controller.abort()
      handle.uninstall()
      await iterator.return?.()
    })
    const base = await listenForDraftRequests(t, createNewConversationRoute({
      admit: () => ({}), getPool: () => pool, getRecentHost: () => 'local', saveRecentHost: async () => {},
      onRemoteCreated: id => handle.nudgeSummarySync([id]),
    }))
    // This case exercises the legacy per-row add path. Negotiated windows
    // receive a whole snapshot and protect pending creates via changedSessionIds.
    const ready = { type: 'ready', host: READY.host }
    localGate.push(ready)
    assert.deepEqual(await readSome(iterator, 1), [ready])
    relay.transition('online')
    assert.equal((await readSome(iterator, 1))[0].event, 'llm/adapters-updated')
    // The shared status/summary snapshot predates the new conversation.
    assert.equal(pendingLists.length, 1)

    const result = await fetch(`${base}${NEW_CONVERSATION_ROUTE}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: SERVER_ID, request: { ...request, text } }),
    })
    assert.equal(result.status, 200)
    const { value } = await result.json()
    const [id] = workspace.sessionIds
    const virtualId = toVirtual(SERVER_ID, id)
    assert.equal(value.sessionId, virtualId)
    assert.equal(shares.isShared(id), true)
    assert.equal(stored.has(id), true)
    assert.deepEqual(log.filter(([event]) => event === 'prompt').map(([, , prompt]) => prompt.content), [[{ type: 'text', text }]])

    assert.equal(pendingLists.length, 1)
    pendingLists[0]()
    await waitUntil(() => pendingLists.length === 2)
    pendingLists[1]()
    const [added] = await readSome(iterator, 1)
    assert.equal(added.event, 'api-session/added')
    const assertTitle = row => {
      assert.equal(row?.sessionId, virtualId)
      assert.equal(row.blank, false)
      assert.equal(row.projections?.values?.title, text)
    }
    assertTitle(added.args[0])
    const sentinel = { type: 'emit', event: 'test/sentinel', args: [] }
    const assertNoRemoval = async () => {
      await flushAsync()
      localGate.push(sentinel)
      assert.deepEqual(await readSome(iterator, 1), [sentinel])
    }
    await assertNoRemoval()

    relay.transition('offline')
    relay.transition('online')
    assert.equal((await readSome(iterator, 1))[0].event, 'llm/adapters-updated')
    await waitUntil(() => pendingLists.length === 3)
    pendingLists[2]()
    await assertNoRemoval()
    const merged = gateway.rpcBridge('session/list', { args: { _request: {} } }, controller.signal, gateway.operatorPeer())
    await waitUntil(() => pendingLists.length === 4)
    pendingLists[3]()
    const mergedResult = await merged
    assertTitle(mergedResult.value.items.find(row => row.sessionId === virtualId))

    assert.equal(shares.unshare(id, 'manual'), true)
    relay.transition('offline')
    relay.transition('online')
    assert.equal((await readSome(iterator, 1))[0].event, 'llm/adapters-updated')
    await waitUntil(() => pendingLists.length === 5)
    pendingLists[4]()
    assert.deepEqual(await readSome(iterator, 1), [
      { type: 'emit', event: 'api-session/removed', args: [virtualId] },
    ])
  })
}

test('draft HTTP requests send image bytes only to the selected Host and keep older text Hosts compatible', async (t) => {
  const { log, newHost } = await fixture(t)
  const host = newHost()
  const relayCalls = []
  const relays = new Map(['aaaaaaaa', 'bbbbbbbb'].map(hostId => [hostId, {
    entryId: hostId,
    client: {
      state: 'online',
      handshakeInfo: { serverId: hostId, supportsCreateDraft: true, ...(hostId === 'aaaaaaaa' ? { supportsCreateDraftImages: true, supportsDraftSessionReferences: true } : {}) },
      invoke: async (...args) => { relayCalls.push([hostId, ...args]); return { sessionId: 'remote-session' } },
    },
  }]))
  const handler = createNewConversationRoute({
    admit: () => ({}), getPool: () => ({ getByServerId: id => relays.get(id), isVirtual: () => false }),
    submitLocal: input => host.submit('owner', input), getRecentHost: () => 'local',
    saveRecentHost: async () => {}, onRemoteCreated() {},
  })
  const server = createServer((req, res) => { void handler(req, res).catch(error => res.destroy(error)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  async function submit(hostId, input) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/_dsh/zen-remote/new-conversation`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hostId, request: input }),
    })
    return { status: response.status, body: await response.json() }
  }
  const localRef = encodeSessionReferenceUri('local-source')
  const remoteRef = encodeSessionReferenceUri(toVirtual('aaaaaaaa', 'shared-source'))
  for (const [hostId, uri] of [['local', remoteRef], ['bbbbbbbb', remoteRef], ['aaaaaaaa', localRef]]) {
    assert.deepEqual(await submit(hostId, { ...request, text: `@[Session](${uri})` }), {
      status: 400, body: { ok: false, error: { code: 'remote-mismatch' } },
    })
  }
  assert.equal(log.length, 0)
  assert.equal(relayCalls.length, 0)
  const legacyRef = encodeSessionReferenceUri(toVirtual('bbbbbbbb', 'shared-source'))
  assert.deepEqual(await submit('bbbbbbbb', { ...request, text: `@[Session](${legacyRef})` }), {
    status: 409, body: { ok: false, error: { code: 'references-require-session' } },
  })
  assert.equal(relayCalls.length, 0)
  const payload = { ...request, images: [screenshot] }
  assert.equal((await submit('local', payload)).status, 200)
  assert.deepEqual(log.find(([event]) => event === 'prompt')[2].content, [{ type: 'text', text: request.text }, screenshot])
  assert.equal(relayCalls.length, 0)
  assert.deepEqual(await submit('bbbbbbbb', payload), { status: 409, body: { ok: false, error: { code: 'draft-images-unsupported' } } })
  assert.equal(relayCalls.length, 0)
  assert.deepEqual(await submit('aaaaaaaa', payload), {
    status: 200, body: { ok: true, value: { sessionId: toVirtual('aaaaaaaa', 'remote-session'), preferenceSaved: true } },
  })
  assert.equal((await submit('bbbbbbbb', request)).status, 200)
  assert.deepEqual(relayCalls, [
    ['aaaaaaaa', 'session', 'createWithFirstMessage', { request: payload }],
    ['bbbbbbbb', 'session', 'createWithFirstMessage', { request }],
  ])
  const mentioned = { ...request, text: `@[Session](${remoteRef})` }
  relays.get('aaaaaaaa').identityPending = true
  assert.deepEqual(await submit('aaaaaaaa', mentioned), {
    status: 503, body: { ok: false, error: { code: 'remote-connecting' } },
  })
  assert.equal(relayCalls.length, 2)
  relays.get('aaaaaaaa').identityPending = false
  assert.equal((await submit('aaaaaaaa', mentioned)).status, 200)
  assert.deepEqual(relayCalls.at(-1), ['aaaaaaaa', 'session', 'createWithFirstMessage', {
    request: { ...request, text: `@[Session](${encodeSessionReferenceUri('shared-source')})` },
  }])
  const identity = { ...request, text: mentioned.text.replace('dsh-session:', 'dsh-session-id:') }
  assert.equal((await submit('bbbbbbbb', identity)).status, 400)
  assert.equal((await submit('aaaaaaaa', identity)).status, 200)
  assert.equal(relayCalls.at(-1)[3].request.text, `@[Session](${encodeSessionReferenceUri('shared-source').replace('dsh-session:', 'dsh-session-id:')})`)
  // A screenshot above the old text JSON cap must still reach the selected relay.
  const large = { ...payload, images: [{ ...screenshot, data: 'AAAA'.repeat(600_000) }] }
  assert.equal((await submit('aaaaaaaa', large)).status, 200)
  assert.deepEqual(relayCalls.at(-1), ['aaaaaaaa', 'session', 'createWithFirstMessage', { request: large }])
})

test('draft lookup uses the released native search with Workspace roots, limits, and live contents', async (t) => {
  if (!process.env.DSH_INSTALL_DIR) return t.skip('requires a launched DSH installation')
  const entrypoint = join(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const { directory, log, workspace, services } = await fixture(t)
  const root = await realpath(directory)
  workspace.path = join(root, 'workspace')
  const outside = join(root, 'outside')
  await Promise.all([
    mkdir(join(workspace.path, 'src'), { recursive: true }),
    mkdir(join(workspace.path, 'node_modules'), { recursive: true }),
    mkdir(outside),
    mkdir(`${workspace.path}-sibling`),
  ])
  await Promise.all([
    writeFile(join(workspace.path, 'src', 'hello.ts'), 'private file contents'),
    writeFile(join(workspace.path, 'node_modules', 'hidden-dependency'), ''),
    writeFile(join(workspace.path, '.hidden-file'), ''),
    writeFile(join(outside, 'outside-secret'), ''),
    writeFile(join(workspace.path, 'hello at root.ts'), ''),
    writeFile(join(`${workspace.path}-sibling`, 'sibling.txt'), ''),
    symlink(outside, join(workspace.path, 'external'), 'junction'),
    ...Array.from({ length: 24 }, (_, i) => writeFile(join(workspace.path, `pick-${i}.txt`), '')),
  ])
  const lookup = createDraftFileCandidates(() => services.workspaceRegistry, entrypoint)
  const query = (query, workspaceId = request.workspaceId, signal = new AbortController().signal) => lookup({ workspaceId, query }, signal)
  assert.deepEqual(await query('src/'), [{ path: 'src/hello.ts', kind: 'file' }])
  assert.deepEqual(await query('src/hello'), [{ path: 'src/hello.ts', kind: 'file' }])
  assert.deepEqual(await query(`${workspace.path}/src/hel`), [{ path: 'src/hello.ts', kind: 'file' }])
  assert.deepEqual(await query(`${workspace.path}/hello`), [{ path: 'hello at root.ts', kind: 'file' }])
  assert.ok((await query(`${workspace.path}/`)).some(row => row.path === 'src'))
  assert.deepEqual(await query(`${workspace.path}/.`), (await query('./.')).map(row => ({ ...row, path: row.path.slice(2) })))
  assert.ok((await query(`${workspace.path}/.`)).some(row => row.path === '.hidden-file'))
  assert.deepEqual(await query(`${workspace.path}/src/`), await query('src/'))
  assert.deepEqual((await query('src'))[0], { path: 'src', kind: 'directory' })
  assert.equal((await query('pick')).length, 20)
  for (const input of ['../outside/', 'src/../../outside/', outside + '/', 'C:\\Windows\\', 'external/', 'hidden-dependency', 'outside-secret', 'hidden-file', `${workspace.path}-sibling/`, `${workspace.path}/src/../`, `${workspace.path}/external/`]) {
    assert.deepEqual(await query(input), [], input)
  }
  assert.deepEqual(await query('.hidden-file'), [{ path: '.hidden-file', kind: 'file' }])
  await assert.rejects(query('', outside), { code: 'workspace-not-found' })
  await assert.rejects(query('', request.workspaceId, AbortSignal.abort()), { name: 'AbortError' })
  await rm(join(workspace.path, 'src', 'hello.ts'))
  assert.deepEqual(await query(`${workspace.path}/src/hel`), [])
  workspace.path = join(workspace.path, 'external')
  await assert.rejects(query(''), { code: 'workspace-not-found' })
  assert.deepEqual(log, [])
})

async function draftSearchFixture(t, source) {
  const { directory, workspace, services } = await fixture(t)
  const root = workspace.path = await realpath(directory)
  const entrypoint = join(root, 'dsh.mjs')
  const pkg = join(root, 'node_modules', '@deepseek-ai', 'dsh-file-reference-local')
  await mkdir(pkg, { recursive: true })
  await Promise.all([
    writeFile(entrypoint, ''),
    writeFile(join(pkg, 'package.json'), JSON.stringify({ exports: './index.mjs' })),
    writeFile(join(pkg, 'index.mjs'), source),
  ])
  return { root, entrypoint, getRegistry: () => services.workspaceRegistry }
}

test('rc.2 draft lookup prefers the service factory and applies its exclusions to remote At queries', async t => {
  const { root, entrypoint, getRegistry } = await draftSearchFixture(t, `
    export default class LocalFileReferenceService {
      static defaultExcludedDirectories = Object.freeze(['ignored'])
      static createWorkspaceSearch(root) {
        if (this !== LocalFileReferenceService) throw new Error('Missing factory receiver')
        return {
          async list(query, signal) {
            signal.throwIfAborted()
            return [{ path: query, kind: 'file' }]
          },
          dispose() { LocalFileReferenceService.disposedRoot = root },
        }
      }
    }
    export const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES = ['legacy']
    export const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 20
    export const DEFAULT_FILE_SEARCH_MAX_RESULTS = 5
    export class WorkspaceFileSearch {
      async list() { throw new Error('Do not use legacy search when the factory exists') }
      dispose() {}
    }
  `)
  const { default: service } = await import(pathToFileURL(join(root, 'node_modules', '@deepseek-ai', 'dsh-file-reference-local', 'index.mjs')).href)
  const signal = new AbortController().signal
  const lookup = createDraftFileCandidates(getRegistry, entrypoint, () => ({
    async list(query, receivedSignal, workspace) {
      assert.equal(receivedSignal, signal)
      assert.deepEqual(workspace, { root, excludedDirectories: ['ignored'] })
      return [{ path: query, kind: 'file' }]
    },
  }), true)
  const query = join(root, 'example.txt')
  assert.deepEqual(await lookup({ workspaceId: request.workspaceId, query }, signal), [{ path: query, kind: 'file', external: true }])
  assert.equal(service.disposedRoot, undefined)
  assert.deepEqual(await lookup({ workspaceId: request.workspaceId, query: 'file.txt' }, signal), [{ path: 'file.txt', kind: 'file' }])
  assert.equal(service.disposedRoot, root)
})

test('rc.2 draft lookup rejects invalid factory results and invalid directory exclusions', async t => {
  for (const [exclusions, result] of [['[42]', '{ list() {}, dispose() {} }'], ['[]', '{ list() {} }'], ['[]', '{ dispose() {} }']]) {
    const { entrypoint, getRegistry } = await draftSearchFixture(t, `
      export default class LocalFileReferenceService {
        static defaultExcludedDirectories = ${exclusions}
        static createWorkspaceSearch() { return ${result} }
      }
    `)
    const lookup = createDraftFileCandidates(getRegistry, entrypoint)
    await assert.rejects(lookup({ workspaceId: request.workspaceId, query: '' }, new AbortController().signal), {
      status: 409, code: 'draft-file-candidates-unsupported',
    })
  }
})

test('draft lookup resolves the public search through a strict DSH Web dependency layout', async (t) => {
  const { directory, workspace, services } = await fixture(t)
  const root = await realpath(directory)
  workspace.path = root
  const entrypoint = join(root, 'dsh.mjs')
  const web = join(root, 'node_modules', '@deepseek-ai', 'dsh-web-app')
  const pkg = join(web, 'node_modules', '@deepseek-ai', 'dsh-file-reference-local')
  await mkdir(pkg, { recursive: true })
  await Promise.all([
    writeFile(entrypoint, ''),
    writeFile(join(web, 'package.json'), JSON.stringify({ exports: { './package.json': './package.json' } })),
    writeFile(join(pkg, 'package.json'), JSON.stringify({ exports: './index.mjs' })),
    writeFile(join(pkg, 'index.mjs'), `
      export const DEFAULT_FILE_SEARCH_MAX_RESULTS = 20
      export const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 50000
      export const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES = ['node_modules']
      export class WorkspaceFileSearch {
        constructor(root, config) {
          if (root !== ${JSON.stringify(root)} || config.maxResults !== 20 || config.maxEntries !== 50000
              || config.excludedDirectories[0] !== 'node_modules') throw new Error('Expected the native defaults and registry root')
        }
        async list(query, signal) {
          signal.throwIfAborted()
          return [{ path: query, kind: 'file' }]
        }
        dispose() {}
      }
    `),
  ])
  const lookup = createDraftFileCandidates(() => services.workspaceRegistry, entrypoint)
  assert.deepEqual(await lookup({ workspaceId: request.workspaceId, query: 'example.txt' }, new AbortController().signal), [
    { path: 'example.txt', kind: 'file' },
  ])
})

test('draft lookup reports an unsupported DSH installation even when the Workspace is known', async (t) => {
  const { services } = await fixture(t)
  const lookup = createDraftFileCandidates(() => services.workspaceRegistry, '')
  await assert.rejects(lookup({ workspaceId: request.workspaceId, query: '' }, new AbortController().signal), {
    status: 409, code: 'draft-file-candidates-unsupported',
  })
})

async function listenForDraftRequests(t, handler) {
  const server = createServer((req, res) => { void handler(req, res).catch(error => res.destroy(error)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

test('draft capabilities dispatch only to the chosen Host and gracefully omit fields on an older peer', async (t) => {
  const { newHost, services, log } = await fixture(t)
  const address = { provider: selection.provider, model: selection.model, agentPreset: 'preset-a' }
  const local = { speed: { options: ['standard', 'fast'], value: 'standard' } }
  const remote = { speed: { options: ['standard', 'ultrafast'], value: 'ultrafast' } }
  services.magpieDraftModelControls = { describe: () => local, validate() {}, initialize() {} }
  const calls = []
  const modern = {
    entryId: 'paired', client: { state: 'online', handshakeInfo: { serverId: 'aaaaaaaa', supportsCreateDraft: true, supportsDraftModelControls: true },
      subscribe: () => () => {}, invoke: async (...args) => { calls.push(args); return remote } },
  }
  const legacy = { entryId: 'legacy', client: { state: 'online', handshakeInfo: { serverId: 'bbbbbbbb', supportsCreateDraft: true }, invoke: () => assert.fail('older Host must not be invoked') } }
  const entries = new Map([['aaaaaaaa', modern], ['bbbbbbbb', legacy]])
  const host = newHost()
  const handler = createNewConversationRoute({
    admit: () => ({ peer: {} }), getPool: () => ({ getByServerId: id => entries.get(id), isVirtual: () => false }),
    describeLocalModelControls: input => host.describeModelControls(input),
    submitLocal: () => assert.fail('reading controls must not create a Session'),
  })
  const base = await listenForDraftRequests(t, handler)
  const post = payload => postDraftLookup(base + NEW_CONVERSATION_ROUTE, payload)
  const read = (hostId, modelControls) => post({ hostId, modelControls })
  assert.deepEqual((await read('local', address)).body, { ok: true, value: local })
  assert.deepEqual((await read('local', { ...address, workspaceId: request.workspaceId })).body, { ok: true, value: local })
  const remoteAddress = { ...address, agentPreset: 'preset-b', workspaceId: request.workspaceId }
  assert.deepEqual((await read('aaaaaaaa', remoteAddress)).body, { ok: true, value: remote })
  assert.deepEqual(calls[0].slice(0, 3), ['session', 'draftModelControls', { request: remoteAddress }])
  assert.deepEqual((await read('bbbbbbbb', address)).body, { ok: true, value: {} })
  assert.equal((await read('aaaaaaaa', { ...address, provider: toVirtual('bbbbbbbb', 'test') })).status, 400)
  assert.equal((await post({ hostId: 'local', request, modelControls: address })).status, 400)
  const oldWrite = await post({ hostId: 'bbbbbbbb', request: { ...request, modelControls: { speed: 'fast' } } })
  assert.equal(oldWrite.body.error.code, 'draft-model-controls-unsupported')
  assert.equal(calls.length, 1)
  assert.deepEqual(log, [])
})

const draftLookup = { workspaceId: request.workspaceId, query: 'src/' }
const candidates = [{ path: 'src/code.ts', kind: 'file' }, { path: 'src/nested', kind: 'directory' }]

async function postDraftLookup(url, payload, headers = {}, signal) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload), signal,
  })
  return { status: response.status, body: await response.json() }
}

function abortProbe() {
  let entered, aborted
  const started = new Promise(resolve => { entered = resolve })
  const closed = new Promise(resolve => { aborted = resolve })
  return {
    started, closed,
    lookup(_request, signal) {
      entered()
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => { aborted(); reject(signal.reason) }, { once: true })
      })
    },
  }
}

test('draft candidate HTTP lookup enforces admission and targets only the selected Host', { timeout: 5000 }, async (t) => {
  const local = abortProbe()
  const remote = abortProbe()
  const calls = []
  const relays = new Map(['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map(hostId => [hostId, {
    entryId: hostId,
    client: {
      state: 'online', handshakeInfo: { serverId: hostId }, subscribe: () => () => {},
      async invoke(namespace, method, args, signal) {
        calls.push([hostId, namespace, method, args])
        if (hostId === 'bbbbbbbb') throw new RelayError('forbidden-method', undefined, 403)
        if (hostId === 'cccccccc') return remote.lookup(args.request, signal)
        const invalidPaths = ['/private/path', 'src/../outside', 'src/line\nbreak', 'src/"quote"', 'x'.repeat(4097)]
        return [
          ...invalidPaths.map(path => ({ path, kind: 'file' })),
          { ...candidates[0], content: 'never forwarded' }, candidates[1],
          ...Array.from({ length: 20 }, (_, i) => ({ path: `src/${i}.txt`, kind: 'file' })),
        ]
      },
    },
  }]))
  const origin = await listenForDraftRequests(t, createNewConversationRoute({
    admit: req => req.headers['x-test-denied'] ? { rejection: 401 } : { peer: {} },
    getPool: () => ({ getByServerId: id => relays.get(id), isVirtual: () => false }),
    getRecentHost: () => 'local', saveRecentHost: () => assert.fail('saved a Host preference'),
    submitLocal: () => assert.fail('submitted a conversation'), onRemoteCreated: () => assert.fail('published a session'),
    listLocalDraftFileCandidates: (input, signal) => {
      calls.push(['local', input])
      return input.query === 'cancel' ? local.lookup(input, signal) : Promise.resolve(candidates)
    },
  }))
  const url = origin + NEW_CONVERSATION_ROUTE
  const post = (hostId, fields = {}, headers, signal) => postDraftLookup(url, { hostId, fileCandidates: draftLookup, ...fields }, headers, signal)
  assert.equal((await post('local', {}, { 'x-test-denied': 'yes' })).status, 401)
  assert.equal((await post('local', {}, { origin: 'https://foreign.test' })).status, 403)
  assert.equal((await post('local', {}, { 'x-zen-remote-via': 'gateway' })).status, 403)
  for (const fields of [{ request }, { fileCandidates: { ...draftLookup, cwd: '/tmp' } }, { fileCandidates: { ...draftLookup, query: 'x'.repeat(4097) } }, { fileCandidates: { ...draftLookup, query: '\0' } }]) {
    assert.equal((await post('local', fields)).status, 400)
  }
  assert.equal((await post('dddddddd')).status, 404)
  assert.deepEqual(calls, [])
  assert.deepEqual(await post('local'), { status: 200, body: { ok: true, value: candidates } })
  assert.deepEqual(await post('aaaaaaaa'), { status: 200, body: { ok: true, value: [
    ...candidates, ...Array.from({ length: 18 }, (_, i) => ({ path: `src/${i}.txt`, kind: 'file' })),
  ] } })
  assert.deepEqual(await post('bbbbbbbb'), { status: 409, body: { ok: false, error: { code: 'draft-file-candidates-unsupported' } } })
  assert.deepEqual(calls, [
    ['local', draftLookup],
    ['aaaaaaaa', 'session', 'draftFileCandidates', { request: draftLookup }],
    ['bbbbbbbb', 'session', 'draftFileCandidates', { request: draftLookup }],
  ])
  const absolute = { ...draftLookup, query: '/target workspace/src/co' }
  assert.equal((await post('aaaaaaaa', { fileCandidates: absolute })).status, 200)
  assert.deepEqual(calls.at(-1), ['aaaaaaaa', 'session', 'draftFileCandidates', { request: absolute }])
  relays.get('aaaaaaaa').identityPending = true
  const beforePending = calls.length
  assert.deepEqual(await post('aaaaaaaa', { fileCandidates: absolute }), { status: 503, body: { ok: false, error: { code: 'remote-connecting' } } })
  assert.equal(calls.length, beforePending)
  relays.get('aaaaaaaa').identityPending = false
  const held = Promise.withResolvers()
  const started = Promise.withResolvers()
  const oldRelay = relays.get('aaaaaaaa')
  oldRelay.client.invoke = () => { started.resolve(); return held.promise }
  const late = post('aaaaaaaa', { fileCandidates: absolute })
  await started.promise
  relays.set('aaaaaaaa', { ...oldRelay, client: { ...oldRelay.client } })
  held.resolve(candidates)
  assert.deepEqual(await late, { status: 503, body: { ok: false, error: { code: 'remote-binding-changed' } } })
  for (const [hostId, probe] of [['local', local], ['cccccccc', remote]]) {
    const controller = new AbortController()
    const result = assert.rejects(post(hostId, { fileCandidates: { ...draftLookup, query: 'cancel' } }, {}, controller.signal), { name: 'AbortError' })
    await probe.started
    controller.abort()
    await Promise.all([result, probe.closed])
  }
})

test('the specialized relay lookup checks device authentication and cancels on disconnect', { timeout: 5000 }, async (t) => {
  const { directory, log } = await fixture(t)
  const probe = abortProbe()
  const secret = 'a'.repeat(64)
  const headers = {
    'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'device-1',
  }
  const base = {
    secret, store: createShareStore({ file: join(directory, 'shares.json'), idleHours: 48 }),
    serverInfo: { serverId: '0123abcd', serverName: () => 'test', dshVersion: 'test' },
    gateway: { invoke() { assert.fail('forwarded the specialized request to the native gateway') } },
    createWithFirstMessage() { assert.fail('submitted a conversation') },
  }
  const handler = createRelayHandler({ ...base, listDraftFileCandidates: (input, signal) => {
    log.push(input)
    return input.query === 'cancel' ? probe.lookup(input, signal) : Promise.resolve(candidates)
  } })
  const origin = await listenForDraftRequests(t, handler)
  const older = await listenForDraftRequests(t, createRelayHandler(base))
  const invoke = (args = { request: draftLookup }, auth = headers, signal, target = origin) => postDraftLookup(
    `${target}/_dsh/zen-remote/relay/v1/invoke`, { namespace: 'session', method: 'draftFileCandidates', args }, auth, signal,
  )
  assert.equal((await invoke(undefined, { ...headers, 'x-zen-remote-secret': 'wrong' })).status, 401)
  assert.equal((await invoke(undefined, { ...headers, 'x-zen-remote-role': 'browser' })).status, 401)
  assert.equal((await invoke(undefined, { ...headers, 'x-zen-remote-device': '' })).status, 403)
  assert.equal((await invoke({ request: draftLookup, cwd: '/tmp' })).status, 400)
  assert.equal((await invoke({ request: { ...draftLookup, cwd: '/tmp' } })).status, 400)
  assert.deepEqual(await invoke(undefined, headers, undefined, older), { status: 409, body: { ok: false, error: { code: 'draft-file-candidates-unsupported' } } })
  assert.deepEqual(log, [])
  assert.deepEqual(await invoke(), { status: 200, body: { ok: true, value: candidates } })
  assert.deepEqual(log, [draftLookup])
  const controller = new AbortController()
  const result = assert.rejects(invoke({ request: { ...draftLookup, query: 'cancel' } }, headers, controller.signal), { name: 'AbortError' })
  await probe.started
  controller.abort()
  await Promise.all([result, probe.closed])
  assert.deepEqual(await invoke(), { status: 200, body: { ok: true, value: candidates } })
})

test('draft external references cross the authenticated routes with the selected Host workspace', async (t) => {
  if (!process.env.DSH_AT_ENHANCEMENT_ENTRY || !process.env.DSH_INSTALL_DIR) return t.skip('requires the built enhancement plugin and DSH installation')
  const plugin = await import(pathToFileURL(process.env.DSH_AT_ENHANCEMENT_ENTRY).href)
  const { Context } = await import('@deepseek-ai/cordis')
  const { directory, workspace, services } = await fixture(t)
  const root = await realpath(directory)
  workspace.path = join(root, 'data workspace')
  const outside = join(root, 'code')
  const grants = join(root, 'draft-grants.json')
  const { readDraftPathGrants } = require('../lib/new-conversation/draft-path-grants.js')
  await mkdir(workspace.path)
  await mkdir(outside)
  await mkdir(join(workspace.path, 'node_modules'))
  await writeFile(join(workspace.path, 'node_modules', 'ignored.txt'), '')
  await writeFile(join(workspace.path, 'inside.txt'), '')
  await writeFile(join(outside, 'private.txt'), '')
  await mkdir(join(outside, 'docs'))
  await symlink(workspace.path, join(outside, 'alias'), 'junction')
  const ctx = new Context()
  const controls = new Map()
  const previousHome = process.env.HOME
  process.env.HOME = root
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome })
  ctx.provide('webServer', { register(route) { controls.set(route.path, route.handler); return () => {} } })
  ctx.provide('profileContext', { dir: root })
  ctx.plugin({ ...plugin, inject: ['webServer', 'profileContext'] }, { enabled: true })
  const getExternal = () => ctx.reflect.get('draftExternalFileReferences')
  await waitUntil(() => getExternal() !== undefined)
  const entrypoint = join(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const lookup = remote => createDraftFileCandidates(() => services.workspaceRegistry, entrypoint, getExternal, remote, (device, workspaceId) => readDraftPathGrants(grants, device, workspaceId))
  const secret = 'd'.repeat(64)
  const headers = { 'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'paired-device' }
  const origin = await listenForDraftRequests(t, createRelayHandler({ secret,
    store: createShareStore({ file: join(root, 'shares.json'), idleHours: 48 }),
    serverInfo: { serverId: 'aaaaaaaa', serverName: () => 'isolated', dshVersion: 'test' },
    gateway: { invoke() { assert.fail('used an Agent-scoped endpoint') } },
    listDraftFileCandidates: lookup(true),
  }))
  const relay = { state: 'online', handshakeInfo: { serverId: 'aaaaaaaa' }, subscribe: () => () => {},
    async invoke(namespace, method, args, signal) {
      const { body } = await postDraftLookup(origin + '/_dsh/zen-remote/relay/v1/invoke', { namespace, method, args }, headers, signal)
      if (!body.ok) throw new RelayError(body.error.code)
      return body.value
    },
  }
  const frontend = await listenForDraftRequests(t, createNewConversationRoute({
    admit: req => req.headers['x-test-denied'] ? { rejection: 403 } : { peer: {} },
    getPool: () => ({ getByServerId: () => ({ client: relay }), isVirtual: () => false }),
    getRecentHost: () => 'local', saveRecentHost: () => assert.fail('saved preference'),
    submitLocal: () => assert.fail('created a session'), onRemoteCreated: () => assert.fail('published a session'),
    listLocalDraftFileCandidates: lookup(false),
  }))
  const post = (hostId, query, auth) => postDraftLookup(frontend + NEW_CONVERSATION_ROUTE,
    { hostId, fileCandidates: { workspaceId: request.workspaceId, query } }, auth)
  const local = (query, auth) => post('local', query, auth)
  const remote = query => post('aaaaaaaa', query)
  const value = async promise => {
    const { body } = await promise
    assert.equal(body.ok, true, JSON.stringify(body))
    return body.value
  }
  assert.equal((await local(outside + '/', { 'x-test-denied': 'true' })).status, 403)
  assert.ok((await value(local(outside + '/'))).some(row => row.path === join(outside, 'private.txt')))
  assert.deepEqual(await value(remote(outside + '/')), [])
  assert.deepEqual(await value(remote('~/')), [{ path: workspace.path, kind: 'directory', external: true, browseOnly: true }])
  assert.deepEqual(await value(remote(root + '/data')), [{ path: workspace.path, kind: 'directory', external: true, browseOnly: true }])
  assert.deepEqual(await value(remote(workspace.path + '/')), [{ path: join(workspace.path, 'inside.txt'), kind: 'file', external: true }])
  const grant = { device: 'paired-device', workspaceId: request.workspaceId, root: outside }
  const save = entries => writeFile(grants, JSON.stringify(entries), { mode: 0o600 })
  await save([{ ...grant, device: 'other-device' }, { ...grant, workspaceId: 'other-workspace' }, { ...grant, root: '/' }])
  assert.deepEqual(await value(remote(outside + '/')), [])
  await save([grant])
  assert.deepEqual(await value(remote(outside)), [{ path: outside, kind: 'directory', external: true }])
  assert.deepEqual(await value(remote(outside + '/')), [
    { path: join(outside, 'docs'), kind: 'directory', external: true },
    { path: join(outside, 'private.txt'), kind: 'file', external: true },
  ])
  assert.deepEqual(await value(remote(outside + '/alias/')), [])
  assert.ok((await value(remote('~/'))).some(row => row.path === outside && !row.browseOnly))
  await save([])
  assert.deepEqual(await value(remote(outside + '/')), [])
  await save([grant])
  const provider = getExternal()
  const revokeDuringSearch = createDraftFileCandidates(() => services.workspaceRegistry, entrypoint, () => ({
    async list(query, signal, scope) {
      const rows = await provider.list(query, signal, scope)
      if (scope.root === outside) await save([])
      return rows
    },
  }), true, (device, workspaceId) => readDraftPathGrants(grants, device, workspaceId))
  assert.deepEqual(await revokeDuringSearch({ workspaceId: request.workspaceId, query: outside + '/' }, new AbortController().signal, grant.device), [])
  await save([grant])
  const config = await listenForDraftRequests(t, async (req, res) => controls.get('/_dsh/at-enhancement/config')(req, res))
  assert.equal((await postDraftLookup(config, { enabled: false })).status, 200)
  assert.deepEqual(await value(local(outside + '/')), [])
  assert.deepEqual(await value(remote('~/')), [])
  assert.deepEqual(await value(remote(outside + '/')), [])
  assert.deepEqual(await value(remote(workspace.path + '/')), [{ path: 'inside.txt', kind: 'file' }])
})

test('draft skills use the trusted Core catalog and return only names and scopes', async () => {
  const rows = [
    { name: 'global-skill', scope: 'user', path: '/private', description: 'private description', content: 'private skill' },
    { name: 'project-skill', scope: 'project' }, { name: 'global-skill', scope: 'project' },
    { name: 'a/b', scope: 'user' }, { name: 'builtin', scope: 'bundled' },
  ]
  const ops = []
  const lookup = createDraftSkillCandidates(() => ({ async previewDraft(input, signal) {
    ops.push(input)
    assert.equal(signal.aborted, false)
    if (input.workspaceId === 'unknown') throw Object.assign(new Error('/private'), { code: 'DRAFT_SKILL_INVALID_WORKSPACE' })
    return { skills: rows }
  } }))
  const signal = new AbortController().signal
  assert.deepEqual(await lookup({}, signal), [{ name: 'global-skill', scope: 'user' }])
  assert.deepEqual(await lookup({ workspaceId: 'work', agentPreset: 'standard' }, signal), [
    { name: 'global-skill', scope: 'user' }, { name: 'project-skill', scope: 'project' },
  ])
  await assert.rejects(lookup({ workspaceId: 'unknown' }, signal), { code: 'workspace-not-found', status: 404 })
  await assert.rejects(createDraftSkillCandidates(() => undefined)({}, signal), { code: 'draft-skills-unsupported' })
  assert.deepEqual(ops, [{}, { workspaceId: 'work', agentPreset: 'standard' }, { workspaceId: 'unknown' }])
})

test('draft skill relay requires sharing, filters output, and rechecks disclosure after the lookup', { timeout: 5000 }, async (t) => {
  const { directory } = await fixture(t)
  const store = createShareStore({ file: join(directory, 'skill-shares.json'), idleHours: 48 })
  const secret = 'b'.repeat(64)
  const auth = { 'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'device' }
  const calls = []
  const handler = createRelayHandler({ secret, store,
    serverInfo: { serverId: 'aaaaaaaa', serverName: () => 'test', dshVersion: 'test' },
    gateway: { invoke() { assert.fail('forwarded to the native gateway') } },
    async listDraftSkillCandidates(input) {
      calls.push(input)
      if (input.agentPreset === 'revoke') store.unshare('shared', 'manual')
      return [{ name: 'global-skill', scope: 'user', path: '/private' }, { name: 'project-skill', scope: 'project' }]
    },
  })
  const origin = await listenForDraftRequests(t, handler)
  const lookup = (request, headers = auth) => postDraftLookup(origin + '/_dsh/zen-remote/relay/v1/invoke',
    { namespace: 'session', method: 'draftSkillCandidates', args: { request } }, headers)
  assert.equal((await lookup({}, { ...auth, 'x-zen-remote-role': 'browser' })).status, 401)
  assert.equal((await lookup({})).status, 403)
  store.share('shared')
  assert.equal((await lookup({ cwd: '/private' })).status, 400)
  assert.deepEqual(calls, [])
  assert.deepEqual(await lookup({}), { status: 200, body: { ok: true, value: [{ name: 'global-skill', scope: 'user' }] } })
  assert.deepEqual(await lookup({ workspaceId: 'work' }), { status: 200, body: { ok: true, value: [
    { name: 'global-skill', scope: 'user' }, { name: 'project-skill', scope: 'project' },
  ] } })
  assert.equal((await lookup({ agentPreset: 'revoke' })).status, 403)
})

test('draft skill HTTP lookup discards a response from a replaced Host connection', { timeout: 5000 }, async (t) => {
  const input = { workspaceId: 'work', agentPreset: 'standard' }
  const relay = { state: 'online', handshakeInfo: { serverId: 'aaaaaaaa' }, lastHandshakeDigest: 'first',
    subscribe: () => () => {}, async invoke(namespace, method, args) {
      assert.deepEqual([namespace, method, args], ['session', 'draftSkillCandidates', { request: input }])
      relay.lastHandshakeDigest = 'second'
      return [{ name: 'stale-skill', scope: 'user' }]
    },
  }
  const origin = await listenForDraftRequests(t, createNewConversationRoute({
    admit: () => ({}), getPool: () => ({ getByServerId: id => id === 'aaaaaaaa' ? { entryId: id, client: relay } : undefined, isVirtual: () => false }),
    getRecentHost: () => 'local', saveRecentHost: () => assert.fail('saved a Host preference'),
    submitLocal: () => assert.fail('created a conversation'), onRemoteCreated: () => assert.fail('published a session'),
  }))
  const url = origin + NEW_CONVERSATION_ROUTE
  assert.deepEqual(await postDraftLookup(url, { hostId: 'aaaaaaaa', skillCandidates: input }), {
    status: 503, body: { ok: false, error: { code: 'remote-binding-changed' } },
  })
  assert.equal((await postDraftLookup(url, { hostId: 'bbbbbbbb', skillCandidates: input })).status, 404)
  assert.equal((await postDraftLookup(url, { hostId: 'aaaaaaaa', skillCandidates: input, request })).status, 400)
})

test('the relay dispatches an authenticated exact draft lookup without creating a Session', async (t) => {
  const { directory, log } = await fixture(t)
  const secret = 'a'.repeat(64)
  const headers = { 'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'device-1' }
  const address = { provider: selection.provider, model: selection.model, workspaceId: request.workspaceId, agentPreset: 'preset-a' }
  const value = { contextWindow: { options: [272000, 500000], value: 500000 } }
  const handler = createRelayHandler({
    secret, store: createShareStore({ file: join(directory, 'shares.json'), idleHours: 48 }),
    serverInfo: { serverId: '0123abcd', serverName: () => 'test', dshVersion: 'test' },
    gateway: { invoke() { assert.fail('must use the dedicated draft read') } },
    describeDraftModelControls: async input => { log.push(input); return value },
    createWithFirstMessage() { assert.fail('lookup cannot create an Agent') },
  })
  const origin = await listenForDraftRequests(t, handler)
  const read = (args = { request: address }, auth = headers) => postDraftLookup(`${origin}/_dsh/zen-remote/relay/v1/invoke`,
    { namespace: 'session', method: 'draftModelControls', args }, auth)
  assert.equal((await read(undefined, { ...headers, 'x-zen-remote-role': 'browser' })).status, 401)
  assert.equal((await read(undefined, { ...headers, 'x-zen-remote-device': '' })).status, 403)
  assert.equal((await read({ request: { ...address, sessionId: 'unexpected' } })).status, 400)
  assert.equal((await read({ request: address, modelControls: { speed: 'fast' } })).status, 400)
  assert.deepEqual(log, [])
  assert.deepEqual(await read(), { status: 200, body: { ok: true, value } })
  assert.deepEqual(log, [address])
})

test('updates just the current profile row preference through the config editor', async () => {
  const { saveRecentConversationHost } = await modulePromise
  const entry = {}
  const ctx = { fiber: { entry }, reflect: { get: (name) => {
    assert.equal(name, 'configEditor')
    return { edit: async (actual, update) => {
      assert.equal(actual, entry)
      assert.deepEqual(update({ role: 'peer', recentConversationHost: 'local' }), { role: 'peer', recentConversationHost: '0123abcd' })
    } }
  } } }
  await saveRecentConversationHost(ctx, '0123abcd')
  await assert.rejects(saveRecentConversationHost(ctx, 'invalid'), /Invalid recent/)
  await assert.rejects(saveRecentConversationHost({ fiber: {} }, 'local'), /cannot be saved/)
})
