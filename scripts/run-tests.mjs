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
  .map((name) => join(testDir, name))

const extraArgs = process.argv.slice(2)
const setup = join(root, 'scripts', 'test-environment.cjs')
const nodeArgs = ['--require', setup, '--test', `--test-concurrency=${concurrency}`, ...extraArgs, ...testFiles]
// Only opt in to installed code fixtures explicitly, never inherit the active Host.
const env = { NO_PROXY: '*', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG', 'TZ']) {
  if (process.env[key]) env[key] = process.env[key]
}
if (process.env.ZR_TEST_DSH_INSTALL_DIR) env.DSH_INSTALL_DIR = process.env.ZR_TEST_DSH_INSTALL_DIR
if (process.env.DSH_AT_ENHANCEMENT_ENTRY) env.DSH_AT_ENHANCEMENT_ENTRY = process.env.DSH_AT_ENHANCEMENT_ENTRY
// Reserve space for per-worker directories and CLI sockets (104 bytes on macOS).
const tmp = os.tmpdir()
const base = process.platform !== 'win32' && Buffer.byteLength(tmp) > 32 ? '/tmp' : tmp
const testHome = mkdtempSync(join(base, 'zr-'))
try {
  Object.assign(env, { HOME: testHome, TMPDIR: testHome })
  if (process.platform === 'win32') Object.assign(env, { USERPROFILE: testHome, TEMP: testHome, TMP: testHome })
  const testRun = spawnSync(process.execPath, nodeArgs, { cwd: testHome, stdio: 'inherit', env })
  if (testRun.error !== undefined) throw testRun.error
  process.exitCode = testRun.status ?? 1
} finally {
  rmSync(testHome, { recursive: true, force: true })
}

