import { getGoogleImageCapabilities } from './google-image-capabilities.js';
import { resolveImageRequestSize } from './image-generation-size.js';
import { normalizeImageList, getImageInputKeys, getCustomRequestParams } from './inputs.js';

export function fileAttachmentError(message) {
    return Object.assign(new Error(message), { fileImportFailure: true });
}

export function googleFileAttachmentParts(files) {
    return files.map(({ mimeType, data, fileUri }) => fileUri ? { fileData: { mimeType, fileUri } } : { inlineData: { mimeType, data } });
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
