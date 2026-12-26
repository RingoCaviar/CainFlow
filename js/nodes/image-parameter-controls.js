import { protocolCatalog } from '../features/model-api/index.js';
import { resolveDeclarativeProtocolVariant } from '../features/execution/protocols/declarative-protocol-schema.js';
import { getOpenAiImageCapabilities, OPENAI_GIF_FRAME_PARAMETERS } from '../features/execution/openai-image-capabilities.js';
import { getGoogleImageCapabilities } from '../features/execution/google-image-capabilities.js';

export function supportsImageWebSearch(protocol, modelId) {
    if (protocol === 'google') return getGoogleImageCapabilities(modelId)?.search !== false;
    return !['seedream', 'openai', 'ttapi-openai', 'newapi-image-async'].includes(protocol);
}

export function supportsOpenAiOutputCompression(format) {
    return format === 'jpeg' || format === 'webp';
}

export const OPENAI_GIF_FRAME_FIELDS = Object.freeze(Object.keys(OPENAI_GIF_FRAME_PARAMETERS));

export function isOpenAiImageOutputFieldActive(field, format) {
    if (field === 'output_compression') return supportsOpenAiOutputCompression(format);
    return !OPENAI_GIF_FRAME_FIELDS.includes(field) || format === 'gif';
}

const DEFAULT_VALUES = {
    quality: ['auto', 'low', 'medium', 'high'],
    moderation: ['auto', 'low'],
    background: ['auto', 'transparent', 'opaque']
};
const LABELS = {
    '': '默认', auto: '自动', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高',
    standard: '标准', hd: '高清', transparent: '透明', opaque: '不透明'
};

export function getImageParameterValues(protocol, modelId, model) {
    if (model?.providerModelId) return protocolCatalog.get(model.protocolId)?.parameters || {};
    if (protocol === 'ttapi-openai') return DEFAULT_VALUES;
    if (protocol !== 'openai') return {};
    const capabilities = getOpenAiImageCapabilities(modelId);
    return capabilities ? {
        quality: capabilities.qualities.length > 1 ? capabilities.qualities : [],
        moderation: capabilities.moderations,
        background: capabilities.backgrounds
    } : DEFAULT_VALUES;
}

const STANDARD_PROTOCOL_FIELDS = new Set([
    'referenceImages', 'prompt', 'model', 'aspect', 'aspect_ratio', 'resolution', 'image_size',
    'size', 'quality', 'moderation', 'background', 'search', 'google_search'
]);
export function getImageGenerateExtraProtocol(protocol, modelId, drafts = {}) {
    if (!protocol?.parameters) return null;
    if (protocol.id === 'seedream') {
        protocol = resolveDeclarativeProtocolVariant(protocol, modelId).configuration;
    }
    const capabilities = protocol.id === 'openai' ? getOpenAiImageCapabilities(modelId) : null;
    const outputFormats = capabilities?.outputFormats || [];
    const savedFormat = drafts?.output_format;
    const unavailableFormat = ['gif', 'svg'].includes(savedFormat) && !outputFormats.includes(savedFormat) ? savedFormat : '';
    const openAiOptions = {
        output_format: unavailableFormat ? [...outputFormats, unavailableFormat] : outputFormats,
        input_fidelity: capabilities?.inputFidelities?.length > 1 ? capabilities.inputFidelities : [],
        style: capabilities?.styles,
        response_format: capabilities?.responseFormats,
        complexity: capabilities?.complexities,
        edit_guide: capabilities?.supportsMarkup || drafts?.edit_guide === 'markup' ? ['mask', 'markup'] : []
    };
    const parameters = Object.entries(protocol.parameters).reduce((result, [paramId, param]) => {
        const effectiveId = param.id || paramId;
        const extraBackground = protocol.id === 'seedream' && effectiveId === 'background';
        if (param.exposed !== true || param.taskTypes && !param.taskTypes.includes('image')
            || (!extraBackground && (STANDARD_PROTOCOL_FIELDS.has(paramId) || STANDARD_PROTOCOL_FIELDS.has(effectiveId)))) return result;
        if (protocol.id === 'openai' && Object.hasOwn(openAiOptions, effectiveId)) {
            const values = openAiOptions[effectiveId];
            if (values?.length) result[paramId] = {
                ...param,
                options: (param.options || []).filter(option => !option.value || values.includes(option.value)).map(option =>
                    effectiveId === 'output_format' && unavailableFormat && option.value === unavailableFormat
                        ? { ...option, disabled: true, label: `${option.label}（当前模型不支持）` } : option),
                ...(effectiveId === 'edit_guide' ? {
                    note: capabilities?.supportsMarkup ? '标注图层使用与首张参考图同尺寸的透明 PNG。'
                        : '当前模型不支持标注图层。请切换模型，或明确将连接用作遮罩。'
                } : {})
            };
        } else {
            if (protocol.id === 'openai' && effectiveId === 'output_compression' && !capabilities?.outputFormats.some(supportsOpenAiOutputCompression)) return result;
            if (protocol.id === 'openai' && OPENAI_GIF_FRAME_FIELDS.includes(effectiveId) && !capabilities?.outputFormats.includes('gif')) return result;
            result[paramId] = param;
        }
        return result;
    }, {});
    return Object.keys(parameters).length ? { ...protocol, parameters } : null;
}

export function renderImageParameterOptions(name, values, selected = '') {
    const current = String(selected || '').toLowerCase();
    const options = values?.length ? values : DEFAULT_VALUES[name];
    return ['', ...options].map(value =>
        `<option value="${value}"${value === current ? ' selected' : ''}>${name === 'moderation' && value === 'low' ? '低限制' : LABELS[value]}</option>`
    ).join('');
}

// A retired value stays selected for inspection and persistence. It must not
// appear in the choices offered by the select menu or the Agent schema.
export function showRetiredImageValue(control, value, label = value) {
    const retired = new Option(`${label} 已不可用`, value, true, true);
    retired.disabled = true;
    control.add(retired);
}

export function syncImageParameterControls(documentRef, id, protocol, modelId, model, data, provider) {
    const fields = getImageParameterValues(protocol, modelId, model);
    for (const name of Object.keys(DEFAULT_VALUES)) {
        const values = fields[name] || [];
        const field = documentRef.getElementById(`${id}-${name}-field`);
        const control = documentRef.getElementById(`${id}-${name}`);
        if ((!provider || model?.providerModelId) && control) {
            const saved = data?.[name] ?? '';
            const invalid = saved && saved !== 'auto' && !values.includes(saved);
            field?.classList.toggle('hidden', !invalid && values.length === 0);
            control.innerHTML = values.length ? renderImageParameterOptions(name, values, saved) : '<option value="">取消原值</option>';
            if (invalid) {
                const label = { quality: '质量', background: '背景', moderation: '审核' }[name];
                const owner = provider ? `${provider.name || model.providerId} · ${model.name} · ` : '';
                showRetiredImageValue(control, saved, `${owner}${label} ${LABELS[saved] || saved}`);
            }
            control.onchange = () => {
                if (!values.length && !control.value) field?.classList.add('hidden');
            };
            continue;
        }
        field?.classList.toggle('hidden', values.length === 0);
        if (control) control.innerHTML = renderImageParameterOptions(name, values, data?.[name]);
    }
}
