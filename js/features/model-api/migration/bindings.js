import { isRecord, nonBlank } from '../contracts/values.js';

const families = new Map([
    ['openai', 'openai-chat'], ['ark-chat', 'openai-chat'], ['responses', 'openai-responses'],
    ['ark-responses', 'openai-responses'], ['google', 'google-generate-content']
]);
const names = new Map([
    ['temperature', 'temperature'], ['top_p', 'topP'], ['max_tokens', 'maxOutputTokens'],
    ['reasoning_effort', 'reasoning.effort'], ['enable_thinking', 'reasoning.enabled']
]);
const features = new Map([
    ['imageInput', 'image'], ['videoInput', 'video'], ['audioInput', 'audio'], ['fileInput', 'file'],
    ['stream', 'stream'], ['tools', 'tools'], ['jsonSchema', 'json_schema']
]);

export function convertParameters(source, issue) {
    const result = {};
    if (source === undefined) return result;
    if (!isRecord(source)) {
        issue('invalid_parameters');
        return result;
    }
    for (const [key, value] of Object.entries(source)) {
        const name = names.get(key);
        if (!name) {
            issue(/^(messages|input|contents|model|stream|authorization|headers|api_?key|endpoint|url)$/i.test(key)
                ? 'reserved_parameter' : 'unknown_parameter');
            continue;
        }
        const valid = name === 'reasoning.effort' ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(value)
            : name === 'reasoning.enabled' ? typeof value === 'boolean'
            : name === 'maxOutputTokens' ? Number.isSafeInteger(value) && value > 0 : Number.isFinite(value);
        if (valid) result[name] = value;
        else issue('invalid_parameter');
    }
    return result;
}

