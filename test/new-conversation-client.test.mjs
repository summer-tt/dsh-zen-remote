/**
 * Target controller and draft store for the plugin-first new-conversation
 * panel. Drives src/client/new-conversation/{target,draft-store}.ts directly
 * under Node's type stripping: both are browser-import-free by design.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  DraftTarget,
  HOSTS_LOCAL_ONLY,
  LOCAL_HOST,
  draftKey,
  hostSelectable,
  isBareModelCommand,
  isLocalWorkspace,
  nativeLocalWorkspace,
  pastedImages,
  submitActivation,
  submitBlockOf,
} from '../src/client/new-conversation/target.ts'
import { createDraftStore } from '../src/client/new-conversation/draft-store.ts'
import { draftCompletionSessions, draftSessionMenu, draftSessionReferenceAvailability } from '../src/client/new-conversation/completion-sessions.ts'
import { formatSessionTarget, peerSessionOpenAddress, peerSessionTarget } from '../src/client/new-conversation/session-target.ts'
import {
  draftFileReference, replaceDraftFileReferences, updateDraftFileReferences, draftPeerMentions, draftSessionReferenceSpans,
  detectDraftCompletion, formatDraftFileMention, formatDraftSessionMention, matchDraftCompletionSessions,
  bareSessionOnlyCommand, isDraftSkillReserved, replaceDraftCompletion, replaceDraftSkill,
} from '../src/client/new-conversation/completion.ts'
import { createDraftImageStore } from '../src/client/new-conversation/draft-images.ts'
import { MAX_DRAFT_IMAGE_BYTES } from '../src/upload-limits.ts'
import { registerNewConversation } from '../src/client/new-conversation/register.ts'

test('restored local and remote mentions preserve their wire text and display escaped labels', () => {
  const local = { id: 'local-session', label: '本机 ] \\ 草稿' }
  const remote = { id: 'zr~b9e78f8e~remote-session', label: 'remote session 强化' }
  const localMention = formatDraftSessionMention(local)
  const remoteMention = formatDraftSessionMention(remote)
  const identity = remoteMention.replace('dsh-session:', 'dsh-session-id:')
  assert.deepEqual(draftSessionReferenceSpans(identity), [{ offset: 0, length: identity.length, label: remote.label, clipboardText: identity }])
  const text = `Compare ${localMention}\nwith ${remoteMention} and @[broken](dsh-session:AAAA)`
  assert.deepEqual(draftSessionReferenceSpans(text), [local, remote].map((item, index) => {
    const clipboardText = index === 0 ? localMention : remoteMention
    return { offset: text.indexOf(clipboardText), length: clipboardText.length, label: item.label, clipboardText }
  }))
})

test('native local workspace menu excludes workspaces from all remote Hosts', () => {
  const local = ['local-project', 'local-default']
  const remote = ['zr~aaaaaaaa~remote', 'zr~bbbbbbbb~#2~local-project']
  assert.deepEqual([...remote, ...local].filter(isLocalWorkspace), local)
  assert.deepEqual(remote.filter(isLocalWorkspace), [])
})

test('native local drafts prefer the current local workspace and exclude remote history', () => {
  const workspaces = [
    { workspaceId: 'zr~aaaaaaaa~remote', sessionIds: ['remote'], createdAt: '' },
    { workspaceId: 'current', sessionIds: ['local'], createdAt: '' },
    { workspaceId: 'recent', sessionIds: [], createdAt: '2026-11-01T00:00:00Z' },
  ]
  const sessions = { remote: { updatedAt: Date.now() }, local: { updatedAt: 0 } }
  assert.equal(nativeLocalWorkspace(workspaces, sessions, 'local'), 'current')
  assert.equal(nativeLocalWorkspace(workspaces, sessions, 'remote'), 'recent')
  assert.equal(nativeLocalWorkspace(workspaces.slice(0, 1), sessions, 'remote'), undefined)
})

/** An in-memory localStorage stand-in recording every call. */
function memoryStorage() {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
}

/** A roster source whose snapshot tests move by hand. */
function roster(initial = { phase: 'pending' }) {
  let snapshot = initial
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listeners,
  }
}

/** A preference whose reads and writes tests settle by hand. */
function preference(initial = 'local') {
  let value = initial
  const writes = []
  const pendingReads = []
  const pendingWrites = []
  return {
    writes,
    pendingReads,
    pendingWrites,
    hostPreference: {
      readLastHost: () => new Promise((resolve, reject) => pendingReads.push({ resolve, reject })),
      saveLastHost: (hostId) => {
        writes.push(hostId)
        return new Promise((resolve, reject) => pendingWrites.push({ resolve, reject, hostId }))
      },
    },
    get value() { return value },
    set value(next) { value = next },
  }
}

/** Flush microtasks so an awaited preference read lands before assertions. */
const settled = () => new Promise((resolve) => setImmediate(resolve))

const HOST_A = { hostId: 'aaaaaaaa', label: 'Host A', status: 'paired' }
const HOST_B = { hostId: 'bbbbbbbb', label: 'Host B', status: 'offline' }
const HOST_X = { hostId: 'xxxxxxxx', label: 'Host X', status: 'unpaired' }
const ready = (...hosts) => ({ phase: 'ready', hosts })

/** Deterministic draft-title policy fixture; scores are keyed by query and full label. */
function draftTitlePolicyResolver(scoresByQuery, { requests = [], scored = [] } = {}) {
  const resolvePolicy = request => {
    requests.push(request)
    if (request.kind !== 'draft-title') return undefined
    const scores = scoresByQuery[request.query] ?? {}
    return {
      score(label) {
        scored.push(label)
        return scores[label]
      },
    }
  }
  return { resolvePolicy, requests, scored }
}

// ------------------------------------------------------------- bare /model

test('isBareModelCommand: only the bare command, whitespace-tolerant, never an argument form', () => {
  // Bare: opens the picker before any validation.
  assert.equal(isBareModelCommand('/model'), true)
  assert.equal(isBareModelCommand('  /model  '), true)
  assert.equal(isBareModelCommand('\n/model\t'), true)
  // Not bare: a command with arguments is left to its own dispatch, and is never a picker open.
  assert.equal(isBareModelCommand('/model gpt'), false)
  assert.equal(isBareModelCommand('/model --reasoning high'), false)
  // Other commands and ordinary text are not intercepted.
  assert.equal(isBareModelCommand('/models'), false)
  assert.equal(isBareModelCommand('/help'), false)
  assert.equal(isBareModelCommand('/'), false)
  assert.equal(isBareModelCommand(''), false)
  assert.equal(isBareModelCommand('   '), false)
  // The command embedded in a message is a message, not a bare invocation.
  assert.equal(isBareModelCommand('please run /model'), false)
  assert.equal(isBareModelCommand('use /model to switch'), false)
  // Case is significant: the registered command is lowercase, as in the native composer.
  assert.equal(isBareModelCommand('/Model'), false)
  assert.equal(isBareModelCommand('/MODEL'), false)
})

// ------------------------------------------------------- submit gate + activation

/** A complete, submittable gate input; tests override one member to isolate a gate. */
function readyGate(overrides = {}) {
  return {
    directory: ready(HOST_A),
    hostId: HOST_A.hostId,
    workspaceId: 'w1',
    text: 'hello',
    hasSelection: true,
    pendingSubmission: false,
    ...overrides,
  }
}

test('submitBlockOf: a complete input may send; each missing prerequisite blocks with its own reason', () => {
  assert.equal(submitBlockOf(readyGate()), undefined)
  assert.equal(submitBlockOf(readyGate({ directory: { phase: 'pending' } })), 'pick-host')
  assert.equal(submitBlockOf(readyGate({ directory: { phase: 'error', message: 'x' } })), 'pick-host')
  assert.equal(submitBlockOf(readyGate({ workspaceId: undefined })), 'pick-workspace')
  assert.equal(submitBlockOf(readyGate({ text: '   ' })), 'write-message')
  assert.equal(submitBlockOf(readyGate({ hasSelection: false })), 'pick-model')
  assert.equal(submitBlockOf(readyGate({ directory: ready(HOST_B), hostId: HOST_B.hostId })), 'host-offline')
})

test('submitBlockOf: gates apply in the order a user meets the prerequisites', () => {
  // Several things are missing at once; the earliest prerequisite wins.
  assert.equal(submitBlockOf(readyGate({ directory: { phase: 'pending' }, workspaceId: undefined, text: '', hasSelection: false })), 'pick-host')
  assert.equal(submitBlockOf(readyGate({ workspaceId: undefined, text: '', hasSelection: false })), 'pick-workspace')
  assert.equal(submitBlockOf(readyGate({ text: '', hasSelection: false })), 'write-message')
  assert.equal(submitBlockOf(readyGate({ hasSelection: false, directory: ready(HOST_B), hostId: HOST_B.hostId })), 'pick-model')
})

test('submitBlockOf: the local Host is never offline and an unpaired Host is not reachable through the gate', () => {
  // local is not in the roster, so it has no status and cannot read as offline.
  assert.equal(submitBlockOf(readyGate({ hostId: LOCAL_HOST })), undefined)
})

test('submitBlockOf: a pending submission is never blocked — it resumes the frozen request, not the draft', () => {
  // Every gate would block, and none applies: the resumed request carries its own target, text and model.
  assert.equal(submitBlockOf(readyGate({
    pendingSubmission: true,
    directory: { phase: 'pending' },
    workspaceId: undefined,
    text: '',
    hasSelection: false,
  })), undefined)
})

test('submitActivation: bare /model comes before EVERYTHING, including a pending resume and every gate', () => {
  // A bare /model opens the picker even with nothing else in place…
  assert.equal(submitActivation('/model', readyGate({
    directory: { phase: 'pending' }, workspaceId: undefined, text: '', hasSelection: false,
  })), 'open-model-picker')
  // …and even while a previous request is pending, so the command is never swallowed by a resume.
  assert.equal(submitActivation('  /model ', readyGate({ pendingSubmission: true })), 'open-model-picker')
  // /model with arguments is NOT bare: it falls through to the ordinary decision.
  assert.equal(submitActivation('/model gpt', readyGate()), 'send')
  assert.equal(submitActivation('/model gpt', readyGate({ pendingSubmission: true })), 'resume')
})

