import assert from 'node:assert/strict'
import test from 'node:test'
import { HOST_GLYPHS } from '../src/client-data/host-glyphs.ts'
import { parseRemoteStatusBody } from '../src/client-data/remote-status.ts'
import {
  allocateHostColor, COMMON_HOST_ICONS, HOST_COLORS, HOST_ICONS, hostColorHex,
  hostDisplayName, normalizeHostHexColor, parseHostAppearance, resolveHostStyle, workspaceBadgeHost,
} from '../src/client-data/session-host-appearance.ts'

test('the picker offers 33 glyphs with monitors in the common set', () => {
  assert.equal(HOST_ICONS.length, 33)
  assert.equal(new Set(HOST_ICONS).size, 33)
  assert.deepEqual(COMMON_HOST_ICONS, ['monitor', 'cloud', 'server', 'laptop', 'cluster', 'terminal', 'database', 'chip'])
  assert.deepEqual(HOST_ICONS.slice(0, 8), COMMON_HOST_ICONS)
  for (const icon of HOST_ICONS) assert.ok(HOST_GLYPHS[icon], icon)

  const config = parseHostAppearance({ hosts: { aaaa1111: { icon: 'monitor' }, bbbb2222: { icon: 'tower' } } })
  assert.deepEqual(resolveHostStyle(config, 'local'), { icon: 'monitor', color: 'gray' })
  assert.equal(resolveHostStyle(config, 'aaaa1111').icon, 'monitor')
  assert.equal(resolveHostStyle(config, 'bbbb2222').icon, 'tower')
  assert.equal(resolveHostStyle(config, 'cccc3333').icon, 'server')
})

test('paired and peer views use the published icon while local sessions use the local style', () => {
  const config = parseHostAppearance({ hosts: {
    '8d4c2cc2': { icon: 'cloud', color: 'blue' },
    c2ca04af: { icon: 'server', color: 'violet' },
    aaaa1111: { icon: 'laptop' },
  } })
  const status = parseRemoteStatusBody({
    localServerIcon: 'cabinet',
    serverIcon: 'robot',
    servers: {
      '8d4c2cc2': { serverIcon: 'cabinet' },
      c2ca04af: { serverIcon: 'cabinet' },
      aaaa1111: { serverIcon: 'invalid' },
    },
  }, 0)
  assert.deepEqual(resolveHostStyle(config, 'local', status), { icon: 'monitor', color: 'gray' })
  assert.deepEqual(resolveHostStyle(config, '8d4c2cc2', status), { icon: 'cabinet', color: 'blue' })
  assert.deepEqual(resolveHostStyle(config, 'c2ca04af', status), { icon: 'cabinet', color: 'violet' })
  assert.equal(resolveHostStyle(config, 'aaaa1111', status).icon, 'laptop')
  assert.equal(resolveHostStyle(config, 'cccc3333', status).icon, 'server')
})

test('profile appearance normalizes HEX and trims aliases, preserving legacy colors', () => {
  const config = parseHostAppearance({
    customColors: ['  #ABcdEF  ', 'abcdef', '#2465A8', '123456', '#123', '#12345678', 123456],
    hosts: {
      local: { color: 'gray', alias: '  Studio laptop  ' },
      aaaa1111: { color: '  #ABCDEF  ', alias: ' ' },
      bbbb2222: { alias: '  Build machine  ', icon: 'invalid' },
      cccc3333: { color: 'url(#123456)', alias: 42 },
    },
  })
  assert.deepEqual(config.customColors, ['#abcdef', '#123456'])
  assert.deepEqual(config.hosts, {
    local: { color: 'gray', alias: 'Studio laptop' },
    aaaa1111: { color: '#abcdef' },
    bbbb2222: { alias: 'Build machine' },
  })
  assert.equal(hostColorHex('blue'), '#2465a8')
  assert.equal(hostColorHex('#abcdef'), '#abcdef')
  assert.equal(normalizeHostHexColor(' ##abcdef '), undefined)
  assert.equal(normalizeHostHexColor(' #ab cdef '), undefined)
})

