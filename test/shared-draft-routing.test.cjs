'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { toVirtual } = require('../lib/virtual-id.js')
const { RelayError } = require('../lib/relay-client.js')
const { encodeSessionReferenceUri } = require('../lib/relay-server.js')
const { SERVER_ID, LOCAL_ID, VIRTUAL_ID, FakeTypertGateway, createFakeRelay, install, drained } = require('./helpers/intercept-harness.cjs')

function setup(t, supported = true, relayExtensions) {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  if (supported) relay.handshakeInfo.sharedDraftsVersion = 1
  const { handle } = install(gateway, relay, { relayExtensions })
  t.after(() => handle.uninstall())
  const rpc = (method, request) => gateway.rpcBridge(`session/${method}`, { args: { request } }, undefined, undefined)
  return { gateway, relay, rpc }
}

const workspaceId = toVirtual(SERVER_ID, 'work')
const agentPreset = toVirtual(SERVER_ID, 'coder')
const { RelayExtensions, parseRelayOffers } = require('../lib/relay-extensions.js')
const policy = { plugin: 'remote-enhance', version: 1, operations: ['allocateBlank'], accept: () => true }

test('relay registration is atomic, disposable and bound to one generation', () => {
  const registry = new RelayExtensions()
  const off = registry.register(policy)
  assert.throws(() => registry.register({ ...policy, operations: ['readDraft', 'allocateBlank'] }))
  assert.throws(() => registry.register({ ...policy, operations: ['prompt'] }))
  assert.throws(() => registry.register({ ...policy, operations: ['readDraft', 'readDraft'] }))
  const offers = registry.offers()
  assert.equal(offers.length, 1)
  assert.equal(parseRelayOffers([...offers, ...offers]), undefined)
  assert.equal(parseRelayOffers([{ ...offers[0], generation: 'bad' }]), undefined)
  const live = registry.source('session', 'allocateBlank', {}, parseRelayOffers(offers))
  assert.equal(registry.target('session', live.method, {}, true), undefined)
  off()
  assert.equal(live.signal.aborted, true)
  registry.register(policy)
  off()
  assert.equal(registry.offers().length, 1)
  assert.equal(registry.target('session', live.method, {}, false), undefined)
  registry.dispose()
  assert.equal(registry.offers(), undefined)
  assert.throws(() => registry.register(policy))
})

test('negotiated allocation keeps native fields, virtual result and never repeats an uncertain write', async t => {
  const registry = new RelayExtensions()
  const remote = new RelayExtensions()
  remote.register(policy)
  const seen = []
  const off = registry.register({ ...policy, accept(op, args, side) {
    seen.push([op, args.request.workspaceId, side]); args.request.workspaceId = 'ignored'; return true
  } })
  const { relay, rpc, gateway } = setup(t, true, registry)
  const request = { workspaceId, agentPreset, openRequestId: 'open-1' }
  relay.invokeValue = { sessionId: LOCAL_ID, replayed: false }
  assert.equal((await rpc('allocateBlank', request)).ok, true)
  assert.equal(relay.invokes[0].method, 'allocateBlank')
  relay.handshakeInfo.relayExtensions = remote.offers().map(row => ({ ...row, version: 2 }))
  assert.equal((await rpc('allocateBlank', request)).ok, false)
  assert.equal(relay.invokes.length, 1)
  relay.handshakeInfo.relayExtensions = remote.offers()
  assert.equal((await rpc('allocateBlank', request)).value.sessionId, VIRTUAL_ID)
  const call = relay.invokes[1]
  assert.equal(remote.target('session', call.method, call.args, false).method, 'allocateBlank')
  assert.equal(call.args.request.workspaceId, 'work')
  assert.deepEqual(seen, [['allocateBlank', 'work', 'source']])
  const pending = Promise.withResolvers()
  relay.invokeValue = pending.promise
  const waiting = rpc('allocateBlank', { ...request, openRequestId: 'open-2' })
  await new Promise(resolve => setImmediate(resolve))
  off()
  pending.resolve({ sessionId: LOCAL_ID, replayed: false })
  assert.equal((await waiting).ok, false)
  assert.equal(relay.invokes[2].signal.aborted, true)
  assert.equal(relay.invokes.length, 3)
  assert.deepEqual(gateway.rpcCalls, [])
})
const summary = { sessionId: LOCAL_ID, generation: 'gen-a', version: 5, updatedAt: 32, summary: '你好', attachmentCount: 0, viewers: 2 }
const draft = { ...summary, document: JSON.stringify({ text: `保留原文 ${LOCAL_ID}`, refs: [] }) }
const send = { sessionId: VIRTUAL_ID, requestId: 'send-1', mode: 'steer', content: [{ type: 'text', text: '你好' }], draftVersion: 5, draftGeneration: 'gen-a' }

