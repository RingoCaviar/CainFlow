import { isKnownModelProtocol } from './model-protocol-registry.js';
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
    // Older Ark deployments used an empty string for their native endpoint.
    if (typeof protocol !== 'string') return '';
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

export function requireModelCompatibilityFormat(model = {}, provider) {
    const saved = model.protocol;
    const protocol = getArkModelProtocol(provider, model.taskType, saved) || saved;
    if (typeof protocol !== 'string' || !isKnownModelProtocol(protocol)) {
        const name = String(model.name || model.modelId || '当前模型').trim();
        throw new Error(`无法使用“${name}”：请在「供应商与模型」中检查原协议`);
    }
    return protocol;
}
