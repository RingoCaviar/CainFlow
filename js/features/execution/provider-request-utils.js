import { getSeedreamProfile, imageVariantId } from './seedream.js';
import { normalizeProviderEndpointUrl, resolveArkProviderUrl } from './ark-provider-url.js';
import { normalizeThinkingConfig } from './thinking-config.js';
/**
 * 统一封装供应商请求协议、模型能力与图片响应解析逻辑。
 */
import {
    getModelProtocolConfig,
    getVideoProtocolOptionMeta as getRegisteredVideoProtocolOptionMeta,
    getProtocolSelectOptions,
    isKnownModelProtocol
} from './model-protocol-registry.js';
import { getProtocol } from './protocols/index.js';
import { getPrimaryImageInput, normalizeImageList } from './execution-data-utils.js';
import { fileAttachmentError, googleFileAttachmentParts } from './model-file-attachments.js';
import { getOpenAiImageCapabilities, OPENAI_GIF_FRAME_PARAMETERS } from './openai-image-capabilities.js';
import { getGoogleImageCapabilities } from './google-image-capabilities.js';
import { protocolCatalog } from '../model-api/index.js';
import { getArkModelProtocol, requireModelCompatibilityFormat } from './model-compatibility-format.js';
import { getArkInferenceOperation } from './ark-inference.js';
import {
    OPENAI_IMAGE_RESOLUTION_OPTIONS,
    getImageAspectOptionsForProtocol,
    getImageResolutionOptionsForProtocol,
    normalizeImageSizeControls,
    resolveImageRequestSize,
    validateOpenAiImageSize
} from './image-generation-size.js';

export { normalizeProviderEndpointUrl } from './ark-provider-url.js';

export {
    GOOGLE_IMAGE_RESOLUTION_OPTIONS,
    OPENAI_IMAGE_RESOLUTION_OPTIONS,
    NEWAPI_ASYNC_IMAGE_RESOLUTION_OPTIONS,
    validateModelImageSize,
    validateOpenAiImageSize
} from './image-generation-size.js';


export function getImageInputKeys(inputs = {}) {
    return Object.keys(inputs)
        .filter((key) => key === 'image' || key === 'referenceImages' || /^image_\d+$/.test(key))
        .sort((a, b) => {
            if (a === 'image') return -1;
            if (b === 'image') return 1;
            if (a === 'referenceImages') return 1;
            if (b === 'referenceImages') return -1;
            const numA = parseInt(a.slice('image_'.length), 10) || 0;
            const numB = parseInt(b.slice('image_'.length), 10) || 0;
            return numA - numB;
        });
}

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

function getFingerprintProtocol(model = {}) {
    const fingerprint = `${model?.name || ''} ${model?.modelId || ''}`.toLowerCase();
    if (fingerprint.includes('ttapi-openai') || fingerprint.includes('ttapi openai')) return 'ttapi-openai';
    if (fingerprint.includes('ttapi')) return 'ttapi';
    if (fingerprint.includes('gemini')) return 'google';
    if (
        fingerprint.includes('gpt-') ||
        fingerprint.includes('dall-e') ||
        fingerprint.includes('gpt image') ||
        fingerprint.includes('gpt-image') ||
        fingerprint.includes('nana-banana') ||
        fingerprint.includes('openai')
    ) {
        return 'openai';
    }
    return '';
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

    if (model?.providerModelId && (configuredProviderIds.length !== 1 || model.providerId !== configuredProviderIds[0])) return '';
    if ((model?.providerModelId || model?.modelApi !== undefined) && preferredId && !availableProviderIds.includes(preferredId)) return '';
    if (preferredId && availableProviderIds.includes(preferredId)) {
        return preferredId;
    }
    return availableProviderIds[0] || configuredProviderIds[0] || '';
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
    if (isKnownModelProtocol(savedProtocol)) {
        return savedProtocol;
    }
    return getArkModelProtocol(provider, normalizeModelTaskType(model?.taskType, model))
        || getProtocolValue(savedProtocol)
        || getProtocolValue(provider?.type)
        || inferProtocolFromEndpoint(provider?.endpoint)
        || getFingerprintProtocol(model)
        || 'openai';
}

export function getEffectiveProtocol(modelCfg = {}, apiCfg = null) {
    if (modelCfg?.providerModelId) return modelCfg.protocol;
    const taskType = normalizeModelTaskType(modelCfg?.taskType, modelCfg);
    return getArkModelProtocol(apiCfg, taskType, modelCfg?.protocol) || normalizeModelProtocol(modelCfg?.protocol, modelCfg, apiCfg);
}

export function getGenerationInputProtocolId(modelCfg = {}, apiCfg = null) {
    return getEffectiveProtocol(modelCfg, apiCfg);
}

export function getImageResolutionOptionsForModel(model = {}, providers = null, preferredProviderId = '') {
    const provider = getResolvedProviderForModel(model, providers, preferredProviderId);
    const protocol = getEffectiveProtocol(model, provider);
    return getImageResolutionOptionsForProtocol(protocol, imageVariantId(model, protocol));
}

export function getImageAspectOptionsForModel(model = {}, providers = null, preferredProviderId = '') {
    const provider = getResolvedProviderForModel(model, providers, preferredProviderId);
    const protocol = getEffectiveProtocol(model, provider);
    return getImageAspectOptionsForProtocol(protocol, imageVariantId(model, protocol));
}