test('draftStash routes by workspace, checks both ids and negotiates separately from native drafts', async t => {
  const { relay, gateway, rpc } = setup(t)
  const request = { action: 'stash', workspaceId, sessionId: VIRTUAL_ID, preset: agentPreset, draftGeneration: 'gen-a' }
  assert.equal((await rpc('draftStash', request)).error.code, 'remote-unsupported')
  relay.handshakeInfo.draftStashVersion = 1
  for (const change of [{ sessionId: LOCAL_ID }, { workspaceId: 'work' }, { workspaceId: toVirtual(SERVER_ID, '#5~work') },
    { sessionId: toVirtual('ffffffff', 'other') }, { preset: toVirtual('ffffffff', 'other') }]) {
    assert.equal((await rpc('draftStash', { ...request, ...change })).ok, false)
  }
  assert.deepEqual(relay.invokes, [])
  relay.invokeValue = { draft }
  assert.deepEqual((await rpc('draftStash', request)).value.draft, { ...draft, sessionId: VIRTUAL_ID })
  assert.deepEqual(relay.invokes[0].args.request, { ...request, workspaceId: 'work', sessionId: LOCAL_ID, preset: 'coder' })
  const blob = { data: 'AAEC', offset: 0, total: 3 }
  relay.invokeValue = { blob }
  assert.deepEqual((await rpc('draftStash', { workspaceId, action: 'blob', id: 'one', blobId: 'image' })).value, { blob })
  assert.deepEqual(relay.invokes[1].args.request, { workspaceId: 'work', action: 'blob', id: 'one', blobId: 'image' })
  assert.deepEqual(gateway.rpcCalls, [])
})

function observedHost(t, { drafts = false, epoch = 0 } = {}) {
  const { installIntercept } = require('../lib/intercept.js')
  const { createSessionHostDirectorySource } = require('../lib/session-host-directory-source.js')
  const relay = createFakeRelay()
  if (drafts) relay.handshakeInfo.sharedDraftsVersion = 1
  relay.pairingEpoch = '1'.repeat(32)
  const entry = { entryId: 'remote', serverId: SERVER_ID, pairingEpoch: relay.pairingEpoch, client: relay }
  const entries = [entry]
  const directory = createSessionHostDirectorySource({
    entries: () => entries, getByEntryId: id => entries.find(row => row.entryId === id), isVirtual: () => false,
  }, () => undefined, () => epoch)
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({ raw: gateway, relay, getServerId: () => SERVER_ID, sessionHostDirectory: directory, log() {} })
  t.after(() => { handle.uninstall(); directory.dispose() })
  const observation = directory.snapshot().hosts[0].observation
  const allocate = (extra, signal) => gateway.rpcBridge('session/allocateBlank', { args: { request: {
    workspaceId: epoch ? toVirtual(SERVER_ID, `#${epoch}~work`) : workspaceId, openRequestId: 'open-1', ...extra,
  } } }, signal, undefined)
  const calls = () => relay.invokes.filter(call => call.namespace === 'session' && ['create', 'allocateBlank'].includes(call.method))
  return { relay, gateway, entry, entries, directory, observation, allocate, calls }
}

