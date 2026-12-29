// App adapter for existing Ark connections only. A managed provider never falls back to an inline key.
export function arkRequestTransport(provider, requestProvider) {
    const legacyKey = provider.modelAccess === undefined ? provider.apikey : undefined;
    if (provider.modelAccess === undefined && !legacyKey) {
        throw Object.assign(Error('请填写方舟 API Key'), { failureCategory: 'invalid_api_key' });
    }
    if (typeof requestProvider !== 'function') {
        throw Object.assign(Error('方舟请求服务不可用'), { failureCategory: 'provider_request_failed' });
    }
    if (!legacyKey) return requestProvider;
    return request => requestProvider({
        ...request, headers: { ...request.headers, Authorization: `Bearer ${legacyKey}` }
    });
}
