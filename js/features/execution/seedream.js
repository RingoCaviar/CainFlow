import { applySeedreamEditing, seedreamEditingParameters } from './seedream-editing.js';
import { applySeedreamGroups, seedreamGroupParameters } from './seedream-groups.js';
import { applySeedreamLayers, seedreamLayerParameters } from './seedream-layers.js';
import { readImageSize } from '../prompt-agent/prompt-agent-image-tokens.js';

// 北京区方舟图片生成 API：https://console.volcengine.com/ark/region:cn-beijing/docs/image-generation-api
const model40 = 'doubao-seedream-4-0-260415';
const modelPro = 'doubao-seedream-5-0-pro-260628';
const modelFlash = 'doubao-seedream-5-0-flash-260915';
const model55 = 'doubao-seedream-5-5-261028';
const four = { label: '4.0', sizes: ['1K', '2K', '4K'], maxPixels: 4096 ** 2, maxReferences: 14, fast: true, defaultFormat: 'jpeg' };
const five = { sizes: ['1K', '1.5K', '2K'], maxPixels: 4624220, maxReferences: 10, defaultFormat: 'jpeg' };
export const seedreamModels = Object.freeze({
    [model40]: four, 'doubao-seedream-4-0-20260415': four,
    [modelPro]: { ...five, label: '5.0 Pro', fast: true },
    [modelFlash]: { ...five, label: '5.0 Flash' },
    [model55]: { ...five, label: '5.5', defaultFormat: 'png', maxPixels: 2880 ** 2 }
});
export const seedreamReplacements = new Map([
    ['doubao-seedream-4-0-250828', model40],
    ...['doubao-seedream-3-0-t2i-250415', 'doubao-seedream-4-5-251128',
        'doubao-seedream-5-0-lite-260128', 'doubao-seedream-5-0-260128'].map(id => [id, modelPro])
]);

export const OPENLUX_SEEDREAM_PROTOCOL = 'openlux-seedream';

export function isSeedreamImageProtocol(protocol) {
    return protocol === 'seedream' || protocol === OPENLUX_SEEDREAM_PROTOCOL;
}

export function imageVariantId(model, protocol = model?.protocol) {
    const modelId = model?.modelId;
    if (model?.seedreamModelId && isSeedreamImageProtocol(protocol) && !getSeedreamProfile(modelId)) {
        return model.seedreamModelId;
    }
    return modelId;
}

export function getSeedreamProfile(modelId) {
    return Object.hasOwn(seedreamModels, modelId) ? seedreamModels[modelId] : undefined;
}

export function validateSeedreamSize(width, height, modelId) {
    const w = Number(width), h = Number(height);
    const profile = getSeedreamProfile(modelId);
    const errors = [];
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0) {
        errors.push('宽高须为正整数。');
    } else if (profile && (w * h < 921600 || w * h > profile.maxPixels || Math.max(w, h) > 16 * Math.min(w, h))) {
        errors.push(`总像素范围 921600–${profile.maxPixels}，最大宽高比为 16:1。`);
    }
    return { valid: !errors.length, width: w, height: h, errors };
}

export function seedreamParameters(profile) {
    function select(id, label, values) {
        return { id, label, exposed: true, taskTypes: ['image'], uiControl: 'select', dataType: 'string',
            options: [{ value: '', label: '默认' }, ...values.map(value => ({ value, label: value }))] };
    }
    const parameters = {
        referenceImages: { id: 'referenceImages', label: '参考图', exposed: true, inputPort: true,
            portType: 'image', portOnly: true, ...(profile ? { portCount: profile.maxReferences } : {}) },
        response_format: select('response_format', '返回格式', ['url', 'b64_json']),
        watermark: select('watermark', '水印', ['true', 'false'])
    };
    if (!profile) return parameters;
    return {
        ...parameters,
        ...seedreamEditingParameters(profile),
        ...seedreamGroupParameters(profile),
        ...seedreamLayerParameters(profile),
        optimize_prompt_mode: select('optimize_prompt_mode', '提示词优化', profile.fast ? ['standard', 'fast'] : ['standard']),
        ...(profile !== four ? {
            output_format: select('output_format', '图片格式', ['png', 'jpeg']),
            safety_identifier: { id: 'safety_identifier', label: '终端用户标识', taskTypes: ['image'], exposed: true, uiControl: 'text', dataType: 'string', maxLength: 64 }
        } : {})
    };
}

export function seedreamResultMetadata(result, headers) {
    const image = result?.data?.[0] || {};
    return Object.fromEntries(Object.entries({
        model: result.model, created: result.created, size: image.size, output_format: image.output_format,
        background: image.background, usage: result.usage, safety_identifier: result.safety_identifier,
        requestId: headers?.get('x-request-id') || headers?.get('x-tt-logid') || result.request_id
    }).filter(([, value]) => value != null));
}

