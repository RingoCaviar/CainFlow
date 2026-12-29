import { protocolCatalog } from '../protocols/catalog.js';
import { getOpenAiImageCapabilities, OPENAI_GIF_FRAME_PARAMETERS } from './openai-image-capabilities.js';
import { validateOpenAiImageSize } from './image-generation-size.js';
import { hasOpenAiReferenceImages } from './generation.js';
import { normalizeImageList, getOpenAiReferenceImages, getCustomRequestParams, applyCustomRequestParams } from './inputs.js';

function normalizeOpenAiImageSize(resolution) {
    const value = String(resolution || '').trim().toLowerCase();
    if (value === 'auto') return 'auto';
    return /^\d{2,5}x\d{2,5}$/.test(value) ? value : '';
}

function normalizeOpenAiImageQuality(quality) {
    const value = String(quality || '').trim().toLowerCase();
    return protocolCatalog.get('openai').parameters.quality.includes(value) ? value : '';
}

function normalizeOpenAiImageModeration(moderation) {
    const value = String(moderation || '').trim().toLowerCase();
    return value === 'low' || value === 'auto' ? value : '';
}

function normalizeOpenAiImageBackground(background) {
    const value = String(background || '').trim().toLowerCase();
    return value === 'transparent' || value === 'opaque' || value === 'auto' ? value : '';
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

export function buildTtapiOpenAiImageRequest({ referenceConfig = { requestField: 'images' }, modelCfg, prompt, resolution, quality, moderation, background, inputs = {}, protocolParams = {} }) {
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
    if (options.size && size !== 'auto' && (!size || !validateOpenAiImageSize(...size.split('x')).valid)) {
        throw new Error('图片尺寸无效，请在节点中重新选择分辨率。');
    }
    if (size) params.size = size;

    for (const [field, group] of Object.entries(OPENAI_IMAGE_OPTION_GROUPS)) {
        const value = String(options[field] ?? '').trim().toLowerCase();
        if (capability[group].includes(value)) params[field] = value;
    }
    if (!edit) delete params.input_fidelity;
    if (!['standard', 'hd'].includes(params.quality)) {
        delete params.response_format;
        delete params.style;
    }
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
    if (['jpeg', 'webp'].includes(params.output_format) && rawCompression) {
        if (!/^\d+$/.test(rawCompression) || Number(rawCompression) > 100) {
            throw new Error('output_compression 必须是 0 至 100 的整数。');
        }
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
    const capability = protocol === 'openai' ? getOpenAiImageCapabilities() : null;
    const referenceImages = getOpenAiReferenceImages(inputs);
    const customParams = getCustomRequestParams(inputs);
    const outputFormat = String(customParams.output_format ?? protocolParams.output_format ?? '').trim().toLowerCase();
    if (protocol === 'openai' && (capability || customParams.output_format == null)
        && ['gif', 'svg'].includes(outputFormat) && !capability?.outputFormats.includes(outputFormat)) {
        throw new Error(`${modelCfg.modelId} 不支持 ${outputFormat.toUpperCase()} 输出，请选择兼容的输出格式或模型。`);
    }
    const relayJson = !edit && isRelayImageEndpoint(url);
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

    const guideImage = mask?.data || (normalizeImageList(inputs.mask)[0] || '');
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
