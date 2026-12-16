'use strict'

const { GATEWAY, gatewayEnv } = require('../util.cjs')

// Run as the disposable Host, then preload in its real gateway. Forward the
// worker's extra pipe as gateway stdin so killing just the Host leaves it open.
if (require.main === module) {
  const { spawn } = require('node:child_process')
  const child = spawn(process.execPath, ['--require', __filename, GATEWAY], {
    env: gatewayEnv(process.env.DSH_HOME, {
      LAN_GATE_PORT: '0', LAN_GATE_TARGET_PORT: '0', LAN_GATE_ORPHAN_CHECK_MS: process.argv[2],
    }),
    stdio: [3, 1, 2],
  })
  process.stdout.write(`[fixture] spawned ${child.pid}\n`)
} else if (process.argv[1] === GATEWAY) {
  // EOF means the worker is cleaning up or has itself disappeared. Use a
  // distinct status so this can never satisfy the natural-exit assertion.
  const stop = () => process.exit(86)
  process.stdin.on('end', stop).on('error', stop).resume()
  process.stdin.unref?.()
  process.on('exit', code => require('node:fs').writeSync(1, `[fixture] exited ${process.pid} ${code}\n`))
}