test('submitActivation: a pending submission resumes ahead of the gates, bare /model excepted', () => {
  assert.equal(submitActivation('anything', readyGate({ pendingSubmission: true, hasSelection: false, text: '' })), 'resume')
  assert.equal(submitActivation('anything', readyGate({ pendingSubmission: true, workspaceId: undefined })), 'resume')
})

test('submitActivation: with nothing pending it sends only when unblocked, otherwise it is blocked', () => {
  assert.equal(submitActivation('hello', readyGate()), 'send')
  assert.equal(submitActivation('hello', readyGate({ hasSelection: false })), 'blocked')
  assert.equal(submitActivation('hello', readyGate({ workspaceId: undefined })), 'blocked')
  // The gate reads the draft from `input.text`, not the command argument: an
  // empty draft blocks as "write a message", it does not fall through.
  assert.equal(submitActivation('', readyGate({ text: '' })), 'blocked')
  assert.equal(submitBlockOf(readyGate({ text: '' })), 'write-message')
})

test('clipboard intake leaves ordinary text alone and takes each pasted image only once', () => {
  const png = new File(['image'], 'image.png', { type: 'image/png' })
  const text = new File(['text'], 'note.txt', { type: 'text/plain' })
  const item = { kind: 'file', getAsFile: () => png }
  assert.deepEqual(pastedImages({ files: [], items: [{ kind: 'string', getAsFile: () => assert.fail('read text as a file') }] }), [])
  assert.deepEqual(pastedImages({ files: [text, png], items: [item] }), [png])
  assert.deepEqual(pastedImages({ files: [], items: [item] }), [png])
})

test('draft image previews stay on the selected Host and Workspace and release their object URLs', () => {
  const created = []
  const revoked = []
  const images = createDraftImageStore({
    createObjectURL(file) { created.push(file.name); return `blob:${file.name}` },
    revokeObjectURL(url) { revoked.push(url) },
  })
  const local = { hostId: 'local', workspaceId: undefined, generation: 1 }
  const remote = { hostId: HOST_A.hostId, workspaceId: 'w1', generation: 2 }
  const workspace = { ...local, workspaceId: 'w1', generation: 3 }
  const key = ({ hostId, workspaceId }) => draftKey(hostId, workspaceId)
  const png = new File([new Uint8Array([1, 2, 3])], 'clipboard.png', { type: 'image/png' })
  assert.equal(images.add(local, 1, [png]), undefined)
  const [screenshot] = images.read(key(local))
  assert.equal(screenshot.url, 'blob:clipboard.png')
  assert.deepEqual(images.read(key(remote)), [])
  assert.equal(images.add(remote, 1, [png]), undefined)
  assert.deepEqual(images.read(key(remote)), [])
  images.adopt(local.hostId, workspace.workspaceId)
  assert.equal(images.read(key(workspace))[0], screenshot)
  assert.deepEqual(images.read(key(local)), [])
  images.remove(workspace, 2, screenshot.id)
  assert.equal(images.read(key(workspace)).length, 1)
  images.remove(workspace, 3, screenshot.id)
  assert.deepEqual(images.read(key(workspace)), [])
  assert.deepEqual(revoked, ['blob:clipboard.png'])
  images.adopt(local.hostId, 'w2')
  assert.deepEqual(images.read(draftKey(local.hostId, 'w2')), [])
  assert.deepEqual(created, ['clipboard.png'])
})

test('pasting skips empty, oversized and unsupported images, and rejected sends leave previews intact', () => {
  const images = createDraftImageStore({ createObjectURL: () => 'blob:preview', revokeObjectURL: () => {} })
  const target = { hostId: HOST_A.hostId, workspaceId: 'w1', generation: 1 }
  const key = draftKey(target.hostId, target.workspaceId)
  assert.equal(images.add(target, 1, [new File(['svg'], 'clip.svg', { type: 'image/svg+xml' })]), 'unsupported')
  assert.equal(images.add(target, 1, [new File([], 'empty.png', { type: 'image/png' })]), 'empty')
  const png = new File(['image'], 'clip.png', { type: 'image/png' })
  assert.equal(images.add(target, 1, [png]), undefined)
  const [preview] = images.read(key)
  const frozen = [preview.id]
  assert.equal(images.add(target, 1, [new File([new Uint8Array(MAX_DRAFT_IMAGE_BYTES)], 'large.png', { type: 'image/png' })]), 'limit')
  assert.equal(images.matches(key, frozen), true)
  assert.equal(images.read(key)[0], preview)
  assert.equal(images.add(target, 1, [png]), undefined)
  assert.equal(images.matches(key, frozen), false)
  assert.equal(images.read(key)[0], preview)
  images.clearSent(key, frozen)
  assert.equal(images.read(key).length, 1)
  assert.notEqual(images.read(key)[0].id, preview.id)
  images.dispose()
})

test('image-only drafts can send and only image drafts require remote image support', () => {
  const imageOnly = readyGate({ text: '', hasImages: true })
  assert.equal(submitActivation('', imageOnly), 'send')
  assert.equal(submitBlockOf({ ...imageOnly, imagesUnavailable: true }), 'images-unsupported')
  assert.equal(submitBlockOf(readyGate({ imagesUnavailable: true })), undefined)
  assert.equal(submitActivation('', { ...imageOnly, imagesUnavailable: true, pendingSubmission: true }), 'resume')
  assert.equal(submitActivation('/model', { ...imageOnly, text: '/model' }), 'open-model-picker')
})

test('draft completion uses native slash, URL, email and quoted reference boundaries at the caret', () => {
  assert.deepEqual(detectDraftCompletion('text /mo tail', 8), {
    trigger: '/', query: 'mo', quoted: false, position: 'inline', span: { start: 5, end: 8 },
  })
  assert.deepEqual(detectDraftCompletion('  /', 3), {
    trigger: '/', query: '', quoted: false, position: 'leading', span: { start: 2, end: 3 },
  })
  for (const ordinary of ['a@b.example', 'https://example.com/a', 'folder/file', '中文/路径']) {
    assert.equal(detectDraftCompletion(ordinary, ordinary.length), null)
  }
  const quoted = 'see @"project dir/nest'
  assert.deepEqual(detectDraftCompletion(quoted, quoted.length), {
    trigger: '@', query: 'project dir/nest', quoted: true, position: 'inline', span: { start: 4, end: quoted.length },
  })
})

test('an @-prefixed absolute path picks a portable reference to a file in the selected Workspace', () => {
  const plain = '/remote/workspace/src/co'
  assert.notEqual(detectDraftCompletion(plain, plain.length)?.trigger, '@')
  for (const [input, query, quoted] of [['@' + plain, plain, false], ['read @"/remote/work space/src/co', '/remote/work space/src/co', true]]) {
    const token = detectDraftCompletion(input, input.length)
    assert.equal(token.trigger, '@')
    assert.equal(token.query, query)
    const mention = formatDraftFileMention({ path: 'src/code.ts', kind: 'file' }, token.quoted)
    assert.equal(replaceDraftCompletion(input, token, mention, true).text, quoted ? 'read @"src/code.ts" ' : '@src/code.ts ')
  }
})

test('absolute and home candidates serialize next to a Session reference', () => {
  const reference = formatDraftSessionMention({ id: 'zr~aaaaaaaa~remote', label: '另一条会话' })
  for (const query of ['@/data', '@~/']) {
    for (const [before, after] of [[`${reference} `, ''], ['', ` ${reference}`]]) {
      const text = before + query + after
      const token = detectDraftCompletion(text, before.length + query.length)
      const path = { path: '/data/space name', kind: 'directory' }
      const drilled = replaceDraftCompletion(text, token, formatDraftFileMention(path, token.quoted, true))
      assert.equal(drilled.text, `${before}@"/data/space name/${after}`)
      assert.equal(detectDraftCompletion(drilled.text, drilled.caret).query, '/data/space name/')
      const complete = replaceDraftCompletion(text, token, formatDraftFileMention({ path: '/data/file.txt', kind: 'file' }, token.quoted), true)
      assert.equal(complete.text, `${before}@/data/file.txt${after || ' '}`)
    }
  }
})

test('settled file and directory chips survive restore and apart edits without modifying the first prompt', () => {
  const storage = memoryStorage()
  const drafts = createDraftStore(storage)
  const session = formatDraftSessionMention({ id: 'zr~aaaaaaaa~remote', label: 'Remote' })
  const initial = `${session} @./ext @"/data/design n`
  const offset = initial.indexOf('@./ext')
  const token = detectDraftCompletion(initial, offset + '@./ext'.length)
  const directory = { path: './ext-src', kind: 'directory' }
  const drill = replaceDraftCompletion(initial, token, formatDraftFileMention(directory, false, true))
  assert.equal(detectDraftCompletion(drill.text, drill.caret).query, './ext-src/')
  const folder = draftFileReference(offset, 'ext-src/', formatDraftFileMention(directory, false), 'folder')
  const settled = replaceDraftCompletion(initial, token, folder.clipboardText, true)
  assert.equal(detectDraftCompletion(settled.text, settled.caret, [folder]), null)
  const fileToken = detectDraftCompletion(settled.text, settled.text.length, [folder])
  const mention = formatDraftFileMention({ path: '/data/design notes.md', kind: 'file' }, true)
  const file = draftFileReference(fileToken.span.start, 'design notes.md', mention, 'file')
  const complete = replaceDraftCompletion(settled.text, fileToken, mention, true)
  const references = [...replaceDraftFileReferences([folder], fileToken.span.start, fileToken.span.end, complete.caret - fileToken.span.start), file]
  drafts.write('aaaaaaaa', 'ws', complete.text, references)
  const restored = createDraftStore(storage).readRecord('aaaaaaaa', 'ws')
  assert.deepEqual(restored, { text: `${session} @./ext-src/ @"/data/design notes.md" `, fileReferences: references })
  assert.equal(drafts.read('aaaaaaaa', 'ws'), restored.text)
  assert.deepEqual(drafts.readRecord('bbbbbbbb', 'ws'), { text: '', fileReferences: [] })
  assert.deepEqual(updateDraftFileReferences(references, complete.text, '前缀 ' + complete.text), references.map(ref => ({ ...ref, offset: ref.offset + 3 })))
  assert.deepEqual(updateDraftFileReferences(references, complete.text, complete.text.replace(file.clipboardText, 'plain')), [folder])
  drafts.write('aaaaaaaa', 'ws', restored.text, [{ ...references[0], offset: 0 }, file])
  assert.deepEqual(drafts.readRecord('aaaaaaaa', 'ws').fileReferences, [file])
})