for (const preset of [undefined, agentPreset]) test(`legacy allocation creates one native session ${preset ? 'with' : 'without'} a preset`, async t => {
  const { relay, gateway, observation, allocate, calls } = observedHost(t, { epoch: 3 })
  relay.invokeValues['session/create'] = { sessionId: LOCAL_ID, ...(preset ? { agentPreset: 'coder' } : {}) }
  const result = await allocate({ hostObservation: observation, ...(preset ? { agentPreset: preset } : {}) })
  assert.equal(result.ok, true)
  assert.equal(result.value.sessionId, VIRTUAL_ID)
  assert.equal(result.value.agentPreset, preset)
  assert.deepEqual(calls().map(({ namespace, method, args }) => ({ namespace, method, args })), [{
    namespace: 'session', method: 'create', args: { request: { workspaceId: 'work', ...(preset ? { agentPreset: 'coder' } : {}) } },
  }])
  assert.deepEqual(gateway.rpcCalls, [])
})

test('legacy allocation rejects stale or missing observations, caller-selected ids and foreign namespaces before creating', async t => {
  const { gateway, observation, allocate, calls } = observedHost(t, { epoch: 3 })
  for (const changes of [
    { hostObservation: undefined }, { hostObservation: '0'.repeat(32) }, { sessionId: LOCAL_ID },
    { workspaceId: 'work' }, { workspaceId }, { workspaceId: toVirtual(SERVER_ID, '#2~work') }, { workspaceId: toVirtual('ffffffff', '#3~work') },
    { agentPreset: 'local' }, { agentPreset: toVirtual('ffffffff', 'coder') },
  ]) {
    assert.equal((await allocate({ hostObservation: observation, ...changes })).ok, false, JSON.stringify(changes))
  }
  assert.deepEqual(calls(), [])
  assert.deepEqual(gateway.rpcCalls, [])
})

test('a legacy client without a Host directory cannot request native creation', async t => {
  const { gateway, relay, rpc } = setup(t, false)
  assert.equal((await rpc('allocateBlank', { workspaceId, openRequestId: 'open', hostObservation: '0'.repeat(32) })).ok, false)
  assert.deepEqual(relay.invokes, [])
  assert.deepEqual(gateway.rpcCalls, [])
})

for (const [reason, change] of [
  ['offline', ({ relay }) => { relay.state = 'offline' }],
  ['revoked', ({ relay }) => { relay.authenticatedCredentialsIdentity = undefined }],
  ['replaced client', ({ entry }) => { entry.client = { ...entry.client } }],
  ['ambiguous server', ({ entries, entry }) => { entries.push({ ...entry, entryId: 'other' }) }],
  ['changed server', ({ entry }) => { entry.serverId = 'ffffffff' }],
  ['pairing mismatch', ({ relay }) => { relay.pairingEpoch = '2'.repeat(32) }],
]) test(`legacy allocation refuses a ${reason} route`, async t => {
  const f = observedHost(t)
  change(f)
  assert.equal((await f.allocate({ hostObservation: f.observation })).ok, false)
  assert.deepEqual(f.calls(), [])
  assert.deepEqual(f.gateway.rpcCalls, [])
})

for (const drafts of [false, true]) test(`${drafts ? 'shared draft' : 'legacy'} allocation failures do not retry another method or local Core`, async t => {
  const { relay, gateway, observation, allocate, calls } = observedHost(t, { drafts })
  const errors = ['forbidden-method', 'forbidden', 'request-timeout', 'gateway/invocation-unavailable']
  for (const code of errors) {
    relay.invokeThrow = new RelayError(code)
    const result = await allocate({ hostObservation: observation })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, code)
  }
  assert.deepEqual(calls().map(call => call.method), errors.map(() => drafts ? 'allocateBlank' : 'create'))
  assert.deepEqual(gateway.rpcCalls, [])
})

