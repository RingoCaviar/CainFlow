import { snapshot, check, nonBlank } from '../contracts/values.js';
import { createModelExecution } from '../execution/execution.js';

export function resolveSizeIntent({ resolution, aspect, customWidth, customHeight } = {}, profile = {}) {
    const ratio = aspect && aspect !== 'auto' ? String(aspect) : '';
    if (ratio && !/^[1-9]\d*:[1-9]\d*$/.test(ratio)) throw Error('宽高比无效，请检查尺寸。');
    if (ratio && profile.ratios && !profile.ratios.includes(ratio)) throw Error('当前部署不支持所选宽高比，请保留草稿并重新选择。');
    const raw = resolution === 'custom' ? customWidth + 'x' + customHeight : String(resolution || '');
    if (!raw || raw === 'auto') return snapshot(ratio ? { mode: 'ratio', ratio } : { mode: 'auto' });
    const pixels = /^(\d+)[x×](\d+)$/i.exec(raw);
    if (pixels) {
        const width = Number(pixels[1]), height = Number(pixels[2]);
        check(width > 0 && height > 0 && Number.isSafeInteger(width * height), 'output.size');
        if (width * height > profile.maxPixels) throw Error('所选像素数超过当前部署上限。');
        return snapshot({ mode: 'pixels', width, height });
    }
    const presets = profile.presets;
    let value = raw;
    if (presets) {
        const mapping = Object.hasOwn(presets, raw) && presets[raw];
        value = typeof mapping === 'string' ? mapping : mapping?.[ratio || 'default'];
        if (!nonBlank(value)) throw Error('当前部署不支持所选尺寸或宽高比，请调整参数。');
    }
    return snapshot({ mode: 'preset', preset: raw, ratio: ratio || undefined, value });
}

export function mediaProfile(model, provider) {
    const profiles = model?.mediaProfiles;
    const profile = profiles && Object.hasOwn(profiles, provider?.id) ? profiles[provider.id] : {};
    if (!model?.providerModelId) return profile;
    // Output sizes come from the selected protocol. Provider-bound media retains
    // input/transform constraints such as reference capacity and Google upload grants.
    if (model.providerId !== provider?.id) return {};
    const { presets, ratios, maxPixels, ...inputProfile } = profile;
    return inputProfile;
}

export function createMediaPlan(request, profile = {}, authorization) {
    const { kind, operation, inputs = [], output = {} } = request;
    const operations = kind === 'image' ? ['generate', 'edit', 'inpaint', 'outpaint']
        : kind === 'video' ? ['generate', 'extend', 'edit'] : [];
    check(operations.includes(operation) && nonBlank(request.deploymentId), 'media.operation');
    check(Number.isSafeInteger(output.count) && output.count > 0, 'output.count');
    if (profile.operations && !profile.operations.includes(operation)) throw Error('当前部署不支持此生成方式。');
    if (output.count > profile.maxCount) throw Error('生成数量超过当前部署上限。');
    const seen = new Set(), counts = new Map();
    const steps = inputs.map(({ id, role, type, source, order }, index) => {
        check(nonBlank(id) && !seen.has(id) && nonBlank(role) && order === index, 'media.input');
        seen.add(id);
        check(['image', 'video', 'audio', 'file'].includes(type), 'media.type');
        check(['asset', 'url', 'inline', 'file'].includes(source.kind), 'media.source');
        if (source.kind === 'asset') check(nonBlank(source.assetId) && nonBlank(String(source.version ?? '')), 'asset.version');
        else check(nonBlank(source.value), 'media.value');
        const count = (counts.get(role) || 0) + 1;
        counts.set(role, count);
        const limit = role === 'reference' ? profile.maxReferences : profile.limits?.[role];
        if (profile.roles && !profile.roles.includes(role) || count > limit) {
            throw Error('当前部署不支持已连接的媒体输入或超过数量限制（' + role + '），请检查连线或切换供应商。');
        }
        const upload = role === 'attachment' && profile.upload;
        if (upload) check(source.kind === 'asset' && authorization?.version > 0 &&
            authorization.url === upload.url && authorization.operation === 'upload', 'upload', 'unauthorized');
        return { id, action: upload ? 'upload' : 'bind', placeholder: upload ? 'file:' + id : undefined };
    });
    return snapshot({ request, steps, authorization, profile });
}

// A cache belongs to one caller. Only a provider-confirmed lifetime allows reuse.
export function createMediaPreparation({ now = Date.now, maxEntries = 64 } = {}) {
    const cache = new Map();
    async function prepare(plan, { currentVersion, currentGrant, read, convert, upload, signal, execution }) {
        const bindings = new Map();
        const { request, authorization, profile } = plan;
        const policy = execution ?? createModelExecution({ executionId: crypto.randomUUID(), retries: 0, signal });
        function verify() {
            signal?.throwIfAborted();
            for (const { source } of request.inputs) {
                if (source.kind === 'asset' && currentVersion(source.assetId) !== source.version) {
                    throw Error('媒体资产版本已变化，请重新预览。');
                }
            }
            if (authorization && JSON.stringify(currentGrant()) !== JSON.stringify(authorization)) {
                throw Error('上传授权已变化，请重新预览。');
            }
        }
        verify();
        for (const [i, step] of plan.steps.entries()) {
            const { source, role, transform } = request.inputs[i];
            if (transform && !['lossless', 'identity'].includes(transform.kind) &&
                !profile.allowedTransforms?.includes(transform.kind)) throw Error('转换媒体内容需要明确授权。');
            const key = step.action === 'upload' && JSON.stringify([source, transform, authorization, request.deploymentId, role, profile.upload]);
            const cached = step.action === 'upload' && profile.upload.reuse === true && cache.get(key);
            if (cached && cached.expiresAt > now()) { bindings.set(step.id, cached.value); continue; }
            let value = source.kind === 'asset' ? await read(source, signal) : source.value;
            verify();
            if (transform) value = await convert(value, transform, signal);
            verify();
            if (step.action === 'upload') {
                const result = await policy.run({ endpointId: authorization.endpointId }, (_, attempt) => {
                    verify();
                    return upload(value, authorization, attempt);
                }, { kind: 'upload', signal });
                verify();
                check(nonBlank(result.value), 'upload.result');
                value = result.value;
                if (profile.upload.reuse === true && Number.isFinite(result.expiresAt) && result.expiresAt > now()) {
                    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
                    if (maxEntries > 0) cache.set(key, { value, expiresAt: result.expiresAt });
                }
            }
            bindings.set(step.id, value);
        }
        verify();
        return bindings;
    }
    return { prepare, invalidate: () => cache.clear() };
}
