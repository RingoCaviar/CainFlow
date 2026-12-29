import { normalizeImageList, applyCustomRequestParams } from './inputs.js';
import { protocolCatalog } from '../protocols/catalog.js';

// Retained controls are preview inputs only. They cannot establish an authorization target.
export function encodeLegacyVideoPreview({ model, prompt, inputs, protocol, legacyControls: controls }, params) {
    const options = {
        modelCfg: model, prompt, inputs,
        aspectRatio: params.size || params.aspect_ratio || params.aspect || controls.aspect || '16:9',
        useSizeParam: (protocol === 'veo-unified' || protocol === 'veo-openai') &&
            (params.size !== undefined || controls.useSizeParam === true),
        duration: params.duration ?? '', loop: params.loop === true
    };
    if (protocol === 'veo-openai') return buildOpenAiVideoRequest(options);
    if (protocol === 'doubao-video') {
        return buildDoubaoVideoRequest({
            ...options, resolution: params.resolution ?? controls.resolution ?? '',
            duration: params.duration ?? controls.duration ?? '',
            cameraFixed: params.camera_fixed ?? (controls.cameraFixed === true),
            generateAudio: params.generate_audio ?? (controls.generateAudio === true),
            watermark: params.watermark ?? (controls.watermark === true),
            seed: params.seed ?? controls.seed ?? ''
        });
    }
    return buildUnifiedVideoRequest({
        ...options, enhancePrompt: params.enhance_prompt ?? (controls.enhancePrompt === true),
        enableUpsample: params.enable_upsample ?? (controls.enableUpsample === true)
    });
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

export function buildOpenAiVideoRequest({ modelCfg, prompt, aspectRatio, useSizeParam = false, duration = '', loop = false, inputs = {} }, protocols = protocolCatalog) {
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

    return protocols.encodeMedia(modelCfg, applyCustomRequestParams(requestBody, inputs));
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
