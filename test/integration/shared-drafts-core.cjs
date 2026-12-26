'use strict'
// Run with ZR_CORE_ROOT pointing to a matching, built Core checkout.
// ZR_CORE_ROOT=/path/to/core node --test test/integration/shared-drafts-core.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, realpathSync, rmSync } = require('node:fs')
const { createInterface } = require('node:readline')
const { Readable } = require('node:stream')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { createRelayHandler } = require('../../lib/relay-server.js')
const { createShareStore } = require('../../lib/share-store.js')
const { toVirtual, fromVirtual } = require('../../lib/virtual-id.js')
const { FakeTypertGateway, createFakeRelay, install, SERVER_ID } = require('../helpers/intercept-harness.cjs')

async function mount(home, ctx, core) {
  const kit = core('agent-loop-testkit')
  const { Service } = core('cordis')
  await ctx.plugin(core('typert-registry').default)
  await kit.mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(core('fs-local').default, { cwd: home })
  await ctx.plugin(core('session-persistence-jsonl'), { root: join(home, 'sessions') })
  await ctx.plugin(core('storage').default)
  await ctx.plugin(core('storage-json'), { root: join(home, 'storage') })
  await ctx.plugin(core('storage-domain'), { backend: 'json' })
  await ctx.plugin(core('workspace').default)
  await ctx.plugin(core('attachment-local').LocalAttachmentStore, { dshHome: home })
  await kit.mountAgentLoopTestHarness(ctx)
  const streams = []
  ctx.llm.registerAdapter(['test'], new class extends core('llm').LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async listModels() { return ['initial', 'alternate'].map(id => ({ provider: 'test', id, name: id })) }
    async resolveModel(provider, id) { return { provider, id, name: id, reasoning: { efforts: [{ id: 'high', name: 'High' }] } } }
    async *stream(options) {
      streams.push(options)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fixture reply' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const workspace = await ctx.workspaceRegistry.create(home)
  const defaults = []
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'initial' }), saveSelection: async selection => defaults.push(selection) })
  ctx.provide('fileUploads', { registerAgentResolver: () => () => {}, bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) })
  if (!ctx.get('sessionData')) new (core('session-data-persisted').default)(ctx)
  if (!ctx.get('sessionProjections')) new (core('session-projection').default)(ctx)
  if (!ctx.get('sessionQuery')) await new (core('session-query').default)(ctx)[Service.init]()
  if (!ctx.get('remoteAccess')) new (core('api-remote-access').default)(ctx)
  const controller = new (core('api-session-controller').default)(ctx, { draftDirectory: join(home, 'drafts') })
  assert.equal(typeof controller.allocateBlank, 'function', 'Rebuild the selected Core Session Controller')
  await controller[Service.init]()
  await ctx.plugin(require(resolve(process.env.ZR_CORE_ROOT, 'packages/api/workspace-controller/lib/index.js')).WorkspaceController)
  await ctx.plugin(core('api-gateway').default)
  return { workspace, controller, defaults, streams }
}