function address(raw) {
    if (!nonBlank(raw) || !URL.canParse(raw) || /[?#\\\s]/.test(raw)) return;
    const url = new URL(raw);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return raw;
}

function convertEndpoints(provider, model, id) {
    const raw = address(provider.endpoint);
    if (!raw || (provider.autoComplete !== undefined && typeof provider.autoComplete !== 'boolean')) return;
    const { protocol, modelId } = model;
    let protocolId = families.get(protocol);
    let url = raw;
    if (provider.autoComplete !== false) {
        let base = raw.replace(/\/+$/, '');
        const path = protocolId === 'openai-chat' ? '/chat/completions' : '/responses';
        if (protocol === 'google') {
            base = base.replace(/\/v\d+(?:beta)?(?:\/models(?:\/.*)?)?$/i, '');
            url = base + '/v1beta/models/' + encodeURIComponent(modelId) + ':generateContent';
        } else if (protocol.startsWith('ark-')) {
            url = base.replace(/\/api\/v3(?:\/.*)?$/i, '') + '/api/v3' + path;
        } else {
            base = base.replace(/\/(?:chat\/completions|responses|images\/(?:generations|edits))$/i, '');
            url = base + (/\/v\d+$/i.test(base) ? '' : '/v1') + path;
        }
    } else if (protocol === 'openai' && /\/responses\/?$/i.test(raw)) {
        protocolId = 'openai-responses';
    }
    const endpoints = [{ id: id + '/primary', providerId: provider.id, protocolId, url }];
    if (protocolId === 'openai-chat' && provider.responsesEndpoint) {
        const extra = address(provider.responsesEndpoint);
        if (!extra || extra === url) return;
        endpoints.push({ id: id + '/responses', providerId: provider.id, protocolId: 'openai-responses', url: extra });
    }
    if (protocol.startsWith('ark-')) {
        for (const endpoint of endpoints) endpoint.encoding = { variant: 'ark' };
    }
    return endpoints;
}

export function restoreProviderSelection(node, models) {
    if (!node?.apiConfigId || !Array.isArray(models)) return node;
    const task = { TextChat: 'chat', ImageGenerate: 'image', VideoGenerate: 'video', ArkInference: 'inference' }[node.type];
    const candidates = models.filter(m => (!task || m.taskType === task) && m.providerModelId && Array.isArray(m.imports) &&
        m.imports.some(original => original.id === node.apiConfigId &&
            (node.providerId ? m.providerId === node.providerId : original.single)));
    if (candidates.length !== 1) return node;
    const model = candidates[0];
    const result = { ...node, apiConfigId: model.id, providerId: model.providerId };
    const old = model.imports.find(original => original.id === node.apiConfigId).deploymentId;
    const deployment = model.modelApi?.bindings?.[model.providerId]?.deploymentId;
    if (deployment && old && node.modelDrafts?.[old] && !node.modelDrafts[deployment]) {
        result.modelDrafts = { ...node.modelDrafts, [deployment]: node.modelDrafts[old] };
    }
    return result;
}

export function restoreTextDraft(node, models) {
    node = restoreProviderSelection(node, models);
    if (node?.type !== 'TextChat' || node.modelDrafts) return node;
    const model = models?.find(m => m.id === node.apiConfigId);
    const providerId = node.providerId || (model?.providerIds?.length > 1 ? '' : model?.providerIds?.[0] || model?.providerId);
    const id = model?.modelApi?.bindings?.[providerId]?.deploymentId;
    if (!id) return node;
    const params = { ...node.customParams };
    for (const key of ['temperature', 'max_tokens', 'reasoning_effort', 'top_p', 'enable_thinking']) {
        if (node[key] !== undefined) params[key] = node[key];
    }
    const values = convertParameters(params, () => {});
    return Object.keys(values).length ? { ...node, modelDrafts: { [id]: values } } : node;
}

export function bindingId(modelId, providerId) {
    return 'legacy/' + encodeURIComponent(modelId) + '/' + encodeURIComponent(providerId);
}

function convertModel(model, issue) {
    if (!families.has(model.protocol)) issue('unsupported_protocol');
    if (model.protocolVariant || model.protocolOverrides || model.variant || model.profileId) issue('unsupported_variant');
    if (!nonBlank(model.modelId)) issue('missing_upstream_model');
    const capabilities = {};
    if (model.capabilities !== undefined && !isRecord(model.capabilities)) issue('invalid_capabilities');
    for (const [key, value] of Object.entries(model.capabilities ?? {})) {
        if (!features.has(key) || typeof value !== 'boolean') issue('unknown_capability');
        else capabilities[features.get(key)] = { status: value ? 'supported' : 'unsupported' };
    }
    const values = convertParameters(model.overrides, issue);
    const overrides = Object.fromEntries(Object.entries(values).map(([name, value]) =>
        [name, { default: value, status: 'supported' }]));
    return { capabilities, overrides };
}

export function convertBindings(source, repairs, secrets) {
    const catalog = { schemaVersion: 1, models: [], deployments: [], endpoints: [], protocols: [] };
    const bindings = new Map();
    const providers = new Map(source.providers.map(provider => [provider.id, provider]));
    const protocols = new Set();
    for (const model of source.models) {
        if (model.taskType && model.taskType !== 'chat') continue;
        const modelId = model.id;
        const start = repairs.length;
        const issue = code => repairs.push({ code, modelId, action: 'review_model' });
        const settings = convertModel(model, issue);
        const ids = Array.isArray(model.providerIds) ? model.providerIds : [model.providerId];
        const order = [...new Set(ids.filter(nonBlank))];
        if (!order.length) issue('missing_binding');
        const invalid = start !== repairs.length;
        const byProvider = new Map();
        bindings.set(modelId, { byProvider, preferred: order.length === 1 ? order[0] : undefined });
        if (invalid) continue;
        for (const providerId of order) {
            const provider = providers.get(providerId);
            const id = bindingId(modelId, providerId);
            const endpoints = provider && convertEndpoints(provider, model, id);
            if (!endpoints || endpoints.some(e => [...secrets].some(secret =>
                secret && (e.url.includes('/' + secret) || e.url.includes('/' + encodeURIComponent(secret)))))) {
                repairs.push({ code: provider ? 'ambiguous_endpoint' : 'missing_provider', modelId, providerId, action: 'rebind' });
                continue;
            }
            byProvider.set(providerId, id);
            for (const endpoint of endpoints) protocols.add(endpoint.protocolId);
            catalog.endpoints.push(...endpoints);
            catalog.deployments.push({ id, providerId, upstreamModelId: model.modelId,
                profileId: 'builtin/generic-chat', endpointIds: endpoints.map(e => e.id),
                defaultEndpointId: endpoints[0].id, ...settings });
        }
        if (byProvider.size) catalog.models.push({ id: modelId, deploymentIds: [...byProvider.values()] });
    }
    // Encoding remains subject to the registered adapter's own preflight.
    catalog.protocols = [...protocols].map(id => ({ id, encodes: ['chat', 'instructions', 'stream', 'tools',
        'image', 'audio', 'video', 'file', 'search.web', 'search.images', 'json', 'json_schema', ...names.values()] }));
    return { catalog, bindings };
}
