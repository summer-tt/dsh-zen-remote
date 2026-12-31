import assert from 'node:assert/strict'
import test from 'node:test'
import { matchDraftCompletionSessions } from '../src/client/new-conversation/completion.ts'
import { draftCompletionSessions, draftSessionMenu } from '../src/client/new-conversation/completion-sessions.ts'
import { LOCAL_HOST } from '../src/client/new-conversation/target.ts'

const HOST_A = 'aaaaaaaa'
const HOST_B = 'bbbbbbbb'
const ready = (...hosts) => ({ phase: 'ready', hosts })

function assertPolicyRequest(request, query) {
  assert.equal(request.kind, 'draft-title')
  assert.equal(request.query, query)
  assert.equal(typeof request.owner, 'object')
  assert.notEqual(request.owner, null)
  assert.deepEqual(Object.keys(request.owner), [])
  assert.ok(Number.isInteger(request.limit) && request.limit > 0, 'limit must be a positive integer')
}

function session(id, label, overrides = {}) {
  return { id, label, sameWorkspace: true, titled: true, updatedAt: 1, ...overrides }
}

test('draft title search invokes the injected policy once per query for titled non-literal candidates and re-resolves it', () => {
  const sessions = [
    session('literal', 'xietiao note', { updatedAt: 4 }),
    session('slash', '项目/协调', { updatedAt: 3 }),
    session('titled', '协调方案', { updatedAt: 2 }),
    session('untitled', '协调者', { updatedAt: 1, titled: false }),
  ]
  const requests = []
  const scored = []
  let enabled = true
  const resolvePolicy = request => {
    requests.push(request)
    if (!enabled || request.kind !== 'draft-title') return undefined
    return {
      score(label) {
        scored.push(label)
        if (label === '协调方案') return 470
        if (label === '项目/协调') return 440
        return undefined
      },
    }
  }

  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target', resolvePolicy).map(row => row.id), [
    'literal', 'titled', 'slash',
  ])
  assert.equal(requests.length, 1)
  assertPolicyRequest(requests[0], 'xietiao')
  assert.deepEqual([...scored].sort(), ['协调方案', '项目/协调'].sort())

  enabled = false
  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target', resolvePolicy).map(row => row.id), ['literal'])
  assert.equal(requests.length, 2)
  assertPolicyRequest(requests[1], 'xietiao')
  assert.equal(requests[0].owner, requests[1].owner)
  assert.deepEqual([...scored].sort(), ['协调方案', '项目/协调'].sort())
})

test('draft title search scores only titled non-literal candidates and resolves policy for them', () => {
  let calls = 0
  const scored = []
  const resolvePolicy = request => {
    calls += 1
    assert.equal(request.kind, 'draft-title')
    return {
      score(label) {
        scored.push(label)
        return undefined
      },
    }
  }
  const untitled = [session('u', '协调者', { titled: false })]
  assert.deepEqual(matchDraftCompletionSessions(untitled, 'xietiao', 'local-target', resolvePolicy), [])
  assert.ok(calls <= 1)
  assert.deepEqual(scored, [])

  const titledLiteral = [session('literal', 'XieTiao 记录', { titled: true })]
  assert.deepEqual(matchDraftCompletionSessions(titledLiteral, 'xietiao', 'local-target', resolvePolicy).map(row => row.id), ['literal'])
  assert.ok(calls <= 2)
  assert.deepEqual(scored, [])

  const titled = [session('titled', '协调方案', { titled: true })]
  const beforeEmpty = calls
  assert.deepEqual(matchDraftCompletionSessions(titled, '', 'local-target', resolvePolicy).map(row => row.id), ['titled'])
  assert.ok(calls - beforeEmpty <= 1)
  assert.deepEqual(scored, [])
  const beforeMatch = calls
  assert.deepEqual(matchDraftCompletionSessions(titled, 'xietiao', 'local-target', resolvePolicy), [])
  assert.equal(calls - beforeMatch, 1)
  assert.deepEqual(scored, ['协调方案'])
})

