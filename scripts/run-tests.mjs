import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'test')

const rawConcurrency = Number(process.env.ZR_TEST_CONCURRENCY)
const defaultConcurrency = Math.max(1, Math.min(os.availableParallelism(), 6))
const concurrency = Number.isFinite(rawConcurrency) && rawConcurrency >= 1
  ? Math.floor(rawConcurrency)
  : defaultConcurrency

const testFiles = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.cjs') || name.endsWith('.test.mjs'))
  .sort()
  .map((name) => join('test', name))

const extraArgs = process.argv.slice(2)
const nodeArgs = ['--test', `--test-concurrency=${concurrency}`, ...extraArgs, ...testFiles]
// DSH tools inherit the active Host's profile and Zen identity. Keep only
// the explicit fixture inputs that point to installed code, not runtime state.
const fixtureInputs = new Set(['DSH_INSTALL_DIR', 'DSH_AT_ENHANCEMENT_ENTRY'])
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  fixtureInputs.has(name) || !/^(DSH_|ZR_)/iu.test(name)))
const testHome = mkdtempSync(join(os.tmpdir(), 'dsh-zen-remote-tests-'))
try {
  env.DSH_HOME = testHome
  const testRun = spawnSync(process.execPath, nodeArgs, { cwd: root, stdio: 'inherit', env })
  if (testRun.error !== undefined) throw testRun.error
  process.exitCode = testRun.status ?? 1
} finally {
  rmSync(testHome, { recursive: true, force: true })
}

