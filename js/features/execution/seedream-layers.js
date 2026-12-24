import { readImageSize, readImageSizeBytes } from '../prompt-agent/prompt-agent-image-tokens.js';

export function isSeedreamLayerMode(protocol, values) {
    return (protocol === 'seedream' || protocol === 'openlux-seedream') && [true, 'true'].includes(values?.layer_decomposition);
}

function booleanParameter(id, label) {
    return { id, label, taskTypes: ['image'], exposed: true, dataType: 'string', uiControl: 'select',
        options: [{ value: '', label: '默认' }, { value: 'true', label: '开启' }, { value: 'false', label: '关闭' }] };
}

export function seedreamLayerParameters(profile) {
    if (!profile?.label?.startsWith('5.')) return {};
    return {
        layer_decomposition: booleanParameter('layer_decomposition', '图层拆分'),
        ...(profile.label === '5.5' ? {
            layer_max_images: { id: 'layer_max_images', label: '拆层总张数上限（含底图，默认 30）',
                taskTypes: ['image'], exposed: true, dataType: 'number', uiControl: 'number', min: 2, max: 100 },
            text_recognition: booleanParameter('text_recognition', '规整文字 OCR')
        } : {})
    };
}

function optionalBoolean(value, label) {
    if (value === '' || value == null) return undefined;
    if ([true, 'true'].includes(value)) return true;
    if ([false, 'false'].includes(value)) return false;
    throw new Error(label + '取值必须为 true 或 false。');
}

export function applySeedreamLayers(body, values, profile, images) {
    const enabled = optionalBoolean(values.layer_decomposition, '图层拆分');
    if (enabled === undefined || !profile?.label.startsWith('5.')) return;
    body.layer_decomposition = enabled;
    if (!enabled) return;
    if (images.length !== 1) throw new Error('图层拆分需要一张 PNG 或 JPEG 参考图。');
    const [image] = images;
    const url = /^https?:\/\//i.test(image) ? new URL(image) : null;
    if (url ? /\.(gif|webp|bmp|heif|heic|tiff?|avif|svg)$/i.test(url.pathname) : !/^data:image\/(png|jpeg);base64,/.test(image)) {
        throw new Error('图层拆分仅支持 PNG 或 JPEG 参考图。');
    }
    const size = readImageSize(image);
    if (size && size.width * size.height < 512 * 512) throw new Error('拆层原图的总像素须至少为 262144。');
    if (body.size && !['auto', '1K', '1.5K', '2K'].includes(body.size)) throw new Error('图层拆分只支持 auto、1K、1.5K、2K 尺寸档位。');
    if (!body.prompt?.trim()) delete body.prompt;
    delete body.background;
    if (profile.label !== '5.5') return;
    const options = {};
    const limit = values.layer_max_images;
    if (limit != null && limit !== '') {
        const n = Number(limit);
        if (!['number', 'string'].includes(typeof limit) || !Number.isInteger(n) || n < 2 || n > 100) throw new Error('拆层最大总图片数须为 2 至 100 的整数，包含底图。');
        options.max_images = n;
    }
    const ocr = optionalBoolean(values.text_recognition, '文字识别');
    if (ocr !== undefined) options.text_recognition = ocr;
    if (Object.keys(options).length) body.layer_decomposition_options = options;
}

export async function validateRemoteSeedreamLayerSource(body, readImage, signal) {
    if (!body?.layer_decomposition || typeof body.image !== 'string' || !/^https?:\/\//i.test(body.image)) return;
    const blob = await readImage(body.image, signal);
    if (blob.size > 30 * 1024 ** 2) throw new Error('拆层原图超过 30 MB。');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const png = bytes.length >= 33 && [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((b, i) => bytes[i] === b);
    const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!png && !jpeg) throw new Error('拆层原图须为 PNG 或 JPEG。');
    const dimensions = readImageSizeBytes(bytes);
    if (!dimensions) throw new Error('无法读取拆层原图的尺寸。');
    const { width, height } = dimensions;
    if (width * height < 262144 || width * height > 36000000 || Math.max(width, height) > 16 * Math.min(width, height)) {
        throw new Error('拆层原图须为 262144 至 36000000 像素，最大宽高比为 16:1。');
    }
}

export function orderedSeedreamLayers(result, body, modelId) {
    const data = result?.data;
    if (result?.error || !Array.isArray(data) || !data.length) throw new Error(result?.error?.message || '拆层响应缺少完整图层。');
    const indices = new Set();
    for (const item of data) {
        if (item?.error || (!item?.url && !item?.b64_json)) throw new Error(item?.error?.message || '拆层结果缺少图片。');
        if (!Number.isSafeInteger(item.z_index) || item.z_index < 0 || indices.has(item.z_index)) throw new Error('拆层结果的图层序号无效或重复。');
        indices.add(item.z_index);
    }
    const version = modelId || result.model || body.model;
    const limit = /seedream-5-0-(?:flash|pro)-/.test(version) ? 17 : body.layer_decomposition_options?.max_images ?? 30;
    if (!indices.has(0) || data.length > limit) throw new Error('拆层结果缺少底图或超出请求上限。');
    return [...data].sort((a, b) => a.z_index - b.z_index);
}

export function seedreamLayerMetadata(item, body) {
    const { z_index, name, description, bounding_box, text_recognition } = item;
    return Object.fromEntries(Object.entries({ z_index, name, description, bounding_box, text_recognition,
        layerOcrRequested: body.layer_decomposition_options?.text_recognition === true }).filter(([,value]) => value != null));
}
