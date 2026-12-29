import { encodeVideoTemplate, createMediaPlan, createMediaPreparation, mediaProfile, protocolCatalog, resolveSizeIntent } from '../model-api/index.js';
import { imageSizeConflicts } from './image-generation-size.js';
import { buildOpenAiVideoRequest, getImageInputKeys } from './provider-request-utils.js';
import { normalizeImageList } from './execution-data-utils.js';
import { requestAccess } from './provider-access.js';
import { prepareModelFileAttachments } from './model-file-attachments.js';

const preparation = createMediaPreparation();

function uploadGrant(provider, profile) {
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

export function planGenerationInputs({ kind, model, provider, prompt, inputs = {}, settings, files = [], preview, mediaBindings }) {
    const profile = mediaProfile(model, provider);
    const parameters = settings.protocolParams || {};
    if (model?.providerModelId) {
        const definition = protocolCatalog.media(model, provider, kind);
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
export function buildVideoSubmission(options) {
    const { model, prompt, inputs = {} } = options;
    const plan = planGenerationInputs({ ...options, kind: 'video' });
    const params = videoParameters(options, plan);
    if (model.providerModelId) {
        const body = encodeVideoTemplate(model, plan, params, inputs.params);
        if (body) return protocolCatalog.encodeMedia(model, body);
    }
    return buildOpenAiVideoRequest({ modelCfg: model, prompt, inputs,
        aspectRatio: params.size || params.aspect_ratio || params.aspect || '16:9',
        useSizeParam: params.size !== undefined, duration: params.duration ?? '', loop: params.loop === true });
}

export async function prepareImageFiles(plan, files, provider, protocol, options) {
    const { signal, fetchRef, transport, execution } = options;
    const profile = plan.profile;
    if (!profile.upload || !files.length) {
        // The saved-canvas worker has a pinned reader, but no page storage grant.
        return prepareModelFileAttachments(files, {
            task: 'image', protocol, provider: options.allowObjectStorage ? provider : undefined
        }, options);
    }
    if (protocol !== 'google') throw Error('当前协议未声明文件上传编码。');
    const result = await preparation.prepare(plan, {
        signal, execution, currentGrant: () => uploadGrant(provider, profile),
        currentVersion: id => files.find(f => f.fileImport?.id === id)?.version,
        read: async ({ index }, signal) => (await prepareModelFileAttachments([files[index]],
            { task: 'image', protocol }, { ...options, signal }))[0],
        async upload(file, target, attempt) {
            const response = await requestAccess(provider, target.url, 'upload', {
                body: file, signal: attempt.signal, attempt
            }, fetchRef, transport);
            if (!response.ok) throw Error('文件上传失败，请检查端点授权。');
            const { fileUri, expiresAt } = await response.json();
            if (typeof fileUri !== 'string' || !/^https:\/\/[^\s]+$/.test(fileUri)) throw Error('上传服务未返回有效文件引用。');
            return { value: fileUri, expiresAt };
        }
    });
    return plan.request.inputs.filter(i => i.role === 'attachment').map(({ id, source }) => {
        const { name, mimeType, size } = files[source.index];
        return { name, mimeType, size, fileUri: result.get(id) };
    });
}