for (const reason of ['caller cancellation', 'pairing change']) test(`legacy allocation ignores a late create after ${reason}`, async t => {
  const { gateway, relay, directory, observation, allocate, calls } = observedHost(t)
  const deferred = Promise.withResolvers()
  const controller = new AbortController()
  relay.invokeValues['session/create'] = deferred.promise
  const pending = allocate({ hostObservation: observation }, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls().length, 1)
  assert.equal(calls()[0].signal.aborted, false)
  if (reason === 'caller cancellation') controller.abort()
  else {
    relay.authenticatedCredentialsIdentity = {}
    directory.notePoolEvent('remote')
  }
  deferred.resolve({ sessionId: LOCAL_ID })
  const result = await pending
  assert.equal(calls()[0].signal.aborted, true)
  assert.equal(result.ok, false)
  assert.equal(result.value, undefined)
  assert.equal(calls().length, 1)
  assert.deepEqual(gateway.rpcCalls, [])
})

test('shared draft source requires a current Host observation and rejects a late allocation after re-pairing', { timeout: 5000 }, async t => {
  const { relay, entry, directory, gateway, observation, allocate } = observedHost(t, { drafts: true })
  const invocations = () => relay.invokes.filter(call => call.method === 'allocateBlank')
  assert.equal((await allocate({})).ok, false)
  assert.equal((await allocate({ hostObservation: 'expired' })).ok, false)
  assert.equal(invocations().length, 0)
  const deferred = Promise.withResolvers()
  relay.invokeValues['session/allocateBlank'] = deferred.promise
  const allocation = allocate({ hostObservation: observation })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(invocations().length, 1)
  const call = invocations()[0]
  assert.equal(call.signal.aborted, false)
  assert.deepEqual(call.args.request, { workspaceId: 'work', openRequestId: 'open-1' })
  entry.pairingEpoch = relay.pairingEpoch = '2'.repeat(32)
  relay.authenticatedCredentialsIdentity = {}
  directory.notePoolEvent('remote')
  assert.equal(call.signal.aborted, true)
  deferred.resolve({ sessionId: LOCAL_ID, replayed: false })
  const late = await allocation
  assert.equal(late.ok, false)
  assert.equal(late.value, undefined)
  assert.equal((await allocate({ hostObservation: observation })).ok, false)
  assert.equal(invocations().length, 1)
  assert.equal(gateway.rpcCalls.length, 0)
})

test('native session creation forwards the preference opt-in and removes caller session IDs', async t => {
  const { gateway, relay, rpc } = setup(t)
  relay.invokeValue = { sessionId: LOCAL_ID }
  assert.equal((await rpc('create', { workspaceId, sessionId: 'drop', useModelPreferences: true })).ok, true)
  assert.deepEqual(relay.invokes[0].args, { request: { workspaceId: 'work', useModelPreferences: true } })
  assert.deepEqual(gateway.rpcCalls, [])
})

test('shared draft source allocates against exactly one Host and virtualizes the returned Session and preset', async t => {
  const { gateway, relay, rpc } = setup(t)
  relay.invokeValue = { sessionId: LOCAL_ID, agentPreset: 'coder', replayed: false }
  const request = { workspaceId, agentPreset, openRequestId: 'open-1', hostObservation: 'obs-1' }
  assert.deepEqual(await rpc('allocateBlank', request), { ok: true, value: { sessionId: VIRTUAL_ID, agentPreset, replayed: false } })
  assert.equal(relay.invokes[0].method, 'allocateBlank')
  assert.deepEqual(relay.invokes[0].args, { request: { workspaceId: 'work', agentPreset: 'coder', openRequestId: 'open-1' } })
  assert.equal(request.workspaceId, workspaceId)
  assert.equal((await rpc('allocateBlank', { ...request, agentPreset: toVirtual('ffffffff', 'coder') })).ok, false)
  assert.equal(relay.invokes.length, 1)
  assert.equal(gateway.rpcCalls.length, 0)
})