async function bridge(t, ctx, home) {
  const secret = randomUUID().replaceAll('-', '').repeat(2)
  const store = createShareStore({ file: join(home, 'shares.json'), idleHours: 48 })
  const gateway = ctx.typertGateway
  const peer = { id: 'fixture-peer', ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} }
  const handler = createRelayHandler({ secret, store, gateway, getPeer: () => peer, supportsSharedDrafts: () => true,
    serverInfo: { serverId: SERVER_ID, serverName: () => 'fixture', dshVersion: 'test' } })
  const server = createServer((req, res) => handler(req, res).catch(error => res.destroy(error)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const relay = createFakeRelay()
  relay.handshakeInfo.sharedDraftsVersion = 1
  const local = new FakeTypertGateway()
  const { handle } = install(local, relay)
  t.after(() => { handle.uninstall(); handler.closeAll(); server.closeAllConnections(); server.close() })
  const post = (path, namespace, method, args, signal) =>
    fetch(`http://127.0.0.1:${server.address().port}/_dsh/zen-remote/relay/v1/${path}`, {
      method: 'POST', headers: { 'x-zen-remote-secret': secret, 'x-zen-remote-via': 'gateway',
        'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'fixture' },
      signal, body: JSON.stringify({ namespace, method, args }),
    })
  relay.openStream = async function* (namespace, method, args, signal) {
    const response = await post('stream', namespace, method, args, signal)
    assert.equal(response.status, 200)
    const input = Readable.fromWeb(response.body)
    try {
      for await (const line of createInterface({ input })) {
        if (!line.trim()) continue
        const message = JSON.parse(line)
        if (message.type === 'error') throw Object.assign(new Error(message.error.code), message.error)
        if (message.type === 'frame') yield message.frame
      }
    } finally { input.destroy() }
  }
  relay.invoke = async (namespace, method, args, signal) => {
    const response = await post('invoke', namespace, method, args, signal)
    const body = await response.json()
    if (!body.ok) throw Object.assign(new Error(body.error.message ?? body.error.code), body.error)
    return body.value
  }
  const rpc = async (method, request) => {
    const reply = await local.rpcBridge(`session/${method}`, { args: { request } }, undefined, undefined)
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error)
    return reply.value
  }
  return { store, rpc, local }
}

test('Zen intercept and relay deliver shared drafts to a real Core Session and reject access after unshare', { timeout: 20000 }, async t => {
  assert.ok(process.env.ZR_CORE_ROOT, 'Set ZR_CORE_ROOT to a built Core checkout')
  const load = createRequire(resolve(process.env.ZR_CORE_ROOT, 'packages/api/session-controller/package.json'))
  const core = name => load(`@deepseek-ai/${name === 'cordis' ? '' : 'dsh-'}${name}`)
  const parent = realpathSync(tmpdir())
  const home = realpathSync(mkdtempSync(join(parent, 'zen-native-drafts-')))
  assert.ok(home.startsWith(join(parent, 'zen-native-drafts-')))
  const ctx = new (core('cordis').Context)()
  t.after(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const { workspace, controller, defaults, streams } = await mount(home, ctx, core)
  const { rpc, store, local } = await bridge(t, ctx, home)
  const workspaceId = toVirtual(SERVER_ID, workspace.id)
  const open = openRequestId => rpc('allocateBlank', { workspaceId, openRequestId })
  const [a, b] = await Promise.all([open('open-a'), open('open-b')])
  assert.notEqual(a.sessionId, b.sessionId)
  assert.equal((await open('open-a')).sessionId, a.sessionId)
  await assert.rejects(rpc('allocateBlank', { workspaceId, openRequestId: 'open-a', agentPreset: toVirtual(SERVER_ID, 'other') }))
  assert.equal(workspace.sessionIds.length, 2)
  const sessionId = a.sessionId
  const native = fromVirtual(sessionId).id
  assert.ok(workspace.sessionIds.includes(native))
  assert.ok(store.isShared(native))
  const session = ctx.agents.get(native).session
  assert.equal(session.header.cwd, home)
  const empty = await rpc('readDraft', { sessionId })
  assert.equal(empty.version, 0)
  const summary = '从远端保存 📝'
  const document = JSON.stringify({ draft: { text: summary, references: [] }, attachments: [] })
  const saved = await rpc('writeDraft', { sessionId, version: 0, document, summary, attachmentCount: 0, draftGeneration: empty.generation })
  assert.equal(saved.sessionId, sessionId)
  const signal = new AbortController().signal
  assert.equal((await controller.readDraft({ sessionId: native }, signal)).document, document)
  assert.equal((await rpc('readDraft', { sessionId: b.sessionId })).document, '')
  assert.deepEqual((await rpc('listDrafts', { workspaceId })).items.map(row => row.sessionId), [sessionId])
  assert.equal(JSON.stringify(await session.readEvents()).includes(summary), false)
  const choice = { provider: toVirtual(SERVER_ID, 'test'), model: 'alternate', reasoningEffort: 'high' }
  assert.deepEqual((await rpc('selectSessionModel', { sessionId, ...choice })).selected, choice)
  assert.deepEqual(ctx.agents.get(native).model.current(), { ...choice, provider: 'test' })
  assert.equal(ctx.agents.get(fromVirtual(b.sessionId).id).model.current().model, 'initial')
  assert.deepEqual(defaults, [])
  const prompt = { sessionId, draftGeneration: saved.generation, requestId: 'send-1', mode: 'queue', content: [{ type: 'text', text: summary }] }
  await assert.rejects(rpc('prompt', { ...prompt, draftVersion: saved.version }))
  const configured = await rpc('readDraft', { sessionId })
  assert.ok(configured.version > saved.version)
  const send = { ...prompt, draftVersion: configured.version }
  assert.equal((await rpc('prompt', send)).accepted, true)
  await ctx.agents.get(native).whenIdle()
  assert.equal((await rpc('prompt', send)).accepted, true)
  assert.equal(streams.length, 1)
  assert.equal((await session.readEvents()).filter(event => event.type === 'turn/start').length, 1)
  const afterSend = await rpc('readDraft', { sessionId })
  assert.equal(afterSend.document, '')
  await assert.rejects(rpc('prompt', { ...send, requestId: 'other-client' }))
  const address = { sessionId, draftGeneration: afterSend.generation, blobId: randomUUID(), offset: 0 }
  await rpc('draftBlob', { ...address, data: 'YWJj', total: 3 })
  const attachment = { key: address.blobId, blobId: address.blobId, size: 3, loaded: 3, name: 'note.txt', type: 'text/plain' }
  const followup = JSON.stringify({ draft: { text: '追问', references: [] }, attachments: [attachment] })
  const watch = AbortSignal.timeout(5000)
  const frames = (await local.wireTap('session/followDraft', { args: { request: { sessionId } } }, undefined, undefined, watch, { signal: watch }))[Symbol.asyncIterator]()
  t.after(() => frames.return?.())
  assert.equal((await frames.next()).value.sessionId, sessionId)
  await controller.writeDraft({ sessionId: native, draftGeneration: afterSend.generation, document: followup,
    version: afterSend.version, summary: '追问', attachmentCount: 1 }, signal)
  const frame = (await frames.next()).value
  assert.equal(frame.sessionId, sessionId)
  assert.equal(frame.document, followup)
  assert.equal((await rpc('readDraft', { sessionId })).document, followup)
  assert.equal((await rpc('draftBlob', address)).data, 'YWJj')
  await assert.rejects(rpc('draftBlob', { ...address, sessionId: b.sessionId }))
  assert.equal(streams.length, 1)
  store.unshare(native, 'manual')
  await assert.rejects(frames.next(), /unshared/)
  await assert.rejects(rpc('readDraft', { sessionId }))
  await assert.rejects(rpc('draftBlob', address))
  assert.deepEqual((await rpc('listDrafts', { workspaceId })).items, [])
  await assert.rejects(open('open-a'))
  assert.equal(store.isShared(native), false)
  assert.equal(local.rpcCalls.length, 0)
})