test('draft title search keeps literal matching when the policy is absent, unsupported or returns no score function', () => {
  const sessions = [
    session('literal-label', 'XieTiao 记录', { updatedAt: 4 }),
    session('xietiao-id', '说明', { updatedAt: 3 }),
    session('literal-cwd', '项目', { cwd: '/work/xietiao', updatedAt: 2 }),
    session('titled', '协调方案', { updatedAt: 1 }),
    session('untitled', '协调者', { updatedAt: 0, titled: false }),
  ]
  const expected = ['literal-label', 'xietiao-id', 'literal-cwd']
  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target').map(row => row.id), expected)
  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target', () => undefined).map(row => row.id), expected)
  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target', () => ({})).map(row => row.id), expected)
})

test('draft title policy failures fall back to literal matching for the whole query', () => {
  const sessions = [
    session('literal', 'xietiao 记录', { updatedAt: 4 }),
    session('first', '协调方案', { updatedAt: 3 }),
    session('second', '修改协调者', { updatedAt: 2 }),
  ]
  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target', () => {
    throw new Error('resolve policy failed for xietiao')
  }).map(row => row.id), ['literal'])
  assert.deepEqual(matchDraftCompletionSessions(sessions, 'xietiao', 'local-target', () => ({
    score(label) {
      if (label === '协调方案') return 470
      throw new Error('score failed for ' + label)
    },
  })).map(row => row.id), ['literal'])
  const options = {
    hostId: 'local-target', localHost: 'Local', formatAge: () => undefined, directory: { phase: 'pending' },
    resolvePolicy: () => { throw new Error('menu policy failed') },
  }
  assert.deepEqual(draftSessionMenu(sessions, 'xietiao', options).rows.map(row => row.id), ['session:literal'])
})

test('draft title ranking keeps workspace and Host groups ahead of scores with literals, scores and time-order ties', () => {
  const targetHost = HOST_A
  const sessions = [
    session('g0-literal', 'ge literal', { sameWorkspace: true, hostId: targetHost, updatedAt: 20 }),
    session('g0-tie-new', '协作者', { sameWorkspace: true, hostId: targetHost, updatedAt: 15 }),
    session('g0-high', '协调者', { sameWorkspace: true, hostId: targetHost, updatedAt: 10 }),
    session('g0-low', '歌谱', { sameWorkspace: true, hostId: targetHost, updatedAt: 8 }),
    session('g0-tie-old', '协调者二', { sameWorkspace: true, hostId: targetHost, updatedAt: 6 }),
    session('g0-miss', '无关', { sameWorkspace: true, hostId: targetHost, updatedAt: 5 }),
    session('g0-untitled', '项目', { sameWorkspace: true, hostId: targetHost, updatedAt: 4, titled: false }),
    session('g1-high', '协调方案', { sameWorkspace: false, hostId: targetHost, updatedAt: 30 }),
    session('g2-literal', 'ge peer', { sameWorkspace: false, hostId: HOST_B, updatedAt: 100 }),
    session('g2-high', '协作者', { sameWorkspace: false, hostId: HOST_B, updatedAt: 90 }),
  ]
  const scored = []
  const requests = []
  const resolvePolicy = request => {
    requests.push(request)
    return {
      score(label) {
        scored.push(label)
        return ({
          '协作者': 470,
          '协调者': 470,
          '歌谱': 440,
          '协调者二': 470,
          '协调方案': 470,
        })[label]
      },
    }
  }
  const result = matchDraftCompletionSessions(sessions, 'GE', targetHost, resolvePolicy)
  assert.equal(requests.length, 1)
  assertPolicyRequest(requests[0], 'GE')
  assert.deepEqual(result.map(row => row.id), [
    'g0-literal',
    'g0-tie-new', 'g0-high', 'g0-tie-old',
    'g0-low',
    'g1-high',
    'g2-literal', 'g2-high',
  ])
  assert.equal(scored.includes('ge literal'), false)
  assert.equal(scored.includes('项目'), false)
  assert.equal(scored.includes('协调者'), true)
})