for (const [method, input, nativeInput, result, expected] of [
  ['listDrafts', { workspaceId }, { workspaceId: 'work' }, { items: [summary] }, { items: [{ ...summary, sessionId: VIRTUAL_ID }] }],
  ['readDraft', { sessionId: VIRTUAL_ID }, { sessionId: LOCAL_ID }, draft, { ...draft, sessionId: VIRTUAL_ID }],
  ['writeDraft', { sessionId: VIRTUAL_ID }, { sessionId: LOCAL_ID }, draft, { ...draft, sessionId: VIRTUAL_ID }],
  ['draftBlob', { sessionId: VIRTUAL_ID }, { sessionId: LOCAL_ID }, { blobId: 'blob-1', offset: 0, total: 3 }, { blobId: 'blob-1', offset: 0, total: 3 }],
  ['prompt', send, { ...send, sessionId: LOCAL_ID }, { accepted: true }, { accepted: true }],
]) test(`shared draft source routes ${method} without changing payloads or leaking remote requests to local Core`, async t => {
  const { gateway, relay, rpc } = setup(t)
  const extra = method === 'writeDraft' ? { draftGeneration: 'gen-a', version: 4, summary: draft.summary, document: draft.document, attachmentCount: 0 }
    : method === 'draftBlob' ? { draftGeneration: 'gen-a', blobId: 'blob-1', offset: 0, total: 3, data: 'YWJj' } : {}
  relay.invokeValue = result
  const request = { ...input, ...extra }
  const response = await rpc(method, request)
  assert.equal(gateway.rpcCalls.length, 0)
  assert.equal(relay.invokes.length, 1)
  assert.equal(relay.invokes[0].method, method)
  assert.deepEqual(relay.invokes[0].args.request, { ...nativeInput, ...extra })
  assert.deepEqual(response, { ok: true, value: expected })
  assert.deepEqual(request, { ...input, ...extra })
})

for (const scheme of ['dsh-session:', 'dsh-session-id:']) test(`shared draft translates structured ${scheme} references and preserves UTF-16 ranges in both directions`, async t => {
  const { relay, rpc } = setup(t)
  const encode = id => encodeSessionReferenceUri(id).replace('dsh-session:', scheme)
  const prefix = `📝 原文 ${encode(LOCAL_ID)} `
  function document(id) {
    const ref = `@[会话](${encode(id)})`
    const text = prefix + ref + ' 与 @file'
    return { draft: { text, references: [
      { offset: prefix.length, length: ref.length, source: 'reference', appearance: 'session', label: '会话', ref, clipboardText: ref },
      { offset: text.indexOf('@file'), length: 5, source: 'reference', appearance: 'file', label: 'file', ref: 'file', clipboardText: '@file' },
    ] }, attachments: [] }
  }
  const native = document('session-B')
  const remote = document(toVirtual(SERVER_ID, 'session-B'))
  const request = { sessionId: VIRTUAL_ID, version: 4, document: JSON.stringify(remote), summary: '编辑', attachmentCount: 0 }
  relay.invokeValue = { ...draft, document: JSON.stringify(native) }
  const reply = await rpc('writeDraft', request)
  assert.equal(reply.ok, true)
  assert.deepEqual(JSON.parse(relay.invokes[0].args.request.document), native)
  assert.deepEqual(JSON.parse(reply.value.document), remote)
  assert.deepEqual(JSON.parse((await rpc('readDraft', { sessionId: VIRTUAL_ID })).value.document), remote)
  for (const id of ['local-only', toVirtual('ffffffff', 'session-B')]) {
    const refused = await rpc('writeDraft', { ...request, document: JSON.stringify(document(id)) })
    assert.equal(refused.ok, false)
  }
  assert.equal(relay.invokes.length, 2)
  relay.handshakeInfo.draftStashVersion = 1
  relay.invokeValue = { document: JSON.stringify(native) }
  const stash = await rpc('draftStash', { workspaceId, action: 'read', id: 'one' })
  assert.deepEqual(JSON.parse(stash.value.document), remote)
  relay.invokeValue = { draft: { ...draft, document: JSON.stringify(native) } }
  const restored = await rpc('draftStash', { ...request, workspaceId, action: 'restore' })
  assert.deepEqual(JSON.parse(restored.value.draft.document), remote)
  assert.deepEqual(JSON.parse(relay.invokes[3].args.request.document), native)
})