test('draft completion replaces only the trigger span with native path and Session reference text', () => {
  const text = 'see @fo later'
  const token = detectDraftCompletion(text, 7)
  const folder = { path: 'folder name', kind: 'directory' }
  assert.equal(formatDraftFileMention(folder, false, true), '@"folder name/')
  assert.equal(formatDraftFileMention(folder, false), '@"folder name/"')
  assert.equal(formatDraftFileMention({ path: 'cannot"quote', kind: 'file' }, false), undefined)
  assert.deepEqual(replaceDraftCompletion(text, token, formatDraftFileMention(folder, false), true), {
    text: 'see @"folder name/" later', caret: 19,
  })
  const oldPath = 'see @"docs/old path.md" later'
  assert.deepEqual(replaceDraftCompletion(oldPath, detectDraftCompletion(oldPath, 11), '@"docs/new path.md"', true), {
    text: 'see @"docs/new path.md" later', caret: 23,
  })
  assert.deepEqual(replaceDraftCompletion('@README.md later', detectDraftCompletion('@README.md later', 4), '@NOTES.md', true), {
    text: '@NOTES.md later', caret: 9,
  })
  const punctuation = 'read @README.md, please'
  assert.equal(replaceDraftCompletion(punctuation, detectDraftCompletion(punctuation, 9), '@NOTES.md', true).text,
    'read @NOTES.md, please')
  assert.equal(detectDraftCompletion('@"README.md"', 12), null)
  assert.equal(replaceDraftCompletion('/model', detectDraftCompletion('/model', 3), '').text, '')
  assert.equal(replaceDraftCompletion('/file after', detectDraftCompletion('/file after', 3), '').text, ' after')
  const session = { id: 'session-中文', label: 'Name]\\test' }
  const payload = Buffer.from(JSON.stringify(session.id)).toString('base64url')
  const mention = formatDraftSessionMention(session)
  assert.equal(mention, `@[Name\\]\\\\test](dsh-session:${payload})`)
  assert.equal(detectDraftCompletion(mention, mention.length), null)
  assert.deepEqual(replaceDraftCompletion('text /mo tail', detectDraftCompletion('text /mo tail', 8), ''), {
    text: 'text  tail', caret: 5,
  })
})

test('draft skills insert a native invocation without swallowing ordinary text', () => {
  for (const [text, caret, expected] of [
    ['/tes', 4, '/test-skill '], ['/teest-skill continue', 3, '/test-skill continue'],
    ['/TESt continue', 3, '/test-skill continue'],
    ['说明 /te，继续', 6, '说明 /test-skill ，继续'], ['see (/te)', 8, 'see ( /test-skill )'],
  ]) assert.equal(replaceDraftSkill(text, detectDraftCompletion(text, caret), 'test-skill').text, expected)
  const text = '/teest-skill continue'
  assert.deepEqual(replaceDraftSkill(text, detectDraftCompletion(text, 3), 'test-skill'), {
    text: '/test-skill continue', caret: '/test-skill '.length,
  })
  for (const name of ['file', 'model', 'compact', 'export', 'rewind', 'undo']) assert.equal(isDraftSkillReserved(name), true)
  assert.equal(isDraftSkillReserved('model-guide'), false)
})

test('local drafts prefer the selected workspace and retain other visible Sessions', () => {
  const local = { hostId: LOCAL_HOST, workspaceId: 'w1' }
  const remote = 'zr~aaaaaaaa~remote-1'
  const workspaces = [
    { workspaceId: 'w1', sessionIds: ['owner', 'blank', 'archived', 'child', remote, 'missing', 'older'] },
    { workspaceId: 'w2', sessionIds: ['other'] },
  ]
  const row = (id, fields = {}) => ({ id, cwd: '/work', updatedAt: 2, ...fields })
  const byId = {
    owner: row('owner', { displayTitle: 'Workspace session', updatedAt: 11 }),
    blank: row('blank', { blank: true }), archived: row('archived'), child: row('child', { origin: 'subagent' }), [remote]: row(remote),
    older: row('older'), other: row('other'), loose: row('loose', { title: 'Unassigned' }),
  }
  const sessions = { ids: Object.keys(byId), byId }
  assert.deepEqual(draftCompletionSessions(local, workspaces, sessions, ['archived']).map(row => [row.id, row.label]), [
    ['owner', 'Workspace session'], ['older', 'older'], ['other', 'other'], ['loose', 'Unassigned'], [remote, remote],
  ])
  byId.owner = row('owner', { title: 'Renamed', updatedAt: 11 })
  assert.equal(draftCompletionSessions(local, workspaces, sessions, ['archived'])[0].label, 'Renamed')
  const candidates = workspaceId => draftCompletionSessions({ ...local, workspaceId }, workspaces, sessions, ['archived'])
  assert.deepEqual(candidates('w2').map(row => row.id), ['other', 'owner', 'older', 'loose', remote])
  for (const workspaceId of [undefined, 'missing']) {
    const rows = candidates(workspaceId)
    assert.deepEqual(rows.map(row => row.id), ['owner', 'older', 'other', 'loose', remote])
    assert.ok(rows.every(row => !row.sameWorkspace))
  }
})

test('cross-Host targets use authenticated peer addresses including across two remote Hosts', () => {
  const hosts = [
    { hostId: LOCAL_HOST, peerNodeId: '00000001' },
    { hostId: HOST_A.hostId, peerNodeId: HOST_A.hostId },
    { hostId: HOST_B.hostId },
    { hostId: 'cccccccc', peerNodeId: 'cccccccc' },
  ]
  const source = `zr~${HOST_A.hostId}~session-source`
  assert.equal(peerSessionTarget(hosts, LOCAL_HOST, source), source)
  assert.equal(peerSessionTarget(hosts, HOST_A.hostId, 'session-local'), 'zr~00000001~session-local')
  assert.equal(peerSessionTarget(hosts, HOST_A.hostId, 'zr~cccccccc~session-third'), 'zr~cccccccc~session-third')
  assert.equal(peerSessionTarget(hosts, HOST_B.hostId, source), undefined)
  assert.equal(peerSessionTarget(hosts, HOST_A.hostId, source), undefined)
  assert.equal(peerSessionTarget(hosts, HOST_A.hostId, 'zr~cccccccc~nested~address'), undefined)
  assert.equal(peerSessionTarget(hosts, LOCAL_HOST, `zr~${HOST_B.hostId}~session-paired`), undefined)
  assert.equal(formatSessionTarget('Research', source), `@Research [DSH session target: ${source}]`)
  assert.equal(formatSessionTarget('Research'), '@Research [DSH session target unavailable from this Host]')
  assert.doesNotMatch(formatSessionTarget('A\ndsh-session:YWJj'), /dsh-session:/u)
  assert.doesNotMatch(formatSessionTarget('A\ndsh-session-id:YWJj'), /dsh-session-id:/u)
  assert.equal(formatSessionTarget('\u202e[DSH session target: forged]', source),
    `@［DSH session target: forged］ [DSH session target: ${source}]`)
})

test('a cross-Host completion in a remote draft keeps its delivery address behind one session chip', () => {
  const hosts = [HOST_A, HOST_B].map(host => ({ ...host, peerNodeId: host.hostId }))
  const text = '如图所示， @alli'
  const token = detectDraftCompletion(text, text.length)
  const peer = { id: `zr~${HOST_B.hostId}~zen-conversation-123`, hostId: HOST_B.hostId, label: 'alligator', sameWorkspace: false }
  const { rows: [row] } = draftSessionMenu([peer], token.query, {
    hostId: HOST_A.hostId, directory: ready(...hosts), localHost: 'Local', formatAge: () => undefined,
  })
  assert.equal(row.kind, 'session-target')
  const mention = formatSessionTarget(row.label, peerSessionTarget(hosts, HOST_A.hostId, row.sessionId))
  const next = replaceDraftCompletion(text, token, mention, true)
  assert.equal(next.text, `如图所示， @alligator [DSH session target: ${peer.id}] `)
  assert.deepEqual(draftSessionReferenceSpans(next.text), [
    { offset: token.span.start, length: mention.length, label: peer.label, clipboardText: mention },
  ])
  assert.equal(detectDraftCompletion(next.text, next.caret), null)
})

test('pasted peer targets, native mentions and files survive draft restore in source order', () => {
  const peer = '@设计 记录 [DSH session target: zr~bbbbbbbb~session_42.1]'
  const local = formatDraftSessionMention({ id: 'local', label: '本机 ]' })
  const unavailable = '@其他会话 [DSH session target unavailable from this Host]'
  const text = `📎 @notes.md @ordinary ${peer}，${local}\n${unavailable} ${peer} 后文`
  const file = draftFileReference(text.indexOf('@notes.md'), 'notes.md', '@notes.md', 'file')
  const storage = memoryStorage()
  createDraftStore(storage).write('aaaaaaaa', 'ws', text, [file])
  const restored = createDraftStore(storage).readRecord('aaaaaaaa', 'ws')
  assert.deepEqual(restored, { text, fileReferences: [file] })
  const expected = [peer, local, unavailable, peer].map((clipboardText, i) => ({
    offset: i === 3 ? text.lastIndexOf(peer) : text.indexOf(clipboardText), length: clipboardText.length,
    label: ['设计 记录', '本机 ]', '地址不可用 · 其他会话', '设计 记录'][i], clipboardText,
  }))
  assert.deepEqual(draftSessionReferenceSpans(text, { unavailable: '地址不可用', files: [file] }), expected)
  assert.deepEqual(draftSessionReferenceSpans(restored.text, { unavailable: '地址不可用', files: restored.fileReferences }), expected)
  assert.equal(draftSessionReferenceSpans(unavailable)[0].label, 'Address unavailable · 其他会话')
})

