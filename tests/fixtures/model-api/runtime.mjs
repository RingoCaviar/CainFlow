import { configuration } from './harness.mjs';

export function fixture(protocol = 'openai-chat') {
    const catalog = configuration(protocol);
    const supported = { status: 'supported' };
    catalog.deployments[0].capabilities = { image: supported, file: supported, stream: supported,
        temperature: { ...supported, min: 0, max: 1 }, 'reasoning.effort': { ...supported, enum: ['low','high'] } };
    const authorization = { deploymentId: 'd', providerId: 'p', targets: [{ ...catalog.endpoints[0], version: 1 }] };
    const modelApi = { catalog, bindings: { p: { deploymentId: 'd', authorization } } };
    return { provider: { id: 'p', name: 'Relay', endpoint: 'https://relay.invalid' },
        model: { id: 'm', name: 'Example', modelId: catalog.deployments[0].upstreamModelId, taskType: 'chat', protocol: 'openai',
            providerId: 'p', providerModelId: 'fixture-model', protocolId: protocol,
            providerIds: ['p'], modelApi }, messages: [{ role: 'user', content: '说明' }] };
}