test('shared draft source followDraft keeps frame identity on the originating Host', async t => {
  const { gateway, relay } = setup(t)
  relay.streamFrames = [draft]
  const frames = await drained(gateway.wireTap('session/followDraft', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined, undefined, { signal: undefined }))
  assert.deepEqual(frames, [{ ...draft, sessionId: VIRTUAL_ID }])
  assert.equal(relay.streams[0].method, 'followDraft')
  assert.deepEqual(relay.streams[0].args, { request: { sessionId: LOCAL_ID } })
})

test('shared draft permission command reaches the virtual Session without changing the local default', async t => {
  const { gateway, relay } = setup(t)
  const args = { agentId: VIRTUAL_ID, line: '/permission standard', submittedAttachments: [] }
  const reply = await gateway.rpcBridge('commands/execute', { args }, undefined, undefined)
  assert.equal(reply.ok, true)
  assert.equal(gateway.rpcCalls.length, 0)
  assert.equal(relay.invokes.length, 1)
  assert.equal(relay.invokes[0].namespace, 'commands')
  assert.equal(relay.invokes[0].method, 'execute')
  assert.deepEqual(relay.invokes[0].args, { ...args, agentId: LOCAL_ID })
})

test('shared draft source never downgrades a versioned send to an older relay', async t => {
  const { gateway, relay, rpc } = setup(t, false)
  assert.equal((await rpc('prompt', send)).ok, false)
  assert.equal(relay.invokes.length, 0)
  assert.equal(gateway.rpcCalls.length, 0)
  const { draftVersion: ignored, draftGeneration: ignoredGeneration, ...ordinary } = send
  assert.equal((await rpc('prompt', ordinary)).ok, true)
  assert.equal(relay.invokes.length, 1)
})

const TARGET_NATIVE = 'session-9c1d2e3f-4a5b-4c6d-8e7f-0123456789ab'
const TARGET_VIRTUAL = toVirtual(SERVER_ID, TARGET_NATIVE)
const TARGET_TITLE = '目标会话标题 🚀'
const READ_DRAFT = { sessionId: VIRTUAL_ID, draftGeneration: 'gen-a' }

// Mirrors Core's single-@ identity mention built from a candidate sessionId.
function identityMention(sessionId) {
  const payload = encodeSessionReferenceUri(sessionId).slice('dsh-session:'.length)
  return `@[${TARGET_TITLE}](dsh-session-id:${payload})`
}

const EMPTY_DRAFT = { draft: { text: '📝 请核对 ', references: [] }, attachments: [] }

function appendDraft(document, mentions) {
  const next = structuredClone(document)
  for (const mention of mentions) {
    if (next.draft.references.length > 0) next.draft.text += ' 🚀 '
    const offset = next.draft.text.length
    next.draft.references.push({
      source: 'reference', appearance: 'session', offset, length: mention.length,
      label: TARGET_TITLE, ref: mention, clipboardText: mention,
    })
    next.draft.text += mention
  }
  return next
}

const draftDoc = (...mentions) => appendDraft(EMPTY_DRAFT, mentions)
const draftFrame = (version, document) => ({ sessionId: LOCAL_ID, generation: 'gen-a', version, updatedAt: 32, summary: '请核对', attachmentCount: 0, viewers: 1, document })
const call = (harness, endpoint, request) => harness.gateway.rpcBridge(endpoint, { args: { request } }, undefined, undefined)
const writeRequest = (version, document) => ({ sessionId: VIRTUAL_ID, draftGeneration: 'gen-a', version, document: JSON.stringify(document), summary: '请核对', attachmentCount: 0 })

async function targetMention(harness) {
  harness.relay.invokeValues['sessionReferenceResolver/candidates'] = [{
    sessionId: TARGET_NATIVE, label: '目标会话', displayTitle: TARGET_TITLE,
    mention: `@[${TARGET_TITLE}](${encodeSessionReferenceUri(TARGET_NATIVE)})`, sameWorkspace: true, createdAt: 1,
  }]
  const reply = await harness.gateway.rpcBridge('sessionReferenceResolver/candidates', {
    args: { agentId: VIRTUAL_ID, query: '目标' },
  }, undefined, undefined)
  assert.equal(reply.ok, true)
  assert.deepEqual(harness.relay.invokes.at(-1).args, { agentId: LOCAL_ID, query: '目标' })
  const [candidate] = reply.value
  assert.equal(candidate.sessionId, TARGET_VIRTUAL)
  assert.equal(candidate.mention, `@[${TARGET_TITLE}](${encodeSessionReferenceUri(TARGET_VIRTUAL)})`)
  return identityMention(candidate.sessionId)
}

