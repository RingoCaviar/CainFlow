const arkHostname = /^ark\.[a-z0-9-]+\.volces\.com$/i;

function parseHttpUrl(value) {
    try {
        const url = new URL(value);
        if (url.protocol === 'http:' || url.protocol === 'https:') return url;
    } catch { /* Leave invalid endpoints for configuration validation. */ }
    return null;
}

export function isArkProviderEndpoint(endpoint) {
    const value = String(endpoint || '').trim();
    const url = parseHttpUrl(value.includes('://') ? value : `https://${value}`);
    return Boolean(url && arkHostname.test(url.hostname));
}

export function normalizeProviderEndpointUrl(endpoint) {
    const value = String(endpoint || '').trim();
    if (!value || value.includes('://')) return value;
    return `${isArkProviderEndpoint(value) ? 'https' : 'http'}://${value}`;
}

export function resolveArkProviderUrl(provider, path, { taskId } = {}) {
    const endpoint = normalizeProviderEndpointUrl(provider?.endpoint);
    const url = parseHttpUrl(endpoint);
    if (!url) return '';
    url.hash = '';
    if (provider?.autoComplete !== false) {
        const prefix = url.pathname.replace(/\/api\/v3(?:\/.*)?$/i, '').replace(/\/+$/, '');
        url.pathname = `${prefix}/api/v3${path}`;
    } else if (!taskId) {
        return endpoint.split('#', 1)[0];
    }
    if (taskId) {
        if (taskId === '.' || taskId === '..') throw new Error('火山方舟返回的任务 ID 无效。');
        url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodeURIComponent(taskId)}`;
    }
    return url.toString();
}
