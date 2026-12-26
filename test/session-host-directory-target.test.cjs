/* dsh-zen-remote · stage 2 target directory relay (src/session-host-directory-target.ts, src/relay-server.ts)
 *
 * Layering (stated so the log is unambiguous):
 * - the real createRelayHandler runs on a real HTTP server with a REAL share
 *   store (temp file) and a controllable fake native gateway; this is a
 *   protocol/handler test, not a live Host;
 * - the peer case uses real PeerMux frames and a real RelayPool/RelayClient
 *   against that handler (still fake native services);
 * - the revocation and parser cases call the target / shared wire directly.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const MODULE_ROOT = process.env.ZR_TEST_MODULE_ROOT
  ? path.resolve(process.env.ZR_TEST_MODULE_ROOT)
  : path.join(__dirname, '..', 'lib')

const { createRelayHandler } = require(path.join(MODULE_ROOT, 'relay-server.js'))
const {
  createSessionHostDirectoryTarget,
  SessionHostDirectoryTargetError,
} = require(path.join(MODULE_ROOT, 'session-host-directory-target.js'))
const { createShareStore } = require(path.join(MODULE_ROOT, 'share-store.js'))
const { createRelayPool } = require(path.join(MODULE_ROOT, 'relay-pool.js'))
const { generatePeerIdentity } = require(path.join(MODULE_ROOT, 'peer', 'crypto.js'))
const { PeerMux } = require(path.join(MODULE_ROOT, 'peer', 'mux.js'))
const wire = require(path.join(MODULE_ROOT, 'session-host-directory-wire.js'))

const SECRET = 'e5f6g7h8'.repeat(8)
const NS = 'zenSessionHostDirectory'
const INVOKE_PATH = '/_dsh/zen-remote/relay/v1/invoke'
const STREAM_PATH = '/_dsh/zen-remote/relay/v1/stream'

function defaultDescriptors() {
  return {
    'workspace/followLocal': {
      namespace: 'workspace', method: 'followLocal', service: 'workspaceController', mode: 'stream',
      invocation: { kind: 'direct' }, parameters: [], cancellation: { parameter: 'signal' },
      result: { mode: 'strict' },
    },
    'agentPresets/localList': {
      namespace: 'agentPresets', method: 'localList', service: 'agentPresets',
      implementation: 'remoteExportLocalList', invocation: { kind: 'direct' }, parameters: [],
      result: { mode: 'strict' },
    },
    'models/localCatalog': {
      namespace: 'models', method: 'localCatalog', service: 'modelController',
      invocation: { kind: 'direct' }, parameters: [], result: { mode: 'strict' },
    },
    'permissionPresets/catalog': {
      namespace: 'permissionPresets', method: 'catalog', service: 'permissionPresets',
      invocation: { kind: 'direct' }, parameters: [], result: { mode: 'strict' },
    },
  }
}

function defaultServices() {
  return {
    workspaceController: { followLocal() {} },
    agentPresets: { remoteExportLocalList() {} },
    modelController: { localCatalog() {} },
    permissionPresets: { catalog() {}, resolve() {}, current() {}, set() {} },
    workspaceRegistry: { get() { return undefined } },
  }
}

function makeReflect(state) {
  return () => ({
    get(name) {
      if (name === 'typert') {
        return {
          local: {
            get: endpoint => state.descriptors[endpoint],
            hasSeen: endpoint => state.hasSeen ? state.hasSeen.has(endpoint) : false,
          },
        }
      }
      return state.services[name]
    },
  })
}

function makeGateway(handlers = {}) {
  const calls = []
  const streamCalls = []
  return {
    calls,
    streamCalls,
    gateway: {
      invoke: async (call) => {
        calls.push(call)
        if (handlers.invoke !== undefined) return handlers.invoke(call)
        throw new Error(`unexpected invoke ${call.namespace}/${call.method}`)
      },
      stream: async (call) => {
        streamCalls.push(call)
        if (handlers.stream !== undefined) return handlers.stream(call)
        throw new Error(`unexpected stream ${call.namespace}/${call.method}`)
      },
    },
  }
}

function authHeaders(extra = {}) {
  const headers = {
    'content-type': 'application/json',
    'x-zen-remote-secret': SECRET,
    'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client',
    'x-zen-remote-device': 'device-1',
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete headers[key]
    else headers[key] = value
  }
  return headers
}

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-host-directory-'))
  const store = options.store ?? createShareStore({ file: path.join(root, 'shares.json'), idleHours: 48 })
  const state = options.state ?? {
    descriptors: defaultDescriptors(),
    services: defaultServices(),
    hasSeen: new Set(),
  }
  const gatewayBox = options.gatewayBox ?? makeGateway(options.gatewayHandlers)
  const draftCalls = []
  const describeDraftPermissions = options.describeDraftPermissions ?? (async (device, workspaceId) => {
    draftCalls.push({ device, workspaceId })
    return {
      options: [
        { value: 'default', name: 'Default', description: 'Default preset' },
        { value: 'danger-full-access', name: 'Danger', fullAccess: true },
        { value: 'auto', name: 'Auto' },
      ],
      defaultPreset: 'default',
    }
  })
  const hasWorkspaceCalls = []
  const hasWorkspace = options.hasWorkspace ?? ((workspaceId) => {
    hasWorkspaceCalls.push(workspaceId)
    return workspaceId === 'workspace-1'
  })
  const peer = options.peer ?? { principal: { kind: 'owner' } }
  const handler = createRelayHandler({
    secret: SECRET,
    store,
    gateway: gatewayBox.gateway,
    serverInfo: { serverId: '0123abcd', serverName: () => 'Target Host', dshVersion: 'test' },
    getPeer: () => peer,
    ...(options.withoutTarget
      ? {}
      : {
        sessionHostDirectory: {
          reflect: makeReflect(state),
          describeDraftPermissions,
          hasWorkspace,
        },
      }),
  })
  const server = http.createServer((req, res) => { handler(req, res).catch(() => { try { res.destroy() } catch {} }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    handler.closeAll()
    server.closeAllConnections()
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/_dsh/zen-remote/relay`
  const post = async (endpoint, body, headers = {}) => {
    const res = await fetch(`${base}/v1/${endpoint}`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify(body),
      headers: authHeaders(headers),
    })
    const text = await res.text()
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text) }
  }
  const invoke = (namespace, method, args, headers) => post('invoke', { namespace, method, args }, headers)
  return {
    root, store, state, handler, server, post, invoke,
    gatewayBox, draftCalls, hasWorkspaceCalls, peer, base,
  }
}

test('shared wire parsers keep the closed request/response shapes', () => {
  assert.equal(wire.SESSION_HOST_DIRECTORY_NAMESPACE, NS)
  assert.equal(wire.SESSION_HOST_DIRECTORY_ROUTE, '/_dsh/zen-remote/client/session-host-directory')
  assert.equal(wire.SESSION_HOST_DIRECTORY_VERSION, 1)
  assert.equal(wire.sessionHostDirectoryEndpoint('describe'), `${NS}/describe`)
  assert.equal(wire.isSessionHostDirectoryEndpoint(NS, 'describe'), true)
  assert.equal(wire.isSessionHostDirectoryEndpoint(NS, 'read'), true)
  assert.equal(wire.isSessionHostDirectoryEndpoint(NS, 'followLocal'), false)
  assert.equal(wire.isSessionHostDirectoryEndpoint('workspace', 'followLocal'), false)

  assert.deepEqual(wire.parseSessionHostDirectoryDescribeArgs({ version: 1 }), { version: 1 })
  for (const bad of [undefined, null, [], {}, { version: 2 }, { version: 1, extra: true }, { version: '1' }]) {
    assert.equal(wire.parseSessionHostDirectoryDescribeArgs(bad), undefined)
  }

  for (const operation of ['workspaces', 'agentPresets', 'models']) {
    assert.deepEqual(wire.parseSessionHostDirectoryReadArgs({ version: 1, operation }), { version: 1, operation })
    assert.equal(wire.parseSessionHostDirectoryReadArgs({ version: 1, operation, workspaceId: 'workspace-1' }), undefined)
  }
  assert.deepEqual(
    wire.parseSessionHostDirectoryReadArgs({ version: 1, operation: 'permissions', workspaceId: 'workspace-1' }),
    { version: 1, operation: 'permissions', workspaceId: 'workspace-1' },
  )
  for (const bad of [
    { version: 2, operation: 'workspaces' },
    { version: 1, operation: 'describe' },
    { version: 1, operation: 'permissions' },
    { version: 1, operation: 'permissions', workspaceId: '' },
    { version: 1, operation: 'permissions', workspaceId: 'zr~0123abcd~workspace-1' },
    { version: 1, operation: 'permissions', workspaceId: 'workspace-1', extra: true },
    { version: 1, operation: 'workspaces', extra: true },
  ]) assert.equal(wire.parseSessionHostDirectoryReadArgs(bad), undefined)

  assert.deepEqual(
    wire.parseSessionHostDirectoryPostRequest({
      version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'models',
    }),
    { version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'models' },
  )
  assert.deepEqual(
    wire.parseSessionHostDirectoryPostRequest({
      version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'permissions', workspaceId: 'workspace-1',
    }),
    { version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'permissions', workspaceId: 'workspace-1' },
  )
  for (const bad of [
    { version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'permissions' },
    { version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'models', workspaceId: 'workspace-1' },
    { version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'permissions', workspaceId: 'zr~0123abcd~w' },
    { version: 1, hostId: 'host-1', observation: 'obs-1', operation: 'models', url: 'x' },
    { version: 1, hostId: '', observation: 'obs-1', operation: 'models' },
    { version: 1, hostId: 'host-1', observation: '', operation: 'models' },
    { version: 2, hostId: 'host-1', observation: 'obs-1', operation: 'models' },
  ]) assert.equal(wire.parseSessionHostDirectoryPostRequest(bad), undefined)

  assert.deepEqual(
    wire.parseSessionHostDirectorySnapshot({
      version: 1,
      hosts: [{ hostId: 'host-1', label: 'Host', phase: 'ready', observation: 'obs' }],
    }),
    { version: 1, hosts: [{ hostId: 'host-1', label: 'Host', phase: 'ready', observation: 'obs' }] },
  )
  assert.equal(wire.parseSessionHostDirectorySnapshot({
    version: 1, hosts: [{ hostId: 'host-1', label: 'Host', phase: 'garbage', observation: 'obs' }],
  }), undefined)
  assert.equal(wire.parseSessionHostDirectorySnapshot({
    version: 1, hosts: [{ hostId: 'host-1', label: 'Host', phase: 'ready', observation: 'obs', extra: 1 }],
  }), undefined)

  assert.deepEqual(
    wire.parseSessionHostDirectoryDescribeResult({
      version: 1,
      capabilities: { workspaces: true, agentPresets: false, models: true, permissions: false, connectBlank: false },
    }),
    {
      version: 1,
      capabilities: { workspaces: true, agentPresets: false, models: true, permissions: false, connectBlank: false },
    },
  )
  for (const bad of [
    { version: 1, capabilities: { workspaces: true, agentPresets: false, models: true, permissions: false, connectBlank: true } },
    { version: 1, capabilities: { workspaces: 1, agentPresets: false, models: true, permissions: false, connectBlank: false } },
    { version: 1, capabilities: { workspaces: true, agentPresets: false, models: true, permissions: false } },
    { version: 1, capabilities: { workspaces: true, agentPresets: false, models: true, permissions: false, connectBlank: false }, extra: 1 },
  ]) assert.equal(wire.parseSessionHostDirectoryDescribeResult(bad), undefined)
})

test('shared wire parser validates the four read DTOs per operation', () => {
  const parse = wire.parseSessionHostDirectoryReadResult
  const envelope = value => ({ version: 1, value })
  const workspaceItem = {
    workspaceId: 'workspace-1', path: '/w', title: 'W', originalTitle: 'Old', statusLabel: 'busy',
    sessionIds: ['s1'], createdAt: 'not-a-date', updatedAt: 't',
  }
  const workspaceBaseline = {
    items: [workspaceItem], archivedSessionIds: ['s2'], pinnedSessionIds: [],
  }
  const roster = {
    presets: [
      { id: 'preset-a', isDefault: true, name: 'A', description: 'First' },
      { id: 'preset-b', isDefault: false },
    ],
  }
  const modelCatalog = {
    default: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    routableProviders: ['provider-a'],
    groups: [{
      id: 'provider-a',
      name: 'Provider A',
      models: [{
        id: 'model-a',
        name: 'Model A',
        description: 'Model description',
        reasoning: {
          efforts: [{ id: 'high', name: 'High', description: 'More thinking' }, { id: 'off', name: 'Off' }],
          defaultEffort: 'high',
        },
        badge: { text: { en: 'New', zh: '新' }, tone: 'info', extension: 'ignored' },
      }, {
        id: 'model-b',
        name: 'Model B',
        badge: { text: 'Plain', tone: 'neutral' },
      }],
    }],
    failures: [],
  }
  const permissionOption = { value: 'default', name: 'Default', description: 'Default preset' }
  const permissionCatalog = {
    options: [permissionOption, { value: 'danger-full-access', name: 'Danger', fullAccess: true }],
    defaultOptions: [permissionOption, { value: 'danger-full-access', name: 'Danger', fullAccess: true }],
    defaultPreset: 'default',
  }

  assert.deepEqual(parse('workspaces', envelope(workspaceBaseline)), envelope(workspaceBaseline))
  assert.deepEqual(parse('agentPresets', envelope(roster)), envelope(roster))
  assert.deepEqual(parse('models', envelope(modelCatalog)), envelope({
    ...modelCatalog,
    groups: [{
      ...modelCatalog.groups[0],
      models: [
        { ...modelCatalog.groups[0].models[0], badge: { text: { en: 'New', zh: '新' }, tone: 'info' } },
        modelCatalog.groups[0].models[1],
      ],
    }],
  }))
  assert.deepEqual(parse('permissions', envelope(permissionCatalog)), envelope(permissionCatalog))

  // Envelope, version, operation and cross-operation mismatches are closed.
  for (const bad of [
    null, [], 'x', undefined, { version: 1 }, { version: 2, value: workspaceBaseline },
    { version: 1, value: [] }, { version: 1, value: null }, { version: 1, value: 'x' },
    { version: 1, value: workspaceBaseline, extra: true },
  ]) assert.equal(parse('workspaces', bad), undefined)
  for (const operation of ['describe', 'connectBlank', 'garbage', undefined]) {
    assert.equal(parse(operation, envelope(workspaceBaseline)), undefined)
  }
  assert.equal(parse('workspaces', envelope(modelCatalog)), undefined)
  assert.equal(parse('models', envelope(workspaceBaseline)), undefined)
  assert.equal(parse('agentPresets', envelope(permissionCatalog)), undefined)
  assert.equal(parse('permissions', envelope(roster)), undefined)

  // Workspaces: no strict UUID/ISO checks, but strings, ids and exact keys hold.
  for (const badValue of [
    { items: [], archivedSessionIds: [] },
    { items: [], archivedSessionIds: [], pinnedSessionIds: [], deferredRelayServers: [] },
    { items: 'nope', archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, workspaceId: '' }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, workspaceId: 'zr~abcd~w' }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, path: 1 }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, title: null }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, createdAt: 1 }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, originalTitle: 1 }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, statusLabel: null }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, sessionIds: [''] }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, sessionIds: [1] }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, extra: true }], archivedSessionIds: [], pinnedSessionIds: [] },
    { items: [{ ...workspaceItem, sessionIds: [] }], archivedSessionIds: [''], pinnedSessionIds: [] },
    { items: [], archivedSessionIds: [], pinnedSessionIds: [1] },
  ]) assert.equal(parse('workspaces', envelope(badValue)), undefined, JSON.stringify(badValue))

  // Agent presets: only selectable rows from the closed projection.
  for (const badValue of [
    {}, { presets: 'nope' }, { presets: [{ isDefault: true }] },
    { presets: [{ id: '', isDefault: true }] },
    { presets: [{ id: 'zr~abcd~p', isDefault: true }] },
    { presets: [{ id: 'p', isDefault: 'true' }] },
    { presets: [{ id: 'p', isDefault: true, name: 1 }] },
    { presets: [{ id: 'p', isDefault: true, description: 1 }] },
    { presets: [{ id: 'p', isDefault: true, currentSessionName: 'x' }] },
    { presets: [{ id: 'p', isDefault: true, broken: 'secret' }] },
  ]) assert.equal(parse('agentPresets', envelope(badValue)), undefined, JSON.stringify(badValue))

  // Models: failures must stay empty and Core badge/reasoning optionality is preserved.
  for (const badValue of [
    { ...modelCatalog, failures: [{ id: 'p', name: 'P', message: 'secret' }] },
    { ...modelCatalog, failures: 'nope' },
    { ...modelCatalog, default: undefined },
    { ...modelCatalog, default: { provider: 'p' } },
    { ...modelCatalog, default: { provider: 'p', model: 'm', reasoningEffort: 1 } },
    { ...modelCatalog, default: { provider: 'p', model: 'm', extra: true } },
    { ...modelCatalog, routableProviders: [1] },
    { ...modelCatalog, groups: [{ id: null, name: 'P', models: [] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [], extra: true }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm' }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 1, name: 'M' }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', pluginsSecret: 'x' }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', badge: { text: 'New' } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', badge: { text: 'New', tone: 'bad' } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', badge: { text: 1, tone: 'info' } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', badge: { text: { en: 1 }, tone: 'info' } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', badge: { text: { en: 'New', zh: 1 }, tone: 'info' } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', reasoning: { efforts: 'nope' } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', reasoning: { efforts: [{ id: 'h', name: 'H', extra: true }] } }] }] },
    { ...modelCatalog, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', reasoning: { efforts: [], defaultEffort: 1 } }] }] },
  ]) assert.equal(parse('models', envelope(badValue)), undefined, JSON.stringify(badValue))
  // Core's default selection and model rows are string-typed, not min-length:
  // an unconfigured Host may carry an empty default provider/model.
  assert.deepEqual(parse('models', envelope({
    default: { provider: '', model: '' },
    routableProviders: [],
    groups: [{ id: 'p', name: 'P', models: [{ id: '', name: '' }] }],
    failures: [],
  })), envelope({
    default: { provider: '', model: '' },
    routableProviders: [],
    groups: [{ id: 'p', name: 'P', models: [{ id: '', name: '' }] }],
    failures: [],
  }))
  assert.deepEqual(parse('models', envelope({
    default: { provider: 'p', model: 'm' },
    routableProviders: [],
    groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', reasoning: { efforts: [] }, badge: { text: { en: 'E' }, tone: 'success' } }] }],
    failures: [],
  })), envelope({
    default: { provider: 'p', model: 'm' },
    routableProviders: [],
    groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M', reasoning: { efforts: [] }, badge: { text: { en: 'E' }, tone: 'success' } }] }],
    failures: [],
  }))

  // Permissions: closed option sets, fullAccess only true, consistent defaults.
  for (const badValue of [
    { options: [], defaultOptions: [] },
    { options: 'nope', defaultOptions: [], defaultPreset: 'default' },
    { options: [permissionOption], defaultOptions: 'nope', defaultPreset: 'default' },
    { options: [permissionOption], defaultOptions: [permissionOption], defaultPreset: '' },
    { options: [{ value: '', name: 'X' }], defaultOptions: [{ value: '', name: 'X' }], defaultPreset: 'default' },
    { options: [{ value: 'default' }], defaultOptions: [{ value: 'default' }], defaultPreset: 'default' },
    { options: [{ value: 'default', name: 'D', description: 1 }], defaultOptions: [], defaultPreset: 'default' },
    { options: [{ value: 'default', name: 'D', fullAccess: false }], defaultOptions: [], defaultPreset: 'default' },
    { options: [{ value: 'default', name: 'D', extra: true }], defaultOptions: [], defaultPreset: 'default' },
    { options: [permissionOption, { ...permissionOption }], defaultOptions: [permissionOption], defaultPreset: 'default' },
    { options: [permissionOption], defaultOptions: [permissionOption, { ...permissionOption }], defaultPreset: 'default' },
    { options: [permissionOption], defaultOptions: [{ value: 'other', name: 'Other' }], defaultPreset: 'default' },
    { options: [permissionOption], defaultOptions: [permissionOption], defaultPreset: 'missing' },
    { options: [permissionOption], defaultOptions: [], defaultPreset: 'default' },
    { options: [permissionOption], defaultOptions: [permissionOption], defaultPreset: 'default', extra: true },
  ]) assert.equal(parse('permissions', envelope(badValue)), undefined, JSON.stringify(badValue))
})

test('describe reports only strict descriptor + live Service instance capabilities', async (t) => {
  const env = await fixture(t)
  const read = async () => env.invoke(NS, 'describe', { version: 1 })
  let response = await read()
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    ok: true,
    value: {
      version: 1,
      capabilities: { workspaces: true, agentPresets: true, models: true, permissions: true, connectBlank: false },
    },
  })
  assert.equal(env.gatewayBox.calls.length, 0)

  // hasSeen alone never counts.
  env.state.descriptors = defaultDescriptors()
  delete env.state.descriptors['workspace/followLocal']
  env.state.hasSeen = new Set(['workspace/followLocal'])
  response = await read()
  assert.equal(response.body.value.capabilities.workspaces, false)
  assert.equal(response.body.value.capabilities.agentPresets, true)

  // Unary descriptors must omit mode; stream descriptor must declare mode.
  env.state.hasSeen = new Set()
  env.state.descriptors = defaultDescriptors()
  env.state.descriptors['models/localCatalog'].mode = undefined
  delete env.state.descriptors['models/localCatalog'].mode
  env.state.descriptors['models/localCatalog'].mode = 'stream'
  env.state.descriptors['workspace/followLocal'] = { ...env.state.descriptors['workspace/followLocal'] }
  delete env.state.descriptors['workspace/followLocal'].mode
  response = await read()
  assert.equal(response.body.value.capabilities.models, false)
  assert.equal(response.body.value.capabilities.workspaces, false)

  // Strict result codec, empty parameters, direct invocation and the Service method are all required.
  env.state.descriptors = defaultDescriptors()
  env.state.descriptors['permissionPresets/catalog'].result = { mode: 'src' }
  env.state.descriptors['agentPresets/localList'].parameters = [{ wire: 'x' }]
  env.state.services.modelController = {}
  response = await read()
  assert.equal(response.body.value.capabilities.permissions, false)
  assert.equal(response.body.value.capabilities.agentPresets, false)
  assert.equal(response.body.value.capabilities.models, false)

  // Permission capability also requires the live native Workspace registry.
  env.state.descriptors = defaultDescriptors()
  env.state.services = defaultServices()
  delete env.state.services.workspaceRegistry
  response = await read()
  assert.equal(response.body.value.capabilities.permissions, false)

  // Missing target wiring keeps every capability false and never reaches a native endpoint.
  const offline = await fixture(t, { withoutTarget: true })
  const offDescribe = await offline.invoke(NS, 'describe', { version: 1 })
  assert.equal(offDescribe.status, 200)
  assert.deepEqual(offDescribe.body.value.capabilities, {
    workspaces: false, agentPresets: false, models: false, permissions: false, connectBlank: false,
  })
  const offRead = await offline.invoke(NS, 'read', { version: 1, operation: 'models' })
  assert.equal(offRead.status, 501)
  assert.equal(offRead.body.error.code, 'remote-unsupported')
  assert.equal(offline.gatewayBox.calls.length, 0)
  assert.equal(offline.gatewayBox.streamCalls.length, 0)
})

test('closed namespace rejects bad callers, bad args, unlisted methods and stream delivery', async (t) => {
  const env = await fixture(t)
  let response = await env.invoke(NS, 'describe', { version: 2 })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'bad-request')

  response = await env.invoke(NS, 'describe', { version: 1 }, { 'x-zen-remote-device': '' })
  assert.equal(response.status, 403)
  assert.equal(response.body.error.code, 'forbidden')

  response = await env.invoke(NS, 'describe', { version: 1 }, { 'x-zen-remote-device': 'peer:forged-node' })
  assert.equal(response.status, 403)
  assert.equal(response.body.error.code, 'forbidden')

  response = await env.invoke(NS, 'describe', { version: 1 }, { 'x-zen-remote-role': 'web' })
  assert.equal(response.status, 401)
  assert.equal(response.body.error.code, 'relay-unauthorized')

  response = await env.invoke(NS, 'followLocal', { version: 1 })
  assert.equal(response.status, 403)
  assert.equal(response.body.error.code, 'forbidden-method')

  response = await env.invoke(NS, 'read', { version: 1, operation: 'permissions' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'bad-request')

  response = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'zr~0123abcd~workspace-1' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'bad-request')

  response = await env.invoke(NS, 'read', { version: 1, operation: 'models', extra: true })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'bad-request')

  response = await env.post('invoke', {
    namespace: NS, method: 'describe', args: { version: 1 }, historyEventLeg: 'leg',
  })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'bad-request')

  // The same namespace must not reach the generic stream gateway.
  response = await env.post('stream', { namespace: NS, method: 'read', args: { version: 1, operation: 'models' } })
  assert.equal(response.status, 403)
  assert.equal(response.body.error.code, 'forbidden-method')
  assert.equal(env.gatewayBox.calls.length, 0)
  assert.equal(env.gatewayBox.streamCalls.length, 0)
})

test('workspace read takes the first local baseline, filters private Sessions, closes the stream and rechecks revocation', async (t) => {
  const env = await fixture(t, {
    gatewayHandlers: {
      stream: () => {
        let pulls = 0
        let returns = 0
        const iterable = {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                pulls += 1
                if (pulls > 1) throw new Error('the second frame must never be pulled')
                return {
                  done: false,
                  value: {
                    type: 'baseline',
                    value: {
                      items: [{
                        workspaceId: 'workspace-1',
                        path: '/work/project',
                        title: 'Project',
                        originalTitle: 'Old Project',
                        sessionIds: ['s1', 's2', 's3'],
                        createdAt: '2026-01-01T00:00:00Z',
                        updatedAt: '2026-01-02T00:00:00Z',
                      }],
                      archivedSessionIds: ['s2', 's3'],
                      pinnedSessionIds: ['s1', 's2'],
                    },
                  },
                }
              },
              async return() {
                returns += 1
                return { done: true, value: undefined }
              },
            }
          },
        }
        env.gatewayBox.streamReturns = () => returns
        return iterable
      },
    },
  })
  env.store.share('s1')
  env.store.share('s3')
  const response = await env.invoke(NS, 'read', { version: 1, operation: 'workspaces' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    ok: true,
    value: {
      version: 1,
      value: {
        items: [{
          workspaceId: 'workspace-1',
          path: '/work/project',
          title: 'Project',
          originalTitle: 'Old Project',
          sessionIds: ['s1', 's3'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-02T00:00:00Z',
        }],
        archivedSessionIds: ['s3'],
        pinnedSessionIds: ['s1'],
      },
    },
  })
  assert.equal(env.gatewayBox.streamCalls.length, 1)
  assert.equal(env.gatewayBox.streamCalls[0].namespace, 'workspace')
  assert.equal(env.gatewayBox.streamCalls[0].method, 'followLocal')
  assert.deepEqual(env.gatewayBox.streamCalls[0].args, {})
  assert.equal(env.gatewayBox.streamCalls[0].peer, env.peer)
  assert.equal(env.gatewayBox.streamReturns(), 1)
  assert.equal(env.gatewayBox.calls.length, 0)

  for (const [label, frame] of [
    ['composed baseline', {
      type: 'baseline',
      value: { items: [], archivedSessionIds: [], pinnedSessionIds: [], deferredRelayServers: ['other'] },
    }],
    ['non-baseline first frame', { type: 'upsert', workspace: { workspaceId: 'workspace-1' } }],
    ['virtual workspace id', {
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'zr~0123abcd~w', path: '/w', title: 'W', sessionIds: [], createdAt: 't', updatedAt: 't' }],
        archivedSessionIds: [], pinnedSessionIds: [],
      },
    }],
  ]) {
    let returns = 0
    const bad = await fixture(t, {
      gatewayHandlers: {
        stream: () => ({
          [Symbol.asyncIterator]() {
            return {
              next: async () => ({ done: false, value: frame }),
              return: async () => { returns += 1; return { done: true, value: undefined } },
            }
          },
        }),
      },
    })
    const badResponse = await bad.invoke(NS, 'read', { version: 1, operation: 'workspaces' })
    assert.equal(badResponse.status, 502, label)
    assert.equal(badResponse.body.error.code, 'directory-failed', label)
    assert.equal(bad.gatewayBox.streamCalls.length, 1, label)
    assert.equal(returns, 1, label)
  }
})

test('workspace read re-filters Sessions after the stream closes (unshare during close)', async (t) => {
  const env = await fixture(t, {
    gatewayHandlers: {
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: async () => ({
              done: false,
              value: {
                type: 'baseline',
                value: {
                  items: [{ workspaceId: 'workspace-1', path: '/w', title: 'W', sessionIds: ['s1', 's2'], createdAt: 't', updatedAt: 't' }],
                  archivedSessionIds: ['s1'],
                  pinnedSessionIds: ['s2'],
                },
              },
            }),
            return: async () => {
              env.store.unshare('s1', 'manual')
              return { done: true, value: undefined }
            },
          }
        },
      }),
    },
  })
  env.store.share('s1')
  env.store.share('s2')
  const response = await env.invoke(NS, 'read', { version: 1, operation: 'workspaces' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.value.value, {
    items: [{ workspaceId: 'workspace-1', path: '/w', title: 'W', sessionIds: ['s2'], createdAt: 't', updatedAt: 't' }],
    archivedSessionIds: [],
    pinnedSessionIds: ['s2'],
  })
})

test('agentPresets and models return only their filtered native DTOs and never call legacy endpoints', async (t) => {
  const env = await fixture(t, {
    gatewayHandlers: {
      invoke: async (call) => {
        if (call.namespace === 'agentPresets' && call.method === 'localList') {
          return {
            presets: [
              { id: 'preset-a', isDefault: true, name: 'A', description: 'First', currentSessionName: 'A current' },
              { id: 'preset-broken', isDefault: false, name: 'Broken', broken: 'plugin failed: secret' },
              { id: 'preset-b', isDefault: false, name: 'B', pluginsSecret: 'hidden' },
              { id: 'zr~0123abcd~remote', isDefault: false, name: 'Remote' },
            ],
          }
        }
        if (call.namespace === 'models' && call.method === 'localCatalog') {
          return {
            default: { provider: 'provider-a', model: 'model-a' },
            routableProviders: ['provider-a'],
            groups: [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A', badge: { text: 'new', tone: 'info' } }] }],
            failures: [{ id: 'provider-b', name: 'Provider B', message: 'credential /secret leaked' }],
          }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    },
  })
  const presets = await env.invoke(NS, 'read', { version: 1, operation: 'agentPresets' })
  assert.equal(presets.status, 200)
  assert.deepEqual(presets.body, {
    ok: true,
    value: { version: 1, value: { presets: [{ id: 'preset-a', isDefault: true, name: 'A', description: 'First' }, { id: 'preset-b', isDefault: false, name: 'B' }] } },
  })

  const models = await env.invoke(NS, 'read', { version: 1, operation: 'models' })
  assert.equal(models.status, 200)
  assert.deepEqual(models.body, {
    ok: true,
    value: {
      version: 1,
      value: {
        default: { provider: 'provider-a', model: 'model-a' },
        routableProviders: ['provider-a'],
        groups: [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A', badge: { text: 'new', tone: 'info' } }] }],
        failures: [],
      },
    },
  })
  assert.deepEqual(env.gatewayBox.calls.map(call => `${call.namespace}/${call.method}`), ['agentPresets/localList', 'models/localCatalog'])
  assert.ok(env.gatewayBox.calls.every(call => call.peer === env.peer))
})

test('target rejects a malformed model row at the shared read exit', async (t) => {
  const env = await fixture(t, {
    gatewayHandlers: {
      invoke: async (call) => {
        assert.equal(call.namespace, 'models')
        return {
          default: { provider: 'provider-a', model: 'model-a' },
          routableProviders: ['provider-a'],
          groups: [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A', pluginsSecret: 'hidden' }] }],
          failures: [],
        }
      },
    },
  })
  const response = await env.invoke(NS, 'read', { version: 1, operation: 'models' })
  assert.equal(response.status, 502)
  assert.equal(response.body.error.code, 'directory-failed')
})

test('permissions validates the native Workspace, projects draft options and preserves defaultOptions/defaultPreset', async (t) => {
  const workspaces = new Set(['workspace-1'])
  const env = await fixture(t, {
    hasWorkspace: id => workspaces.has(id),
    gatewayHandlers: {
      invoke: async (call) => {
        assert.equal(call.namespace, 'permissionPresets')
        assert.equal(call.method, 'catalog')
        return {
          options: [
            { value: 'default', name: 'Default', description: 'Default preset' },
            { value: 'danger-full-access', name: 'Danger' },
            { value: 'auto', name: 'Auto' },
          ],
          defaultOptions: [
            { value: 'default', name: 'Default', description: 'Default preset' },
            { value: 'danger-full-access', name: 'Danger' },
          ],
          defaultPreset: 'default',
        }
      },
    },
  })
  const response = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'workspace-1' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    ok: true,
    value: {
      version: 1,
      value: {
        options: [
          { value: 'default', name: 'Default', description: 'Default preset' },
          { value: 'danger-full-access', name: 'Danger', fullAccess: true },
          { value: 'auto', name: 'Auto' },
        ],
        defaultOptions: [
          { value: 'default', name: 'Default', description: 'Default preset' },
          { value: 'danger-full-access', name: 'Danger', fullAccess: true },
        ],
        defaultPreset: 'default',
      },
    },
  })
  assert.deepEqual(env.draftCalls, [{ device: 'device-1', workspaceId: 'workspace-1' }])
  assert.equal(env.gatewayBox.calls.length, 1)

  // Unknown/native-missing Workspace refuses before any native or draft call.
  const missing = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'workspace-x' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'workspace-not-found')
  assert.equal(env.gatewayBox.calls.length, 1)
  assert.equal(env.draftCalls.length, 1)

  // A virtual display id never reaches the native Workspace lookup.
  const virtual = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'zr~0123abcd~workspace-1' })
  assert.equal(virtual.status, 400)
  assert.equal(virtual.body.error.code, 'bad-request')
  assert.equal(env.gatewayBox.calls.length, 1)
})

test('permissions refuses missing or inconsistent legal defaults and maps draft refusals', async (t) => {
  const cases = [
    {
      name: 'draft has no default',
      native: { defaultPreset: 'default', defaultOptions: [{ value: 'default', name: 'Default' }] },
      draft: { options: [{ value: 'default', name: 'Default' }] },
      status: 409,
      code: 'permission-default-unavailable',
    },
    {
      name: 'native and draft defaults differ',
      native: { defaultPreset: 'other', defaultOptions: [{ value: 'default', name: 'Default' }, { value: 'other', name: 'Other' }] },
      draft: { options: [{ value: 'default', name: 'Default' }, { value: 'other', name: 'Other' }], defaultPreset: 'default' },
      status: 409,
      code: 'permission-default-unavailable',
    },
    {
      name: 'default not eligible in defaultOptions',
      native: { defaultPreset: 'default', defaultOptions: [{ value: 'other', name: 'Other' }] },
      draft: { options: [{ value: 'default', name: 'Default' }, { value: 'other', name: 'Other' }], defaultPreset: 'default' },
      status: 409,
      code: 'permission-default-unavailable',
    },
    {
      name: 'draft service missing',
      native: { defaultPreset: 'default', defaultOptions: [{ value: 'default', name: 'Default' }] },
      draftError: { status: 409, code: 'draft-permissions-unsupported', message: 'no service' },
      status: 501,
      code: 'remote-unsupported',
    },
    {
      name: 'draft workspace missing',
      native: { defaultPreset: 'default', defaultOptions: [{ value: 'default', name: 'Default' }] },
      draftError: { status: 404, code: 'workspace-not-found', message: 'gone' },
      status: 404,
      code: 'workspace-not-found',
    },
    {
      name: 'draft unauthorized',
      native: { defaultPreset: 'default', defaultOptions: [{ value: 'default', name: 'Default' }] },
      draftError: { status: 403, code: 'forbidden', message: 'no' },
      status: 403,
      code: 'forbidden',
    },
  ]
  for (const item of cases) {
    const env = await fixture(t, {
      describeDraftPermissions: async () => {
        if (item.draftError !== undefined) throw Object.assign(new Error(item.draftError.message), item.draftError)
        return item.draft
      },
      gatewayHandlers: {
        invoke: async () => ({
          options: item.native.options ?? [...item.native.defaultOptions, { value: 'auto', name: 'Auto' }],
          defaultOptions: item.native.defaultOptions,
          defaultPreset: item.native.defaultPreset,
        }),
      },
    })
    const response = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'workspace-1' })
    assert.equal(response.status, item.status, item.name)
    assert.equal(response.body.error.code, item.code, item.name)
  }
})

test('permissions rechecks native Workspace membership after awaited native/draft reads', async (t) => {
  const workspaces = new Set(['workspace-1'])
  let env
  env = await fixture(t, {
    hasWorkspace: id => workspaces.has(id),
    gatewayHandlers: {
      invoke: async () => {
        workspaces.delete('workspace-1')
        return {
          options: [{ value: 'default', name: 'Default' }],
          defaultOptions: [{ value: 'default', name: 'Default' }],
          defaultPreset: 'default',
        }
      },
    },
    describeDraftPermissions: async () => ({ options: [{ value: 'default', name: 'Default' }], defaultPreset: 'default' }),
  })
  const response = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'workspace-1' })
  assert.equal(response.status, 404)
  assert.equal(response.body.error.code, 'workspace-not-found')
  assert.equal(env.draftCalls.length, 0)

  let env2
  env2 = await fixture(t, {
    hasWorkspace: () => true,
    gatewayHandlers: {
      invoke: async () => {
        delete env2.state.services.workspaceRegistry
        return {
          options: [{ value: 'default', name: 'Default' }],
          defaultOptions: [{ value: 'default', name: 'Default' }],
          defaultPreset: 'default',
        }
      },
    },
    describeDraftPermissions: async () => ({ options: [{ value: 'default', name: 'Default' }], defaultPreset: 'default' }),
  })
  const lostRegistry = await env2.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'workspace-1' })
  assert.equal(lostRegistry.status, 501)
  assert.equal(lostRegistry.body.error.code, 'remote-unsupported')
})

test('permissions intersects native options with the draft projection before exposing them', async (t) => {
  const env = await fixture(t, {
    describeDraftPermissions: async () => ({
      options: [
        { value: 'default', name: 'Draft Default' },
        { value: 'draft-only', name: 'Draft Only' },
        { value: 'danger-full-access', name: 'Danger', fullAccess: true },
      ],
      defaultPreset: 'default',
    }),
    gatewayHandlers: {
      invoke: async () => ({
        options: [
          { value: 'native-only', name: 'Native Only' },
          { value: 'default', name: 'Native Default' },
          { value: 'danger-full-access', name: 'Native Danger' },
        ],
        defaultOptions: [
          { value: 'default', name: 'Native Default' },
          { value: 'danger-full-access', name: 'Native Danger' },
          { value: 'native-only', name: 'Native Only' },
        ],
        defaultPreset: 'default',
      }),
    },
  })
  const response = await env.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'workspace-1' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.value.value, {
    options: [
      { value: 'default', name: 'Draft Default' },
      { value: 'danger-full-access', name: 'Danger', fullAccess: true },
    ],
    defaultOptions: [
      { value: 'default', name: 'Draft Default' },
      { value: 'danger-full-access', name: 'Danger', fullAccess: true },
    ],
    defaultPreset: 'default',
  })
})

async function workspacePublicationFixture(t, afterTargetRead) {
  const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-host-directory-race-'))
  t.after(() => { fs.rmSync(raceRoot, { recursive: true, force: true }) })
  const realStore = createShareStore({
    file: path.join(raceRoot, 'shares.json'),
    idleHours: 48,
  })
  realStore.share('s1')
  let s1Reads = 0
  const wrappedStore = {
    ...realStore,
    isAccessible: (sessionId, parentOf) => {
      const result = realStore.isAccessible(sessionId, parentOf)
      if (sessionId === 's1' && result) {
        s1Reads += 1
        if (s1Reads === 4) {
          // The outer target read still has to resume from its Workspace
          // helper. The inner callback runs after that read resolves and
          // before the Relay handler can publish the result.
          queueMicrotask(() => queueMicrotask(() => afterTargetRead(env, realStore)))
        }
      }
      return result
    },
  }
  const env = await fixture(t, {
    store: wrappedStore,
    gatewayHandlers: {
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: async () => ({
              done: false,
              value: {
                type: 'baseline',
                value: {
                  items: [{ workspaceId: 'workspace-1', path: '/w', title: 'W', sessionIds: ['s1'], createdAt: 't', updatedAt: 't' }],
                  archivedSessionIds: ['s1'],
                  pinnedSessionIds: ['s1'],
                },
              },
            }),
            return: async () => ({ done: true, value: undefined }),
          }
        },
      }),
    },
  })
  return { realStore, response: await env.invoke(NS, 'read', { version: 1, operation: 'workspaces' }) }
}

test('workspace result re-filters when an unshare lands on the await-read microtask boundary', async (t) => {
  const { realStore, response } = await workspacePublicationFixture(t, (_env, store) => { store.unshare('s1', 'manual') })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.value.value, {
    items: [{ workspaceId: 'workspace-1', path: '/w', title: 'W', sessionIds: [], createdAt: 't', updatedAt: 't' }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  })
  assert.equal(realStore.isAccessible('s1'), false)
})

test('a reloaded Relay handler cannot publish a pending directory result', async (t) => {
  const { response } = await workspacePublicationFixture(t, (env) => {
    env.handler.closeAll('test row reload')
  })
  assert.deepEqual(response, {
    status: 502,
    body: { ok: false, error: { code: 'directory-failed', message: 'The local directory read failed' } },
  })
})

test('missing capability rejects the read without invoking legacy endpoints', async (t) => {
  const env = await fixture(t)
  delete env.state.descriptors['workspace/followLocal']
  delete env.state.descriptors['agentPresets/localList']
  delete env.state.descriptors['permissionPresets/catalog']
  env.state.services.modelController = {}
  for (const args of [
    { version: 1, operation: 'workspaces' },
    { version: 1, operation: 'agentPresets' },
    { version: 1, operation: 'models' },
    { version: 1, operation: 'permissions', workspaceId: 'workspace-1' },
  ]) {
    const response = await env.invoke(NS, 'read', args)
    assert.equal(response.status, 501, args.operation)
    assert.equal(response.body.error.code, 'remote-unsupported', args.operation)
  }
  assert.equal(env.gatewayBox.calls.length, 0)
  assert.equal(env.gatewayBox.streamCalls.length, 0)
})

test('old RPC path remains unchanged while the new namespace stays closed', async (t) => {
  const env = await fixture(t, {
    gatewayHandlers: {
      invoke: async (call) => {
        assert.equal(call.namespace, 'session')
        assert.equal(call.method, 'list')
        return { items: [{ sessionId: 's1' }, { sessionId: 'private-session' }], hasMore: false }
      },
    },
  })
  env.store.share('s1')
  const response = await env.invoke('session', 'list', { _request: {} })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.value, { items: [{ sessionId: 's1' }], hasMore: false })
  assert.equal(env.gatewayBox.calls.length, 1)
})

test('client abort closes the in-flight native stream signal', async (t) => {
  let streamSignal
  let release
  const pending = new Promise(resolve => { release = resolve })
  const env = await fixture(t, {
    gatewayHandlers: {
      stream: (call) => {
        streamSignal = call.signal
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                await pending
                return { done: true, value: undefined }
              },
              return: async () => ({ done: true, value: undefined }),
            }
          },
        }
      },
    },
  })
  const controller = new AbortController()
  const request = fetch(`${env.base}/v1/invoke`, {
    method: 'POST',
    signal: controller.signal,
    body: JSON.stringify({ namespace: NS, method: 'read', args: { version: 1, operation: 'workspaces' } }),
    headers: authHeaders(),
  }).catch(() => undefined)
  const wait = async (predicate, label) => {
    for (let i = 0; i < 200; i += 1) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`timed out waiting for ${label}`)
  }
  await wait(() => streamSignal !== undefined, 'native stream open')
  assert.equal(streamSignal.aborted, false)
  controller.abort()
  await wait(() => streamSignal.aborted, 'abort propagation')
  release()
  await request
})

test('encrypted peer invocation reaches the target handler through RelayClient', async (t) => {
  const env = await fixture(t)
  const a = generatePeerIdentity()
  const b = generatePeerIdentity()
  const common = { networkId: '0123456789abcdef', relaySecret: () => SECRET }
  const A = new PeerMux({
    ...common, identity: a, relayHandler: () => undefined,
    sendGatewayBinary: bytes => setImmediate(() => B.handleGatewayFrame(bytes)),
  })
  const B = new PeerMux({
    ...common, identity: b, relayHandler: () => env.handler,
    sendGatewayBinary: bytes => setImmediate(() => A.handleGatewayFrame(bytes)),
  })
  const pool = createRelayPool({
    stateFile: path.join(env.root, 'pool-state.json'),
    computeOwnFingerprints: () => ({}),
  })
  t.after(() => {
    pool.stop()
    A.close()
    B.close()
  })
  A.ensureSession(b.nodeId, b.publicKeyHex, 'B')
  B.ensureSession(a.nodeId, a.publicKeyHex, 'A')
  A.enableRelayPath(b.nodeId)
  const client = pool.mountVirtual({
    entryId: b.nodeId, serverId: b.nodeId, serverName: 'B', fetchImpl: A.createFetchForPeer(b.nodeId),
  }).client
  await client.connect()
  const described = await client.invoke(NS, 'describe', { version: 1 })
  assert.deepEqual(described, {
    version: 1,
    capabilities: { workspaces: true, agentPresets: true, models: true, permissions: true, connectBlank: false },
  })
  await assert.rejects(
    client.invoke(NS, 'read', { version: 1, operation: 'permissions', workspaceId: 'zr~0123abcd~w' }),
    error => error.code === 'bad-request',
  )
})

test('target rechecks caller authorization across awaits and closes the native stream on revocation', async () => {
  let authorized = true
  let checks = 0
  let closed = false
  let release
  const gate = new Promise(resolve => { release = resolve })
  const target = createSessionHostDirectoryTarget({
    reflect: makeReflect({
      descriptors: defaultDescriptors(),
      services: defaultServices(),
      hasSeen: new Set(),
    }),
    describeDraftPermissions: async () => ({ options: [{ value: 'default', name: 'Default' }], defaultPreset: 'default' }),
    hasWorkspace: () => true,
    gateway: {
      invoke: async () => ({}),
      stream: async () => ({
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              await gate
              return {
                done: false,
                value: {
                  type: 'baseline',
                  value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
                },
              }
            },
            return: async () => {
              closed = true
              return { done: true, value: undefined }
            },
          }
        },
      }),
    },
  })
  const read = target.read({
    device: 'device-1',
    signal: new AbortController().signal,
    isAccessible: () => true,
    assertCurrent: () => {
      checks += 1
      if (!authorized) throw new Error('device revoked')
    },
  }, { version: 1, operation: 'workspaces' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(checks >= 1)
  authorized = false
  release()
  await assert.rejects(
    read,
    error => error instanceof SessionHostDirectoryTargetError && error.code === 'directory-revoked' && error.status === 403,
  )
  assert.equal(closed, true)
})
