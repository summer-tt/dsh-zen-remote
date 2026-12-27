'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')

const strip = (block) => block.replace(/\/\*[\s\S]*?\*\//g, '')
const norm = (s) => s.replace(/\s+/g, ' ').trim()
const ESC = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Core rc.2 nests the control row under `_card`; rc.4 inserts `ordinaryDraft`.
// Descending through `_card` covers both; row-level rules and ::before add
// `:has(> [class$="_tools"])` so plugin `_row` descendants cannot match.
const CARD_ROW = '[class$="_card"] [class$="_row"]'
const ROW = `[data-slot="conversation.composer.bar"] ${CARD_ROW}`
const HAS_TOOLS = ':has(> [class$="_tools"])'
const ROOT = '[data-slot="conversation.composer.bar"] > [class$="_root"]'
const DOCK = '[class$="_dock"]'
const METER = `${DOCK} > span[class$="_root"]`
const RING_GATE = ':has(> [class$="_dock"] > span[class$="_root"]'
const SLOT = '[data-slot="conversation.composer.dock"]'
const TRAILING = ':is([class$="_trailing"], [class*="_trailing "])'
const STD = `${ROW} > ${TRAILING} > [class$="_standardControls"]`
const MODEL = `${STD} > [data-slot="conversation.input.model"] > *:not([data-mobile-nav])`

let sheet
const getCss = async () => {
  if (sheet === undefined) {
    sheet = (await import('../src/client/styles/composer.css.ts')).COMPOSER_CSS
  }
  return sheet
}

const phoneOf = (composer) => {
  const start = composer.indexOf('@media (max-width: 767px) {')
  const end = composer.indexOf('@media (min-width: 768px)')
  assert.ok(start !== -1 && end > start, 'phone media block boundaries missing')
  return strip(composer.slice(start, end))
}

test('message gutters and paragraph typography exclude the Lexical composer scrollport', async () => {
  const { LAYOUT_CSS } = await import('../src/client/styles/layout.css.ts')
  const rules = strip(LAYOUT_CSS).split('\n').filter(line => line.includes('[class$="_scroll"]:has(p)'))
  assert.equal(rules.length, 4)
  for (const rule of rules) assert.ok(rule.includes(':not(:has([data-composer-input]))'), rule)
  const phone = norm(phoneOf(await getCss()))
  assert.ok(phone.includes('[data-composer-input] { padding-left: 12px !important; }'))
  assert.ok(phone.includes('[data-composer-input] + [class$="_placeholder"] { left: 12px !important; }'))
})

const mediaBlock = (composer, query) => {
  const start = composer.indexOf(query)
  assert.ok(start !== -1, `missing media block: ${query}`)
  const open = composer.indexOf('{', start)
  let depth = 0
  for (let i = open; i < composer.length; i++) {
    if (composer[i] === '{') depth += 1
    else if (composer[i] === '}') {
      depth -= 1
      if (depth === 0) return strip(composer.slice(open + 1, i))
    }
  }
  assert.fail(`unclosed media block: ${query}`)
}

// Same split-on-`}` shape as the dock test below; enough for flat phone rules
// without a general CSS parser.
const ruleBlocks = (css) => strip(css).split('}').map(chunk => {
  const at = chunk.lastIndexOf('{')
  if (at === -1) return null
  return { selector: norm(chunk.slice(0, at)), body: chunk.slice(at + 1) }
}).filter(Boolean)
const findRule = (css, match) => ruleBlocks(css).find(({ selector, body }) => match(selector, body))
const hasRule = (css, match) => findRule(css, match) !== undefined
const declsFor = (css, selector) => {
  const match = new RegExp(`${ESC(norm(selector))}\\s*\\{([^}]*)\\}`).exec(strip(css))
  assert.ok(match, `missing CSS rule for ${norm(selector)}`)
  return match[1]
}

test('composer dock lines: every full-width entry claims order 1..4 and gates flex-wrap', async () => {
  const composer = await getCss()
  const FULL_WIDTH = [
    ['data-testid="todo-panel"', 1],
    ['data-goal-bar', 2],
    ['data-queue-dock', 3],
    ['data-offline-outbox', 3],
    ['data-mobile-nav="attach-chips"', 4],
  ]

  for (const [marker, order] of FULL_WIDTH) {
    const legacySel = `[data-slot="conversation.input.dock"] > [${marker}]`
    const itemSel = `[data-slot="conversation.input.dock"] > [data-slot-item] > [${marker}]`
    const rule = strip(composer).split('}').find(block => {
      const [selectors, body] = block.split('{')
      const list = selectors.split(',').map(s => s.trim())
      return list.includes(legacySel) && list.includes(itemSel) && body?.includes('flex: 1 0 100%')
    })
    assert.ok(rule, `the dual-gen dock rule for [${marker}] must exist`)
    const decls = rule.split('{')[1]
    assert.match(decls, /flex: 1 0 100% !important;/)
    assert.match(decls, new RegExp(`order: ${order} !important;`))
  }

  assert.match(
    strip(composer),
    /\[data-slot="conversation\.input\.dock"\] > :where\(:not\(\[data-slot-item\]\)\),\s*\[data-slot="conversation\.input\.dock"\] > :where\(\[data-slot-item\]\) > \*/,
    'dock pill cage must wrap [data-slot-item] in :where() so specificity stays (0,1,0)',
  )

  const gate = /\[data-slot="conversation\.input\.dock"\]:has\(([^)]*)\) \{\s*flex-wrap: wrap/.exec(composer)
  assert.ok(gate, 'the wrap gate must exist')
  for (const [marker] of FULL_WIDTH) {
    assert.ok(gate[1].includes(marker), `wrap gate missing [${marker}]`)
  }
})

test('phone composer removes empty dock spacing and keeps outbox controls clear of chip clipping', async () => {
  const composer = await getCss()
  const phone = strip(composer.slice(composer.indexOf('@media (max-width: 767px)'), composer.indexOf('@media (min-width: 768px)')))
  const dock = '[data-slot="conversation.input.dock"]'

  assert.match(phone, new RegExp(`${ESC(dock)}:empty\\s*\\{[^}]*display: none !important`))
  assert.match(phone, new RegExp(`${ESC(dock)}:has\\(\\[data-offline-outbox\\]\\)\\s*\\{[^}]*margin-inline: var\\(--dsh-composer-side-clearance`))
  const outbox = new RegExp(`${ESC(dock)} > \\[data-slot-item\\] > \\[data-offline-outbox\\]\\s*\\{([^}]*)\\}`).exec(phone)
  assert.ok(outbox)
  assert.match(outbox[1], /max-width:\s*none\s*!important/)
  assert.match(outbox[1], /max-height:\s*none\s*!important/)
  assert.match(outbox[1], /overflow:\s*visible\s*!important/)
  assert.match(phone, new RegExp(`${ESC(dock)} > \\[data-slot-item\\] > \\[data-offline-outbox\\]\\s*\\{[^}]*border-radius: var\\(--dsw-radius-panel\\) !important`))
})

test('phone composer groups separate Stop, ContextMeter and primary action without changing old Core', async () => {
  const phone = phoneOf(await getCss())
  // rc.2 marks the second action with aria-busy instead of the rc.4 data attribute.
  const primary = ':is([data-composer-primary-action], button[class$="_primary"][aria-busy])'
  const stop = `button[class$="_primary"]:not(${primary})`
  const dualActions = `${stop} ~ ${primary}`
  const cases = [
    [`${ROW}:has(> ${TRAILING} > ${dualActions})::before`, undefined, '0'],
    [`${ROW} > ${TRAILING}:has(> ${dualActions}) > ${stop}`, 5, 'auto'],
    [`${ROW} > ${TRAILING}:has(> ${dualActions}) > ${primary}`, undefined, '0'],
  ]
  const blocks = ruleBlocks(phone)
  for (const [selector, order, margin] of cases) {
    const suffix = selector.slice(ROW.length)
    const accepted = [`${ROW}${suffix}`, `${ROW}${HAS_TOOLS}${suffix}`].map(norm)
    const rule = blocks.find(({ selector: actual }) => accepted.some(s => actual.includes(s)))
    assert.ok(rule, `missing phone layout rule for ${selector}`)
    if (order !== undefined) assert.match(rule.body, new RegExp(`order:\\s*${order}`))
    assert.match(rule.body, new RegExp(`margin-left:\\s*${margin}`))
  }
})

test('composer row gap: model seat drops margin-right:auto, trailing/ring owns the gap, ContextMeter lifts to dock', async () => {
  const phone = phoneOf(await getCss())

  assert.doesNotMatch(declsFor(phone, MODEL), /margin-right:\s*auto/)
  assert.ok(findRule(phone, (sel, body) =>
    sel.includes(norm(`${ROW} > ${TRAILING} > [class$="_primary"]`)) && /margin-left:\s*auto/.test(body)))

  assert.ok(findRule(phone, (sel, body) =>
    sel.includes('> [class$="_dock"] > span[class$="_root"]') &&
    sel.includes(`${TRAILING} > [class$="_primary"]`) &&
    /margin-left:\s*0/.test(body)), 'the lifted ring must clear send margin-left')

  const spacer = findRule(phone, (sel, body) =>
    sel.includes(RING_GATE) &&
    sel.includes(`${HAS_TOOLS}::before`) &&
    /content:\s*['"]{2}/.test(body))
  assert.ok(spacer, 'the lifted ring must reserve its 30px seat in the control row before send')
  assert.match(spacer.body, /order:\s*6\b/)
  assert.match(spacer.body, /flex:\s*0 0 30px\b/)
  assert.match(spacer.body, /margin-left:\s*auto\b/)
})

test('phone ContextMeter falls back to right:8px when the composer has no primary button', async () => {
  const phone = phoneOf(await getCss())
  const fallback = findRule(phone, (sel, body) =>
    sel.includes(norm(`:not(:has(${TRAILING} > button[class$="_primary"]))`)) &&
    sel.includes(METER) &&
    /right:\s*8px/.test(body))
  assert.ok(fallback, 'without any primary button the ring must align to right:8px instead of 45px over the model')
})

test('composer row shrink: modes does not shrink, model seat matches any plugin root and truncates', async () => {
  const composer = await getCss()
  const section = composer.slice(composer.indexOf('--- 1. flatten the two official groups'))
  assert.ok(section.length > 0)

  const modesRule = new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\] > \\[class\\$="_modes"\\] \\{([\\s\\S]*?)\\n  \\}`).exec(section)
  assert.ok(modesRule)
  const modes = strip(modesRule[1])
  assert.match(modes, /flex: 0 0 auto !important;/)
  assert.doesNotMatch(modes, /flex: 0 1/)
  assert.doesNotMatch(modes, /min-width: 0/)

  const modelRule = new RegExp(`${ESC(MODEL)} \\{([\\s\\S]*?)\\n  \\}`).exec(section)
  assert.ok(modelRule)
  const model = strip(modelRule[1])
  assert.match(model, /flex: 0 1 /)
  assert.match(model, /min-width: 0 !important;/)

  assert.match(composer, /\[data-slot="conversation\.input\.model"\] > \*/)
  assert.doesNotMatch(composer, /\[data-slot="conversation\.input\.model"\] > \[class\$="_root"\]/)
  assert.match(composer, new RegExp(`${ESC(MODEL)} > button \\{[^}]*text-overflow: ellipsis !important;`))
  assert.match(composer, new RegExp(`${ESC(MODEL)} > \\[class\\$="_trigger"\\],\\s*${ESC(MODEL)} > button \\{`))
  assert.match(section, /flex-wrap: nowrap !important;/)
})

test('#31 attach restore: phone block hides the second official _add paperclip (< 768px only)', async () => {
  const composer = await getCss()
  const phoneStart = composer.indexOf('@media (max-width: 767px)')
  const phoneEnd = composer.indexOf('@media (min-width: 768px)')
  assert.ok(phoneStart !== -1 && phoneEnd !== -1 && phoneStart < phoneEnd)
  assert.match(
    composer.slice(phoneStart, phoneEnd),
    new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\] > button\\[class\\$="_add"\\]:nth-of-type\\(2\\)\\s*\\{[^}]*display: none !important`),
  )
})

test('narrow phone composer gives the toolbar a full first row when plan or dual actions fill the row', async () => {
  const narrow = mediaBlock(strip(await getCss()), '@media (max-width: 420px)')
  assert.match(narrow, /\[data-slot="conversation\.input\.plan"\]\s+button/, 'narrow layout must cover the plan button')
  assert.match(narrow, /button\[class\$="_primary"\]/)
  assert.ok(narrow.includes('~'), 'narrow layout must also cover separate Stop + primary actions')
  assert.match(narrow, /\[class\$="_tools"\]:not\(\[hidden\]\)/, 'narrow layout must only apply while _tools is visible')

  const blocks = ruleBlocks(narrow)
  assert.ok(blocks.find(({ selector, body }) =>
    selector.includes('[class$="_row"]') && /flex-wrap:\s*wrap/.test(body)), 'narrow composer row must wrap')
  assert.ok(blocks.find(({ selector, body }) =>
    selector.includes('[class$="_tools"]') && /flex:\s*0 0 100%/.test(body)), '_tools must take the full first row')
  assert.ok(blocks.find(({ selector, body }) =>
    selector.includes('conversation.input.model') && /flex:\s*1 1 52px/.test(body)), 'model seat must flex 1 1 52px on the controls row')
})

test('voice input activity: respects [hidden] on _tools/_standardControls, orders _activity, and expands _activityExpanded cleanly', async () => {
  const composer = await getCss()
  const phoneStart = composer.indexOf('@media (max-width: 767px)')
  const phoneEnd = composer.indexOf('@media (min-width: 768px)')
  const phone = strip(composer.slice(phoneStart, phoneEnd))

  assert.match(phone, new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\]:not\\(\\[hidden\\]\\)`))
  assert.match(phone, new RegExp(`${ESC(STD)}:not\\(\\[hidden\\]\\)`))
  assert.doesNotMatch(phone, new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\],`))
  assert.doesNotMatch(phone, new RegExp(`${ESC(STD)}\\s*\\{`))

  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)},`))
  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_activity"\\]:empty\\s*\\{\\s*display: none !important;`))
  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_activity"\\]\\s*\\{[^}]*order: 5 !important;`))
  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_activityExpanded"\\]\\s*\\{[^}]*order: 1 !important;[^}]*flex: 1 1 auto !important;`))

  assert.ok(findRule(phone, (sel, body) =>
    sel.includes(':has([class$="_activityExpanded"])') &&
    sel.includes(METER) &&
    /display:\s*none/.test(body)), 'expanded voice activity must hide the lifted ring')

  assert.ok(findRule(phone, (sel, body) =>
    sel.includes(':has([class$="_activityExpanded"])') &&
    sel.includes(`[class$="_row"]${HAS_TOOLS}::before`) &&
    /display:\s*none/.test(body)), 'expanded voice activity must hide the ring spacer')

  assert.ok(findRule(phone, (sel, body) =>
    sel.includes(':has([class$="_activityExpanded"])') &&
    sel.includes(`${TRAILING} > [class$="_primary"]`) &&
    /margin-left:\s*0/.test(body)), 'expanded voice activity must keep send at the right edge')

  assert.ok(!hasRule(phone, (sel, body) =>
    sel.includes(':has([class$="_activityExpanded"])') &&
    /\[class\$="_dock"\]\s*$/.test(sel) &&
    /display:\s*none/.test(body)), 'expanded voice activity must not hide the shared composer dock')
})

