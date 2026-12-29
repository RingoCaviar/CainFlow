// Existing canvas imports stay valid. The model library owns wire formats and endpoints.
import { imageVariantId } from './seedream.js';
import { normalizeThinkingConfig } from './thinking-config.js';
import {
    getModelProtocolConfig,
    getVideoProtocolOptionMeta as getRegisteredVideoProtocolOptionMeta,
    getProtocolSelectOptions,
    isKnownModelProtocol
} from './model-protocol-registry.js';
import { getProtocol } from './protocols/index.js';
import { protocolCatalog, decodeImageResult, buildTtapiOpenAiImageRequest as encodeTtapi } from '../model-api/index.js';
import { getArkModelProtocol } from './model-compatibility-format.js';
import {
    OPENAI_IMAGE_RESOLUTION_OPTIONS,
    getImageAspectOptionsForProtocol,
    getImageResolutionOptionsForProtocol,
    normalizeImageSizeControls,
    validateOpenAiImageSize
} from './image-generation-size.js';

export {
    normalizeProviderEndpointUrl, normalizeAutoCompleteBase, resolveProviderUrl,
    getImageInputKeys, getOpenAiReferenceImages, getInputInlineParts, getImageMedia, countGoogleImageParts,
    buildGoogleImageRequest, buildTtapiImageRequest, buildOpenAiImageRequest, buildNewApiAsyncImageRequest,
    buildUnifiedVideoRequest, buildOpenAiVideoRequest, buildDoubaoVideoRequest,
    extractVideoTaskId, extractVideoStatus, extractVideoResult,
    extractAsyncImageTaskId, extractAsyncImageStatus, extractAsyncImageResult
} from '../model-api/index.js';
export {
    GOOGLE_IMAGE_RESOLUTION_OPTIONS,
    OPENAI_IMAGE_RESOLUTION_OPTIONS,
    NEWAPI_ASYNC_IMAGE_RESOLUTION_OPTIONS,
    validateModelImageSize,
    validateOpenAiImageSize
} from './image-generation-size.js';

export const VIDEO_ASPECT_OPTIONS = [
    { value: '16:9', label: '16:9 横屏' },
    { value: '9:16', label: '9:16 竖屏' }
];

export const DOUBAO_VIDEO_RATIO_OPTIONS = [
    { value: '16:9', label: '16:9 横屏' },
    { value: '4:3', label: '4:3' },
    { value: '1:1', label: '1:1 方屏' },
    { value: '3:4', label: '3:4' },
    { value: '9:16', label: '9:16 竖屏' },
    { value: '21:9', label: '21:9 宽银幕' }
];

export const DOUBAO_VIDEO_RESOLUTION_OPTIONS = [
    { value: '480p', label: '480p' },
    { value: '720p', label: '720p' },
    { value: '1080p', label: '1080p' }
];

export const VIDEO_PROTOCOL_OPTIONS = getProtocolSelectOptions('video');

export function getVideoProtocolOptionMeta(protocol = '') {
    return getRegisteredVideoProtocolOptionMeta(protocol);
}

function getProtocolValue(protocol) {
    return isKnownModelProtocol(protocol) ? protocol : '';
}

function normalizeUniqueStringList(values = []) {
    const seen = new Set();
    const result = [];
    values.forEach((value) => {
        const normalized = String(value || '').trim();
        if (!normalized || seen.has(normalized)) return;
        seen.add(normalized);
        result.push(normalized);
    });
    return result;
}

export function getProviderFromLookup(providerId, providers) {
    if (!providerId || !providers) return null;
    if (providers instanceof Map) return providers.get(providerId) || null;
    if (Array.isArray(providers)) return providers.find((provider) => provider?.id === providerId) || null;
    if (typeof providers === 'object') return providers[providerId] || null;
    return null;
}

const stringId = value => typeof value === 'string' ? value : '';

export function getModelProviderIds(model = {}) {
    if (Array.isArray(model?.providerIds)) {
        return normalizeUniqueStringList(model.providerIds);
    }
    const providerIds = [];
    const fallbackProviderId = stringId(model?.providerId);
    return normalizeUniqueStringList([
        ...providerIds,
        fallbackProviderId
    ]);
}

export function modelSupportsProvider(model = {}, providerId = '') {
    const normalizedProviderId = String(providerId || '').trim();
    if (!normalizedProviderId) return false;
    return getModelProviderIds(model).includes(normalizedProviderId);
}

export function getModelProviders(model = {}, providers = null) {
    return getModelProviderIds(model)
        .map((providerId) => getProviderFromLookup(providerId, providers))
        .filter(Boolean);
}