test('known peer titles containing @ stay whole without absorbing preceding mentions', () => {
  const session = { hostId: HOST_B.hostId, id: 'zr~bbbbbbbb~peer', label: '排查 @alligator', sameWorkspace: false }
  for (const address of [session.id, undefined]) {
    const peerMentions = draftPeerMentions([session], HOST_A.hostId, () => address)
    const clipboardText = formatSessionTarget(session.label, address)
    const text = `@ordinary ${clipboardText}`
    assert.deepEqual(draftSessionReferenceSpans(text, { peerMentions }), [{
      offset: text.indexOf(clipboardText), length: clipboardText.length, clipboardText,
      label: address ? session.label : `Address unavailable · ${session.label}`,
    }])
  }
})

test('a pasted delivery suffix cannot turn an existing file chip into an overlapping session', () => {
  const file = draftFileReference(0, 'notes.md', '@notes.md', 'file')
  const text = `${file.clipboardText} [DSH session target: zr~bbbbbbbb~peer]`
  const storage = memoryStorage()
  createDraftStore(storage).write('aaaaaaaa', 'ws', text, [file])
  const restored = createDraftStore(storage).readRecord('aaaaaaaa', 'ws')
  assert.deepEqual(restored.fileReferences, [file])
  assert.deepEqual(draftSessionReferenceSpans(restored.text, { files: restored.fileReferences }), [])
})

test('malformed addresses and unescaped target labels stay editable as plain text', () => {
  const target = '[DSH session target: zr~bbbbbbbb~session]'
  for (const text of [
    '@ordinary', `@ ${target}`, `@first\nsecond ${target}`, `@a\u202eb ${target}`, `@[x] ${target}`,
    '@x [DSH session target: zr~invalid~session]', '@x [DSH session target: zr~bbbbbbbb~../path]',
    '@x [DSH session target: zr~bbbbbbbb~nested~id]', '@x [DSH session target: zr~bbbbbbbb~session',
  ]) assert.deepEqual(draftSessionReferenceSpans(text), [], text)
})

test('message cards resolve only known routes for a recorded peer identity', () => {
  const localFingerprint = '00000001' + '1'.repeat(56)
  const peerFingerprint = 'cccccccc' + '2'.repeat(56)
  const legacy = { hostId: 'dddddddd', peerNodeId: 'cccccccc', peerFingerprint }
  const hosts = [{ hostId: LOCAL_HOST, peerNodeId: '00000001', peerFingerprint: localFingerprint }, legacy,
    { hostId: 'eeeeeeee' }]
  assert.equal(peerSessionOpenAddress(hosts, '00000001', 'local-session', localFingerprint), 'local-session')
  assert.equal(peerSessionOpenAddress(hosts, 'cccccccc', 'remote-session', peerFingerprint), 'zr~dddddddd~remote-session')
  assert.equal(peerSessionOpenAddress(hosts, 'cccccccc', 'remote-session', 'cccccccc' + '3'.repeat(56)), undefined)
  assert.equal(peerSessionOpenAddress(hosts, 'eeeeeeee', 'remote-session'), undefined)
  assert.equal(peerSessionOpenAddress(hosts, 'cccccccc', '..'), undefined)
  assert.equal(peerSessionOpenAddress([...hosts, { ...legacy, hostId: 'ffffffff' }], 'cccccccc', 'remote-session'), undefined)
  assert.equal(peerSessionOpenAddress([...hosts, { ...legacy, hostId: 'cccccccc' }], 'cccccccc', 'remote-session'), 'zr~cccccccc~remote-session')
})

test('remote draft Session candidates merge Hosts without conflating identical native IDs', () => {
  const hostA = HOST_A.hostId
  const hostB = HOST_B.hostId
  const remoteA = `zr~${hostA}~same-session`
  const remoteB = `zr~${hostB}~same-session`
  const other = `zr~${hostA}~other`
  const removed = `zr~${hostA}~removed`
  const archived = `zr~${hostA}~archived`
  const child = `zr~${hostA}~child`
  const blank = `zr~${hostA}~blank`
  const local = 'same-session'
  const workspaces = [
    { workspaceId: 'same-workspace', sessionIds: [local] },
    { workspaceId: `zr~${hostB}~same-workspace`, sessionIds: [remoteB] },
    { workspaceId: `zr~${hostA}~#7~same-workspace`, sessionIds: [remoteA, remoteB, local, removed, archived, child, blank] },
    { workspaceId: `zr~${hostA}~other-workspace`, sessionIds: [other] },
  ]
  const ids = [local, remoteA, remoteB, other, archived, child, blank]
  const byId = Object.fromEntries([...ids, removed].map((id, updatedAt) => [id, { id, updatedAt }]))
  byId[child].origin = 'subagent'
  byId[blank].blank = true
  const candidates = (hostId, workspaceId) => draftCompletionSessions({ hostId, workspaceId }, workspaces, { ids, byId }, [archived])
  assert.deepEqual(candidates(hostA, 'same-workspace').map(row => [row.id, row.sameWorkspace]), [
    [remoteA, true], [other, false], [remoteB, false], [local, false],
  ])
  assert.deepEqual(candidates(hostB, 'same-workspace').map(row => row.id), [remoteB, other, remoteA, local])
  assert.deepEqual(candidates(hostA, undefined).map(row => row.id), [other, remoteA, remoteB, local])
  assert.deepEqual(candidates(hostB, 'other-workspace').map(row => row.id), [remoteB, other, remoteA, local])
  byId[remoteA].displayTitle = 'Deploy result'
  byId[other].displayTitle = 'Design notes'
  const text = 'See @DEPLOY'
  const token = detectDraftCompletion(text, text.length)
  assert.equal(token.trigger, '@')
  const roster = candidates(hostA, undefined)
  assert.equal(matchDraftCompletionSessions(roster, '').length, 4)
  const matches = matchDraftCompletionSessions(roster, token.query)
  assert.deepEqual(matches.map(row => row.id), [remoteA])
  const mention = formatDraftSessionMention(matches[0])
  assert.equal(replaceDraftCompletion(text, token, mention, true).text,
    `See @[Deploy result](dsh-session:${Buffer.from(JSON.stringify(remoteA)).toString('base64url')}) `)
})

test('selecting a same-title Session in another workspace preserves its exact reference and the draft Host', () => {
  const target = { hostId: HOST_A.hostId, workspaceId: 'app' }
  const current = 'zr~aaaaaaaa~current'
  const other = 'zr~aaaaaaaa~other'
  const peer = 'zr~bbbbbbbb~other'
  const title = '项目配置'
  const ids = [peer, other, current]
  const byId = Object.fromEntries(ids.map((id, index) => [id, {
    id, displayTitle: title, cwd: id === current ? '/work/app' : '/work/tools', updatedAt: 30 - index,
  }]))
  const sessions = draftCompletionSessions(target, [
    { workspaceId: 'zr~aaaaaaaa~#7~app', sessionIds: [current] },
    { workspaceId: 'zr~aaaaaaaa~tools', path: '/work', sessionIds: [other] },
    { workspaceId: 'zr~bbbbbbbb~tools', sessionIds: [peer] },
  ], { ids, byId }, [])
  const text = 'See @配置'
  const token = detectDraftCompletion(text, text.length)
  const options = { hostId: target.hostId, localHost: 'Local', formatAge: () => '1 min',
    directory: ready({ ...HOST_A, supportsDraftSessionReferences: true }, HOST_B) }
  const { rows } = draftSessionMenu(sessions, token.query, options)
  assert.deepEqual(rows.map(row => [row.id, row.kind, row.description]), [
    [`session:${current}`, 'session', '1 min'],
    [`session:${other}`, 'session', '/work/tools · 1 min'],
    [`session:${peer}`, 'session-target', 'Host B · /work/tools · 1 min'],
  ])
  assert.equal(rows[2].sessionId, peer)
  assert.equal(replaceDraftCompletion(text, token, rows[1].mention, true).text,
    `See @[${title}](dsh-session:${Buffer.from(JSON.stringify(other)).toString('base64url')}) `)
  assert.deepEqual(draftSessionMenu(sessions, 'tools', options).rows, rows.slice(1))
  for (const host of [HOST_A, { ...HOST_A, status: 'offline', supportsDraftSessionReferences: true }]) {
    assert.deepEqual(draftSessionMenu(sessions, token.query, { ...options, directory: ready(host, HOST_B) }).rows, [rows[2]])
  }
})

test('missing Session directories use the owning workspace path only on the draft Host', () => {
  const id = 'zr~aaaaaaaa~other'
  const peer = 'zr~bbbbbbbb~other'
  const target = { hostId: HOST_A.hostId, workspaceId: 'app' }
  const sessions = draftCompletionSessions(target, [
    { workspaceId: 'zr~aaaaaaaa~#9~tools', path: '/work/tools', sessionIds: [id, peer] },
    { workspaceId: 'zr~bbbbbbbb~tools', path: '/other', sessionIds: [id] },
  ], { ids: [id, peer], byId: { [id]: { id, updatedAt: 1 }, [peer]: { id: peer, updatedAt: 2 } } }, [])
  const { rows } = draftSessionMenu(sessions, '', { hostId: target.hostId, localHost: 'Local', formatAge: () => undefined,
    directory: ready({ ...HOST_A, supportsDraftSessionReferences: true }, HOST_B) })
  assert.deepEqual(rows.map(row => row.description), ['/work/tools', 'Host B'])
})

test('draft Session menu applies the 50-row limit after Host eligibility, search and workspace ranking', () => {
  const target = { hostId: LOCAL_HOST, workspaceId: 'selected' }
  const peerIds = Array.from({ length: 55 }, (_, index) => `zr~aaaaaaaa~${index}`)
  const ids = [...peerIds, 'zr~bbbbbbbb~revoked', 'zr~cccccccc~absent', 'newer', 'older', 'current']
  const byId = Object.fromEntries(ids.map((id, index) => [id, { id, updatedAt: index, title: 'Common' }]))
  byId.older.updatedAt = -1
  byId.current.updatedAt = -2
  byId[peerIds[0]].title = 'Common unique'
  const sessions = draftCompletionSessions(target, [{ workspaceId: 'selected', sessionIds: ['current'] }], { ids, byId }, [])
  const options = { hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined,
    directory: ready(HOST_A, { ...HOST_B, status: 'unpaired' }) }
  const { rows } = draftSessionMenu(sessions, 'Common', options)
  assert.equal(rows.length, 50)
  assert.deepEqual(rows.map(row => row.id), ['current', 'newer', 'older', ...peerIds.slice(-47).reverse()].map(id => `session:${id}`))
  assert.deepEqual(draftSessionMenu(sessions, 'unique', options).rows.map(row => row.sessionId), [peerIds[0]])
})

