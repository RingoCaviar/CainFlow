export function catalog() {
    const ids = ['b', 'a', 'c'];
    const capabilities = {
        temperature: { status: 'supported', min: 0, max: 2, default: 1 },
        'reasoning.enabled': { status: 'supported' },
        'reasoning.effort': { status: 'supported', enum: ['low', 'high'] },
        'vendor.flag': { status: 'supported' }
    };
    return {
        schemaVersion: 1,
        extensions: { 'vendor.flag': 'boolean' },
        profiles: [
            { id: 'user/series', revision: 1, parent: 'builtin/generic-chat', capabilities },
            { id: 'user/model', revision: 1, parent: 'user/series', capabilities: {
                'reasoning.effort': { enum: ['high'] }
            }, overrides: { temperature: { max: 1.8 } } }
        ],
        protocols: [{ id: 'mock', encodes: ['chat', 'search.web', 'temperature', 'reasoning.enabled',
            'reasoning.effort', 'vendor.flag', 'stream'] }],
        endpoints: [...ids, 'alt'].map(id => ({
            id, providerId: id === 'alt' ? 'b' : id, protocolId: 'mock', url: 'https://' + id + '.invalid/chat',
            limits: { 'search.web': { status: id === 'alt' ? 'supported' : 'unknown' },
                temperature: { max: 1.5 } }
        })),
        deployments: ids.map(id => ({
            id, providerId: id, upstreamModelId: 'UPSTREAM-01', profileId: 'user/model',
            endpointIds: id === 'b' ? ['b', 'alt'] : [id], defaultEndpointId: id,
            capabilities: { temperature: { default: 0.5 } }
        })),
        models: [{ id: 'logical', deploymentIds: ids }]
    };
}