test('session host labels use aliases and disambiguate duplicates against the active roster', () => {
  const status = parseRemoteStatusBody({ servers: {
    aaaa1111: { serverName: 'Server A', displayName: 'Studio-1' },
    bbbb2222: { serverName: 'Server B' },
    cccc3333: { serverName: 'Server C' },
    dddd4444: { serverName: 'Server D' },
  } }, 0)
  const config = parseHostAppearance({ hosts: {
    local: { alias: ' Build machine ' },
    aaaa1111: { alias: ' Build machine ' },
    bbbb2222: { alias: 'Server C' },
    dddd4444: { alias: ' ' },
    eeee5555: { alias: 'Server D' },
  } })
  assert.equal(hostDisplayName('local', status, 'Local', config), 'Build machine')
  assert.equal(hostDisplayName('aaaa1111', status, 'Local', config), 'Build machine (aaaa1111)')
  assert.equal(hostDisplayName('bbbb2222', status, 'Local', config), 'Server C (bbbb2222)')
  assert.equal(hostDisplayName('cccc3333', status, 'Local', config), 'Server C (cccc3333)')
  assert.equal(hostDisplayName('dddd4444', status, 'Local', config), 'Server D')
  assert.equal(hostDisplayName('eeee5555', undefined, 'Local', config), 'Server D')
  assert.equal(hostDisplayName('aaaa1111', status, 'Local'), 'Studio-1')
})

test('monitor allocation excludes equivalent preset and HEX colors used on monitors', () => {
  const used = [
    { icon: 'monitor', color: '#606875' },
    { icon: 'monitor', color: 'blue' },
    { icon: 'monitor', color: '#abcdef' },
    { icon: 'laptop', color: 'teal' },
  ]
  assert.deepEqual(allocateHostColor('monitor', used, ['#2465a8', '#abcdef', '#123456'], () => 0), 'teal')
  assert.deepEqual(allocateHostColor('monitor', used, ['#2465a8', '#abcdef', '#123456'], () => 0.99), '#123456')
})

test('monitor allocation produces deterministic, unused canonical HEX when the palette is exhausted', () => {
  const taken = new Set(HOST_COLORS.map(hostColorHex))
  const used = HOST_COLORS.map(color => ({ icon: 'monitor', color }))
  const customColors = ['#ba5890']
  used.push({ icon: 'monitor', color: '#ba5890' })
  taken.add('#ba5890')

  const first = allocateHostColor('monitor', used, customColors, () => 0)
  assert.deepEqual(allocateHostColor('monitor', used, customColors, () => 0.99), first)
  for (let i = 0; i < 32; i++) {
    const assigned = allocateHostColor('monitor', used, customColors)
    assert.match(assigned, /^#[0-9a-f]{6}$/u)
    assert.ok(!taken.has(assigned), assigned)
    taken.add(assigned)
    used.push({ icon: 'monitor', color: assigned })
  }
})


test('workspace badges respect sidebar settings and decode the actual owning host', () => {
  const defaults = parseHostAppearance(undefined)
  assert.equal(workspaceBadgeHost(defaults, undefined), undefined)
  assert.equal(workspaceBadgeHost(defaults, ''), undefined)
  assert.equal(workspaceBadgeHost(defaults, 'local-workspace'), 'local')
  assert.equal(workspaceBadgeHost(defaults, 'zr~aaaa1111~#3~work'), 'aaaa1111')
  assert.equal(workspaceBadgeHost(defaults, 'zr~bbbb2222~'), undefined)
  assert.equal(workspaceBadgeHost(defaults, 'zr~invalid~work'), undefined)
  assert.equal(workspaceBadgeHost(parseHostAppearance({ sidebar: false }), 'local-workspace'), undefined)
  assert.equal(workspaceBadgeHost(parseHostAppearance({ enabled: false }), 'zr~aaaa1111~work'), undefined)
})
