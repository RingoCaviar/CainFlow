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

function getBaseEndpoint(endpoint) {
    return normalizeProviderEndpointUrl(endpoint).replace(/\/+$/, '');
}

function normalizeGoogleAutoCompleteBase(base) {
    return String(base || '').replace(/\/(?:v\d+(?:beta)?)(?:\/models(?:\/.*)?)?$/i, '');
}

function normalizeOpenAiAutoCompleteBase(base) {
    const cleaned = String(base || '').replace(/\/(?:chat\/completions|images\/(?:generations|edits)|responses|video\/(?:create|query)|videos(?:\/[^/?#]+(?:\/content)?)?)\/?$/i, '');
    if (!cleaned) return '';
    if (/\/v\d+$/i.test(cleaned)) return cleaned;
    return `${cleaned}/v1`;
}

function normalizeUnifiedVideoBase(base) {
    const cleaned = String(base || '')
        .replace(/\/(?:v\d+\/video\/(?:create|query)|video\/(?:create|query))\/?$/i, '')
        .replace(/\/+$/, '');
    return cleaned;
}

function normalizeDoubaoVideoBase(base) {
    return String(base || '')
        .replace(/\/(?:volc\/v1\/contents\/generations\/tasks(?:\/[^/?#]+)?|api\/v3\/contents\/generations\/tasks(?:\/[^/?#]+)?|v1\/video\/(?:create|query)|v1\/videos(?:\/[^/?#]+(?:\/content)?)?)\/?$/i, '')
        .replace(/\/+$/, '');
}

function normalizeTtapiBase(base) {
    return String(base || '')
        .replace(/\/gemini\/image\/generate\/?$/i, '')
        .replace(/\/+$/, '');
}

export function normalizeAutoCompleteBase(endpoint, protocol = '') {
    const base = getBaseEndpoint(endpoint);
    if (!base) return '';
    if (protocol === 'google') return normalizeGoogleAutoCompleteBase(base);
    if (protocol === 'openai' || protocol === 'ttapi-openai' || protocol === 'veo-openai' || protocol === 'newapi-image-async') return normalizeOpenAiAutoCompleteBase(base);
    if (protocol === 'ttapi') return normalizeTtapiBase(base);
    if (protocol === 'veo-unified') return normalizeUnifiedVideoBase(base);
    if (protocol === 'doubao-video') return normalizeDoubaoVideoBase(base);
    return base;
}