export function getResolvedProviderIdForModel(model = {}, providers = null, preferredProviderId = '') {
    const preferredId = String(preferredProviderId || '').trim();
    const configuredProviderIds = getModelProviderIds(model);
    const availableProviderIds = providers
        ? getModelProviders(model, providers).map((provider) => provider.id)
        : configuredProviderIds;

    if (!model?.providerModelId || !model.providerId || configuredProviderIds.length !== 1 ||
        model.providerId !== configuredProviderIds[0] || (preferredId && preferredId !== model.providerId)) return '';
    return availableProviderIds.includes(model.providerId) ? model.providerId : '';
}

export function getResolvedProviderForModel(model = {}, providers = null, preferredProviderId = '') {
    const providerId = getResolvedProviderIdForModel(model, providers, preferredProviderId);
    return getProviderFromLookup(providerId, providers);
}

export function getModelOptionLabel(model = {}, providers = null) {
    const modelName = String(model?.name || '').trim() || '未命名模型';
    const modelProviders = getModelProviders(model, providers);
    if (modelProviders.length === 1) {
        const providerName = String(modelProviders[0]?.name || '').trim();
        return providerName ? `${modelName} - ${providerName}` : modelName;
    }
    if (modelProviders.length > 1) {
        const providerName = String(modelProviders[0]?.name || '').trim();
        return providerName
            ? `${modelName} - ${providerName} 等${modelProviders.length}个供应商`
            : `${modelName} - ${modelProviders.length}个供应商`;
    }
    return modelName;
}

export function normalizeModelTaskType(taskType, model = {}) {
    if (model?.providerModelId && protocolCatalog.get(model.protocolId)?.task !== taskType) return 'pending';
    if (['image', 'chat', 'video', 'inference'].includes(taskType)) return taskType;
    const protocolTasks = getModelProtocolConfig(model?.protocol)?.defaultTaskTypes;
    if (protocolTasks?.length === 1) return protocolTasks[0];

    const fingerprint = `${model?.name || ''} ${model?.modelId || ''}`.toLowerCase();
    if (
        fingerprint.includes('gpt-image') ||
        fingerprint.includes('banana') ||
        fingerprint.includes('dall-e') ||
        fingerprint.includes('image-preview') ||
        fingerprint.includes('image generation') ||
        fingerprint.includes('image-generation') ||
        fingerprint.includes('生图')
    ) {
        return 'image';
    }

    if (
        fingerprint.includes('veo') ||
        fingerprint.includes('video') ||
        fingerprint.includes('视频')
    ) {
        return 'video';
    }

    return 'chat';
}

export function inferProtocolFromEndpoint(endpoint) {
    const normalized = String(endpoint || '').trim().toLowerCase();
    if (!normalized) return '';
    if (
        normalized.includes('/gemini/image/generate')
    ) {
        return 'ttapi';
    }
    if (normalized.includes('api.ttapi.io')) return 'ttapi-openai';
    if (normalized.includes('api.ttapi.org')) return 'ttapi';
    if (
        normalized.includes('generativelanguage.googleapis.com') ||
        normalized.includes('/v1beta/models/') ||
        normalized.includes(':generatecontent')
    ) {
        return 'google';
    }
    if (
        normalized.includes('/chat/completions') ||
        normalized.includes('/images/generations') ||
        normalized.includes('/images/edits') ||
        normalized.includes('/responses')
    ) {
        return 'openai';
    }
    return '';
}

export function normalizeProviderType(type, provider = {}, fallbackProtocol = '') {
    return getProtocolValue(type) || inferProtocolFromEndpoint(provider?.endpoint) || fallbackProtocol;
}

export function normalizeModelProtocol(protocol, model = {}, provider = null) {
    const savedProtocol = protocol === 'relay-video' ? 'async-video-api' : protocol;
    // Keep missing or obsolete explicit IDs for repair, including unavailable user protocols.
    if (savedProtocol !== undefined) return typeof savedProtocol === 'string' ? savedProtocol : null;
    return getArkModelProtocol(provider, normalizeModelTaskType(model?.taskType, model))
        || getProtocolValue(provider?.type)
        || inferProtocolFromEndpoint(provider?.endpoint);
}

export function getEffectiveProtocol(modelCfg = {}, apiCfg = null) {
    if (modelCfg?.providerModelId) return modelCfg.protocol;
    const taskType = normalizeModelTaskType(modelCfg?.taskType, modelCfg);
    return getArkModelProtocol(apiCfg, taskType, modelCfg?.protocol) || normalizeModelProtocol(modelCfg?.protocol, modelCfg, apiCfg);
}

export function getGenerationInputProtocolId(modelCfg = {}, apiCfg = null) {
    return getEffectiveProtocol(modelCfg, apiCfg);
}

// Only for editing image drafts. A draft can predate model selection or have
// different controls per legacy site. Neither case establishes an execution target.
export function getImageDraftProtocol(model, provider) {
    if (!model) return 'openai';
    const protocol = getEffectiveProtocol(model, provider);
    if (protocol || model.providerModelId || model.protocol !== '') return protocol;
    const sites = getModelProviderIds(model);
    return sites.length > 1 && sites.includes(provider?.id) ? getProtocolValue(provider.type) : protocol;
}

