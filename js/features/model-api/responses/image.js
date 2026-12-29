import { getSeedreamProfile, imageVariantId } from '../media/seedream.js';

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

export function decodeImageResult(result, modelCfg = null, requestedOutputFormat = '', protocol = modelCfg?.protocol) {
    if (result?.cainflowRecoveredImage && result?.recoveredImage?.dataUrl) {
        return {
            dataUrl: result.recoveredImage.dataUrl,
            recovered: true,
            recoverySource: result.recoveredImage.source || 'backend'
        };
    }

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
