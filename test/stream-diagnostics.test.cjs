const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { StreamDiagnostics } = require('../lib/stream-diagnostics.js')
const { StreamAdmission } = require('../lib/stream-admission.js')
const { assembleDebugReport } = require('../lib/debug-report.js')

function dir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-stream-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function fixture() {
  const budget = new StreamAdmission('1234abcd', () => 1)
  budget.acquire('private-device', 'session/follow')
  return budget.acquire('private-device', 'session/followDraft').details
}

test('76 aggregate observations replay with identical reasons and critical guarantees', () => {
  // [history, draft, terminal, jobs, questions, [rejected jobs, history, draft, terminal]]
  const groups = [
    [19, 12, 2, 2, 1, [1, 0, 0, 0]], [20, 13, 2, 1, 0, [5, 0, 0, 0]],
    [21, 13, 1, 1, 0, [6, 8, 2, 2]], [20, 13, 1, 2, 0, [1, 0, 0, 1]],
    [19, 12, 2, 3, 0, [1, 0, 0, 0]], [22, 14, 0, 0, 0, [2, 0, 0, 0]],
    [23, 13, 0, 0, 0, [18, 24, 3, 2]],
  ]
  const diagnostics = new StreamDiagnostics()
  for (const [history, drafts, terminals, jobs, questions, attempts] of groups) {
    const budget = new StreamAdmission('abcd0000', () => 48, report => diagnostics.refuse('serving', report.endpoint, report))
    const keep = []
    for (const [endpoint, count] of Object.entries({ 'sessionStatus/follow': 1, 'workspace/follow': 1, '$zr/events': 1,
      'workspaceFiles/changes': 1, 'session/control': 1, 'session/follow': history, 'session/followDraft': drafts,
      'terminal/watch': terminals, 'job/list': jobs, 'userQuestions/attachWait': questions })) {
      for (let i = 0; i < count; i++) {
        const ticket = budget.acquire('device', endpoint)
        assert.ok(ticket.ok)
        if (endpoint === 'session/followDraft') keep.push(ticket)
      }
    }
    for (const [index, endpoint] of ['job/list', 'session/follow', 'session/followDraft', 'terminal/watch'].entries()) {
      for (let i = 0; i < attempts[index]; i++) {
        const { details } = budget.acquire('device', endpoint)
        assert.deepEqual([details.reason, details.activeStreams, details.reserved], ['reserved-capacity', 41, 7])
      }
    }
    assert.ok(budget.acquire('device', '$zr/events').ok)
    keep[0].release()
    assert.ok(budget.acquire('device', 'session/follow').ok)
  }
  assert.equal(diagnostics.snapshot().refusals.length, 76)
})

test('debug report distinguishes live and released streams without raw identities, even when full', () => {
  let now = 10
  const d = new StreamDiagnostics(undefined, () => now++)
  const ticket = d.start('reader', 'session/follow', 'deadbeef', 'private-id', 'private-window', 'mainView')
  const draft = d.start('reader', 'session/followDraft', 'deadbeef', 'private-id', 'private-other', 'private-source')
  ticket.frame()
  ticket.frame()
  const [a, b] = d.snapshot().active
  assert.equal(a.sessionKey, b.sessionKey)
  assert.notEqual(a.windowKey, b.windowKey)
  assert.equal(a.source, 'mainView')
  assert.deepEqual([a.started, a.firstFrame, a.lastFrame], [10, 12, 13])
  ticket.cancel()
  ticket.release()
  ticket.release()
  draft.release(true)
  const { streams } = assembleDebugReport({ streams: d.snapshot(), configSummary: {}, statusBody: {}, home: '/tmp', logs: [],
    meta: { generatedAt: 'now', pluginVersion: 'test', dshVersion: 'test', platform: 'test', role: 'peer' } })
  assert.equal(JSON.stringify(streams).includes('private-'), false)
  assert.deepEqual(streams.released.map(x => x.outcome), ['cancelled', 'error'])
  assert.equal(streams.released[0].released - streams.released[0].cancelled, 1)
  const all = Array.from({ length: 300 }, () => d.start('serving', 'private-endpoint'))
  assert.equal(d.snapshot().active.length, 256)
  assert.equal(d.snapshot().omitted, 44)
  for (const item of all) item.release()
  assert.equal(d.snapshot().active.length + d.snapshot().omitted, 0)
  assert.equal(d.snapshot().released.length, 96)
})