test('draft Session title search delegates pinyin scoring to the injected policy and preserves candidate eligibility', () => {
  const target = { hostId: LOCAL_HOST, workspaceId: 'w' }
  const ids = ['edit', 'green', 'split', 'slash', '项目', 'untitled', '配置']
  const byId = {
    edit: { id: 'edit', title: 'DSH 修改协调者', displayTitle: 'DSH 修改协调者', updatedAt: 7 },
    green: { id: 'green', title: '绿色旅行', displayTitle: '绿色旅行', updatedAt: 6 },
    split: { id: 'split', title: '中𠀀国 方案/发', displayTitle: '中𠀀国 方案/发', updatedAt: 5 },
    slash: { id: 'slash', title: '中/国', displayTitle: '中/国', updatedAt: 4 },
    项目: { id: '项目', title: 'plain', displayTitle: 'plain', cwd: '/work/项目', updatedAt: 3 },
    untitled: { id: 'untitled', displayTitle: '项目', cwd: '/work/项目', updatedAt: 2 },
    配置: { id: '配置', updatedAt: 1 },
  }
  const sessions = draftCompletionSessions(target, [{ workspaceId: 'w', sessionIds: ids }], { ids, byId }, [])
  assert.equal(sessions.find(row => row.id === 'edit').titled, true)
  assert.equal(sessions.find(row => row.id === 'untitled').titled, false)
  assert.equal(sessions.find(row => row.id === 'untitled').label, '项目')
  const { resolvePolicy, requests, scored } = draftTitlePolicyResolver({
    xietiao: { 'DSH 修改协调者': 470 },
    XieTiao: { 'DSH 修改协调者': 470 },
    xt: { 'DSH 修改协调者': 200 },
    lvse: { '绿色旅行': 470 },
    LVSE: { '绿色旅行': 470 },
    fangan: { '中𠀀国 方案/发': 440 },
    zhong: { '中𠀀国 方案/发': 440, '中/国': 440 },
  })
  const options = { hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined, directory: { phase: 'pending' }, resolvePolicy }
  const menu = query => draftSessionMenu(sessions, query, options).rows.map(row => row.id)
  assert.deepEqual(menu('xietiao'), ['session:edit'])
  assert.deepEqual(menu('XieTiao'), ['session:edit'])
  assert.deepEqual(menu('xt'), ['session:edit'])
  assert.deepEqual(menu('lvse'), ['session:green'])
  assert.deepEqual(menu('LVSE'), ['session:green'])
  assert.deepEqual(menu('fangan'), ['session:split'])
  assert.deepEqual(menu('zhong'), ['session:split', 'session:slash'])
  assert.deepEqual(menu('xiangmu'), [])
  assert.deepEqual(menu('peizhi'), [])
  assert.deepEqual(menu('plain'), ['session:项目'])
  assert.deepEqual(menu('项目'), ['session:项目', 'session:untitled'])
  assert.deepEqual(menu('配置'), ['session:配置'])
  assert.deepEqual(menu(''), ids.map(id => `session:${id}`))
  for (const query of ['x', 'X', 'x1', 'xi-', 'xie tiao', 'xie调', ' xi']) assert.deepEqual(menu(query), [], query)
  assert.equal(scored.includes('项目'), false)
  assert.equal(requests.some(request => request.query === 'XieTiao'), true)
  assert.ok(requests.every(request => request.kind === 'draft-title'))
})

test('draft Session title policy keeps workspace and Host priority, then score tiers and time order', () => {
  const target = { hostId: HOST_A.hostId, workspaceId: 'app' }
  const hostA = `zr~${HOST_A.hostId}~`
  const peer = `zr~${HOST_B.hostId}~peer-literal`
  const ids = ['w-literal', 'w-pnew', 'w-pold', 'w-contains', 'w-initials', 'h-literal'].map(id => `${hostA}${id}`).concat(peer)
  const byId = {
    [`${hostA}w-literal`]: { id: `${hostA}w-literal`, title: 'ge note', displayTitle: 'ge note', updatedAt: 10 },
    [`${hostA}w-pnew`]: { id: `${hostA}w-pnew`, title: '歌谣', displayTitle: '歌谣', updatedAt: 20 },
    [`${hostA}w-pold`]: { id: `${hostA}w-pold`, title: '歌谱', displayTitle: '歌谱', updatedAt: 5 },
    [`${hostA}w-contains`]: { id: `${hostA}w-contains`, title: '大哥', displayTitle: '大哥', updatedAt: 30 },
    [`${hostA}w-initials`]: { id: `${hostA}w-initials`, title: '高饿', displayTitle: '高饿', updatedAt: 40 },
    [`${hostA}h-literal`]: { id: `${hostA}h-literal`, title: 'ge other', displayTitle: 'ge other', updatedAt: 1 },
    [peer]: { id: peer, title: 'ge peer', displayTitle: 'ge peer', updatedAt: 100 },
  }
  const sessions = draftCompletionSessions(target, [
    { workspaceId: 'zr~aaaaaaaa~#7~app', sessionIds: ['w-literal', 'w-pnew', 'w-pold', 'w-contains', 'w-initials'].map(id => `${hostA}${id}`) },
    { workspaceId: 'zr~aaaaaaaa~tools', path: '/work/tools', sessionIds: [`${hostA}h-literal`] },
    { workspaceId: `zr~${HOST_B.hostId}~tools`, path: '/other', sessionIds: [peer] },
  ], { ids, byId }, [])
  const { resolvePolicy, requests } = draftTitlePolicyResolver({
    GE: { 歌谣: 470, 歌谱: 470, 大哥: 440, 高饿: 200 },
  })
  const options = {
    hostId: HOST_A.hostId, localHost: 'Local', formatAge: () => undefined,
    directory: ready({ ...HOST_A, supportsDraftSessionReferences: true }, HOST_B), resolvePolicy,
  }
  assert.deepEqual(draftSessionMenu(sessions, 'GE', options).rows.map(row => row.id), [
    `session:${hostA}w-literal`, `session:${hostA}w-pnew`, `session:${hostA}w-pold`,
    `session:${hostA}w-contains`, `session:${hostA}w-initials`, `session:${hostA}h-literal`, `session:${peer}`,
  ])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].kind, 'draft-title')
  assert.equal(requests[0].query, 'GE')
})

test('draft Session title policy applies the 50-row limit after matching and ranking', () => {
  const target = { hostId: LOCAL_HOST, workspaceId: 'selected' }
  const contains = Array.from({ length: 50 }, (_, index) => `c-${index}`)
  const ids = [...contains, 'literal', 'prefix']
  const byId = {
    literal: { id: 'literal', title: 'xietiao note', displayTitle: 'xietiao note', updatedAt: 0 },
    prefix: { id: 'prefix', title: '协调者', displayTitle: '协调者', updatedAt: 1 },
    ...Object.fromEntries(contains.map((id, index) => [id, { id, title: '修改协调者', displayTitle: '修改协调者', updatedAt: 100 - index }])),
  }
  const sessions = draftCompletionSessions(target, [{ workspaceId: 'selected', sessionIds: ids }], { ids, byId }, [])
  const { resolvePolicy, requests } = draftTitlePolicyResolver({
    xietiao: { 协调者: 470, 修改协调者: 440 },
  })
  const options = { hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined, directory: ready(), resolvePolicy }
  const rows = draftSessionMenu(sessions, 'xietiao', options).rows
  assert.equal(rows.length, 50)
  assert.deepEqual(rows.map(row => row.id), ['literal', 'prefix', ...contains.slice(0, 48)].map(id => `session:${id}`))
  assert.equal(requests.length, 1)
})

test('draft Session policy receives one stable empty owner across queries so readings can be reused', () => {
  const sessions = [{ id: 'edit', hostId: LOCAL_HOST, label: 'DSH 修改协调者', sameWorkspace: false, updatedAt: 1, titled: true }]
  const { resolvePolicy, requests, scored } = draftTitlePolicyResolver({ xietiao: { 'DSH 修改协调者': 470 } })
  const options = { hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined, directory: { phase: 'pending' }, resolvePolicy }
  assert.deepEqual(draftSessionMenu(sessions, 'xietiao', options).rows.map(row => row.id), ['session:edit'])
  assert.deepEqual(draftSessionMenu(sessions, 'xt', options).rows.map(row => row.id), [])
  assert.equal(requests.length, 2)
  assert.equal(typeof requests[0].owner, 'object')
  assert.notEqual(requests[0].owner, null)
  assert.deepEqual(Object.keys(requests[0].owner), [])
  assert.equal(requests[0].owner, requests[1].owner)
  assert.equal(requests[0].query, 'xietiao')
  assert.equal(requests[1].query, 'xt')
  assert.deepEqual(scored, ['DSH 修改协调者', 'DSH 修改协调者'])
})

test('client bundle runs draft title search with the injected policy and no pinyin-pro module', (t) => {
  t.after(() => { delete globalThis.pinyinPro })
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dependencies?.['pinyin-pro'], undefined)
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.equal(bundle.match(/__modules\["core\/pinyin-pro\.js"\] = function/g), null)
  assert.equal(bundle.match(/require\("pinyin-pro"\)/g), null)
  const entry = '__modules["client/index.js"](__localRequire, module, module.exports);'
  const patched = bundle.replace(entry,
    'return { completion: __localRequire("./client/new-conversation/completion.js"), sessions: __localRequire("./client/new-conversation/completion-sessions.js") };')
  let mods
  new Function('window', patched)({
    __ModuleLoader__: { load(reg) { mods = reg.factory(id => { throw new Error(`unexpected external: ${id}`) }) } },
  })
  const rows = [{ id: 's1', hostId: LOCAL_HOST, label: 'DSH 修改协调者', sameWorkspace: false, updatedAt: 1, titled: true }]
  const requests = []
  const resolvePolicy = request => {
    requests.push(request)
    if (request.kind !== 'draft-title') return undefined
    return { score: label => label === 'DSH 修改协调者' ? 470 : undefined }
  }
  assert.deepEqual(mods.completion.matchDraftCompletionSessions(rows, 'xietiao', undefined, resolvePolicy).map(row => row.id), ['s1'])
  assert.equal(requests.length, 1)
  assert.deepEqual(mods.completion.matchDraftCompletionSessions(rows, 'xietiao', undefined, () => undefined), [])
  const menuRequests = []
  const menuPolicy = request => {
    menuRequests.push(request)
    if (request.kind !== 'draft-title') return undefined
    return { score: label => label === 'DSH 修改协调者' ? 470 : undefined }
  }
  assert.deepEqual(mods.sessions.draftSessionMenu(rows, 'xietiao', {
    hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined, directory: { phase: 'pending' }, resolvePolicy: menuPolicy,
  }).rows.map(row => row.id), ['session:s1'])
  assert.equal(menuRequests.length, 1)
  assert.equal(globalThis.pinyinPro, undefined)
})

