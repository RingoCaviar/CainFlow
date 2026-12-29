import { protocolCatalog, createModelTransport, createHttpBridge, executeBoundChat } from '../model-api/index.js';
export { planBoundChat, resolveProviderSelection, canUseBoundModel, canUseProviderModel, boundThinking } from '../model-api/index.js';

const delivered = new EventTarget();
export function onModelDelivery(listener) {
    delivered.addEventListener('delivered', event => listener(event.detail));
}

export function modelDelivery(model, provider) {
    if (!model?.providerModelId) return;
    const version = protocolCatalog.get(model.protocolId)?.version;
    const success = { time: Date.now(), version, connection: provider.connectionVersion, protocolId: model.protocolId };
    return { id: model.id, providerId: provider.id, success };
}

export function recordModelDelivery(model, provider) {
    const detail = modelDelivery(model, provider);
    if (detail) delivered.dispatchEvent(new CustomEvent('delivered', { detail }));
}

export async function runBoundChat(plan, { fetchRef, transport, ...options } = {}) {
    return executeBoundChat(plan, { ...options, onDelivery: recordModelDelivery,
        transport: transport ?? createModelTransport(createHttpBridge(fetchRef)) });
}
