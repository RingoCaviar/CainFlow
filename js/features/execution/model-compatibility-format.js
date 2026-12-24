import { getModelProtocolConfig, isKnownModelProtocol } from './model-protocol-registry.js';
import { isArkProviderEndpoint } from './ark-provider-url.js';

export function getArkCatalogProtocol(entry = {}) {
    switch (entry.domain) {
        case 'LLM':
        case 'VLM': return 'ark-chat';
        case 'ImageGeneration': return 'seedream';
        case 'VideoGeneration': return 'ark-video';
        case '3DGeneration': return 'ark-3d';
        case 'Audio': return 'ark-audio';
        case 'Embedding': {
            const multimodal = entry.task_type?.includes('MultimodalEmbedding') ||
                entry.modalities?.input_modalities?.some(type => type !== 'text');
            return multimodal ? 'ark-multimodal-embedding' : 'ark-text-embedding';
        }
        default: return '';
    }
}

export function getArkModelProtocol(provider, taskType, protocol = '') {
    if (!isArkProviderEndpoint(provider?.endpoint)) return '';
    if (taskType === 'video' && protocol === 'doubao-video') return 'ark-video';
    if (protocol && protocol !== 'openai') return '';
    if (taskType === 'chat' || !taskType) {
        return /\/responses\/?(?:[?#]|$)/i.test(provider.endpoint) ? 'ark-responses' : 'ark-chat';
    }
    if (taskType === 'image') return 'seedream';
    if (!protocol && taskType === 'video') return 'ark-video';
    return '';
}

function getModelFingerprint(model = {}) {
    return `${model.id || ''} ${model.modelId || ''} ${model.name || ''} ${model.displayName || ''}`.toLowerCase();
}

export function inferModelCompatibilityFormat(model = {}, provider, taskType = model.taskType) {
    if (isArkProviderEndpoint(provider?.endpoint)) {
        const catalogProtocol = getArkCatalogProtocol(model.raw || model);
        if (catalogProtocol === 'ark-chat') return getArkModelProtocol(provider, 'chat');
        return catalogProtocol || getArkModelProtocol(provider, taskType);
    }
    const fingerprint = getModelFingerprint(model);

    if (/(?:^|[^a-z0-9])(?:ttapi|veo|newapi|new-api)(?:$|[^a-z0-9])/.test(fingerprint)) return '';
    if (/(?:^|[^a-z0-9])(?:gemini|banana)(?:$|[^a-z0-9])/.test(fingerprint)) return 'google';
    if (/\bseedream\b/.test(fingerprint)) return 'seedream';
    if (/\bseedance2\.(?:0|0fast|0mini|5)\b/.test(fingerprint)) return 'api6789-seedance';
    if (/(?:^|[^a-z0-9])(?:doubao-video|seedance)(?:$|[^a-z0-9])/.test(fingerprint)) return 'doubao-video';
    if (/(?:^|[^a-z0-9])(?:kling-o3|minimax-h3)(?:$|[^a-z0-9])/.test(fingerprint)) return 'async-video-api';
    if (
        fingerprint.includes('grok') ||
        /\b(?:gpt|openai)\b/.test(fingerprint) ||
        fingerprint.includes('dall-e') ||
        /\bo[134](?:-|\b)/.test(fingerprint)
    ) {
        return 'openai';
    }
    return '';
}

export function getModelCompatibilityFormatLabel(protocol = '') {
    if (protocol === 'seedream') return '火山方舟 Seedream';
    if (protocol === 'openlux-seedream') return 'OpenLux Seedream';
    if (protocol === 'google') return 'Google / Gemini';
    if (protocol === 'openai') return 'OpenAI';
    if (protocol === 'doubao-video') return '豆包视频';
    if (protocol === 'api6789-seedance') return '6789 Seedance';
    if (protocol === 'async-video-api') return '6789中转视频';
    return getModelProtocolConfig(protocol)?.label || '未识别 · 需手动选择';
}

export function createFetchedModelConfig({ generatedId, providerId, provider, fetchedModel = {}, taskType }) {
    return {
        id: generatedId,
        name: fetchedModel.name || fetchedModel.id,
        modelId: fetchedModel.id,
        providerIds: [providerId],
        providerId,
        taskType,
        protocol: inferModelCompatibilityFormat(fetchedModel, provider, taskType)
    };
}

export function addFetchedModelToCollection({ models, config = null, ...configOptions }) {
    const fetchedConfig = config || createFetchedModelConfig(configOptions);
    models.push(fetchedConfig);
    return fetchedConfig;
}

export function findFetchedModelConfig(models = [], { modelId, protocol, taskType }, normalizeTaskType = (value) => value) {
    return models.find((model) => (
        model.modelId === modelId &&
        normalizeTaskType(model.taskType, model) === normalizeTaskType(taskType, model) &&
        (isKnownModelProtocol(model.protocol) ? model.protocol : '') === protocol
    )) || null;
}

export function requireModelCompatibilityFormat(model = {}, provider) {
    const saved = String(model.protocol || '').trim();
    const protocol = getArkModelProtocol(provider, model.taskType, saved) || saved;
    if (!isKnownModelProtocol(protocol)) {
        const name = String(model.name || model.modelId || '当前模型').trim();
        throw new Error(`无法使用“${name}”：请先在模型设置中手动选择兼容格式`);
    }
    return protocol;
}
