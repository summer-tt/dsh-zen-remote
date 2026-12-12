'use strict'

// node --test preloads this once per file. The parent removes the whole tree
// after all workers exit, including files left by failed or killed workers.
if (process.env.NODE_TEST_CONTEXT) {
  const { mkdirSync, mkdtempSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'worker-'))
  function directory(name) {
    const path = join(root, name)
    mkdirSync(path)
    return path
  }
  const home = directory('home')
  const temp = directory('tmp')
  Object.assign(process.env, {
    HOME: home, DSH_HOME: directory('dsh'), DSH_AGENTS_HOME: directory('agents'),
    TMPDIR: temp, XDG_CACHE_HOME: directory('cache'),
    ...(process.platform === 'win32' && { USERPROFILE: home, TEMP: temp, TMP: temp }),
  })
  process.chdir(directory('work'))
}
