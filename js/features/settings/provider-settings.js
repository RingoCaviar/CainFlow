import {
    getModelProviderIds,
    getResolvedProviderForModel,
    getResolvedProviderIdForModel,
    normalizeProviderEndpointUrl,
    normalizeProviderType
} from '../execution/provider-request-utils.js';

export function createProviderSettings({ ctx }) {
    const { state } = ctx;

    function getEndpointHost(endpoint) {
        const raw = String(endpoint || '').trim();
        if (!raw) return '';
        try {
            const url = new URL(normalizeProviderEndpointUrl(raw));
            return String(url.hostname || '').trim().toLowerCase().replace(/\.$/, '');
        } catch {
            return '';
        }
    }

    function getSafeProviderName(provider) {
        return String(provider?.name || '').trim() || '未命名供应商';
    }

    function isVectorEngineEndpoint(endpoint) {
        const host = getEndpointHost(endpoint);
        return host === 'vectorengine.ai' || host === 'api.vectorengine.ai' || host.endsWith('.vectorengine.ai');
    }

    function isTtapiEndpoint(endpoint) {
        const host = getEndpointHost(endpoint);
        return host === 'ttapi.org' || host === 'api.ttapi.org' || host.endsWith('.ttapi.org');
    }

    function isTtapiOpenAiEndpoint(endpoint) {
        const host = getEndpointHost(endpoint);
        return host === 'ttapi.io' || host === 'api.ttapi.io' || host.endsWith('.ttapi.io');
    }

    function getModelFetchProtocol(provider) {
        const host = getEndpointHost(provider?.endpoint);
        if (host === 'api.openai.com') return 'openai';
        if (host === 'generativelanguage.googleapis.com') return 'google';
        if (isVectorEngineEndpoint(provider?.endpoint)) return 'openai';
        if (isTtapiOpenAiEndpoint(provider?.endpoint)) return 'ttapi-openai';
        if (isTtapiEndpoint(provider?.endpoint)) return 'ttapi';
        const protocol = normalizeProviderType(provider?.type, provider, 'openai');
        return ['google', 'ttapi', 'ttapi-openai'].includes(protocol) ? protocol : 'openai';
    }

    function getModelBoundProviders(model) {
        const boundProviderIds = new Set(getModelProviderIds(model));
        return state.providers.filter((provider) => boundProviderIds.has(provider.id));
    }

    function getResolvedModelProvider(model, preferredProviderId = '') {
        return getResolvedProviderForModel(model, state.providers, preferredProviderId);
    }

    function getResolvedModelProviderId(model, preferredProviderId = '') {
        return getResolvedProviderIdForModel(model, state.providers, preferredProviderId);
    }

    return {
        getSafeProviderName,
        isVectorEngineEndpoint,
        getModelFetchProtocol,
        getModelBoundProviders,
        getResolvedModelProvider,
        getResolvedModelProviderId,
    };
}
