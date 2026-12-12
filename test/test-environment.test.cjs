'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

test('test runner isolates each file and removes temporary homes even after failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'runner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'test'))
  for (const script of ['run-tests.mjs', 'test-environment.cjs']) {
    copyFileSync(join(__dirname, '..', 'scripts', script), join(root, 'scripts', script))
  }
  for (const id of [0, 1]) {
    writeFileSync(join(root, 'test', `${id}.test.cjs`), `
      const { HOME, DSH_HOME, DSH_AGENTS_HOME, XDG_CACHE_HOME, TMPDIR, DSH_INSTALL_DIR, DSH_PROFILE, TEST_SECRET } = process.env
      require('node:fs').writeFileSync(require('node:path').join(__dirname, '${id}.json'), JSON.stringify({
        paths: [HOME, DSH_HOME, DSH_AGENTS_HOME, XDG_CACHE_HOME, TMPDIR, process.cwd()],
        inherited: { DSH_INSTALL_DIR, DSH_PROFILE, TEST_SECRET },
      }))
      process.exitCode = ${id}
    `)
  }
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'run-tests.mjs')], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, DSH_INSTALL_DIR: root, DSH_PROFILE: 'fixture', TEST_SECRET: 'fixture' },
  })
  assert.equal(run.status, 1, run.stderr)
  const paths = [0, 1].flatMap(id => {
    const result = JSON.parse(readFileSync(join(root, 'test', `${id}.json`), 'utf8'))
    assert.deepEqual(result.inherited, {})
    return result.paths
  })
  assert.equal(new Set(paths).size, 12)
  for (const path of paths) assert.equal(existsSync(path), false, path)
})