for (const restart of [false, true]) test(`shared draft four identity references round-trip ${restart ? 'after a Host replacement' : 'without restart'}`, async t => {
  const client = setup(t)
  const mention = await targetMention(client)
  const nativeMention = identityMention(TARGET_NATIVE)
  const single = draftDoc(mention)
  const nativeSingle = draftDoc(nativeMention)
  client.relay.invokeValues['session/writeDraft'] = draftFrame(1, JSON.stringify(nativeSingle))
  const written = await call(client, 'session/writeDraft', writeRequest(0, single))
  assert.equal(written.ok, true)
  assert.equal(client.relay.invokes.at(-1).args.request.sessionId, LOCAL_ID)
  assert.deepEqual(JSON.parse(client.relay.invokes.at(-1).args.request.document), nativeSingle)
  assert.deepEqual(JSON.parse(written.value.document), single)

  const host = restart ? setup(t) : client
  host.relay.invokeValues['session/readDraft'] = draftFrame(1, JSON.stringify(nativeSingle))
  host.relay.streamFrames = [draftFrame(1, JSON.stringify(nativeSingle))]
  const read = await call(host, 'session/readDraft', READ_DRAFT)
  assert.equal(read.value.sessionId, VIRTUAL_ID)
  assert.deepEqual(JSON.parse(read.value.document), single)
  assert.equal(host.relay.invokes.at(-1).args.request.sessionId, LOCAL_ID)
  const frames = await drained(host.gateway.wireTap('session/followDraft', { args: { request: READ_DRAFT } }, undefined, undefined, undefined, { signal: undefined }))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].sessionId, VIRTUAL_ID)
  assert.deepEqual(JSON.parse(frames[0].document), single)
  assert.equal(host.relay.streams.at(-1).args.request.sessionId, LOCAL_ID)

  // Re-pick through @ on the current harness after reconnection; keep the restored first reference.
  const picked = [await targetMention(host), await targetMention(host), await targetMention(host)]
  const four = appendDraft(JSON.parse(frames[0].document), picked)
  assert.deepEqual(four, draftDoc(mention, ...picked))
  const nativeFour = draftDoc(nativeMention, nativeMention, nativeMention, nativeMention)
  host.relay.invokeValues['session/writeDraft'] = draftFrame(2, JSON.stringify(nativeFour))
  const appended = await call(host, 'session/writeDraft', writeRequest(1, four))
  assert.equal(appended.ok, true)
  assert.equal(host.relay.invokes.at(-1).args.request.sessionId, LOCAL_ID)
  assert.deepEqual(JSON.parse(host.relay.invokes.at(-1).args.request.document), nativeFour)
  assert.deepEqual(JSON.parse(appended.value.document), four)

  host.relay.invokeValues['session/readDraft'] = draftFrame(2, JSON.stringify(nativeFour))
  const reread = await call(host, 'session/readDraft', READ_DRAFT)
  assert.deepEqual(JSON.parse(reread.value.document), four)
  host.relay.invokeValues['session/prompt'] = { accepted: true }
  const sent = await call(host, 'session/prompt', {
    sessionId: VIRTUAL_ID, requestId: 'four-refs', mode: 'queue', draftVersion: 2, draftGeneration: 'gen-a',
    content: [{ type: 'text', text: four.draft.text }],
  })
  assert.equal(sent.ok, true)
  assert.equal(host.relay.invokes.at(-1).args.request.sessionId, LOCAL_ID)
  assert.equal(host.relay.invokes.at(-1).args.request.content[0].text, nativeFour.draft.text)
})