test('a renderer report may arrive before admission and is forgotten after removal or the reopen grace', () => {
  let now = 100
  const diagnostics = new StreamDiagnostics(undefined, () => now)
  const connectionId = '11111111-1111-4111-8111-111111111111'
  const id = 'zr~1234abcd~private-id'
  const row = { id, retainedBy: { sidechat: 2 }, connectedBy: { sidechat: 1 }, visible: true }
  const start = () => diagnostics.start('reader', 'session/follow', '1234abcd', 'private-id', connectionId, 'sidechat')
  diagnostics.retention({ connectionId, rows: [row] })
  now += 100
  const reader = start()
  assert.equal(diagnostics.snapshot().active[0].lastForegroundAt, 100)
  now += 60_000
  reader.cancel(); reader.release()
  const resumed = start()
  assert.deepEqual(diagnostics.snapshot().active[0].connectedBy, { sidechat: 1 })
  diagnostics.retention({ connectionId, rows: [{ id, removed: true }] })
  assert.deepEqual(diagnostics.snapshot().active[0].retainedBy, {})
  resumed.release()
  const dropped = start()
  assert.equal(diagnostics.snapshot().active[0].sampledAt, undefined)
  dropped.release()
  diagnostics.retention({ connectionId, rows: [row] })
  now += 31_000
  start()
  assert.equal(diagnostics.snapshot().active[0].sampledAt, undefined)
})

test('only bounded sanitized refusal summaries survive hot reload and expire', t => {
  const root = dir(t)
  let now = Date.now()
  const d = new StreamDiagnostics(root, () => now)
  const info = { ...fixture(), windowId: 'private-window', extra: 'private-note' }
  d.start('reader', 'session/follow', info.serverId, 'private-id', 'private-window', 'sidebarView')
  d.start('reader', 'session/follow', '00000000', 'other-host', 'private-window', 'mainView')
  for (let i = 0; i < 150; i++) d.refuse('reader', 'session/followDraft', info)
  d.dispose()
  const file = path.join(root, 'zen-stream-refusals.json')
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(text.includes('private-'), false)
  const rows = JSON.parse(text)
  assert.deepEqual(rows[0].readersBySource, { sidebarView: 1 })
  assert.equal(rows.length, 128)
  rows[0].details.secret = 'private-secret'
  rows[1].windowKey = 'private-window'
  rows[2].endpoint = 'private-url'
  rows[3].details.activeStreams = 129
  fs.writeFileSync(file, JSON.stringify(rows))
  const restored = new StreamDiagnostics(root, () => now)
  assert.equal(restored.snapshot().refusals.length, 127)
  assert.equal(JSON.stringify(restored.snapshot()).includes('private-'), false)
  now += 86400001
  assert.deepEqual(restored.snapshot().refusals, [])
  restored.flush()
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), [])
})

test('invalid or unavailable diagnostics storage leaves live diagnostics available', t => {
  const root = dir(t)
  const file = path.join(root, 'zen-stream-refusals.json')
  fs.writeFileSync(file, Buffer.alloc(300000))
  const oversized = new StreamDiagnostics(root)
  assert.equal(oversized.snapshot().persistence, 'failed')
  const missing = new StreamDiagnostics(path.join(root, 'missing'))
  missing.refuse('serving', 'job/list', fixture())
  missing.flush()
  assert.equal(missing.snapshot().persistence, 'failed')
  assert.equal(missing.snapshot().refusals.length, 1)
})