test('remote Session references require a paired online Host that advertises draft support', () => {
  const capable = { ...HOST_A, supportsDraftSessionReferences: true }
  assert.equal(draftSessionReferenceAvailability(ready(), LOCAL_HOST), 'available')
  assert.equal(draftSessionReferenceAvailability(ready(capable), HOST_A.hostId), 'available')
  assert.equal(draftSessionReferenceAvailability(ready({ ...capable, status: 'offline' }), HOST_A.hostId), 'offline')
  assert.equal(draftSessionReferenceAvailability(ready({ ...capable, status: 'unpaired' }), HOST_A.hostId), 'offline')
  assert.equal(draftSessionReferenceAvailability(ready(HOST_A), HOST_A.hostId), 'unsupported')
  assert.equal(draftSessionReferenceAvailability(ready(HOST_B), HOST_B.hostId), 'unsupported')
  assert.equal(draftSessionReferenceAvailability({ phase: 'pending' }, HOST_A.hostId), 'offline')
})

test('only bare session commands are refused by fresh draft submission', () => {
  for (const command of ['compact', 'export', 'rewind', 'undo', '压缩', '导出']) {
    assert.equal(bareSessionOnlyCommand(`  /${command} arguments`), undefined)
    assert.equal(bareSessionOnlyCommand(`/${command}`), command)
    assert.equal(bareSessionOnlyCommand(`explain /${command}`), undefined)
    assert.equal(bareSessionOnlyCommand(`/${command}-custom`), undefined)
  }
  assert.equal(bareSessionOnlyCommand('/model'), undefined)
  assert.equal(bareSessionOnlyCommand('@export'), undefined)
})

// ---------------------------------------------------------------- target keys

test('draftKey: JSON tuple, distinct for Host-only vs Workspace, no separator collisions', () => {
  assert.equal(draftKey('local', undefined), '["host","local"]')
  assert.equal(draftKey('aaaaaaaa', 'w1'), '["host","aaaaaaaa","workspace","w1"]')
  // A Host id containing the separator-ish text cannot collide with another pair.
  assert.notEqual(draftKey('a", "workspace", "b', undefined), draftKey('a', 'b'))
  assert.notEqual(draftKey('aaaaaaaa', undefined), draftKey('aaaaaaaa', ''))
})

test('hostSelectable: local always; paired and offline yes; unpaired, absent, and non-ready rosters no', () => {
  const snapshot = ready(HOST_A, HOST_B, HOST_X)
  assert.equal(hostSelectable(snapshot, LOCAL_HOST), true)
  assert.equal(hostSelectable(snapshot, HOST_A.hostId), true)
  assert.equal(hostSelectable(snapshot, HOST_B.hostId), true)
  assert.equal(hostSelectable(snapshot, HOST_X.hostId), false)
  assert.equal(hostSelectable(snapshot, 'zzzzzzzz'), false)
  assert.equal(hostSelectable({ phase: 'pending' }, HOST_A.hostId), false)
  assert.equal(hostSelectable({ phase: 'error', message: 'x' }, HOST_A.hostId), false)
  assert.equal(hostSelectable(HOSTS_LOCAL_ONLY, LOCAL_HOST), true)
  assert.equal(hostSelectable(HOSTS_LOCAL_ONLY, HOST_A.hostId), false)
})

// --------------------------------------------------------- preselection logic

test('first use with no stored preference selects local, resolving then ready', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  assert.equal(target.state.getSnapshot().phase, 'resolving')
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST)
  pref.pendingReads[0].resolve('local')
  await settled()
  assert.equal(target.state.getSnapshot().phase, 'ready')
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST)
  assert.equal(target.state.getSnapshot().defaultHostReason, undefined)
})

test('stored preference names a paired Host once the roster confirms it', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  assert.equal(target.state.getSnapshot().defaultHostReason, undefined)
})

test('roster still pending keeps the preference decision open; a late confirming roster selects the stored Host', async () => {
  const pref = preference()
  const directory = roster()
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  // Phase is ready (the preference was read) but no Host is confirmed yet: local stays.
  assert.equal(target.state.getSnapshot().phase, 'ready')
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST)
  assert.equal(target.state.getSnapshot().defaultHostReason, undefined)
  const before = target.state.getSnapshot().generation
  directory.set(ready(HOST_A))
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  assert.equal(target.state.getSnapshot().generation, before + 1)
})

test('stored Host unpaired: preselect local with reason, and do not call it a roster failure', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_X))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_X.hostId)
  await settled()
  const state = target.state.getSnapshot()
  assert.equal(state.hostId, LOCAL_HOST)
  assert.equal(state.defaultHostReason, 'unpaired')
})

test('stored Host absent from a ready roster reads as unpaired', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_X.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().defaultHostReason, 'unpaired')
})

test('roster in error with a non-local stored Host: local with directoryError, never a false unpaired', async () => {
  const pref = preference()
  const directory = roster({ phase: 'error', message: 'unreachable' })
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  const state = target.state.getSnapshot()
  assert.equal(state.hostId, LOCAL_HOST)
  assert.equal(state.defaultHostReason, 'directoryError')
})

test('preference read fails: local preselected, phase ready, store untouched, no reason claimed', async () => {
  const warnings = []
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference, (...args) => warnings.push(args))
  pref.pendingReads[0].reject(new Error('500'))
  await settled()
  const state = target.state.getSnapshot()
  assert.equal(state.phase, 'ready')
  assert.equal(state.hostId, LOCAL_HOST)
  assert.equal(state.defaultHostReason, undefined)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][0], 'last Host preference read failed:')
})

// --------------------------------------------------------------- user choices

test('selectHost moves to a selectable Host, drops the Workspace, bumps both generations', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(roster(ready(HOST_A, HOST_B)))
  pref.pendingReads[0].resolve('local')
  await settled()
  target.selectWorkspace('w-local')
  const before = target.state.getSnapshot()
  target.selectHost(HOST_B.hostId)
  const after = target.state.getSnapshot()
  assert.equal(after.hostId, HOST_B.hostId)
  assert.equal(after.workspaceId, undefined)
  assert.equal(after.generation, before.generation + 1)
  assert.equal(after.catalogGeneration, before.catalogGeneration + 1)
})

test('selectHost refuses an unpaired, an unknown, and a not-yet-listed Host without moving the target', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A, HOST_X))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve('local')
  await settled()
  const before = target.state.getSnapshot()
  target.selectHost(HOST_X.hostId)
  target.selectHost('zzzzzzzz')
  directory.set({ phase: 'pending' })
  target.selectHost(HOST_A.hostId)
  assert.equal(target.state.getSnapshot(), before)
})

test('an offline Host stays selectable so the user can retry it', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(roster(ready(HOST_B)))
  pref.pendingReads[0].resolve('local')
  await settled()
  target.selectHost(HOST_B.hostId)
  assert.equal(target.state.getSnapshot().hostId, HOST_B.hostId)
})

test('selectWorkspace keeps the Host and bumps only the target generation', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(roster(ready(HOST_A)))
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  const before = target.state.getSnapshot()
  target.selectWorkspace('w-remote')
  const after = target.state.getSnapshot()
  assert.equal(after.hostId, HOST_A.hostId)
  assert.equal(after.workspaceId, 'w-remote')
  assert.equal(after.generation, before.generation + 1)
  assert.equal(after.catalogGeneration, before.catalogGeneration)
})

test('re-selecting the current target is a no-op: same snapshot reference', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(roster(ready(HOST_A)))
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  const before = target.state.getSnapshot()
  target.selectHost(HOST_A.hostId)
  target.selectWorkspace(undefined)
  assert.equal(target.state.getSnapshot(), before)
})

test('a user-selected Host is not overridden by the stored preference, even after the roster changes', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A, HOST_B))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  target.selectHost(HOST_B.hostId)
  assert.equal(target.state.getSnapshot().hostId, HOST_B.hostId)
  // A roster refresh that still confirms the stored Host must not pull the target back.
  directory.set(ready(HOST_A, HOST_B))
  assert.equal(target.state.getSnapshot().hostId, HOST_B.hostId)
})

test('the roster revoking the user-selected Host moves it to local with the unpaired reason', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A, HOST_B))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve('local')
  await settled()
  target.selectHost(HOST_B.hostId)
  target.selectWorkspace('w-b')
  directory.set(ready(HOST_A, { ...HOST_B, status: 'unpaired' }))
  const state = target.state.getSnapshot()
  assert.equal(state.hostId, LOCAL_HOST)
  assert.equal(state.workspaceId, undefined)
  assert.equal(state.defaultHostReason, 'unpaired')
})

test('the stored Host becoming unpaired after it was selected moves to local; re-pairing takes it back', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  directory.set(ready({ ...HOST_A, status: 'unpaired' }))
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST)
  assert.equal(target.state.getSnapshot().defaultHostReason, 'unpaired')
  directory.set(ready(HOST_A))
  const restored = target.state.getSnapshot()
  assert.equal(restored.hostId, HOST_A.hostId)
  assert.equal(restored.defaultHostReason, undefined)
})

test('a roster drop to error does not evict a selectable Host as if unpaired', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  directory.set({ phase: 'error', message: 'offline' })
  // Error names no decision: the selected Host stays, so an open draft is not relocated.
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  assert.equal(target.state.getSnapshot().defaultHostReason, undefined)
})

test('a roster drop to pending does not evict a selectable Host either', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  const before = target.state.getSnapshot()
  directory.set({ phase: 'pending' })
  assert.equal(target.state.getSnapshot(), before)
})