export function normalizeImageResolutionForModel(resolution, model = {}, providers = null, preferredProviderId = '') {
    const provider = getResolvedProviderForModel(model, providers, preferredProviderId);
    const protocol = getEffectiveProtocol(model, provider);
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
    return models.filter((model) => normalizeModelTaskType(model?.taskType, model) === taskType);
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

function appendOpenAiPath(base, path) {
    if (!base) return path;
    if (base.toLowerCase().endsWith(path)) return base;
    return `${base}${path}`;
}

function replaceOpenAiImageGenerationPath(endpoint) {
    const normalizedEndpoint = normalizeProviderEndpointUrl(endpoint);
    return normalizedEndpoint.replace(/\/images\/generations\/?(?=$|[?#])/i, '/images/edits');
}

function appendUnifiedVideoPath(base, path) {
    const normalizedBase = normalizeUnifiedVideoBase(base);
    if (!normalizedBase) return `/v1${path}`;
    if (normalizedBase.toLowerCase().endsWith(`/v1${path}`)) return normalizedBase;
    if (/\/v1$/i.test(normalizedBase)) return `${normalizedBase}${path}`;
    return `${normalizedBase}/v1${path}`;
}

function replaceVideoEndpointPath(endpoint, nextPath) {
    const base = String(endpoint || '').replace(/\/+$/, '');
    if (!base) return nextPath;
    return base.replace(/\/video\/(?:create|query)$/i, nextPath);
}

function appendQueryParam(url, key, value) {
    if (!url || value === undefined || value === null || value === '') return url;
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`;
}

function hasOpenAiReferenceImages(inputs = {}) {
    return getImageInputKeys(inputs).some((key) => normalizeImageList(inputs[key]).length > 0);
}

export function resolveProviderUrl(apiCfg, modelCfg, taskType, options = {}) {
    if (taskType === 'chat') throw new Error('文本请求必须使用已绑定的模型部署。');
    if (modelCfg?.providerModelId) {
        const edit = taskType === 'image' && hasOpenAiReferenceImages(options.inputs);
        return protocolCatalog.mediaUrl(modelCfg, apiCfg, taskType, edit ? 'edit' : options.action || 'create',
            options.videoId || options.taskId);
    }
    const protocol = requireModelCompatibilityFormat({ ...modelCfg, taskType }, apiCfg);
    const arkOperation = getArkInferenceOperation(protocol);
    if (arkOperation) return resolveArkProviderUrl(apiCfg, arkOperation.path, { taskId: options.taskId });
    if (protocol === 'ark-video') {
        return resolveArkProviderUrl(apiCfg, '/contents/generations/tasks', {
            taskId: options.action === 'query' ? options.videoId || options.taskId : undefined
        });
    }
    if (taskType === 'image' && protocol === 'seedream' && modelCfg.protocol === 'openai') {
        return resolveArkProviderUrl({ ...apiCfg, autoComplete: true }, '/images/generations');
    }
    if (apiCfg?.autoComplete === false) {
        const endpoint = normalizeProviderEndpointUrl(apiCfg?.endpoint);
        const protocol = getEffectiveProtocol(modelCfg, apiCfg);
        if (taskType === 'image' && protocol === 'newapi-image-async') {
            const action = options.action || 'create';
            if (action === 'query') return appendOpenAiPath(normalizeOpenAiAutoCompleteBase(endpoint), `/videos/${encodeURIComponent(options.imageTaskId || options.taskId || '')}`);
            return endpoint;
        }
        if (taskType === 'image' && (protocol === 'openai' || protocol === 'ttapi-openai') && hasOpenAiReferenceImages(options.inputs)) {
            return replaceOpenAiImageGenerationPath(endpoint);
        }
        if (taskType === 'video') {
            const action = options.action || 'create';
            if (protocol === 'doubao-video') {
                const doubaoBase = normalizeDoubaoVideoBase(endpoint);
                if (action === 'query') return `${doubaoBase}/volc/v1/contents/generations/tasks/${encodeURIComponent(options.videoId || '')}`;
                return `${doubaoBase}/volc/v1/contents/generations/tasks`;
            }
            if (protocol === 'veo-openai') {
                if (action === 'create') return endpoint;
                if (action === 'query') return appendOpenAiPath(normalizeOpenAiAutoCompleteBase(endpoint), `/videos/${encodeURIComponent(options.videoId || '')}`);
                if (action === 'download') return appendOpenAiPath(normalizeOpenAiAutoCompleteBase(endpoint), `/videos/${encodeURIComponent(options.videoId || '')}/content`);
            }
            if (action === 'query') {
                return appendQueryParam(replaceVideoEndpointPath(endpoint, '/video/query'), 'id', options.videoId || '');
            }
            return replaceVideoEndpointPath(endpoint, '/video/create');
        }
        return endpoint;
    }

    const base = normalizeAutoCompleteBase(apiCfg?.endpoint, protocol);
    if (protocol === 'google') {
        return `${base}/v1beta/models/${encodeURIComponent(modelCfg.modelId)}:generateContent${apiCfg.modelAccess === undefined ? '?key=' + apiCfg.apikey : ''}`;
    }

    if (taskType === 'image') {
        if (protocol === 'seedream') {
            return resolveArkProviderUrl(apiCfg, '/images/generations');
        }
        if (protocol === 'ttapi') {
            return `${normalizeTtapiBase(base)}/gemini/image/generate`;
        }
        if (protocol === 'ttapi-openai') {
            const imagePath = hasOpenAiReferenceImages(options.inputs) ? '/images/edits' : '/images/generations';
            return appendOpenAiPath(base, imagePath);
        }
        if (protocol === 'newapi-image-async') {
            const action = options.action || 'create';
            if (action === 'query') return appendOpenAiPath(base, `/videos/${encodeURIComponent(options.imageTaskId || options.taskId || '')}`);
            return appendOpenAiPath(base, '/videos');
        }
        const imagePath = hasOpenAiReferenceImages(options.inputs) ? '/images/edits' : '/images/generations';
        return appendOpenAiPath(base, imagePath);
    }

    if (taskType === 'video') {
        const action = options.action || 'create';
        if (protocol === 'doubao-video') {
            const doubaoBase = normalizeDoubaoVideoBase(apiCfg?.endpoint || base);
            if (action === 'query') return `${doubaoBase}/volc/v1/contents/generations/tasks/${encodeURIComponent(options.videoId || '')}`;
            return `${doubaoBase}/volc/v1/contents/generations/tasks`;
        }
        if (protocol === 'veo-openai') {
            if (action === 'create') return appendOpenAiPath(base, '/videos');
            if (action === 'query') return appendOpenAiPath(base, `/videos/${encodeURIComponent(options.videoId || '')}`);
            if (action === 'download') return appendOpenAiPath(base, `/videos/${encodeURIComponent(options.videoId || '')}/content`);
        }
        if (action === 'query') return appendQueryParam(appendUnifiedVideoPath(base, '/video/query'), 'id', options.videoId || '');
        return appendUnifiedVideoPath(base, '/video/create');
    }

    throw new Error('该模型用途没有可用的媒体端点。');
}

export function getInputInlineParts(inputs = {}) {
    const parts = [];
    getImageInputKeys(inputs).forEach((key) => {
        normalizeImageList(inputs[key]).forEach((value) => {
            const match = value.match(/^data:(.+?);base64,(.+)$/);
            if (match) {
                parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
            }
        });
    });
    return parts;
}

export function getImageMedia(inputs = {}) {
    return getImageInputKeys(inputs).flatMap(key => normalizeImageList(inputs[key]).map(url => ({ type: 'image', url })));
}

function getCustomRequestParams(inputs = {}) {
    const params = inputs.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
    return Object.entries(params).reduce((acc, [key, value]) => {
        if (typeof key === 'string' && key.trim()) acc[key.trim()] = value;
        return acc;
    }, {});
}

function applyCustomRequestParams(requestBody, inputs = {}) {
    return { ...requestBody, ...getCustomRequestParams(inputs) };
}

function normalizeGoogleImageGenerationConfig(config, modelId, aspect, resolution) {
    const {
        imageConfig, image_config: imageConfigAlias, responseModalities, response_modalities: modalitiesAlias,
        ...rest
    } = config || {};
    const {
        aspectRatio, aspect_ratio: aspectAlias, imageSize, image_size: sizeAlias, ...otherImageConfig
    } = imageConfig ?? imageConfigAlias ?? {};
    const size = resolveImageRequestSize({
        protocol: 'google', modelId, aspect: aspectRatio ?? aspectAlias ?? aspect,
        resolution: imageSize ?? sizeAlias ?? resolution
    });
    const modalities = responseModalities ?? modalitiesAlias ?? ['TEXT', 'IMAGE'];
    if (!Array.isArray(modalities) || !modalities.includes('IMAGE')) {
        throw new Error('Gemini 生图的 responseModalities 必须包含 IMAGE。');
    }
    if (size.aspect) otherImageConfig.aspectRatio = size.aspect;
    if (size.resolution) otherImageConfig.imageSize = size.resolution;
    return {
        ...rest,
        responseModalities: modalities,
        ...(Object.keys(otherImageConfig).length ? { imageConfig: otherImageConfig } : {})
    };
}

export function countGoogleImageParts(contents) {
    return (Array.isArray(contents) ? contents : [contents]).reduce((total, content) => {
        if (!Array.isArray(content?.parts)) return total;
        return total + content.parts.filter(part => {
            const media = part?.inlineData ?? part?.inline_data ?? part?.fileData ?? part?.file_data;
            return /^image\//i.test(media?.mimeType ?? media?.mime_type ?? '');
        }).length;
    }, 0);
}

export function buildGoogleImageRequest({ modelId, prompt, inputs = {}, aspect, resolution, searchEnabled, referenceFirst = false, attachments = [] }) {
    const capability = getGoogleImageCapabilities(modelId);
    const inlineImages = getInputInlineParts(inputs);
    const customParams = getCustomRequestParams(inputs);
    if (attachments.length && Object.hasOwn(customParams, 'contents')) {
        throw fileAttachmentError('自定义 contents 会覆盖已连接的文件附件，请移除该参数。');
    }
    if (capability) {
        const referenceCount = getImageInputKeys(inputs).reduce((count, key) => count + normalizeImageList(inputs[key]).length, 0);
        if (inlineImages.length !== referenceCount) {
            throw new Error('当前 Gemini 生图请求需要内嵌原图，请下载或重新连接无法读取的参考图。');
        }
        if (referenceCount && Object.hasOwn(customParams, 'contents')) {
            throw new Error('自定义 contents 会替换已连接的参考图，请移除该自定义参数。');
        }
        const totalReferences = referenceCount + countGoogleImageParts(customParams.contents);
        if (totalReferences > capability.maxReferences) {
            throw new Error(`${modelId} 最多支持 ${capability.maxReferences} 张参考图，当前有 ${totalReferences} 张。`);
        }
    }
    const textPart = { text: prompt };
    const parts = referenceFirst && inlineImages.length === 1
        ? [...inlineImages, textPart] : [textPart, ...inlineImages];
    parts.push(...googleFileAttachmentParts(attachments));
    if (capability?.imageSizes) {
        const { generationConfig, generation_config: configAlias, tools, ...rest } = customParams;
        for (const tool of Array.isArray(tools) ? tools : []) {
            const search = tool?.googleSearch ?? tool?.google_search;
            if (!search) continue;
            if (!capability.search) throw new Error(`${modelId} 不支持 Google 搜索，请移除该自定义工具。`);
            const searchTypes = search.searchTypes ?? search.search_types;
            if (!capability.imageSearch && (searchTypes?.imageSearch ?? searchTypes?.image_search)) {
                throw new Error(`${modelId} 不支持 Google 图片搜索，请移除该自定义工具。`);
            }
        }
        return {
            contents: [{ parts }],
            ...rest,
            generationConfig: normalizeGoogleImageGenerationConfig(generationConfig ?? configAlias, modelId, aspect, resolution),
            ...(tools !== undefined ? { tools } : searchEnabled && capability.search ? { tools: [{ googleSearch: {} }] } : {})
        };
    }
    const requestBody = { contents: [{ parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } };
    const imageConfig = {};
    if (aspect) imageConfig.aspectRatio = aspect;
    if (resolution) imageConfig.imageSize = resolution;
    if (Object.keys(imageConfig).length > 0) requestBody.generationConfig.imageConfig = imageConfig;
    if (searchEnabled && capability?.search !== false) requestBody.tools = [{ googleSearch: {} }];
    return { ...requestBody, ...customParams };
}

function normalizeOpenAiImageSize(resolution) {
    const value = String(resolution || '').trim().toLowerCase();
    if (value === 'auto') return 'auto';
    return /^\d{2,5}x\d{2,5}$/.test(value) ? value : '';
}

function normalizeOpenAiImageQuality(quality) {
    const value = String(quality || '').trim().toLowerCase();
    return value === 'auto' || value === 'low' || value === 'medium' || value === 'high' ? value : '';
}

function normalizeOpenAiImageModeration(moderation) {
    const value = String(moderation || '').trim().toLowerCase();
    return value === 'low' || value === 'auto' ? value : '';
}

function normalizeOpenAiImageBackground(background) {
    const value = String(background || '').trim().toLowerCase();
    return value === 'transparent' || value === 'opaque' || value === 'auto' ? value : '';
}

export function getOpenAiReferenceImages(inputs = {}) {
    return getImageInputKeys(inputs)
        .flatMap((key) => normalizeImageList(inputs[key]));
}

function getTtapiOpenAiImageObject(value) {
    const imageUrl = typeof value === 'string' ? value.trim() : '';
    return imageUrl ? { file_id: '', image_url: imageUrl } : null;
}

function getTtapiOpenAiImageObjects(values = []) {
    return values
        .map((value) => getTtapiOpenAiImageObject(value))
        .filter(Boolean);
}

function getProtocolReferenceImageConfig(protocolId = '') {
    const protocol = getProtocol(protocolId);
    const referenceParam = protocol?.parameters?.referenceImages;
    if (!referenceParam || referenceParam.id !== 'referenceImages') return null;
    return {
        requestField: referenceParam.requestField || '',
        requestValueFormat: referenceParam.requestValueFormat || ''
    };
}

function getProtocolReferenceImageValue(referenceImages = [], referenceConfig = {}) {
    if (!referenceConfig?.requestField) return null;
    if (referenceConfig.requestValueFormat === 'ttapi-openai-image-objects') {
        return getTtapiOpenAiImageObjects(referenceImages);
    }
    return referenceImages;
}

function normalizeTtapiImageSize(resolution) {
    const value = String(resolution || '').trim().toUpperCase();
    if (value === '2K' || value === '4K') return value;
    return '1K';
}

function normalizeProtocolBoolean(value, fallback = false) {
    if (value === true || value === false) return value;
    if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
    return fallback;
}

export function buildTtapiImageRequest({ modelCfg, prompt, aspect, resolution, inputs = {}, searchEnabled = false, protocolParams = {} }) {
    const googleSearchEnabled = normalizeProtocolBoolean(protocolParams.google_search, searchEnabled === true);
    const imageSearchEnabled = normalizeProtocolBoolean(protocolParams.image_search, false);
    const requestBody = {
        prompt,
        model: modelCfg.modelId,
        refer_images: getOpenAiReferenceImages(inputs),
        aspect_ratio: aspect || '1:1',
        image_size: normalizeTtapiImageSize(resolution),
        google_search: String(googleSearchEnabled),
        image_search: String(imageSearchEnabled)
    };
    if (protocolParams.thinking_level) {
        requestBody.thinking_level = String(protocolParams.thinking_level);
    }
    return applyCustomRequestParams(requestBody, inputs);
}

export function buildTtapiOpenAiImageRequest({ modelCfg, prompt, resolution, quality, moderation, background, inputs = {}, protocolParams = {} }) {
    const outputCompressionValue = parseInt(protocolParams.output_compression ?? '100', 10);
    const normalizedQuality = normalizeOpenAiImageQuality(quality);
    const normalizedModeration = normalizeOpenAiImageModeration(moderation);
    const normalizedBackground = normalizeOpenAiImageBackground(background);
    const sharedParams = {
        ...(normalizedBackground ? { background: normalizedBackground } : {}),
        ...(normalizedModeration ? { moderation: normalizedModeration } : {}),
        n: 1,
        output_compression: Number.isFinite(outputCompressionValue)
            ? Math.max(0, Math.min(100, outputCompressionValue))
            : 100,
        output_format: ['png', 'jpeg', 'webp'].includes(String(protocolParams.output_format || '').toLowerCase())
            ? String(protocolParams.output_format).toLowerCase()
            : 'png',
        partial_images: 0,
        ...(normalizedQuality ? { quality: normalizedQuality } : {}),
        size: normalizeOpenAiImageSize(resolution) || 'auto',
        stream: false,
        user: ''
    };
    const referenceImages = getOpenAiReferenceImages(inputs);

    if (referenceImages.length > 0) {
        const referenceConfig = getProtocolReferenceImageConfig('ttapi-openai');
        const requestBody = {
            prompt,
            model: modelCfg.modelId,
            n: sharedParams.n,
            output_compression: sharedParams.output_compression,
            output_format: sharedParams.output_format,
            partial_images: sharedParams.partial_images,
            size: sharedParams.size,
            stream: sharedParams.stream,
            user: sharedParams.user
        };
        if (normalizedBackground) requestBody.background = normalizedBackground;
        if (normalizedModeration) requestBody.moderation = normalizedModeration;
        if (normalizedQuality) requestBody.quality = normalizedQuality;
        const referenceValue = getProtocolReferenceImageValue(referenceImages, referenceConfig);
        if (referenceValue !== null) {
            requestBody[referenceConfig.requestField] = referenceValue;
        }
        return applyCustomRequestParams(requestBody, inputs);
    }

    return applyCustomRequestParams({
        prompt,
        model: modelCfg.modelId,
        ...sharedParams
    }, inputs);
}

function getImageInputUrl(inputs = {}, key = '') {
    return normalizeImageList(inputs[key])[0] || '';
}

function getUnifiedVideoFrameImages(inputs = {}) {
    return ['image_1', 'image_2']
        .map((key) => getImageInputUrl(inputs, key))
        .filter(Boolean);
}

function getUnifiedVideoIngredientImages(inputs = {}) {
    return normalizeImageList(inputs.referenceImages);
}

function getDoubaoVideoFrameImage(inputs = {}, key = '') {
    return getImageInputUrl(inputs, key);
}

function getDoubaoVideoReferenceImages(inputs = {}) {
    return normalizeImageList(inputs.referenceImages);
}

function addDoubaoImageContent(content, url, role) {
    if (!url) return;
    const item = {
        type: 'image_url',
        image_url: { url }
    };
    if (role) item.role = role;
    content.push(item);
}

const OPENAI_IMAGE_OPTION_GROUPS = {
    quality: 'qualities',
    moderation: 'moderations',
    background: 'backgrounds',
    output_format: 'outputFormats',
    input_fidelity: 'inputFidelities',
    style: 'styles',
    response_format: 'responseFormats',
    complexity: 'complexities'
};

const OPENAI_IMAGE_RESERVED_FIELDS = new Set([
    ...Object.keys(OPENAI_IMAGE_OPTION_GROUPS),
    'model', 'prompt', 'n', 'size', 'output_compression', 'safety_identifier', 'user',
    'image', 'image[]', 'images', 'reference_images', 'mask', 'markup',
    'stream', 'partial_images', 'frame_count', 'frame_duration_ms', 'svg', 'edit_guide'
]);
const OPENAI_SVG_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function isRelayImageEndpoint(url) {
    try {
        return new URL(url).hostname !== 'api.openai.com';
    } catch {
        return false;
    }
}

function buildKnownOpenAiImageParams(capability, options, edit) {
    const params = {};
    const size = normalizeOpenAiImageSize(options.size);
    if (capability.sizeProfile === 'flexible') {
        if (size === 'auto' || (size && validateOpenAiImageSize(...size.split('x')).valid)) params.size = size;
    } else if (capability.sizes.includes(size) || (size === 'auto' && capability.sizeProfile === 'gpt-image-1')) {
        params.size = size;
    }

    for (const [field, group] of Object.entries(OPENAI_IMAGE_OPTION_GROUPS)) {
        const value = String(options[field] ?? '').trim().toLowerCase();
        if (capability[group].includes(value)) params[field] = value;
    }
    if (!edit) delete params.input_fidelity;
    if (edit && capability.sizeProfile === 'dall-e-2') delete params.quality;
    if (['jpeg', 'gif', 'svg'].includes(params.output_format) && params.background === 'transparent') {
        throw new Error('透明背景需要 PNG 或 WebP 输出格式。');
    }
    if (params.output_format === 'gif') {
        for (const [field, { min, max }] of Object.entries(OPENAI_GIF_FRAME_PARAMETERS)) {
            const raw = String(options[field] ?? '').trim();
            if (!raw) continue;
            const value = Number(raw);
            if (!/^\d+$/.test(raw) || value < min || value > max) {
                throw new Error(`GIF 的 ${field} 必须是 ${min} 至 ${max} 的整数。`);
            }
            params[field] = value;
        }
    }
    if (params.output_format === 'svg' && !edit && options.svg != null) {
        const model = typeof options.svg.model === 'string' ? options.svg.model.trim() : '';
        if (!model) throw new Error('启用 SVG 创作模型选择时必须填写 svg.model。');
        const effort = options.svg.reasoning?.effort;
        if (effort != null && !OPENAI_SVG_REASONING_EFFORTS.includes(effort)) {
            throw new Error('SVG 创作模型的推理档位无效。');
        }
        params.svg = effort != null ? { model, reasoning: { effort } } : { model };
    }
    const rawCompression = String(options.output_compression ?? '').trim();
    if (['jpeg', 'webp'].includes(params.output_format) && /^\d+$/.test(rawCompression) && Number(rawCompression) <= 100) {
        params.output_compression = Number(rawCompression);
    }
    if (capability.outputFormats.length && typeof options.safety_identifier === 'string' && options.safety_identifier.trim()) {
        params.safety_identifier = options.safety_identifier;
    }
    if (typeof options.user === 'string' && options.user.trim()) params.user = options.user;
    return params;
}

export function buildOpenAiImageRequest({
    modelCfg, prompt, resolution, quality, moderation, background, mask = null, inputs = {},
    protocolParams = {}, protocol = 'openai', url = '', edit = hasOpenAiReferenceImages(inputs)
}) {
    const capability = protocol === 'openai' && !modelCfg.providerModelId ? getOpenAiImageCapabilities(modelCfg.modelId) : null;
    const referenceImages = getOpenAiReferenceImages(inputs);
    const customParams = getCustomRequestParams(inputs);
    const outputFormat = String(customParams.output_format ?? protocolParams.output_format ?? '').trim().toLowerCase();
    if (protocol === 'openai' && (capability || customParams.output_format == null)
        && ['gif', 'svg'].includes(outputFormat) && !capability?.outputFormats.includes(outputFormat)) {
        throw new Error(`${modelCfg.modelId} 不支持 ${outputFormat.toUpperCase()} 输出，请选择兼容的输出格式或模型。`);
    }
    const relayJson = !modelCfg.providerModelId && !edit && isRelayImageEndpoint(url);
    const requestBody = {
        model: modelCfg.modelId,
        prompt,
        n: 1
    };

    if (capability) {
        if (edit && !capability.maxReferences) throw new Error(`${modelCfg.modelId} 不支持参考图编辑。`);
        if (edit && !referenceImages.length) throw new Error('图片编辑至少需要一张参考图。');
        if (referenceImages.length > capability.maxReferences) {
            throw new Error(`${modelCfg.modelId} 最多支持 ${capability.maxReferences} 张参考图。`);
        }
        requestBody.prompt = customParams.prompt ?? prompt;
        Object.assign(requestBody, buildKnownOpenAiImageParams(capability, {
            ...protocolParams,
            size: resolution,
            quality,
            moderation,
            background,
            ...customParams
        }, edit));
        if (relayJson) Object.assign(requestBody, Object.fromEntries(Object.entries(customParams)
            .filter(([key]) => !OPENAI_IMAGE_RESERVED_FIELDS.has(key)
                && !(requestBody.output_format === 'svg' && key === 'prompt_rewriter'))));
    } else {
        const size = normalizeOpenAiImageSize(resolution);
        const normalizedQuality = normalizeOpenAiImageQuality(quality);
        const normalizedModeration = normalizeOpenAiImageModeration(moderation);
        const normalizedBackground = normalizeOpenAiImageBackground(background);
        if (size) requestBody.size = size;
        if (normalizedQuality) requestBody.quality = normalizedQuality;
        if (normalizedModeration) requestBody.moderation = normalizedModeration;
        if (normalizedBackground) requestBody.background = normalizedBackground;
    }

    const guideImage = mask?.data || getPrimaryImageInput(inputs.mask);
    const useMarkup = protocol === 'openai' && protocolParams.edit_guide === 'markup';
    if (requestBody.output_format === 'svg' && (edit || referenceImages.length || guideImage || useMarkup)) {
        throw new Error('SVG 只能用于纯文本生成，不支持参考图编辑。');
    }
    if (requestBody.output_format === 'gif' && guideImage && !useMarkup) {
        throw new Error('GIF 图片编辑不支持遮罩。');
    }
    if (useMarkup) {
        if (!capability?.supportsMarkup) throw new Error('当前模型不支持标注图层，请选择支持标注的模型或切换为遮罩。');
        if (!guideImage) throw new Error('标注引导编辑需要连接一张标注图层。');
        if (!edit || !referenceImages.length) throw new Error('标注图层需要第一张参考图，并使用 OpenAI 图片编辑接口。');
        if (normalizeImageList(inputs.mask).length > 1) throw new Error('OpenAI 图片编辑只支持一张标注图层。');
        requestBody.markup = { name: 'markup.png', type: 'image/png', data: guideImage };
    } else if (mask?.data && (edit || !capability)) {
        requestBody.mask = {
            name: mask.name || 'mask.png',
            type: mask.type || 'image/png',
            size: Number(mask.size) || 0,
            data: mask.data
        };
    }

    if (referenceImages.length > 0 && (edit || !capability || relayJson)) requestBody.reference_images = referenceImages;

    return capability ? requestBody : applyCustomRequestParams(requestBody, inputs);
}

function normalizeNewApiAsyncImageResolution(resolution) {
    const value = String(resolution || '').trim().toLowerCase();
    if (value === '1k' || value === '2k' || value === '4k') return value;
    return '';
}

export function buildNewApiAsyncImageRequest({ modelCfg, prompt, aspect, resolution, inputs = {} }) {
    const requestBody = {
        model: modelCfg.modelId,
        prompt
    };

    if (aspect) requestBody.aspect_ratio = aspect;

    const normalizedResolution = normalizeNewApiAsyncImageResolution(resolution);
    if (normalizedResolution) requestBody.resolution = normalizedResolution;

    const imageUrls = getOpenAiReferenceImages(inputs);
    if (imageUrls.length > 0) requestBody.image_urls = imageUrls;

    return applyCustomRequestParams(requestBody, inputs);
}

function applyVideoRatioParam(requestBody, aspectRatio, useSizeParam = false) {
    if (!aspectRatio) return;
    if (useSizeParam) requestBody.size = aspectRatio;
    else requestBody.aspect_ratio = aspectRatio;
}

export function buildUnifiedVideoRequest({
    modelCfg,
    prompt,
    aspectRatio,
    useSizeParam = false,
    duration = '',
    loop = false,
    enhancePrompt = false,
    enableUpsample = false,
    inputs = {}
}) {
    const requestBody = {
        model: modelCfg.modelId,
        prompt
    };

    applyVideoRatioParam(requestBody, aspectRatio, useSizeParam);
    if (duration) requestBody.duration = duration;
    requestBody.loop = loop === true;
    requestBody.enhance_prompt = enhancePrompt === true;
    requestBody.enable_upsample = enableUpsample === true;

    const frameImages = getUnifiedVideoFrameImages(inputs);
    if (frameImages.length > 0) requestBody.images = frameImages;

    const ingredientImages = getUnifiedVideoIngredientImages(inputs);
    if (ingredientImages.length > 0) requestBody.Ingredients_images = ingredientImages;

    return applyCustomRequestParams(requestBody, inputs);
}

export function buildOpenAiVideoRequest({ modelCfg, prompt, aspectRatio, useSizeParam = false, duration = '', loop = false, inputs = {} }) {
    const requestBody = {
        model: modelCfg.modelId,
        prompt
    };

    applyVideoRatioParam(requestBody, aspectRatio, useSizeParam);
    if (duration) requestBody.duration = duration;
    requestBody.loop = loop === true;

    const frameImages = getUnifiedVideoFrameImages(inputs);
    if (frameImages.length > 0) requestBody.image = frameImages;

    const ingredientImages = getUnifiedVideoIngredientImages(inputs);
    if (ingredientImages.length > 0) requestBody.Ingredients_images = ingredientImages;

    return protocolCatalog.encodeMedia(modelCfg, applyCustomRequestParams(requestBody, inputs));
}

export function buildDoubaoVideoRequest({
    modelCfg,
    prompt,
    aspectRatio,
    resolution = '',
    duration = '',
    cameraFixed = false,
    generateAudio = false,
    watermark = false,
    seed = '',
    inputs = {}
}) {
    const normalizedResolution = String(resolution || '').trim();
    const normalizedRatio = String(aspectRatio || '').trim();
    const normalizedDuration = parseInt(duration, 10);
    const normalizedSeed = seed === '' || seed === null || seed === undefined
        ? null
        : parseInt(seed, 10);

    const requestBody = {
        model: modelCfg.modelId,
        content: [
            {
                type: 'text',
                text: prompt
            }
        ]
    };

    if (normalizedResolution) requestBody.resolution = normalizedResolution;
    if (normalizedRatio) requestBody.ratio = normalizedRatio;
    if (Number.isFinite(normalizedDuration) && normalizedDuration > 0) requestBody.duration = normalizedDuration;
    requestBody.camera_fixed = cameraFixed === true;
    requestBody.watermark = watermark === true;
    if (generateAudio === true) requestBody.generate_audio = true;
    if (Number.isFinite(normalizedSeed) && normalizedSeed >= 0) requestBody.seed = normalizedSeed;

    addDoubaoImageContent(requestBody.content, getDoubaoVideoFrameImage(inputs, 'image_1'), 'first_frame');
    addDoubaoImageContent(requestBody.content, getDoubaoVideoFrameImage(inputs, 'image_2'), 'last_frame');
    getDoubaoVideoReferenceImages(inputs).forEach((url) => {
        addDoubaoImageContent(requestBody.content, url, 'reference_image');
    });

    return applyCustomRequestParams(requestBody, inputs);
}

export function extractVideoTaskId(result, protocol = '') {
    if (protocol === 'veo-openai') {
        return String(result?.id || '').trim();
    }
    if (protocol === 'doubao-video') {
        return String(
            result?.id ||
            result?.task_id ||
            result?.data?.id ||
            result?.data?.task_id ||
            result?.task?.id ||
            ''
        ).trim();
    }
    if (protocol === 'veo-unified') {
        return String(
            result?.id ||
            result?.task_id ||
            result?.taskId ||
            result?.data?.id ||
            result?.data?.task_id ||
            result?.detail?.id ||
            result?.detail?.task_id ||
            ''
        ).trim();
    }
    return String(
        result?.id ||
        result?.task_id ||
        result?.taskId ||
        result?.data?.id ||
        result?.data?.task_id ||
        ''
    ).trim();
}

export function extractVideoStatus(result, protocol = '') {
    if (protocol === 'doubao-video') {
        const rawStatus = result?.status || result?.state || result?.data?.status || result?.data?.state || result?.task?.status || '';
        return String(rawStatus || '').trim().toLowerCase();
    }
    const rawStatus = protocol === 'veo-openai'
        ? (result?.status || result?.state || '')
        : (result?.status || result?.state || result?.data?.status || result?.data?.state || '');
    return String(rawStatus || '').trim().toLowerCase();
}

export function extractVideoResult(result, protocol = '') {
    const pickVideoUrl = (data = {}) => {
        const candidates = [
            data?.content_url,
            data?.video_url,
            data?.url,
            Array.isArray(data?.result_urls) ? data.result_urls[0] : '',
            Array.isArray(data?.video_urls) ? data.video_urls[0] : '',
            Array.isArray(data?.metadata?.result_urls) ? data.metadata.result_urls[0] : '',
            Array.isArray(data?.metadata?.video_urls) ? data.metadata.video_urls[0] : ''
        ];
        const matched = candidates.find((value) => typeof value === 'string' && value.trim());
        return typeof matched === 'string' ? matched.trim() : '';
    };

    if (protocol === 'veo-openai') {
        return {
            url: pickVideoUrl(result),
            revisedPrompt: typeof result?.prompt === 'string' ? result.prompt : ''
        };
    }
    if (protocol === 'doubao-video') {
        const data = result?.data && typeof result.data === 'object' ? result.data : result;
        return {
            url: pickVideoUrl(data),
            revisedPrompt: typeof data?.prompt === 'string'
                ? data.prompt
                : (typeof data?.text === 'string' ? data.text : '')
        };
    }

    const data = result?.data && typeof result.data === 'object' ? result.data : result;
    return {
        url: pickVideoUrl(data),
        revisedPrompt: typeof data?.prompt === 'string' ? data.prompt : ''
    };
}

export function extractAsyncImageTaskId(result) {
    return String(
        result?.id ||
        result?.task_id ||
        result?.taskId ||
        result?.data?.id ||
        result?.data?.task_id ||
        result?.metadata?.task_id ||
        ''
    ).trim();
}

export function extractAsyncImageStatus(result) {
    return String(
        result?.status ||
        result?.state ||
        result?.task_status ||
        result?.data?.status ||
        result?.data?.state ||
        result?.data?.task_status ||
        ''
    ).trim().toLowerCase();
}

export function extractAsyncImageResult(result) {
    const pickImageUrl = (data = {}) => {
        const candidates = [
            data?.image_url,
            data?.url,
            data?.video_url,
            data?.content_url,
            Array.isArray(data?.image_urls) ? data.image_urls[0] : '',
            Array.isArray(data?.result_urls) ? data.result_urls[0] : '',
            Array.isArray(data?.metadata?.result_urls) ? data.metadata.result_urls[0] : '',
            Array.isArray(data?.metadata?.image_urls) ? data.metadata.image_urls[0] : ''
        ];
        const matched = candidates.find((value) => typeof value === 'string' && value.trim());
        return typeof matched === 'string' ? matched.trim() : '';
    };
    const data = result?.data && typeof result.data === 'object' ? result.data : result;
    return {
        url: pickImageUrl(data),
        revisedPrompt: typeof data?.prompt === 'string' ? data.prompt : ''
    };
}

function looksLikeBase64ImagePayload(value = '') {
    const compact = String(value || '').trim().replace(/\s+/g, '');
    if (compact.length < 100 || compact.length % 4 === 1) return false;
    return /^[A-Za-z0-9+/=_-]+$/.test(compact);
}

function buildImageResultFromString(value, mimeType = 'image/png') {
    const normalized = typeof value === 'string' ? value.trim() : '';
    if (!normalized) return null;
    if (/^data:image\//i.test(normalized)) return { dataUrl: normalized };
    if (/^https?:\/\//i.test(normalized)) return { url: normalized };
    if (looksLikeBase64ImagePayload(normalized)) {
        return {
            dataUrl: `data:${mimeType || 'image/png'};base64,${normalized}`
        };
    }
    return null;
}

function extractTtapiImageResult(result) {
    const containers = [
        result,
        result?.data,
        result?.result,
        result?.output,
        result?.response
    ].filter(Boolean);

    for (const container of containers) {
        if (Array.isArray(container)) {
            for (const item of container) {
                const imageResult = typeof item === 'string'
                    ? buildImageResultFromString(item)
                    : extractTtapiImageResult(item);
                if (imageResult) return imageResult;
            }
            continue;
        }

        if (typeof container !== 'object') continue;
        const mimeType = container.mimeType || container.mime_type || 'image/png';
        const directValue = [
            container.image_url,
            container.imageUrl,
            container.url,
            container.content_url,
            container.b64_json,
            container.b64Json,
            container.base64,
            container.image_base64
        ].find((value) => typeof value === 'string' && value.trim());
        const directResult = buildImageResultFromString(directValue, mimeType);
        if (directResult) return directResult;

        const arrayFields = [
            container.image_urls,
            container.imageUrls,
            container.urls,
            container.result_urls,
            container.images,
            container.outputs
        ].filter(Array.isArray);
        for (const items of arrayFields) {
            for (const item of items) {
                const imageResult = typeof item === 'string'
                    ? buildImageResultFromString(item, mimeType)
                    : extractTtapiImageResult(item);
                if (imageResult) return imageResult;
            }
        }
    }

    return null;
}

export function extractImageResult(apiCfg, result, modelCfg = null, requestedOutputFormat = '') {
    if (result?.cainflowRecoveredImage && result?.recoveredImage?.dataUrl) {
        return {
            dataUrl: result.recoveredImage.dataUrl,
            recovered: true,
            recoverySource: result.recoveredImage.source || 'backend'
        };
    }

    const protocol = getEffectiveProtocol(modelCfg, apiCfg);
    if (protocol === 'ttapi' || protocol === 'ttapi-openai') {
        return extractTtapiImageResult(result);
    }

    if (protocol === 'google') {
        const candidate = result?.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        for (const part of parts) {
            if (part?.thought === true) continue;
            const inlineData = part?.inlineData || part?.inline_data;
            if (inlineData?.data) {
                return {
                    dataUrl: `data:${inlineData.mimeType || inlineData.mime_type || 'image/png'};base64,${inlineData.data}`
                };
            }
        }
        return null;
    }

    const firstImage = result?.data?.[0];
    if (!firstImage) return null;

    const base64Data = firstImage.b64_json || firstImage.b64Json || '';
    if (base64Data) {
        const formats = ['png', 'jpeg', 'webp', 'gif', 'svg'];
        const seedream = protocol === 'seedream';
        const formatFromBytes = seedream && (base64Data.startsWith('/9j/') ? 'jpeg' : base64Data.startsWith('iVBORw0KGgo') ? 'png' : '');
        const outputFormat = [seedream ? firstImage.output_format : undefined, result.output_format, requestedOutputFormat,
            formatFromBytes, seedream ? getSeedreamProfile(imageVariantId(modelCfg, protocol))?.defaultFormat : undefined].find(format => formats.includes(format)) || 'png';
        const mimeType = outputFormat === 'svg' ? 'image/svg+xml' : `image/${outputFormat}`;
        return { dataUrl: `data:${mimeType};base64,${base64Data}` };
    }

    if (typeof firstImage.url === 'string' && firstImage.url.trim()) {
        return {
            url: firstImage.url.trim()
        };
    }

    return null;
}
