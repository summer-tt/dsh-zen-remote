import type { BridgeAdapter } from '../types.js'

// dsh-rewind-plugin 0.24.1 registers these buffered routes via connection.fetch.
// /rewind and /undo share the candidates picker and the v1 preview/commit flow.
export const dshRewindAdapter: BridgeAdapter = {
  plugin: 'dsh-rewind-plugin',
  versions: ['0.24.1'],
  routes: [
    '/api/dsh-rewind/candidates',
    '/api/dsh-rewind/v1/preview',
    '/api/dsh-rewind/v1/commit',
  ].map((path) => ({
    path,
    match: 'exact',
    methods: ['POST'],
    transport: 'connection-fetch',
    locator: { in: 'json-body', fields: ['sessionId'] },
  })),
}
