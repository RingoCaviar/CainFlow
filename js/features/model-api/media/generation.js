import { createMediaPlan, mediaProfile, resolveSizeIntent } from './plan.js';
import { encodeVideoTemplate } from '../protocols/video-template.js';
import { protocolCatalog } from '../protocols/catalog.js';
import { imageSizeConflicts } from './image-generation-size.js';
import { buildOpenAiVideoRequest, encodeLegacyVideoPreview } from './video-encoding.js';
import { getImageInputKeys, normalizeImageList } from './inputs.js';

export function hasOpenAiReferenceImages(inputs = {}) {
    return getImageInputKeys(inputs).some((key) => normalizeImageList(inputs[key]).length > 0);
}

export function resolveProviderUrl(apiCfg, modelCfg, taskType, options = {}, protocols = protocolCatalog) {
    if (taskType === 'chat') throw new Error('文本请求必须使用已绑定的模型部署。');
    if (!modelCfg?.providerModelId) throw new Error('请在设置中选择供应商及用途协议。');
    const edit = taskType === 'image' && hasOpenAiReferenceImages(options.inputs);
    return protocols.mediaUrl(modelCfg, apiCfg, taskType, edit ? 'edit' : options.action || 'create',
        options.videoId || options.taskId);
}

export function uploadGrant(provider, profile) {
    const grants = provider.modelAccess?.targets?.filter(t => t.operation === 'upload' && t.url === profile.upload?.url);
    return grants?.length === 1 ? { ...grants[0], providerId: provider.id } : undefined;
}

export function imageParameterConflicts(settings, protocol, fields) {
    const conflicts = imageSizeConflicts(settings, protocol);
    for (const [key, label] of Object.entries({ quality: '质量', moderation: '审核', background: '背景' })) {
        const value = settings[key];
        if (value && value !== 'auto' && !fields?.[key]?.includes(value)) conflicts[key] = label;
    }
    return Object.entries(conflicts).map(([key, label]) => `${label}原值 ${settings[key]}`);
}

export function planGenerationInputs({ kind, model, provider, prompt, inputs = {}, settings, files = [], preview, mediaBindings }, protocols = protocolCatalog) {
    const profile = mediaProfile(model, provider);
    const parameters = settings.protocolParams || {};
    if (model?.providerModelId) {
        const definition = protocols.media(model, provider, kind);
        if (kind === 'image') {
            const conflicts = imageParameterConflicts(settings, model.protocol, definition.parameters);
            if (conflicts.length) {
                throw Error(`${provider.name || provider.id} · ${model.name || model.modelId} 的${conflicts.join('、')} 已不可用，请取消或重选。`);
            }
        }
        if (kind === 'video' && definition.parameters.seconds && parameters.duration != null && parameters.duration !== '' &&
            !definition.parameters.seconds.some(value => parameters.duration === value + 's')) {
            throw Error('原时长已不可用，请重新选择视频时长。');
        }
    }
    const sources = [];
    function add(role, type, source) {
        sources.push({ role, type, id: role + '-' + sources.length, order: sources.length, source });
    }
    for (const key of [...getImageInputKeys(inputs), 'mask']) {
        const frame = kind === 'video' && ({ image_1: 'firstFrame', image_2: 'lastFrame' })[key];
        for (const value of normalizeImageList(inputs[key])) {
            add(key === 'mask' ? 'mask' : frame || 'reference', 'image',
                { kind: /^https?:/i.test(value) ? 'url' : 'inline', value });
        }
    }
    if (kind === 'video') {
        for (const type of ['video', 'audio']) {
            const role = type === 'audio' ? 'referenceAudio' : 'referenceVideo';
            const connected = [inputs[type]].flat().filter(Boolean);
            for (const [index] of connected.entries()) {
                const value = mediaBindings?.[type]?.[index];
                if (value) add(role, type, { kind: value.startsWith('data:') ? 'inline' : 'url', value });
                else if (preview) add(role, type, { kind: 'file', value: type === 'video' ? '[已连接视频]' : '[已连接音频]' });
                else throw Error('参考媒体尚未准备完成，请在画布运行。');
            }
            const urls = parameters[role + 'Urls'] || [];
            for (const value of Array.isArray(urls) ? urls : urls.split(/\s+/).filter(Boolean)) {
                add(role, type, { kind: value.startsWith('asset://') ? 'file' : 'url', value });
            }
        }
    }
    for (const [index, file] of files.entries()) {
        if (file.fileImport?.id && file.version) add('attachment', 'file', {
            kind: 'asset', assetId: file.fileImport.id, version: file.version, index
        });
        else add('attachment', 'file', { kind: 'file', value: file.name || 'attachment' });
    }
    const size = kind === 'image' ? settings : {
        resolution: parameters.resolution ?? (/^\d+x\d+$/.test(parameters.size) ? parameters.size : settings.doubaoResolution),
        aspect: parameters.aspect_ratio || parameters.aspect || (/^\d+:\d+$/.test(parameters.size) ? parameters.size : settings.aspect)
    };
    const operation = kind === 'video' ? 'generate' : inputs.mask ? 'inpaint' :
        sources.some(item => item.role === 'reference') ? 'edit' : 'generate';
    const plan = createMediaPlan({
        kind, operation, deploymentId: JSON.stringify([model.id, provider.id, model.modelId]),
        prompt, negativePrompt: parameters.negativePrompt, inputs: sources,
        output: { count: Math.max(1, parseInt(settings.generationCount, 10) || 1),
            size: resolveSizeIntent(size, profile), duration: parameters.duration,
            fps: parameters.fps, audio: parameters.generate_audio }
    }, profile, uploadGrant(provider, profile));
    return plan;
}

export function videoParameters(options, plan = planGenerationInputs({ ...options, kind: 'video' })) {
    const params = options.settings.protocolParams || {};
    const size = plan.request.output.size;
    return size.mode === 'preset' && size.value !== size.preset ? { ...params, resolution: size.value } : params;
}

// Shared by request preview, foreground/background execution and saved-canvas workers.
export function buildVideoSubmission(options, protocols = protocolCatalog) {
    const { model, prompt, inputs = {} } = options;
    const plan = planGenerationInputs({ ...options, kind: 'video' }, protocols);
    const params = videoParameters(options, plan);
    if (!model.providerModelId && options.preview && options.legacyControls) return encodeLegacyVideoPreview(options, params);
    if (model.providerModelId) {
        const body = encodeVideoTemplate(model, plan, params, inputs.params);
        if (body) return protocols.encodeMedia(model, body);
    }
    return buildOpenAiVideoRequest({ modelCfg: model, prompt, inputs,
        aspectRatio: params.size || params.aspect_ratio || params.aspect || '16:9',
        useSizeParam: params.size !== undefined, duration: params.duration ?? '', loop: params.loop === true }, protocols);
}