for (const saved of [false, true]) test(`a Host replacement ${saved ? 'recovers a committed write whose receipt was lost' : 'keeps an unsaved first reference with an empty server draft'} and appends three`, async t => {
  const first = setup(t)
  const mention = await targetMention(first)
  const nativeMention = identityMention(TARGET_NATIVE)
  const single = draftDoc(mention)
  const nativeSingle = draftDoc(nativeMention)
  if (saved) {
    first.relay.invokeThrow = new RelayError('offline')
    const lost = await call(first, 'session/writeDraft', writeRequest(0, single))
    assert.equal(lost.ok, false)
    assert.equal(lost.error.code, 'offline')
    assert.equal(first.relay.invokes.filter(invoke => invoke.method === 'writeDraft').length, 1)
    assert.deepEqual(JSON.parse(first.relay.invokes.at(-1).args.request.document), nativeSingle)
  } else assert.equal(first.relay.invokes.filter(invoke => invoke.method === 'writeDraft').length, 0)

  const restarted = setup(t)
  restarted.relay.invokeValues['session/readDraft'] = draftFrame(saved ? 1 : 0, saved ? JSON.stringify(nativeSingle) : '')
  const read = await call(restarted, 'session/readDraft', READ_DRAFT)
  assert.equal(read.value.sessionId, VIRTUAL_ID)
  assert.equal(read.value.version, saved ? 1 : 0)
  const recovered = read.value.document === '' ? single : JSON.parse(read.value.document)
  assert.deepEqual(recovered, single)
  const picked = [await targetMention(restarted), await targetMention(restarted), await targetMention(restarted)]
  const four = appendDraft(recovered, picked)
  assert.deepEqual(four, draftDoc(mention, ...picked))
  const nativeFour = draftDoc(nativeMention, nativeMention, nativeMention, nativeMention)
  restarted.relay.invokeValues['session/writeDraft'] = draftFrame((saved ? 1 : 0) + 1, JSON.stringify(nativeFour))
  const written = await call(restarted, 'session/writeDraft', writeRequest(saved ? 1 : 0, four))
  assert.equal(written.ok, true)
  assert.equal(restarted.relay.invokes.at(-1).args.request.sessionId, LOCAL_ID)
  assert.deepEqual(JSON.parse(restarted.relay.invokes.at(-1).args.request.document), nativeFour)
  assert.deepEqual(JSON.parse(written.value.document), four)
})

for (const [name, pattern] of [
  ['a native first reference', ['native', 'good', 'good', 'good']],
  ['an other-Host first reference', ['other', 'good', 'good', 'good']],
  ['a native id', ['good', 'native', 'good', 'good']],
  ['another Host id', ['good', 'good', 'other', 'good']],
  ['mixed invalid references', ['good', 'native', 'other', 'good']],
]) test(`shared draft rejects ${name} at its ordered position without calling the relay on write or prompt`, async t => {
  const harness = setup(t)
  const mentions = {
    good: identityMention(TARGET_VIRTUAL),
    native: identityMention(TARGET_NATIVE),
    other: identityMention(toVirtual('ffffffff', TARGET_NATIVE)),
  }
  const firstBad = pattern.findIndex(kind => kind !== 'good')
  const message = pattern[firstBad] === 'native'
    ? `第 ${firstBad + 1} 个会话引用缺少远端主机标识，请删除后用 @ 重新选择`
    : `第 ${firstBad + 1} 个会话引用属于其他主机，请删除后用 @ 重新选择`
  const doc = draftDoc(...pattern.map(kind => mentions[kind]))
  const refusal = { ok: false, error: { code: 'remote-unsupported', message, details: {} } }
  const before = harness.relay.invokes.length
  assert.deepEqual(await call(harness, 'session/writeDraft', writeRequest(0, doc)), refusal)
  assert.deepEqual(await call(harness, 'session/prompt', {
    sessionId: VIRTUAL_ID, requestId: 'bad-ref', mode: 'queue', draftVersion: 1, draftGeneration: 'gen-a',
    content: [{ type: 'text', text: doc.draft.text }],
  }), refusal)
  assert.equal(harness.relay.invokes.length, before)
  assert.equal(harness.gateway.rpcCalls.length, 0)
})
