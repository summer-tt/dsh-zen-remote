'use strict'

const assert = require('node:assert/strict')
const { mkdir, mkdtemp, realpath, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { test } = require('node:test')
const { createDraftFileCandidates } = require('../lib/new-conversation/draft-file-candidates.js')

const WORKSPACE_ID = 'workspace-1'

const FACTORY_SOURCE = `
export default class LocalFileReferenceService {
  static defaultExcludedDirectories = ['node_modules']
  static calls = []
  static createWorkspaceSearch(root, resolvePolicy) {
    const call = { argumentCount: arguments.length, root, resolvePolicy, lists: [], disposed: false }
    LocalFileReferenceService.calls.push(call)
    const owner = {}
    const entries = ['plain.md', 'src/协调者.ts', '项目/协调方案.md']
    return {
      async list(query, signal) {
        signal.throwIfAborted()
        const request = { kind: 'workspace', query, owner, limit: 50000 }
        let policy
        if (typeof resolvePolicy === 'function') policy = resolvePolicy(request)
        const scores = new Map()
        if (policy !== undefined && typeof policy.score === 'function') {
          for (const name of entries) {
            const score = policy.score(name)
            if (typeof score === 'number') scores.set(name, score)
          }
        }
        call.lists.push({ request, scores: [...scores] })
        const needle = query.toLocaleLowerCase()
        return entries.flatMap(name => {
          const literal = name.toLocaleLowerCase().includes(needle)
          const score = scores.get(name)
          if (!literal && score === undefined) return []
          return [{ path: name, kind: 'file', literal, score: score ?? 0 }]
        }).sort((left, right) => Number(left.literal ? 0 : 1) - Number(right.literal ? 0 : 1)
          || right.score - left.score || left.path.localeCompare(right.path))
          .map(row => ({ path: row.path, kind: row.kind }))
      },
      dispose() { call.disposed = true },
    }
  }
}
`

const OLD_FACTORY_SOURCE = `
export default class LocalFileReferenceService {
  static defaultExcludedDirectories = ['node_modules']
  static calls = []
  static createWorkspaceSearch(root) {
    LocalFileReferenceService.calls.push({ argumentCount: arguments.length, root })
    return {
      async list(query, signal) {
        signal.throwIfAborted()
        return [{ path: 'native:' + query, kind: 'file' }]
      },
      dispose() {},
    }
  }
}
`

const LEGACY_SOURCE = `
export const DEFAULT_FILE_SEARCH_MAX_RESULTS = 20
export const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 50000
export const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES = ['node_modules']
export class WorkspaceFileSearch {
  static calls = []
  static disposed = 0
  constructor(root, config) {
    WorkspaceFileSearch.calls.push({ argumentCount: arguments.length, root, config })
  }
  async list(query, signal) {
    signal.throwIfAborted()
    return [{ path: query + '.txt', kind: 'file' }]
  }
  dispose() { WorkspaceFileSearch.disposed += 1 }
}
`

async function createFixture(t, source) {
  const directory = await mkdtemp(join(tmpdir(), 'zr-draft-policy-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = await realpath(directory)
  const workspaceRoot = join(root, 'workspace')
  const entrypoint = join(root, 'dsh.mjs')
  const pkg = join(root, 'node_modules', '@deepseek-ai', 'dsh-file-reference-local')
  await mkdir(workspaceRoot)
  await mkdir(pkg, { recursive: true })
  await Promise.all([
    writeFile(entrypoint, ''),
    writeFile(join(pkg, 'package.json'), JSON.stringify({ exports: './index.mjs' })),
    writeFile(join(pkg, 'index.mjs'), source),
  ])
  const moduleUrl = pathToFileURL(join(pkg, 'index.mjs')).href
  return {
    root,
    workspaceRoot,
    entrypoint,
    getRegistry: () => ({ get: id => id === WORKSPACE_ID ? { path: workspaceRoot } : undefined }),
    load: () => import(moduleUrl),
  }
}

test('draft workspace search forwards the policy callback for local queries and resolves it again per query', async t => {
  const { workspaceRoot, entrypoint, getRegistry, load } = await createFixture(t, FACTORY_SOURCE)
  const requests = []
  const scored = []
  let enabled = true
  const resolvePolicy = request => {
    requests.push(request)
    if (!enabled || request.kind !== 'workspace') return undefined
    return {
      score(name) {
        scored.push(name)
        return name === 'src/协调者.ts' ? 470 : undefined
      },
    }
  }
  const lookup = createDraftFileCandidates(getRegistry, entrypoint, undefined, false, undefined, undefined, resolvePolicy)
  const signal = new AbortController().signal

  assert.deepEqual(await lookup({ workspaceId: WORKSPACE_ID, query: 'xietiao' }, signal), [
    { path: 'src/协调者.ts', kind: 'file' },
  ])
  const service = (await load()).default
  assert.equal(service.calls.length, 1)
  assert.equal(service.calls[0].root, workspaceRoot)
  assert.equal(typeof service.calls[0].resolvePolicy, 'function')
  assert.equal(service.calls[0].disposed, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].kind, 'workspace')
  assert.equal(requests[0].query, 'xietiao')
  assert.equal(scored.includes('src/协调者.ts'), true)

  enabled = false
  assert.deepEqual(await lookup({ workspaceId: WORKSPACE_ID, query: 'xietiao' }, signal), [])
  assert.equal(requests.length, 2)
  assert.equal(service.calls.length, 2)
  assert.equal(typeof service.calls[1].resolvePolicy, 'function')
  assert.equal(service.calls[1].disposed, true)
  assert.equal(requests[1].query, 'xietiao')

  assert.deepEqual(await lookup({ workspaceId: WORKSPACE_ID, query: 'plain' }, signal), [
    { path: 'plain.md', kind: 'file' },
  ])
  assert.equal(requests.length, 3)
  assert.equal(service.calls.length, 3)
  assert.equal(service.calls[2].disposed, true)
})

test('remote draft workspace search keeps the permission check ahead of policy resolution and stops when denied', async t => {
  const { entrypoint, getRegistry, load } = await createFixture(t, FACTORY_SOURCE)
  const events = []
  const resolvePolicy = request => {
    events.push(['policy', request.kind, request.query])
    if (request.kind !== 'workspace') return undefined
    return { score: name => name === 'src/协调者.ts' ? 470 : undefined }
  }
  const lookup = createDraftFileCandidates(getRegistry, entrypoint, undefined, true, undefined,
    async (device, workspaceId, preset) => {
      events.push(['permission', device, workspaceId, preset])
      return { fullAccess: false }
    }, resolvePolicy)
  const signal = new AbortController().signal

  assert.deepEqual(await lookup({ workspaceId: WORKSPACE_ID, query: 'xietiao', permissionPreset: 'read-only' }, signal, 'device-1'), [
    { path: 'src/协调者.ts', kind: 'file' },
  ])
  assert.deepEqual(events, [
    ['permission', 'device-1', WORKSPACE_ID, 'read-only'],
    ['policy', 'workspace', 'xietiao'],
  ])
  const service = (await load()).default
  assert.equal(service.calls.length, 1)
  assert.equal(typeof service.calls[0].resolvePolicy, 'function')

  const deniedRequests = []
  const denied = createDraftFileCandidates(getRegistry, entrypoint, undefined, true, undefined,
    async () => { throw Object.assign(new Error('explicit draft permission denied'), { code: 'draft-permission-denied', status: 403 }) },
    request => { deniedRequests.push(request); return undefined })
  await assert.rejects(denied({ workspaceId: WORKSPACE_ID, query: 'xietiao', permissionPreset: 'read-only' }, signal, 'device-1'), /explicit draft permission denied/)
  assert.deepEqual(deniedRequests, [])
  assert.equal(service.calls.length, 1)
})

test('remote external draft authorization keeps its existing path without invoking the workspace policy', async t => {
  const { root, entrypoint, getRegistry, load } = await createFixture(t, FACTORY_SOURCE)
  const outside = join(root, 'outside')
  await mkdir(outside)
  const externalPaths = []
  const external = {
    async list(query, signal, workspace) {
      externalPaths.push({ query, workspace })
      return [{ path: join(outside, 'private.txt'), kind: 'file', external: true }]
    },
  }
  let policyCalls = 0
  const lookup = createDraftFileCandidates(getRegistry, entrypoint, () => external, true, undefined,
    async () => ({ fullAccess: true }),
    () => { policyCalls += 1; return { score: () => 470 } })
  const signal = new AbortController().signal
  const query = outside + '/'

  assert.deepEqual(await lookup({ workspaceId: WORKSPACE_ID, query, permissionPreset: 'danger-full-access' }, signal, 'device-1'), [
    { path: join(outside, 'private.txt'), kind: 'file', external: true },
  ])
  assert.equal(policyCalls, 0)
  assert.deepEqual(externalPaths, [{ query, workspace: undefined }])
  const service = (await load()).default
  assert.equal(service.calls.length, 0)
})

test('draft workspace search keeps missing-workspace, cancellation and registry gates ahead of policy resolution', async t => {
  const { workspaceRoot, entrypoint, getRegistry, load } = await createFixture(t, FACTORY_SOURCE)
  let policyCalls = 0
  const resolvePolicy = () => { policyCalls += 1; return undefined }
  const lookup = createDraftFileCandidates(getRegistry, entrypoint, undefined, false, undefined, undefined, resolvePolicy)

  await assert.rejects(lookup({ workspaceId: 'missing', query: 'plain' }, new AbortController().signal), {
    status: 404, code: 'workspace-not-found',
  })
  await assert.rejects(lookup({ workspaceId: WORKSPACE_ID, query: 'plain' }, AbortSignal.abort()), { name: 'AbortError' })
  const mutable = { get: id => id === WORKSPACE_ID ? { path: workspaceRoot } : undefined }
  const mutableLookup = createDraftFileCandidates(() => mutable, entrypoint, undefined, false, undefined, undefined, resolvePolicy)
  mutable.get = () => undefined
  await assert.rejects(mutableLookup({ workspaceId: WORKSPACE_ID, query: 'plain' }, new AbortController().signal), {
    status: 404, code: 'workspace-not-found',
  })
  assert.equal(policyCalls, 0)
  const service = (await load()).default
  assert.equal(service.calls.length, 0)
})

test('old Core static factories and legacy constructors keep working when a policy resolver is supplied', async t => {
  const oldFactory = await createFixture(t, OLD_FACTORY_SOURCE)
  let policyCalls = 0
  const oldLookup = createDraftFileCandidates(oldFactory.getRegistry, oldFactory.entrypoint, undefined, false, undefined, undefined,
    () => { policyCalls += 1; return { score: () => 470 } })
  const signal = new AbortController().signal

  assert.deepEqual(await oldLookup({ workspaceId: WORKSPACE_ID, query: 'native' }, signal), [
    { path: 'native:native', kind: 'file' },
  ])
  assert.equal(policyCalls, 0)
  const oldService = (await oldFactory.load()).default
  assert.equal(oldService.calls.length, 1)
  assert.equal(oldService.calls[0].root, oldFactory.workspaceRoot)

  const legacy = await createFixture(t, LEGACY_SOURCE)
  let legacyPolicyCalls = 0
  const legacyLookup = createDraftFileCandidates(legacy.getRegistry, legacy.entrypoint, undefined, true, undefined, undefined,
    () => { legacyPolicyCalls += 1; return { score: () => 470 } })
  assert.deepEqual(await legacyLookup({ workspaceId: WORKSPACE_ID, query: 'legacy' }, signal), [
    { path: 'legacy.txt', kind: 'file' },
  ])
  assert.equal(legacyPolicyCalls, 0)
  const legacyApi = await legacy.load()
  assert.equal(legacyApi.WorkspaceFileSearch.calls.length, 1)
  const call = legacyApi.WorkspaceFileSearch.calls[0]
  assert.equal(call.root, legacy.workspaceRoot)
  assert.deepEqual(call.config, { maxResults: 20, maxEntries: 50000, excludedDirectories: ['node_modules'] })
  assert.equal(legacyApi.WorkspaceFileSearch.disposed, 1)
})
