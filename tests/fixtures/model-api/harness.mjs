import { createModelRegistry, createModelClient, createMockTransport } from '../../../js/features/model-api/index.js';

export const prompt = { deploymentId: 'd', messages: [{ role: 'user', content: '你好' }] };
export const ids = { executionId: 'run', requestId: 'req' };
export const tools = [{ name: 'read', parameters: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } }];
export const event = data => 'data: ' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n\n';

export function configuration(protocolId = 'openai-chat') {
    const encodes = ['chat', 'instructions', 'stream', 'tools', 'image', 'audio', 'video', 'file',
        'search.web', 'search.images', 'temperature', 'topP', 'maxOutputTokens',
        'reasoning.effort', 'reasoning.enabled', 'json', 'json_schema'];
    return {
        schemaVersion: 1, protocols: [{ id: protocolId, encodes }],
        endpoints: [{ id: 'e', protocolId, providerId: 'p', url: 'https://relay.invalid/unusual/route' }],
        deployments: [{ id: 'd', providerId: 'p', upstreamModelId: 'Alias.01', profileId: 'builtin/generic-chat',
            endpointIds: ['e'], defaultEndpointId: 'e' }],
        models: [{ id: 'm', deploymentIds: ['d'] }]
    };
}

export function harness(reply, { catalog = configuration(), adapters, split = 7 } = {}) {
    const captured = [];
    const transport = createMockTransport(packet => {
        captured.push(packet);
        const payload = typeof reply === 'function' ? reply(packet) : reply;
        const stream = typeof payload === 'string';
        const bytes = new TextEncoder().encode(stream ? payload : JSON.stringify(payload));
        return { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
            chunks: Array.from({ length: Math.ceil(bytes.length / split) }, (_, i) => bytes.slice(i * split, (i + 1) * split)) };
    });
    const registry = createModelRegistry(catalog);
    const client = createModelClient({ registry, transport, adapters });
    const contextFor = id => {
        const deployment = catalog.deployments.find(d => d.id === id);
        return { authorization: { deploymentId: id, providerId: deployment.providerId,
            targets: catalog.endpoints.filter(e => deployment.endpointIds.includes(e.id))
                .map(({ id, protocolId, url }) => ({ id, protocolId, url, version: 1 })) } };
    };
    return { captured, client, transport, registry, contextFor, context: contextFor(catalog.deployments[0].id) };
}