test('phone composer overlays only the Core ContextMeter ring; shared dock and plugin buttons stay below the card', async () => {
  const composer = await getCss()
  const phone = phoneOf(composer)

  // Only the Core ring (dock direct child span._root with the _trigger button)
  // gates the ring seat; plugin dock buttons alone must never trigger it.
  assert.doesNotMatch(composer, /:has\(> \[class\$="_dock"\] button\)/)
  assert.ok(phone.includes(RING_GATE), 'ring gate must target the dock direct child span._root')
  assert.ok(!hasRule(phone, (sel) => sel.includes(`${DOCK} button`)), 'no phone rule may target arbitrary dock buttons')

  const dock = declsFor(phone, `${ROOT} > ${DOCK}`)
  assert.match(dock, /position:\s*relative/)
  assert.match(dock, /min-height:\s*0/)
  assert.match(dock, /padding-top:\s*0/)
  assert.match(dock, /width:\s*100%/)
  assert.match(dock, /max-width:\s*[^;]+/)
  assert.match(dock, /gap:\s*12px/)
  assert.doesNotMatch(dock, /grid-area|position:\s*absolute|display:\s*(?:none|contents|grid)/)

  const ring = findRule(phone, (sel, body) =>
    /\[class\$="_dock"\] > span\[class\$="_root"\](?::has\([^)]*\))?\s*$/.test(sel) &&
    /position:\s*absolute/.test(body))
  assert.ok(ring, 'only the direct child ContextMeter ring may be absolutely positioned')
  assert.match(ring.body, /bottom:\s*calc\(100%\s*\+\s*8px\)/)
  assert.match(ring.body, /right:\s*45px/)
  assert.match(ring.body, /height:\s*32px/)

  const labelHides = ruleBlocks(phone).filter(({ selector }) => /button\[class\$="_trigger"\]\s*>\s*span/.test(selector))
  assert.ok(labelHides.length > 0, 'the ContextMeter trigger label must stay hidden')
  for (const rule of labelHides) {
    assert.match(rule.selector, /\[class\$="_dock"\] > span\[class\$="_root"\]/)
    assert.match(rule.body, /display:\s*none/)
  }

  // Shared dock stays visible: section 8 may hide only official stats markers.
  const hiddenEntries = ruleBlocks(phone).filter(({ selector, body }) => selector.includes(SLOT) && /display:\s*none/.test(body))
  assert.ok(hiddenEntries.length > 0)
  for (const rule of hiddenEntries) {
    assert.match(rule.selector, /data-composer-stats?/)
    assert.doesNotMatch(rule.selector, /\[class\$="_root"\]/)
  }
  assert.ok(!hasRule(phone, (sel, body) =>
    /\[class\$="_dock"\]\s*$/.test(sel) && /display:\s*none/.test(body)), 'shared dock must stay in flow')

  // Core rc.4 wraps the row in ordinaryDraft; row-level rules gate on _tools.
  assert.doesNotMatch(phone, /\[class\$="_card"\]\s*>\s*\[class\$="_row"\]/)
  assert.ok(phone.includes(norm(`${ROW}${HAS_TOOLS} {`)), 'row-level rules must gate on :has(> _tools)')
  assert.doesNotMatch(phone, new RegExp(`${ESC(ROW)}\\s*\\{`))

  // New dock/ring rules live only inside the phone block.
  const outside = strip(composer.slice(0, composer.indexOf('@media (max-width: 767px) {'))) +
    strip(composer.slice(composer.indexOf('@media (min-width: 768px)')))
  assert.doesNotMatch(outside, /\[class\$="_dock"\]|conversation\.composer\.dock/)
})