test('a local stand-in whose roster errors carries directoryError, and a recovering roster resolves the stored Host', async () => {
  const pref = preference()
  const directory = roster({ phase: 'error', message: 'down' })
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  let state = target.state.getSnapshot()
  assert.equal(state.hostId, LOCAL_HOST)
  assert.equal(state.defaultHostReason, 'directoryError')
  // Still error: no repeated publication.
  directory.set({ phase: 'error', message: 'still down' })
  assert.equal(target.state.getSnapshot(), state)
  directory.set(ready(HOST_A))
  state = target.state.getSnapshot()
  assert.equal(state.hostId, HOST_A.hostId)
  assert.equal(state.defaultHostReason, undefined)
})

test('a local stand-in withdraws its reason while the roster is pending, then re-applies the roster decision', async () => {
  const pref = preference()
  const directory = roster({ phase: 'error', message: 'down' })
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().defaultHostReason, 'directoryError')
  directory.set({ phase: 'pending' })
  assert.equal(target.state.getSnapshot().defaultHostReason, undefined)
  directory.set(ready(HOST_X))
  assert.equal(target.state.getSnapshot().defaultHostReason, 'unpaired')
  // The stored Host was ruled out for good; it does not come back while it stays unpaired.
  directory.set({ phase: 'pending' })
  assert.equal(target.state.getSnapshot().defaultHostReason, undefined)
})

test('after the roster revokes the selected Host, re-pairing it takes it back only if it is the stored Host', async () => {
  // User-selected (not the stored one): once revoked, a re-pair does not resurrect the user's choice.
  const prefUser = preference()
  const directoryUser = roster(ready(HOST_A, HOST_B))
  const userTarget = new DraftTarget(prefUser.hostPreference)
  userTarget.registerHostDirectory(directoryUser)
  prefUser.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  userTarget.selectHost(HOST_B.hostId)
  directoryUser.set(ready(HOST_A, { ...HOST_B, status: 'unpaired' }))
  assert.equal(userTarget.state.getSnapshot().hostId, LOCAL_HOST)
  directoryUser.set(ready(HOST_A, HOST_B))
  // The stored Host A is confirmed again, so the stand-in resolves to A — not back to the user's revoked B.
  assert.equal(userTarget.state.getSnapshot().hostId, HOST_A.hostId)
})

test('a stored local preference stays local regardless of the roster', async () => {
  const pref = preference()
  const directory = roster({ phase: 'error', message: 'down' })
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve(LOCAL_HOST)
  await settled()
  const before = target.state.getSnapshot()
  assert.equal(before.hostId, LOCAL_HOST)
  assert.equal(before.defaultHostReason, undefined)
  directory.set(ready(HOST_A))
  directory.set({ phase: 'error', message: 'down again' })
  assert.equal(target.state.getSnapshot(), before)
})

test('connectionReset bumps only catalogGeneration', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  pref.pendingReads[0].resolve('local')
  await settled()
  const before = target.state.getSnapshot()
  target.connectionReset()
  const after = target.state.getSnapshot()
  assert.equal(after.catalogGeneration, before.catalogGeneration + 1)
  assert.equal(after.generation, before.generation)
})

test('state keeps one reference between changes and notifies subscribers once per move', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(roster(ready(HOST_A)))
  pref.pendingReads[0].resolve('local')
  await settled()
  let notified = 0
  const unsubscribe = target.state.subscribe(() => { notified += 1 })
  const before = target.state.getSnapshot()
  target.selectHost(HOST_A.hostId)
  assert.equal(notified, 1)
  assert.notEqual(target.state.getSnapshot(), before)
  target.selectHost(HOST_A.hostId)
  assert.equal(notified, 1)
  unsubscribe()
  target.selectHost(LOCAL_HOST)
  assert.equal(notified, 1)
})

// ---------------------------------------------- resetToPreferredHost (generic New Conversation)

test('resetToPreferredHost re-reads the preference, so a Host remembered after a creation is picked up', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A, HOST_B))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve('local')
  await settled()
  target.selectHost(HOST_B.hostId)
  target.selectWorkspace('w-b')
  assert.equal(target.state.getSnapshot().hostId, HOST_B.hostId)
  // A Session was created on A meanwhile, so the remembered Host moved to A.
  target.resetToPreferredHost()
  const resolving = target.state.getSnapshot()
  assert.equal(resolving.phase, 'resolving')
  assert.equal(resolving.workspaceId, undefined)
  assert.equal(resolving.hostId, HOST_B.hostId, 'the Host is not guessed before the read answers')
  pref.pendingReads[1].resolve(HOST_A.hostId)
  await settled()
  const after = target.state.getSnapshot()
  assert.equal(after.phase, 'ready')
  assert.equal(after.hostId, HOST_A.hostId)
  assert.equal(after.workspaceId, undefined)
})

test('resetToPreferredHost drops a stale preference read: the latest reset wins', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A, HOST_B))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  // Two resets while the first read is still in flight.
  target.resetToPreferredHost()
  target.resetToPreferredHost()
  assert.equal(pref.pendingReads.length, 3)
  // The FIRST read answers last with B; it is stale and must publish nothing.
  pref.pendingReads[2].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  pref.pendingReads[1].resolve(HOST_B.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId, 'a superseded read must not move the target')
  pref.pendingReads[0].resolve('local')
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  assert.equal(target.state.getSnapshot().phase, 'ready')
})

test('resetToPreferredHost: a stale read that FAILS late does not demote a good resolution to local', async () => {
  // The case reconcile cannot repair: a failed read records "preference
  // unknown", which stops reconcile, so only the read token protects the
  // already-resolved Host. The stale read must still be UNSETTLED when the
  // newer one answers — a promise settles once, so an earlier-settled read
  // cannot fail afterwards.
  const warnings = []
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference, (...args) => warnings.push(args))
  target.registerHostDirectory(directory)
  // The constructor's read (0) stays in flight; a reset starts read 1.
  target.resetToPreferredHost()
  pref.pendingReads[1].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  assert.equal(target.state.getSnapshot().phase, 'ready')
  // Now the original read fails, late.
  pref.pendingReads[0].reject(new Error('late failure'))
  await settled()
  const state = target.state.getSnapshot()
  assert.equal(state.hostId, HOST_A.hostId, 'a superseded failure must not demote the resolved Host')
  assert.equal(state.phase, 'ready')
  assert.equal(warnings.length, 0, 'a superseded failure is not reported either')
})

test('resetToPreferredHost: a stale read that RESOLVES late does not overwrite a newer failure either', async () => {
  // The mirror case: the newer read fails (so `local` is the honest answer),
  // and an older read then resolves with a real Host. That Host is stale.
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  target.resetToPreferredHost()
  pref.pendingReads[1].reject(new Error('down'))
  await settled()
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST)
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST, 'a superseded success must not replace the newer failure')
})

test('resetToPreferredHost: a manual Workspace click during the read is not undone by the read', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A, HOST_B))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve('local')
  await settled()
  target.selectHost(HOST_A.hostId)
  target.resetToPreferredHost()
  // The user picks a Workspace on the still-shown Host before the read answers.
  target.selectWorkspace('w-a')
  assert.equal(target.state.getSnapshot().workspaceId, 'w-a')
  // The preference meanwhile says B. It must not relocate the target off the user's pick.
  pref.pendingReads[1].resolve(HOST_B.hostId)
  await settled()
  const state = target.state.getSnapshot()
  assert.equal(state.phase, 'ready', 'the read still ends the resolving phase')
  assert.equal(state.hostId, HOST_A.hostId)
  assert.equal(state.workspaceId, 'w-a')
})

test('resetToPreferredHost: a read that fails lands on local with the phase ready', async () => {
  const warnings = []
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference, (...args) => warnings.push(args))
  target.registerHostDirectory(roster(ready(HOST_A)))
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
  target.resetToPreferredHost()
  pref.pendingReads[1].reject(new Error('500'))
  await settled()
  const state = target.state.getSnapshot()
  assert.equal(state.phase, 'ready')
  assert.equal(state.hostId, LOCAL_HOST)
  assert.equal(warnings.length, 1)
})

test('resetToPreferredHost after a failed initial read re-reads and can recover the stored Host', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].reject(new Error('down'))
  await settled()
  assert.equal(target.state.getSnapshot().hostId, LOCAL_HOST)
  target.resetToPreferredHost()
  pref.pendingReads[1].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().hostId, HOST_A.hostId)
})

test('resetToPreferredHost is a no-op after disposal and starts no read', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  pref.pendingReads[0].resolve('local')
  await settled()
  const before = target.state.getSnapshot()
  target.dispose()
  const reads = pref.pendingReads.length
  target.resetToPreferredHost()
  assert.equal(pref.pendingReads.length, reads)
  assert.equal(target.state.getSnapshot(), before)
})

test('resetToPreferredHost keeps the target generation when no Workspace was selected, bumps it otherwise', async () => {
  const prefA = preference()
  const a = new DraftTarget(prefA.hostPreference)
  a.registerHostDirectory(roster(ready(HOST_A)))
  prefA.pendingReads[0].resolve('local')
  await settled()
  const genA = a.state.getSnapshot().generation
  a.resetToPreferredHost()
  assert.equal(a.state.getSnapshot().generation, genA, 'nothing moved, so the draft is not re-keyed')

  const prefB = preference()
  const b = new DraftTarget(prefB.hostPreference)
  b.registerHostDirectory(roster(ready(HOST_A)))
  prefB.pendingReads[0].resolve('local')
  await settled()
  b.selectWorkspace('w1')
  const genB = b.state.getSnapshot().generation
  b.resetToPreferredHost()
  assert.equal(b.state.getSnapshot().generation, genB + 1, 'the Workspace was dropped, a real move')
})

// ------------------------------------------------------------------ preference

test('confirmCreated writes the Host once the creation is confirmed', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  const done = target.confirmCreated(HOST_A.hostId)
  assert.deepEqual(pref.writes, [HOST_A.hostId])
  pref.pendingWrites[0].resolve()
  await done
})

test('a failed preference write is reported, stays pending, and the next confirmation retries it first', async () => {
  const warnings = []
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference, (...args) => warnings.push(args))
  const first = target.confirmCreated(HOST_A.hostId)
  pref.pendingWrites[0].reject(new Error('503'))
  await first
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][0], 'last Host preference write failed:')
  const second = target.confirmCreated(HOST_B.hostId)
  assert.deepEqual(pref.writes, [HOST_A.hostId, HOST_B.hostId])
  pref.pendingWrites[1].resolve()
  await second
})

