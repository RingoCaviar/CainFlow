import { createHttpBridge, createModelTransport, sendAuthorizedRequest } from '../model-api/index.js';
export { linkModelDiagnostics, checkProviderConnection, providerConnection, isUncertainDelivery,
    parseMediaResponse, mediaResponseFailure, checkMediaRejection, saveMediaResponse } from '../model-api/index.js';

// Local callers supply fetchRef. Web and the saved-canvas worker supply their own transport.
export async function requestAccess(provider, url, operation, options, fetchRef, transport) {
    return sendAuthorizedRequest(transport ?? createModelTransport(createHttpBridge(fetchRef)), provider, url, operation, options);
}

// A node attempt has its own signal. Count only creation, after local validation and encoding.
// Sending to the bridge does not guarantee that the provider accepted the request.
const generationDispatches = new WeakSet();
export const wasGenerationSent = signal => generationDispatches.has(signal);

export function requestMedia(fetchRef, provider, url, operation, options, transport) {
    if (!provider?.modelAccess) throw new Error('请在设置中检查供应商连接和协议。');
    const signal = options?.signal;
    if (transport) {
        const tracked = operation === 'create' && signal ? {
            direct: transport.direct,
            open(plan, attempt) {
                if (!signal.aborted) generationDispatches.add(signal);
                return transport.open(plan, attempt);
            }
        } : transport;
        return requestAccess(provider, url, operation, options, fetchRef, tracked);
    }
    if (operation !== 'create' || !signal) return requestAccess(provider, url, operation, options, fetchRef);
    return requestAccess(provider, url, operation, options, (...args) => {
        const response = (fetchRef ?? globalThis.fetch)(...args);
        if (!signal.aborted) generationDispatches.add(signal);
        return response;
    });
}

export function savedMediaRequester(provider, requestProvider, transport, model, executionId = crypto.randomUUID()) {
    const selectedProtocol = model?.protocolId;
    if (!model?.providerModelId || provider?.id !== model.providerId || !selectedProtocol || !provider.modelAccess) {
        throw new Error('请在设置中检查供应商连接和协议。');
    }
    if (!transport) throw new Error('缺少模型网关。');
    return request => requestAccess(provider, request.url,
        request.method === 'POST' ? 'create' : request.operation === 'poll' ? 'poll' : 'download',
        { ...request, executionId, selectedProtocol }, undefined, transport);
}