function referenceDimensions(image, type, encoded) {
    if (type !== 'bmp' && type !== 'tiff') return readImageSize(image);
    const raw = atob(encoded.slice(0, 262144));
    const view = new DataView(Uint8Array.from(raw, char => char.charCodeAt(0)).buffer);
    if (type === 'bmp' && view.byteLength >= 26) {
        if (view.getUint32(14, true) === 12) return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
        return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
    }
    if (type !== 'tiff' || view.byteLength < 8) return null;
    const littleEndian = raw.startsWith('II');
    const directory = view.getUint32(4, littleEndian);
    if (directory + 2 > view.byteLength) return null;
    const entries = view.getUint16(directory, littleEndian);
    const dimensions = {};
    for (let i = 0; i < entries; i++) {
        const offset = directory + 2 + i * 12;
        if (offset + 12 > view.byteLength) break;
        const tag = view.getUint16(offset, littleEndian), format = view.getUint16(offset + 2, littleEndian);
        if ((tag !== 256 && tag !== 257) || (format !== 3 && format !== 4) || view.getUint32(offset + 4, littleEndian) !== 1) continue;
        dimensions[tag === 256 ? 'width' : 'height'] = format === 3 ? view.getUint16(offset + 8, littleEndian) : view.getUint32(offset + 8, littleEndian);
    }
    return dimensions.width != null && dimensions.height != null ? dimensions : null;
}

export function buildSeedreamRequest({ model, variantId, prompt, resolution, images, parameters, values = {} }) {
    const body = { model: model.modelId, prompt };
    if (resolution) body.size = resolution;
    const limit = parameters.referenceImages ? (parameters.referenceImages.portCount ?? Infinity) : 0;
    if (images.length > limit) throw new Error(`当前模型最多接收 ${limit} 张参考图。`);
    for (const [index, image] of images.entries()) {
        if (/^https?:\/\//i.test(image)) {
            if (!URL.canParse(image) || !new URL(image).hostname) throw new Error(`第 ${index + 1} 张参考图的 URL 无效。`);
            continue;
        }
        const data = /^data:image\/(jpeg|png|webp|bmp|tiff|gif|heic|heif);base64,/.exec(image);
        if (!data || image.length === data[0].length) throw new Error(`第 ${index + 1} 张参考图需要可访问的 URL 或受支持的图片 data URL。`);
        const encoded = image.slice(data[0].length);
        const bytes = Math.floor((image.length - data[0].length) * 3 / 4) - (image.endsWith('==') ? 2 : image.endsWith('=') ? 1 : 0);
        if (bytes > 30 * 1024 ** 2) throw new Error(`第 ${index + 1} 张参考图超过 30 MB。`);
        if (encoded.length % 4 === 1 || (encoded.endsWith('=') && encoded.length % 4 !== 0) || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
            throw new Error(`第 ${index + 1} 张参考图的 Base64 无效。`);
        }
        const header = atob(encoded.slice(0, 64));
        const type = data[1];
        const matches = {
            png: header.startsWith('\x89PNG\r\n\x1a\n') && header.slice(12, 16) === 'IHDR',
            jpeg: header.startsWith('\xff\xd8\xff'),
            gif: /^GIF8[79]a/.test(header),
            webp: header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP',
            bmp: header.startsWith('BM'),
            tiff: header.startsWith('II*\0') || header.startsWith('MM\0*'),
            heic: header.slice(4, 8) === 'ftyp', heif: header.slice(4, 8) === 'ftyp'
        };
        if (!matches[type]) throw new Error(`第 ${index + 1} 张参考图与声明的图片格式不符。`);
        const dimensions = referenceDimensions(image, type, encoded);
        if (dimensions) {
            const { width, height } = dimensions;
            if (Math.min(width, height) <= 14 || width * height > 36000000 || Math.max(width, height) > 16 * Math.min(width, height)) {
                throw new Error(`第 ${index + 1} 张参考图的尺寸不符合 Seedream 要求（边长大于 14，最多 3600 万像素，最大比例 16:1）。`);
            }
        }

    }
    if (images.length) body.image = images.length === 1 ? images[0] : images;
    for (const key of ['response_format', 'output_format', 'watermark', 'optimize_prompt_mode', 'safety_identifier']) {
        const param = parameters[key], value = values[key];
        if (value == null || value === '' || !param) continue;
        if (param.options && !param.options.some(option => option.value === String(value))) throw new Error(`${param.label}的取值不适用于当前模型。`);
        if (key === 'safety_identifier' && (typeof value !== 'string' || Array.from(value).length > 64)) throw new Error('终端用户标识最多 64 个字符。');
        if (key === 'optimize_prompt_mode') body.optimize_prompt_options = { mode: value };
        else body[key] = key === 'watermark' ? String(value) === 'true' : value;
    }
    const profile = getSeedreamProfile(variantId);
    if (profile) {
        const active = Object.fromEntries(Object.entries(values).filter(([key]) => Object.hasOwn(parameters, key)));
        applySeedreamLayers(body, active, profile, images);
        if (!body.layer_decomposition) applySeedreamEditing(body, active, profile, images);
        applySeedreamGroups(body, active, profile, images);
    }
    return body;
}
