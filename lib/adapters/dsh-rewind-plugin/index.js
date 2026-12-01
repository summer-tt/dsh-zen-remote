// Both releases implement the same three buffered v1 routes and request shapes.
// Keep the original bridge identity for clients still on 0.24.1.
// /rewind and /undo share the candidates picker and the v1 preview/commit flow.
export const dshRewindAdapter = {
    plugin: 'dsh-rewind-plugin',
    versions: ['0.24.1', '0.25.0'],
    bridgeVersion: '0.24.1',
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
};
//# sourceMappingURL=index.js.map