export function getImageResolutionOptionsForModel(model, providers = null, preferredProviderId = '') {
    const provider = getResolvedProviderForModel(model, providers, preferredProviderId);
    const protocol = getImageDraftProtocol(model, provider);
    return getImageResolutionOptionsForProtocol(protocol, imageVariantId(model, protocol));
}

export function getImageAspectOptionsForModel(model, providers = null, preferredProviderId = '') {
    const provider = getResolvedProviderForModel(model, providers, preferredProviderId);
    const protocol = getImageDraftProtocol(model, provider);
    return getImageAspectOptionsForProtocol(protocol, imageVariantId(model, protocol));
}

export function normalizeImageResolutionForModel(resolution, model, providers = null, preferredProviderId = '') {
    const provider = getResolvedProviderForModel(model, providers, preferredProviderId);
    const protocol = getImageDraftProtocol(model, provider);
    return normalizeImageSizeControls({ resolution }, protocol, imageVariantId(model, protocol)).resolution;
}

function isOpenAiImageResolutionOptionValid(option) {
    const value = String(option?.value || '').trim();
    if (!value || value === 'custom' || ['1K', '2K', '4K'].includes(value)) return true;
    const match = value.match(/^(\d{2,5})x(\d{2,5})$/i);
    if (!match) return false;
    return validateOpenAiImageSize(match[1], match[2]).valid;
}

export function validateOpenAiImageResolutionOptions(options = OPENAI_IMAGE_RESOLUTION_OPTIONS) {
    return options.every(isOpenAiImageResolutionOptionValid);
}

export function normalizeModelConfig(model = {}, index = 0, providers = null) {
    const providerIds = getModelProviderIds(model);
    const provider = getResolvedProviderForModel({ ...model, providerIds }, providers);
    const protocol = normalizeModelProtocol(model?.protocol, model, provider);
    const taskType = normalizeModelTaskType(model?.taskType, model);
    return {
        id: String(model?.id || `mod_import_${index + 1}`),
        name: typeof model?.name === 'string' && model.name.trim() ? model.name.trim() : `导入模型 ${index + 1}`,
        modelId: stringId(model?.modelId),
        ...(model.providerModelId ? { providerModelId: model.providerModelId, protocolId: model.protocolId,
            imports: model.imports, lastSuccess: model.lastSuccess, protocolVersion: model.protocolVersion } : {}),
        providerIds,
        ...(model?.modelApi !== undefined ? { modelApi: model.modelApi } : {}),
        ...(model?.mediaProfiles ? { mediaProfiles: structuredClone(model.mediaProfiles) } : {}),
        ...(taskType === 'chat' && Object.fromEntries(
            ['overrides', 'capabilities', 'protocolVariant', 'protocolOverrides', 'variant', 'profileId']
                .filter(key => model?.[key] !== undefined).map(key => [key, model[key]]))),
        ...(taskType === 'image' && typeof model.seedreamModelId === 'string' ? { seedreamModelId: model.seedreamModelId } : {}),
        ...(normalizeThinkingConfig(model?.thinking) ? { thinking: normalizeThinkingConfig(model.thinking) } : {}),
        providerId: providerIds[0] || '',
        taskType: model.providerModelId ? model.taskType : taskType,
        protocol: model.providerModelId || (taskType === 'image' && model.protocol === 'openai') ? model.protocol : protocol,
        ...(['none', 'web', 'images'].includes(model?.agentSearch) ? { agentSearch: model.agentSearch }
            : model?.agentSearch !== undefined ? { agentSearch: 'none' } : {}),
        ...(Number.isSafeInteger(model?.autoCompactTokenLimit) && model.autoCompactTokenLimit > 0
            ? { autoCompactTokenLimit: model.autoCompactTokenLimit } : {})
    };
}

export function getModelsForTask(models = [], taskType) {
    return models.filter(model => model?.providerModelId && model.providerId &&
        normalizeModelTaskType(model.taskType, model) === taskType);
}

export function getProtocolReferenceImageConfig(protocolId = '') {
    const protocol = getProtocol(protocolId);
    const referenceParam = protocol?.parameters?.referenceImages;
    if (!referenceParam || referenceParam.id !== 'referenceImages') return null;
    return {
        requestField: referenceParam.requestField || '',
        requestValueFormat: referenceParam.requestValueFormat || ''
    };
}

export function buildTtapiOpenAiImageRequest(options) {
    return encodeTtapi({ ...options, referenceConfig: getProtocolReferenceImageConfig('ttapi-openai') });
}

export function extractImageResult(apiCfg, result, modelCfg = null, requestedOutputFormat = '') {
    return decodeImageResult(result, modelCfg, requestedOutputFormat, getEffectiveProtocol(modelCfg ?? {}, apiCfg));
}