test('draft title policy ranks before truncating to 50 rows', () => {
  const target = { hostId: LOCAL_HOST, workspaceId: 'selected' }
  const contains = Array.from({ length: 50 }, (_, index) => `c-${index}`)
  const ids = [...contains, 'literal', 'prefix']
  const byId = {
    literal: { id: 'literal', title: 'xietiao note', displayTitle: 'xietiao note', updatedAt: 0 },
    prefix: { id: 'prefix', title: '协调者', displayTitle: '协调者', updatedAt: 1 },
    ...Object.fromEntries(contains.map((id, index) => [id, {
      id, title: '修改协调者', displayTitle: '修改协调者', updatedAt: 100 - index,
    }])),
  }
  const sessions = draftCompletionSessions(target, [{ workspaceId: 'selected', sessionIds: ids }], { ids, byId }, [])
  assert.ok(sessions.every(row => row.titled === true))
  let calls = 0
  const resolvePolicy = request => {
    calls += 1
    assert.equal(request.kind, 'draft-title')
    return {
      score(label) {
        if (label === '协调者') return 470
        if (label === '修改协调者') return 440
        return undefined
      },
    }
  }
  const options = {
    hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined, directory: ready(), resolvePolicy,
  }
  const rows = draftSessionMenu(sessions, 'xietiao', options).rows
  assert.equal(calls, 1)
  assert.equal(rows.length, 50)
  assert.deepEqual(rows.map(row => row.id), ['literal', 'prefix', ...contains.slice(0, 48)].map(id => `session:${id}`))
  assert.equal(rows.some(row => row.id === 'session:c-48' || row.id === 'session:c-49'), false)
})

test('draft session menu forwards options.resolvePolicy after Host eligibility and keeps workspace and Host groups', () => {
  const sessions = [
    session('local-ws', '歌谱', { sameWorkspace: true, hostId: LOCAL_HOST, updatedAt: 4 }),
    session('local-other', '协作者', { sameWorkspace: false, hostId: LOCAL_HOST, updatedAt: 3 }),
    session('peer-a', '协调者', { sameWorkspace: false, hostId: HOST_A, updatedAt: 100 }),
    session('peer-unpaired', '协调方案', { sameWorkspace: true, hostId: HOST_B, updatedAt: 200 }),
  ]
  const scored = []
  const requests = []
  const resolvePolicy = request => {
    requests.push(request)
    return {
      score(label) {
        scored.push(label)
        if (label === '歌谱') return 440
        if (label === '协作者') return 470
        if (label === '协调者') return 470
        if (label === '协调方案') return 470
        return undefined
      },
    }
  }
  const directory = ready(
    { hostId: HOST_A, label: 'Host A', status: 'paired', supportsDraftSessionReferences: true },
    { hostId: HOST_B, label: 'Host B', status: 'unpaired' },
  )
  const options = { hostId: LOCAL_HOST, localHost: 'Local', formatAge: () => undefined, directory, resolvePolicy }
  const rows = draftSessionMenu(sessions, 'xietiao', options).rows
  assert.deepEqual(rows.map(row => [row.id, row.kind]), [
    ['session:local-ws', 'session'],
    ['session:local-other', 'session'],
    ['session:peer-a', 'session-target'],
  ])
  assert.equal(requests.length, 1)
  assertPolicyRequest(requests[0], 'xietiao')
  assert.equal(scored.includes('协调方案'), false)

  const second = draftSessionMenu(sessions, 'xietiao', options).rows
  assert.equal(requests.length, 2)
  assert.equal(requests[0].owner, requests[1].owner)
  assert.deepEqual(second.map(row => row.id), rows.map(row => row.id))
})
