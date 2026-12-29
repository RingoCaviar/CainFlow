import { OPENAI_GIF_FRAME_PARAMETERS } from './openai-image-capabilities.js';
import { getOpenAiReferenceImages } from './inputs.js';

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_MARKUP_PIXELS = 16_777_216;

async function validateMarkupImage(blob) {
    if (blob.type.toLowerCase() !== 'image/png') throw new Error('OpenAI 标注图层必须是透明 PNG 图片。');
    if (blob.size > 50 * 1024 * 1024) throw new Error('OpenAI 标注图层不能超过 50 MB。');
    const header = await blob.slice(0, 33).arrayBuffer();
    const bytes = new Uint8Array(header);
    const fields = new DataView(header);
    if (bytes.length < 33 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
        || fields.getUint32(8) !== 13 || fields.getUint32(12) !== 0x49484452) {
        throw new Error('OpenAI 标注图层必须是有效的 PNG 图片。');
    }
    const width = fields.getUint32(16);
    const height = fields.getUint32(20);
    if (!width || !height || width * height > MAX_MARKUP_PIXELS) {
        throw new Error('OpenAI 标注图层的像素数必须在 1 至 16,777,216 之间。');
    }
}

function imageFileExtension(mimeType) {
    const mime = String(mimeType || '').toLowerCase();
    if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
    if (mime.includes('webp')) return 'webp';
    if (mime.includes('gif')) return 'gif';
    return 'png';
}

export function describeImageEdit(requestBody, inputs, modelId, mapping) {
    const referenceImages = getOpenAiReferenceImages(inputs);
    const guideField = requestBody[mapping.markup ?? 'markup']?.data ? 'markup' : requestBody[mapping.mask ?? 'mask']?.data ? 'mask' : '';
    const guide = requestBody[mapping[guideField] ?? guideField];
    if (referenceImages.length === 0 && !guideField) return requestBody;
    const guideSize = guideField === 'mask' ? `, ${guide.size || 0} bytes` : '';
    return {
        ...getOpenAiImageEditFields(requestBody, modelId, mapping),
        image: `[${referenceImages.length} reference image file(s)]`,
        ...(guideField ? { [guideField]: `[${guideField} file: ${guide.name || guideField + '.png'}${guideSize}]` } : {})
    };
}

export function getOpenAiImageEditFields(requestBody, modelId, mapping = {}) {
    const fields = ['model', 'prompt', 'n', 'size', 'quality', 'moderation', 'background'];
    // The request adapter already validated these fields. Aliases use the same edit form.
    fields.push('output_format', 'output_compression', 'input_fidelity', 'response_format', 'complexity',
        'safety_identifier', 'user', ...Object.keys(OPENAI_GIF_FRAME_PARAMETERS));
    return Object.fromEntries(fields.map(key => mapping[key] ?? key)
        .filter(key => requestBody[key] !== undefined && requestBody[key] !== null && requestBody[key] !== '')
        .map(key => [key, requestBody[key]]));
}

export async function buildOpenAiImageEditFormData(requestBody, inputs, modelId, readImage, mapping = {}) {
    const formData = new FormData();
    const referenceImages = getOpenAiReferenceImages(inputs);
    const imageField = (mapping.image ?? 'image') + (referenceImages.length > 1 ? '[]' : '');
    const maskField = mapping.mask ?? 'mask';
    const markupField = mapping.markup ?? 'markup';
    for (const [field, value] of Object.entries(getOpenAiImageEditFields(requestBody, modelId, mapping))) formData.append(field, String(value));

    for (const [index, value] of referenceImages.entries()) {
        const blob = await readImage(value);
        if (blob.type === 'image/svg+xml' || blob.type === 'image/gif') {
            throw new Error('OpenAI 图片编辑的参考图须为静态 PNG、JPEG 或 WebP。');
        }
        formData.append(imageField, blob, `reference_${index + 1}.${imageFileExtension(blob.type)}`);
    }
    if (requestBody[maskField]?.data) {
        const blob = await readImage(requestBody[maskField].data);
        if (blob.type && blob.type.toLowerCase() !== 'image/png') throw new Error('OpenAI 图片编辑遮罩必须是 PNG 图片');
        if (blob.size > 4 * 1024 * 1024) throw new Error('OpenAI 图片编辑遮罩不能超过 4MB');
        formData.append(maskField, blob, requestBody[maskField].name || 'mask.png');
    }
    if (requestBody[markupField]?.data) {
        const blob = await readImage(requestBody[markupField].data);
        await validateMarkupImage(blob);
        formData.append(markupField, blob, requestBody[markupField].name || 'markup.png');
    }
    return formData;
}
