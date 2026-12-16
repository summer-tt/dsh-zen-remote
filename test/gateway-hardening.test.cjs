/* dsh-zen-remote · CP4 gateway hardening
 *
 * Three walls, each pinned by its regression:
 *   1. DNS rebinding — isLocalDirect now also demands a loopback Host, so a
 *      rebound domain (evil.example → 127.0.0.1) is just an unpaired remote:
 *      no token-exchange 303, no cookie, no local surface. CP5: the port part
 *      of that Host must be digits, so loopback-named non-ports
 *      ('localhost:evil') fail closed too.
 *   2. Cross-site simple requests — a loopback socket with a loopback Host
 *      can still be a webpage's cross-site POST (no preflight for
 *      text/plain): the local-only endpoints refuse any request carrying an
 *      Origin header (403) and any non-JSON body (415).
 *   3. Revocation cuts HTTP long streams — device forwards register their
 *      client socket for the lifetime of the response, so a revoked device's
 *      NDJSON relay stream dies immediately (previously only WebSocket
 *      tunnels were torn down). CP5: that kill set is counted PER DEVICE — a
 *      pipelined socket serving A's finished response next to B's live stream
 *      leaves A's kill set at A's response end, so revoking A cannot murder
 *      the connection B is still streaming on.
 * Plus the orphan guard: a gateway whose parent died exits on its own
 * instead of squatting on the port forever.
 *
 * Every port is system-assigned (T31-fix, relay-e2e pattern) so parallel
 * test-run copies cannot collide, and every test carries a timeout: the old
 * fixed ports turned an EADDRINUSE from a parallel copy into a silently
 * hung suite (an unresolved listen promise), which is exactly what the
 * timeouts now bound to a visible failure.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { GATEWAY, REMOTE_HEADERS, gatewayEnv, startMockAuthTarget, startGateway, startGatewayAt, request, stopAll, pairDevice, pairDesktop } = require('./util.cjs')

// The current gateway/target pair; tests run sequentially in this file, so
// each test's boot overwrites them freely (module scope mirrors relay-e2e's
// mutable gwPort).
let PORT = 0
let TARGET_PORT = 0
let STREAM_TARGET_PORT = 0

// Poll until fn() returns a truthy value; assert-with-message on timeout so a
// stalled wait surfaces as a named failure, not a silent hang.
async function waitFor(fn, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.ok(fn(), message)
}

async function bootGateway(t, opts) {
  const target = await startMockAuthTarget(0)
  TARGET_PORT = target.server.address().port
  const env = opts && opts.tokenUrl ? { LAN_GATE_UPSTREAM_TOKEN_URL: 'http://127.0.0.1:' + TARGET_PORT + '/?token=SECRET' } : undefined
  const gw = startGateway(0, TARGET_PORT, env)
  t.after(() => stopAll(target.server, gw.child))
  try {
    PORT = await gw.ready
  } catch (e) {
    await stopAll(target.server, gw.child)
    throw e
  }
  return { target, gw, port: PORT, stop: () => stopAll(target.server, gw.child) }
}

test('rebind: a navigation with a rebound Host is an unpaired remote — no 303, no cookie', { timeout: 20000 }, async (t) => {
  const { stop } = await bootGateway(t, { tokenUrl: true })
  try {
    const r = await request(PORT, { path: '/', headers: { host: 'evil.example:' + PORT, accept: 'text/html' } })
    assert.notEqual(r.status, 303, 'the token exchange must not fire for a rebound Host')
    assert.strictEqual(r.headers['set-cookie'], undefined, 'no upstream cookie is handed to a rebound Host')
    assert.strictEqual(r.headers['location'], undefined, 'no redirect for a rebound Host')
    assert.strictEqual(r.status, 401, 'the request is treated as an unpaired remote')
    assert.ok(r.body.indexOf('Pairing') >= 0 || r.body.indexOf('配对') >= 0, 'the pairing page is what it gets')
  } finally { await stop() }
})

test('rebind: the local-only surface refuses a rebound Host — no pairing code, no status', { timeout: 20000 }, async (t) => {
  const { stop } = await bootGateway(t, { tokenUrl: true })
  try {
    const mint = await request(PORT, { method: 'POST', path: '/lan-gate/pair', headers: { host: 'evil.example:' + PORT }, body: { role: 'desktop-client' } })
    assert.strictEqual(mint.status, 403, 'pairing-code generation is local-only')
    assert.strictEqual(JSON.parse(mint.body).code, undefined, 'no pairing code leaks to a rebound Host')
    const status = await request(PORT, { path: '/lan-gate/status', headers: { host: 'evil.example:' + PORT } })
    assert.strictEqual(status.status, 403, 'the device list is local-only')
    const action = await request(PORT, { method: 'POST', path: '/lan-gate/action', headers: { host: 'evil.example:' + PORT }, body: { action: 'revoke-all' } })
    assert.strictEqual(action.status, 403, 'admin actions are local-only')
  } finally { await stop() }
})

test('rebind: a loopback-named Host with a non-numeric port is not a loopback authority', { timeout: 20000 }, async (t) => {
  const { stop } = await bootGateway(t)
  try {
    // CP5: the port used to be dropped unverified after the last-colon split,
    // so any authority embedding a loopback name ('localhost:evil',
    // 'localhost:<port>@evil') reached the local surface. Now the port part
    // must match ^\d*$ — digits, or no port at all.
    for (const host of ['localhost:evil', 'LOCALHOST:evil', 'localhost:1@evil', 'localhost:1@' + PORT, '[::1]:evil']) {
      const status = await request(PORT, { path: '/lan-gate/status', headers: { host } })
      assert.strictEqual(status.status, 403, 'Host ' + JSON.stringify(host) + ' must stay a stranger')
    }
    // The digit rule is shape-based, not range-based; an empty port is still
    // plain localhost. (Leading/trailing whitespace is refused in the
    // function itself but unreachable here: llhttp trims header values
    // before the handler ever sees them.)
    const emptyPort = await request(PORT, { path: '/lan-gate/status', headers: { host: 'localhost:' } })
    assert.strictEqual(emptyPort.status, 200, 'an empty port is still plain localhost')
    const anyDigits = await request(PORT, { path: '/lan-gate/status', headers: { host: 'localhost:123456' } })
    assert.strictEqual(anyDigits.status, 200, 'digits — any digits — are a port')
  } finally { await stop() }
})

test('csrf: local-only endpoints refuse any request carrying an Origin header (403)', { timeout: 20000 }, async (t) => {
  const { stop } = await bootGateway(t)
  try {
    // The classic cross-site shapes: a no-preflight POST from any webpage, and
    // a rebound-domain fetch (whose Origin is the attacker's origin).
    for (const origin of ['http://evil.example', 'http://127.0.0.1:' + PORT]) {
      const pair = await request(PORT, { method: 'POST', path: '/lan-gate/pair', headers: { origin }, body: { role: 'desktop-client' } })
      assert.strictEqual(pair.status, 403, 'pair with Origin ' + origin + ' is 403')
      const action = await request(PORT, { method: 'POST', path: '/lan-gate/action', headers: { origin }, body: { action: 'revoke-all' } })
      assert.strictEqual(action.status, 403, 'action with Origin ' + origin + ' is 403')
    }
    const status = await request(PORT, { path: '/lan-gate/status', headers: { origin: 'http://evil.example' } })
    assert.strictEqual(status.status, 403, 'status with Origin is 403 too — the plugin backend sends no Origin')
    const push = await request(PORT, { method: 'POST', path: '/pwa/push/send', headers: { origin: 'http://evil.example' }, body: { title: 'x' } })
    assert.strictEqual(push.status, 403, 'push/send with Origin is 403')
  } finally { await stop() }
})

test('csrf: a text/plain body on /lan-gate/action is 415 and revokes nothing', { timeout: 20000 }, async (t) => {
  const { stop } = await bootGateway(t)
  try {
    const { id } = await pairDevice(PORT, 'survivor')
    const csrf = await request(PORT, { method: 'POST', path: '/lan-gate/action', headers: { 'content-type': 'text/plain' }, body: '{"action":"revoke-all"}' })
    assert.strictEqual(csrf.status, 415, 'the simple-request body shape is refused')
    const status = await request(PORT, { path: '/lan-gate/status' })
    assert.ok(status.body.includes('"id":"' + id + '"'), 'the paired device survived the text/plain revoke-all')
    // A browser-form body shape is the same refusal.
    const form = await request(PORT, { method: 'POST', path: '/lan-gate/action', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=revoke-all' })
    assert.strictEqual(form.status, 415)
  } finally { await stop() }
})

test('csrf: the plugin backend’s exact call shape still passes (json body, no Origin, loopback Host)', { timeout: 20000 }, async (t) => {
  const { stop } = await bootGateway(t)
  try {
    // admin-routes callGateway sends Content-Type: application/json; charset=utf-8
    // and no Origin; dsh-push.mjs sends Content-Type: application/json. Both
    // Hosts are 127.0.0.1:<port>.
    const action = await request(PORT, { method: 'POST', path: '/lan-gate/action', headers: { 'content-type': 'application/json; charset=utf-8' }, body: { action: 'new-code', role: 'web' } })
    assert.strictEqual(action.status, 200)
    assert.strictEqual(JSON.parse(action.body).ok, true)
    const pair = await request(PORT, { method: 'POST', path: '/lan-gate/pair' })
    assert.strictEqual(pair.status, 200, 'a body-less POST (the push-test style) is untouched')
    assert.ok(JSON.parse(pair.body).code, 'the pairing code still mints for the real local user')
    const status = await request(PORT, { path: '/lan-gate/status' })
    assert.strictEqual(status.status, 200)
    // Other loopback Host spellings stay local: the settings page and the
    // pairing page both live behind them.
    const viaLocalhost = await request(PORT, { path: '/lan-gate/status', headers: { host: 'localhost:' + PORT } })
    assert.strictEqual(viaLocalhost.status, 200, 'Host localhost stays local')
    const via6 = await request(PORT, { path: '/lan-gate/status', headers: { host: '[::1]:' + PORT } })
    assert.strictEqual(via6.status, 200, 'Host [::1] stays local')
  } finally { await stop() }
})

// The probe-shaped upstream: /api/fast answers at once, anything else streams
// NDJSON forever at ~50 lines/s. Listens on 0 and reports the kernel's pick.
function startFastAndStreamTarget() {
  const up = http.createServer((req, res) => {
    if (String(req.url || '').indexOf('/api/fast') === 0) { res.end('ok'); return }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.flushHeaders()
    const t = setInterval(() => res.write('x\n'), 20)
    res.on('close', () => clearInterval(t))
  })
  return new Promise((resolve, reject) => {
    up.on('error', reject) // refuse, never hang
    up.listen(0, '127.0.0.1', () => resolve(up))
  })
}

test('revoke tears down an open device HTTP stream (forwards register their socket now)', { timeout: 20000 }, async (t) => {
  const up = await startFastAndStreamTarget()
  STREAM_TARGET_PORT = up.address().port
  const gw = startGateway(0, STREAM_TARGET_PORT, { LAN_GATE_RELAY_SECRET: 's' })
  t.after(() => stopAll(up, gw.child))
  PORT = await gw.ready
  try {
    const d = await pairDesktop(PORT)
    let lines = 0
    let closed = false
    const req = http.request({
      host: '127.0.0.1', port: PORT, method: 'POST', path: '/_dsh/zen-remote/relay/v1/stream',
      headers: { ...REMOTE_HEADERS, authorization: 'Bearer ' + d.token, 'content-type': 'application/json' },
    }, (res) => {
      res.on('data', (c) => { lines += String(c).split('\n').filter(Boolean).length })
      res.on('close', () => { closed = true })
    })
    req.end('{}')
    await waitFor(() => lines > 0, 3000, 'the stream is flowing before the revoke')

    const rv = await request(PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'revoke', id: d.id } })
    assert.strictEqual(rv.status, 200)
    await waitFor(() => closed === true, 3000, 'the stream socket was destroyed by the revoke')
    const atClose = lines
    await new Promise((r) => setTimeout(r, 80))
    assert.strictEqual(lines, atClose, 'no lines flow after the revoke (was: kept pushing forever)')
  } finally {
    await stopAll(up, gw.child)
  }
})

// overlap on it. The counting must be per (socket, device): when device A's
// response ends, the socket leaves A's kill set even though device B's stream
// is still riding it — otherwise a later revoke of A murders the connection
// that is serving B, and the socket stays pinned by A forever. Deleting the
// counting logic keeps every earlier test green; these two do not.

// One raw client socket plus the two request strings for devices A (short
// response) and B (endless stream). Tracks everything the socket receives so
// the tests can watch it live on / die after a revoke.
async function openTwoDeviceSocket(port, cookieA, cookieB) {
  const fwd = 'Host: 127.0.0.1\r\nX-Forwarded-For: 203.0.113.9\r\nX-Forwarded-Proto: https\r\n'
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {}) // a revoke RSTs this socket; that must not crash the file
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('close', () => reject(new Error('socket closed before connect')))
  })
  let data = ''
  let closed = false
  socket.on('data', (c) => { data += c })
  socket.on('close', () => { closed = true })
  return {
    socket,
    reqA: 'GET /api/fast HTTP/1.1\r\n' + fwd + 'Cookie: ' + cookieA + '\r\n\r\n',
    reqB: 'GET /api/stream HTTP/1.1\r\n' + fwd + 'Cookie: ' + cookieB + '\r\n\r\n',
    data: () => data,
    closed: () => closed,
  }
}

test('pipeline: A\'s response ends, B still streams — revoking A must not close the socket', { timeout: 20000 }, async (t) => {
  const up = await startFastAndStreamTarget()
  STREAM_TARGET_PORT = up.address().port
  const gw = startGateway(0, STREAM_TARGET_PORT, { LAN_GATE_RELAY_SECRET: 's' })
  t.after(() => stopAll(up, gw.child))
  PORT = await gw.ready
  try {
    const a = await pairDevice(PORT, 'pipe-a')
    const b = await pairDevice(PORT, 'pipe-b')
    const c = await openTwoDeviceSocket(PORT, a.cookie, b.cookie)
    c.socket.write(c.reqA + c.reqB) // both requests in one write: true pipelining
    await waitFor(() => c.data().indexOf('ok') >= 0 && c.data().includes('x\n'), 3000, 'A answered and B is flowing on the same socket')

    const atRevoke = c.data().length
    const rv = await request(PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'revoke', id: a.id } })
    assert.strictEqual(rv.status, 200)
    await waitFor(() => c.data().length > atRevoke, 3000, 'B\'s stream keeps flowing past the revoke of A')
    assert.strictEqual(c.closed(), false, 'revoking A must not kill the socket B is still streaming on')
    c.socket.destroy()
  } finally {
    await stopAll(up, gw.child)
  }
})

test('sequential: A finishes, B streams on the same socket — revoking B disconnects it', { timeout: 20000 }, async (t) => {
  const up = await startFastAndStreamTarget()
  STREAM_TARGET_PORT = up.address().port
  const gw = startGateway(0, STREAM_TARGET_PORT, { LAN_GATE_RELAY_SECRET: 's' })
  t.after(() => stopAll(up, gw.child))
  PORT = await gw.ready
  try {
    const a = await pairDevice(PORT, 'seq-a')
    const b = await pairDevice(PORT, 'seq-b')
    const c = await openTwoDeviceSocket(PORT, a.cookie, b.cookie)
    c.socket.write(c.reqA)
    await waitFor(() => c.data().indexOf('ok') >= 0, 3000, 'A\'s response arrived')
    c.socket.write(c.reqB)
    await waitFor(() => c.data().includes('x\n'), 3000, 'B is streaming on the alive socket')
    assert.strictEqual(c.closed(), false)

    const rv = await request(PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'revoke', id: b.id } })
    assert.strictEqual(rv.status, 200)
    await waitFor(() => c.closed() === true, 3000, 'revoking B destroys the socket it is streaming on')
    c.socket.destroy()
  } finally {
    await stopAll(up, gw.child)
  }
})

test('gateway fixtures isolate Host paths and only use explicit gateway settings', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-env-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const env = gatewayEnv(home, { LAN_GATE_PORT: '0' }, {
    DSH_PROFILE_DIR: 'other-profile', DSH_HOME: 'other-home', DSH_PROFILE: 'other',
    DSH_INSTALL_DIR: 'other-install', LAN_GATE_OWNER_PID: '1', LAN_GATE_PORT: '9999',
    LAN_GATE_RELAY_SECRET: 'fixture', NODE_OPTIONS: '--inspect', NODE_TEST_CONTEXT: 'child-v8',
  })
  assert.equal(env.HOME, home)
  assert.equal(env.DSH_HOME, home)
  assert.equal(env.DSH_PROFILE_DIR, path.join(home, 'profiles', 'test'))
  assert.equal(env.LAN_GATE_OWNER_PID, String(process.pid))
  assert.equal(env.LAN_GATE_PORT, '0')
  for (const key of ['DSH_PROFILE', 'DSH_INSTALL_DIR', 'LAN_GATE_RELAY_SECRET', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) {
    assert.equal(Object.hasOwn(env, key), false, key)
  }
})

test('gateway fixtures remove their own home when startup fails before listening', { timeout: 10000 }, async t => {
  const gw = startGateway(-1, 0)
  t.after(() => stopAll(null, gw.child))
  await assert.rejects(gw.ready, /gateway exited before listening/)
  assert.equal(fs.existsSync(gw.home), false)
})

// The test process stands in for a live subreaper.
test('orphan guard: an already adopted gateway exits before listening if the Host is gone', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-owner-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const opts = { cwd: home, timeout: 5000, encoding: 'utf8', killSignal: 'SIGKILL' }
  const owner = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { ...opts, env: gatewayEnv(home) })
  assert.ifError(owner.error)
  assert.equal(owner.status, 0)
  const child = spawnSync(process.execPath, [GATEWAY], {
    ...opts,
    env: gatewayEnv(home, { LAN_GATE_PORT: '0', LAN_GATE_TARGET_PORT: '0', LAN_GATE_OWNER_PID: String(owner.pid) }),
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0)
  assert.doesNotMatch(child.stdout, /gateway starting|listening/)
  assert.deepEqual(fs.readdirSync(home), [])
})

async function withOrphanGateway(t, run, checkMs = 80) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-orphan-'))
  const runtimeFile = path.join(home, 'lan-gate-runtime.json')
  let parent, spawnError, cleanup
  let closed = false
  let out = ''
  // The gateway inherits the pipes. 'exit' observes just the disposable Host,
  // while 'close' also waits for its gateway to release the descriptors.
  const waitClosed = () => waitFor(() => closed, 5000, 'gateway did not close its pipes')
  async function dispose() {
    if (parent) {
      parent.stdio[3]?.destroy()
      if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL')
      await waitClosed()
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
  const stop = () => cleanup ??= dispose()
  t.after(stop)
  try {
    parent = spawn(process.execPath, [require.resolve('./helpers/orphan-gateway.cjs'), String(checkMs)], {
      cwd: home,
      env: gatewayEnv(home),
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    })
    parent.once('error', error => { spawnError = error })
    parent.once('close', () => { closed = true })
    parent.stdout.on('data', d => { out += d })
    parent.stderr.on('data', d => { out += d })
    async function crashAfterListening() {
      const ready = () => /\[fixture\] spawned \d+\n/.test(out) && /\[lan-gate\] listening on .*\n/.test(out)
      await waitFor(() => spawnError || closed || ready(), 5000, 'gateway never came up')
      assert.ifError(spawnError)
      assert.equal(closed, false, out)
      const { pid, port } = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'))
      assert.ok(out.includes(`[fixture] spawned ${pid}\n`), out)
      assert.ok(out.includes(`listening on 127.0.0.1:${port} `), out)
      assert.ok(parent.kill('SIGKILL'))
      return pid
    }
    await run({ home, runtimeFile, crashAfterListening, waitClosed, logs: () => out })
  } finally {
    await stop()
  }
}

test('orphan guard: a gateway whose parent died exits within a few seconds', { timeout: 30000 }, async t => {
  await withOrphanGateway(t, async gw => {
    const pid = await gw.crashAfterListening()
    await gw.waitClosed()
    assert.ok(gw.logs().includes(`[fixture] exited ${pid} 0\n`), gw.logs())
    assert.equal(fs.existsSync(gw.runtimeFile), false, 'gateway removed its runtime port on shutdown')
  })
})

test('orphan guard: cleanup also runs on early throws and failed checks after a crash', { timeout: 30000 }, async t => {
  for (const stage of ['immediate', 'spawned', 'crashed']) {
    const failure = new Error('deliberate fixture failure')
    let gw, pid
    await assert.rejects(withOrphanGateway(t, async fixture => {
      gw = fixture
      if (stage === 'spawned') {
        await waitFor(() => /\[fixture\] spawned \d+\n/.test(gw.logs()), 5000, 'gateway was not spawned')
      }
      if (stage === 'crashed') pid = await gw.crashAfterListening()
      throw failure
    }, 60000), error => error === failure)
    assert.equal(fs.existsSync(gw.home), false)
    if (stage === 'crashed') assert.ok(gw.logs().includes(`[fixture] exited ${pid} 86\n`), gw.logs())
  }
})

test('T9: saveState writes 0o600, corrupt JSON backs up to .corrupt.*, auth exchange blocks // open redirect & tapThrough escapes quotes, stream errors keep gateway alive', { timeout: 20000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-t9-gw-'))
  t.after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch (e) {} })

  // Target that returns 401 on normal GETs (for auth exchange / tap-through) and resets on /abort-stream
  const target = http.createServer((req, res) => {
    const u = req.url || '/'
    if (u.startsWith('/?token=')) {
      res.writeHead(303, { Location: '/', 'Set-Cookie': 'dsh-auth=ok; Path=/; HttpOnly' })
      res.end()
      return
    }
    if (u === '/abort-stream') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.write('partial')
      setTimeout(() => res.socket.destroy(), 20)
      return
    }
    res.writeHead(401, { 'Content-Type': 'text/plain' })
    res.end('unauthorized')
  })
  await new Promise((r) => target.listen(0, '127.0.0.1', r))
  const targetPort = target.address().port

  let gw = startGatewayAt(home, 0, targetPort, { LAN_GATE_UPSTREAM_TOKEN_URL: `http://127.0.0.1:${targetPort}/?token=secret-t9` })
  try {
    const port1 = await gw.ready
    const statePath = path.join(home, 'lan-gate-state.json')
    assert.strictEqual(fs.statSync(statePath).mode & 0o777, 0o600, 'lan-gate-state.json must have 0o600 permissions')

    const dev = await pairDevice(port1)

    const rawExchange = await new Promise((resolve, reject) => {
      const sock = net.connect(port1, '127.0.0.1', () => {
        sock.write(
          `GET //evil.example/x HTTP/1.1\r\n` +
          `Host: gw.local:${port1}\r\n` +
          `Cookie: ${dev.cookie}\r\n` +
          `Accept: text/html\r\n` +
          `X-Forwarded-For: 203.0.113.9\r\n` +
          `X-Forwarded-Proto: https\r\n` +
          `Connection: close\r\n\r\n`,
        )
      })
      let buf = ''
      sock.on('data', (c) => { buf += c.toString('utf8') })
      sock.on('end', () => resolve(buf))
      sock.on('error', reject)
    })
    assert.match(rawExchange, /^HTTP\/1\.1 303 /m)
    assert.doesNotMatch(rawExchange, /^Location:\s*\/\//im, 'Location must never be a protocol-relative // URL')
    assert.match(rawExchange, /^Location:\s*\/evil\.example\/x\?dsh-auth-retry=1/im)

    const rawTap = await new Promise((resolve, reject) => {
      const sock = net.connect(port1, '127.0.0.1', () => {
        sock.write(
          `GET /p?dsh-auth-retry=1&q="onclick="alert(1) HTTP/1.1\r\n` +
          `Host: gw.local:${port1}\r\n` +
          `Cookie: ${dev.cookie}\r\n` +
          `Accept: text/html\r\n` +
          `X-Forwarded-For: 203.0.113.9\r\n` +
          `X-Forwarded-Proto: https\r\n` +
          `Connection: close\r\n\r\n`,
        )
      })
      let buf = ''
      sock.on('data', (c) => { buf += c.toString('utf8') })
      sock.on('end', () => resolve(buf))
      sock.on('error', reject)
    })
    assert.match(rawTap, /^HTTP\/1\.1 200 /m)
    assert.doesNotMatch(rawTap, /href="[^"]*"onclick=/i, 'raw quote in target must not inject href attribute')

    await new Promise((resolve) => {
      const sock = net.connect(port1, '127.0.0.1', () => {
        sock.write(
          `GET /abort-stream HTTP/1.1\r\n` +
          `Host: gw.local:${port1}\r\n` +
          `Cookie: ${dev.cookie}\r\n` +
          `X-Forwarded-For: 203.0.113.9\r\n` +
          `X-Forwarded-Proto: https\r\n` +
          `Connection: close\r\n\r\n`,
        )
      })
      sock.on('data', () => {})
      sock.setTimeout(1500, () => { sock.destroy(); resolve() })
      sock.on('end', resolve)
      sock.on('close', resolve)
      sock.on('error', resolve)
    })
    const stillAlive = await request(port1, { path: '/lan-gate/status' })
    assert.strictEqual(stillAlive.status, 200)

    await stopAll(null, gw.child)
    gw = null

    fs.writeFileSync(statePath, '{corrupt-t9-json', 'utf8')
    gw = startGatewayAt(home, 0, targetPort)
    await gw.ready
    const backups = fs.readdirSync(home).filter((f) => f.startsWith('lan-gate-state.json.corrupt.'))
    assert.strictEqual(backups.length, 1, 'corrupt state file must be backed up instead of silently overwritten')
    assert.strictEqual(fs.readFileSync(path.join(home, backups[0]), 'utf8'), '{corrupt-t9-json')
  } finally {
    try { target.closeAllConnections?.() } catch (e) {}
    await stopAll(target, gw && gw.child)
  }
})
