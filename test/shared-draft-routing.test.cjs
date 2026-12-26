'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { toVirtual } = require('../lib/virtual-id.js')
const { encodeSessionReferenceUri } = require('../lib/relay-server.js')
const { SERVER_ID, LOCAL_ID, VIRTUAL_ID, FakeTypertGateway, createFakeRelay, install, drained } = require('./helpers/intercept-harness.cjs')

function setup(t, supported = true) {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  if (supported) relay.handshakeInfo.sharedDraftsVersion = 1
  const { handle } = install(gateway, relay)
  t.after(() => handle.uninstall())
  const rpc = (method, request) => gateway.rpcBridge(`session/${method}`, { args: { request } }, undefined, undefined)
  return { gateway, relay, rpc }
}

const workspaceId = toVirtual(SERVER_ID, 'work')
const agentPreset = toVirtual(SERVER_ID, 'coder')
const summary = { sessionId: LOCAL_ID, generation: 'gen-a', version: 5, updatedAt: 32, summary: '你好', attachmentCount: 0, viewers: 2 }
const draft = { ...summary, document: JSON.stringify({ text: `保留原文 ${LOCAL_ID}`, refs: [] }) }
const send = { sessionId: VIRTUAL_ID, requestId: 'send-1', mode: 'steer', content: [{ type: 'text', text: '你好' }], draftVersion: 5, draftGeneration: 'gen-a' }

test('shared draft source requires a current Host observation and rejects a late allocation after re-pairing', { timeout: 5000 }, async t => {
  const { installIntercept } = require('../lib/intercept.js')
  const { createSessionHostDirectorySource } = require('../lib/session-host-directory-source.js')
  const relay = createFakeRelay()
  relay.handshakeInfo.sharedDraftsVersion = 1
  relay.pairingEpoch = '1'.repeat(32)
  const entry = { entryId: 'remote', serverId: SERVER_ID, pairingEpoch: relay.pairingEpoch, client: relay }
  const directory = createSessionHostDirectorySource({
    entries: () => [entry], getByEntryId: id => id === entry.entryId ? entry : undefined, isVirtual: () => false,
  }, () => undefined)
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({ raw: gateway, relay, getServerId: () => SERVER_ID, sessionHostDirectory: directory, log() {} })
  t.after(() => { handle.uninstall(); directory.dispose() })
  const observation = directory.snapshot().hosts[0].observation
  const allocate = extra => gateway.rpcBridge('session/allocateBlank', { args: { request: {
    workspaceId, openRequestId: 'open-1', ...extra,
  } } }, undefined, undefined)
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

test('shared draft source translates only structured references and preserves UTF-16 ranges in both directions', async t => {
  const { relay, rpc } = setup(t)
  const prefix = `📝 原文 ${encodeSessionReferenceUri(LOCAL_ID)} `
  function document(id) {
    const ref = `@[会话](${encodeSessionReferenceUri(id)})`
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