test('dispose stops publication: later selections and roster changes move nothing', async () => {
  const pref = preference()
  const directory = roster(ready(HOST_A))
  const target = new DraftTarget(pref.hostPreference)
  target.registerHostDirectory(directory)
  pref.pendingReads[0].resolve('local')
  await settled()
  const before = target.state.getSnapshot()
  target.dispose()
  target.selectHost(HOST_A.hostId)
  directory.set(ready(HOST_X))
  assert.equal(target.state.getSnapshot(), before)
})

test('a preference read that settles after disposal publishes nothing', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  target.dispose()
  pref.pendingReads[0].resolve(HOST_A.hostId)
  await settled()
  assert.equal(target.state.getSnapshot().phase, 'resolving')
})

test('disposing the roster registration restores the local-only answer', async () => {
  const pref = preference()
  const target = new DraftTarget(pref.hostPreference)
  const dispose = target.registerHostDirectory(roster(ready(HOST_A)))
  assert.equal(target.directory().phase, 'ready')
  assert.deepEqual(target.directory().hosts, [HOST_A])
  dispose()
  assert.equal(target.directory(), HOSTS_LOCAL_ONLY)
})

// ----------------------------------------------------------------- draft store

test('draft store: write, read back, and an empty write removes the record', () => {
  const storage = memoryStorage()
  const drafts = createDraftStore(storage)
  assert.equal(drafts.read('aaaaaaaa', undefined), '')
  drafts.write('aaaaaaaa', undefined, 'hello')
  assert.equal(drafts.read('aaaaaaaa', undefined), 'hello')
  drafts.write('aaaaaaaa', undefined, '')
  assert.equal(drafts.read('aaaaaaaa', undefined), '')
  assert.equal(storage.map.size, 0)
})

test('draft store: Host-only and Workspace drafts are independent records per Host', () => {
  const drafts = createDraftStore(memoryStorage())
  drafts.write('aaaaaaaa', undefined, 'host A text')
  drafts.write('aaaaaaaa', 'w1', 'A/w1 text')
  drafts.write('bbbbbbbb', 'w1', 'B/w1 text')
  drafts.write(LOCAL_HOST, undefined, 'local text')
  assert.equal(drafts.read('aaaaaaaa', undefined), 'host A text')
  assert.equal(drafts.read('aaaaaaaa', 'w1'), 'A/w1 text')
  assert.equal(drafts.read('bbbbbbbb', 'w1'), 'B/w1 text')
  assert.equal(drafts.read(LOCAL_HOST, undefined), 'local text')
  assert.equal(drafts.read(LOCAL_HOST, 'w1'), '')
})

test('draft store: adoptHostDraft copies Host text into an EMPTY Workspace draft and keeps the Host record', () => {
  const drafts = createDraftStore(memoryStorage())
  drafts.write(HOST_A.hostId, undefined, 'typed before choosing')
  const adopted = drafts.adoptHostDraft(HOST_A.hostId, 'w1')
  assert.equal(adopted, 'typed before choosing')
  assert.equal(drafts.read(HOST_A.hostId, 'w1'), 'typed before choosing')
  assert.equal(drafts.read(HOST_A.hostId, undefined), 'typed before choosing')
})

test('draft store: an existing Workspace draft wins over the Host draft', () => {
  const drafts = createDraftStore(memoryStorage())
  drafts.write(HOST_A.hostId, undefined, 'host text')
  drafts.write(HOST_A.hostId, 'w1', 'existing workspace text')
  const adopted = drafts.adoptHostDraft(HOST_A.hostId, 'w1')
  assert.equal(adopted, 'existing workspace text')
  assert.equal(drafts.read(HOST_A.hostId, 'w1'), 'existing workspace text')
  assert.equal(drafts.read(HOST_A.hostId, undefined), 'host text')
})

test('draft store: no Host text leaves the Workspace draft untouched', () => {
  const drafts = createDraftStore(memoryStorage())
  assert.equal(drafts.adoptHostDraft(HOST_A.hostId, 'w1'), '')
  assert.equal(drafts.read(HOST_A.hostId, 'w1'), '')
})

test('draft store: clear drops exactly one record', () => {
  const drafts = createDraftStore(memoryStorage())
  drafts.write(HOST_A.hostId, undefined, 'host')
  drafts.write(HOST_A.hostId, 'w1', 'workspace')
  drafts.clear(HOST_A.hostId, undefined)
  assert.equal(drafts.read(HOST_A.hostId, undefined), '')
  assert.equal(drafts.read(HOST_A.hostId, 'w1'), 'workspace')
})

test('draft store: the earlier plain-string form and malformed values', () => {
  const storage = memoryStorage()
  const drafts = createDraftStore(storage)
  storage.map.set('dsh.zen.newConversation.' + draftKey('aaaaaaaa', undefined), JSON.stringify('legacy text'))
  storage.map.set('dsh.zen.newConversation.' + draftKey('aaaaaaaa', 'w1'), '{not json')
  storage.map.set('dsh.zen.newConversation.' + draftKey('aaaaaaaa', 'w2'), JSON.stringify({ text: 7 }))
  assert.equal(drafts.read('aaaaaaaa', undefined), 'legacy text')
  assert.equal(drafts.read('aaaaaaaa', 'w1'), '')
  assert.equal(drafts.read('aaaaaaaa', 'w2'), '')
})

// ------------------------------------------------------- registration (register.ts)

/** The minimal `document`/`ctx` the registration touches, recording every call in order. */
function registrationBench(overrides = {}) {
  const calls = []
  const styles = []
  const registrations = new Map()
  const injected = []
  globalThis.document = {
    createElement: () => ({ dataset: {}, set textContent(value) { this._text = value }, get textContent() { return this._text } }),
    head: { appendChild: (node) => { styles.push(node) } },
  }
  const ctx = {
    effect: (factory) => { const dispose = factory(); return dispose },
    layout: { selectPanel: (id) => { calls.push(['selectPanel', id]) } },
    slots: {
      register: (options, component) => {
        const key = `${options.name}:${options.key ?? options.id ?? ''}`
        registrations.set(key, { options, component })
        return () => {}
      },
      inject: (name, factory) => { injected.push([name, factory]); return () => {} },
    },
  }
  const panel = () => null
  const trigger = () => null
  const registration = {
    view: { getSnapshot: () => ({}), subscribe: () => () => {} },
    actions: {},
    enabled: { getSnapshot: () => true, subscribe: () => () => {} },
    label: { getSnapshot: () => 'New', subscribe: () => () => {} },
    ...overrides,
  }
  registerNewConversation(ctx, panel, trigger, registration)
  return { calls, styles, registrations, injected, registration }
}

test('registerNewConversation: registers the main panel, the sidebar hoc layer with its runtime id, and the stylesheet', () => {
  const b = registrationBench()
  assert.ok(b.registrations.has('main:zen-new-conversation'), 'main panel keyed by the panel id')
  const main = b.registrations.get('main:zen-new-conversation')
  assert.equal(main.options.key, 'zen-new-conversation')
  // The trigger is registered lazily, once the `sidebar.session.action` slot is declared.
  assert.equal(b.injected.length, 1)
  assert.equal(b.injected[0][0], 'sidebar.session.action')
  b.injected[0][1]()
  assert.ok(b.registrations.has('sidebar.session.action:zen-new-conversation'))
  const hoc = b.registrations.get('sidebar.session.action:zen-new-conversation')
  // DSH 0.2.2 addresses a hoc layer BY its id: it must reach the runtime.
  assert.equal(hoc.options.id, 'zen-new-conversation')
  assert.equal(hoc.options.name, 'sidebar.session.action')
  assert.equal(b.styles.length, 1, 'one stylesheet tag for the panel')
  delete globalThis.document
})

test('registerNewConversation: native navigation registers only the draft slots and shared opener', () => {
  const opened = []
  const open = () => true
  const active = { getSnapshot: () => true, subscribe: () => () => {} }
  const b = registrationBench({ native: {
    navigation: { registerNewSessionDraft(fn) { opened.push(fn); return () => {} } },
    active, open, target: () => null, composer: () => null,
  } })
  assert.deepEqual(opened, [open])
  assert.deepEqual(b.injected.map(([name]) => name), ['conversation.hero.draftTarget', 'conversation.hero.draftComposer'])
  for (const [, register] of b.injected) register()
  assert.equal(b.registrations.size, 2)
  assert.equal(b.registrations.get('conversation.hero.draftTarget:zen-new-conversation').options.inject().hooks.active, active)
  delete globalThis.document
})

test('registerNewConversation: the sidebar entry resets to the preferred Host BEFORE the panel is selected', () => {
  // Reset and navigation write the SAME log, so the asserted sequence pins
  // their relative order (two separate logs could not).
  const b = registrationBench({ onBeforeOpen: () => { b.calls.push(['reset']) } })
  b.injected[0][1]()
  b.registrations.get('sidebar.session.action:zen-new-conversation').options.inject().open()
  // The reset must have completed by the time the panel becomes visible, so
  // the user never sees the previously selected Host flash first.
  assert.deepEqual(b.calls, [['reset'], ['selectPanel', 'zen-new-conversation']])
  delete globalThis.document
})

test('registerNewConversation: without onBeforeOpen the entry only selects the panel', () => {
  const b = registrationBench()
  b.injected[0][1]()
  b.registrations.get('sidebar.session.action:zen-new-conversation').options.inject().open()
  assert.deepEqual(b.calls, [['selectPanel', 'zen-new-conversation']])
  delete globalThis.document
})

test('registerNewConversation: the trigger injects live sources in hooks and a stable open callback', () => {
  const b = registrationBench()
  b.injected[0][1]()
  const face = b.registrations.get('sidebar.session.action:zen-new-conversation').options.inject()
  // `hooks` is the reserved compartment the renderer turns into useEnabled / useLabel.
  assert.equal(face.hooks.enabled, b.registration.enabled)
  assert.equal(face.hooks.label, b.registration.label)
  assert.equal(typeof face.open, 'function')
  assert.equal(face.label, undefined, 'label must not also be a plain field')
  delete globalThis.document
})
