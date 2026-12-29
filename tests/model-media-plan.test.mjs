import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaPlan, createMediaPreparation, resolveSizeIntent } from '../js/features/model-api/index.js';
import { buildVideoSubmission, planGenerationInputs, videoParameters } from '../js/features/execution/media-input-plan.js';
import { resolveProviderUrl, buildOpenAiVideoRequest } from '../js/features/execution/provider-request-utils.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';

const url = 'https://relay.invalid/upload';
const grant = { providerId: 'p', deploymentId: 'd', endpointId: 'upload', version: 1, operation: 'upload', url };
const profile = { upload: { url, reuse: true } };
const asset = { id: 'i', order: 0, role: 'attachment', type: 'file', source: { kind: 'asset', assetId: 'doc', version: '1' } };
const request = { kind: 'image', operation: 'edit', deploymentId: 'd', output: { count: 1 }, inputs: [asset] };

test('size intent maps only profile presets, preserves exact pixels and rejects incompatible ratios', () => {
    const p = { presets: { poster: { '2:3': '1024x1536' } }, ratios: ['2:3'] };
    assert.equal(resolveSizeIntent({ resolution: 'poster', aspect: '2:3' }, p).value, '1024x1536');
    assert.throws(() => resolveSizeIntent({ resolution: 'poster', aspect: '3:2' }, p));
    assert.throws(() => resolveSizeIntent({ resolution: '2K' }, p));
    assert.equal(resolveSizeIntent({ aspect: '2:3' }).mode, 'ratio');
    assert.equal(resolveSizeIntent().mode, 'auto');
    assert.equal(resolveSizeIntent({ resolution: 'custom', customWidth: 912, customHeight: 608 }).width, 912);
    assert.throws(() => resolveSizeIntent({ resolution: '800x800' }, { maxPixels: 600000 }));
});

test('video and image ports keep order and source drafts when a deployment refuses a role', () => {
    const args = { kind: 'video', model: { id: 'm', modelId: 'alias', mediaProfiles: { b: { roles: ['reference'] } } },
        provider: { id: 'a' }, settings: { protocolParams: { referenceAudioUrls: 'https://audio.invalid/a' } },
        inputs: { image_2: 'last', image_1: 'first', referenceImages: ['1', '2'] } };
    const first = planGenerationInputs(args);
    assert.deepEqual(first.request.inputs.map(i => i.role), ['firstFrame', 'lastFrame', 'reference', 'reference', 'referenceAudio']);
    assert.throws(() => planGenerationInputs({ ...args, provider: { id: 'b' } }), /媒体输入/);
    assert.deepEqual(planGenerationInputs(args), first);
    assert.ok(Object.isFrozen(first.request.inputs[0].source));
});

test('preview never reads the original, changed content invalidates both binding and preview', async () => {
    const file = { fileImport: { id: 'f' }, name: 'a.pdf', version: '1', size: 3, mimeType: 'application/pdf' };
    const model = { id: 'm', providerModelId: 'pm', providerId: 'p', protocol: 'google', protocolId: 'google',
        modelId: 'alias', taskType: 'image', mediaProfiles: { p: profile } };
    const provider = { id: 'p', endpoint: 'https://relay.invalid', modelAccess: { targets: [grant] } };
    const plan = createImageRequestPlan({ model, provider, prompt: 'hello', inputs: { fileAttachments: [file] }, settings: {} });
    assert.match(JSON.stringify(plan.preview()), /file:attachment-0/);
    file.version = '2';
    assert.throws(() => plan.preview(), /重新预览/);
    await assert.rejects(plan.readAttachments({ read: assert.fail }), /重新预览/);
});

test('only an unexpired upload with unchanged asset, transform and authorization can be reused', async () => {
    let now = 0, uploads = 0, current = grant;
    const preparation = createMediaPreparation({ now: () => now });
    const prepare = (params = request, p = profile) => preparation.prepare(createMediaPlan(params, p, current), {
        currentGrant: () => current, currentVersion: () => '1', read: () => 'original',
        convert: value => value + ' copy', upload: value => ({ value: value + ++uploads, expiresAt: now + 10 })
    });
    await prepare(); await prepare();
    assert.equal(uploads, 1);
    current = { ...grant, version: 2 };
    await prepare();
    now = 20;
    await prepare();
    preparation.invalidate();
    await prepare();
    assert.equal(uploads, 4);
    const converted = { ...request, inputs: [{ ...asset, transform: { kind: 'crop' } }] };
    await assert.rejects(prepare(converted), /授权/);
    assert.equal((await prepare(converted, { ...profile, allowedTransforms: ['crop'] })).get('i'), 'original copy5');
    await assert.rejects(prepare({ ...request, inputs: [{ ...asset, source: { ...asset.source, version: '2' } }] }), /版本/);
    assert.throws(() => createMediaPlan(request, profile));
});
test('published media protocol owns duration, address and provider identity regardless of alias', () => {
    const provider = { id: 'p', endpoint: 'https://relay.invalid/api/v1/chat/completions' };
    const model = { id: 'm', providerModelId: 'pm', providerId: 'p', taskType: 'video',
        protocol: 'veo-openai', protocolId: 'veo-openai', modelId: 'Case.X' };
    const options = { provider, model, settings: { protocolParams: { duration: '5s' } } };
    assert.equal(resolveProviderUrl(provider, model, 'video', { action: 'download', videoId: 'a/b' }),
        'https://relay.invalid/api/v1/videos/a%2Fb/content');
    const request = buildOpenAiVideoRequest({ modelCfg: model, ...videoParameters(options) });
    assert.equal(request.duration, '5s');
    assert.equal(request.model, 'Case.X');
    assert.throws(() => videoParameters({ ...options, provider: { id: 'q' } }), /供应商/);
    options.settings.protocolParams.duration = '8s';
    assert.throws(() => videoParameters(options), /时长/);
    assert.equal(options.settings.protocolParams.duration, '8s');
});
test('published image protocols preserve invalid explicit quality, ignoring previous defaults', () => {
    const model = { id: 'm', name: '同名模型', providerId: 'p', providerModelId: 'pm', modelId: 'dall-e-3',
        taskType: 'image', protocol: 'google', protocolId: 'google' };
    const provider = { id: 'p', endpoint: 'https://relay.invalid', name: '甲站' };
    const args = { model, provider, settings: { quality: 'hd' }, inputs: {}, prompt: 'a' };
    assert.throws(() => createImageRequestPlan(args), /甲站.*同名模型.*质量.*hd/);
    assert.equal(args.settings.quality, 'hd');
    args.settings.quality = 'auto';
    assert.doesNotThrow(() => createImageRequestPlan(args));
    Object.assign(model, { protocol: 'openai', protocolId: 'openai' });
    args.settings.quality = 'high';
    assert.equal(createImageRequestPlan(args).buildBody().quality, 'high');
});

test('the effective image protocol rejects retired dimensions before planning and keeps the explicit values', () => {
    const model = { id: 'm', name: '同名模型', providerId: 'p', providerModelId: 'pm', modelId: 'same',
        taskType: 'image', protocol: 'openai', protocolId: 'openai' };
    const provider = { id: 'p', endpoint: 'https://fixture.invalid', name: '甲站' };
    const args = { model, provider, settings: { resolution: '1K', aspect: '1:8' }, inputs: {}, prompt: 'a' };
    assert.throws(() => createImageRequestPlan(args), /画幅比例.*1:8/);
    assert.equal(args.settings.aspect, '1:8');
    args.settings.aspect = '2:3';
    assert.equal(createImageRequestPlan(args).buildBody().size, '1024x1536');
    args.settings = {};
    assert.equal(createImageRequestPlan(args).buildBody().size, undefined);
    Object.assign(model, { protocol: 'google', protocolId: 'google' });
    args.settings = { resolution: 'custom', customWidth: '1536', customHeight: '864', quality: 'high' };
    assert.throws(() => createImageRequestPlan(args), /分辨率.*质量/);
    args.settings = { resolution: '2K', aspect: '16:9' };
    const body = createImageRequestPlan(args).buildBody();
    assert.deepEqual(body.generationConfig.imageConfig, { imageSize: '2K', aspectRatio: '16:9' });
});

function submitVideo(modelId, protocolParams, inputs = {}) {
    const muse = modelId.startsWith('muse');
    const model = { id: 'v', providerModelId: 'row', providerId: 'p', taskType: 'video', modelId,
        protocolId: muse ? 'openlux-muse' : 'openlux-seedance', protocol: muse ? 'muse-video' : 'ark-video' };
    return buildVideoSubmission({ model, provider: { id: 'p' }, inputs, prompt: '湖面',
        settings: { protocolParams } });
}

test('Muse JSON uses seconds, one image and only v2 video references', () => {
    const image = 'data:image/png;base64,AA==', video = 'https://media.invalid/a.mp4';
    const model = 'muse-video-2.0';
    assert.deepEqual(submitVideo(model, { duration: '30s', size: '720x1280', referenceVideoUrls: video }, { image_1: image }),
        { model, prompt: '湖面', seconds: '30', size: '720x1280', input_reference: image, reference_videos: [video] });
    for (const duration of ['3s', '31s', '1.5s', 0]) assert.throws(() => submitVideo(model, { duration }), /时长/);
    assert.throws(() => submitVideo('muse-video', { referenceVideoUrls: video }), /素材/);
    assert.throws(() => submitVideo(model, {}, { image_2: image }), /尾帧/);
    assert.throws(() => submitVideo(model, {}, { image_1: [image, image] }), /一张/);
    assert.throws(() => submitVideo(model, {}, { params: { model: 'other' } }), /自定义/);
    assert.throws(() => submitVideo(model, { loop: true }), /loop/);
    assert.throws(() => submitVideo(model, { size: '16:9' }), /尺寸|1280/);
});

test('Seedance variants validate roles, explicit false and zero, limits, format and edit rules', () => {
    const model = 'doubao-seedance-2-5-260628', fast = 'doubao-seedance-2-0-fast-260128';
    const image = 'https://media.invalid/i.png', video = 'https://media.invalid/v.mp4', audio = 'https://media.invalid/a.mp3';
    const frames = { image_1: image, image_2: image };
    const request = submitVideo(model, { duration: '30', seed: 0, generate_audio: 'false', watermark: false,
        output_format: 'mov', draft: true, web_search: 'true', return_last_frame: true }, frames);
    assert.deepEqual(request, { model, content: [{ type: 'text', text: '湖面' },
        ...['first_frame', 'last_frame'].map(role => ({ type: 'image_url', role, image_url: { url: image } }))],
        duration: 30, ratio: 'adaptive', seed: 0, generate_audio: false, watermark: false, output_format: 'mov',
        draft: true, resolution: '480p', tools: [{ type: 'web_search' }], return_last_frame: true });
    const edit = submitVideo(model, { referenceVideoUrls: video, omni_reference_task_type: 'edit' });
    assert.equal(edit.duration, -1);
    assert.equal(edit.ratio, 'adaptive');
    assert.equal(edit.content[1].video_url.url, video);
    assert.equal(submitVideo(model, { referenceAudioUrls: audio }).generate_audio, true);
    assert.throws(() => submitVideo(model, { referenceAudioUrls: audio, generate_audio: false }), /音频/);
    assert.throws(() => submitVideo(model, { referenceVideoUrls: video }, frames), /混用/);
    assert.throws(() => submitVideo(model, { duration: '8', referenceVideoUrls: video, omni_reference_task_type: 'edit' }), /时长/);
    assert.throws(() => submitVideo(fast, { duration: '16' }), /时长/);
    assert.throws(() => submitVideo(fast, { resolution: '1080p' }), /分辨率/);
    assert.throws(() => submitVideo(fast, { output_format: 'mov' }), /格式/);
    assert.throws(() => submitVideo('doubao-seedance-2-6-261215', { resolution: '480p' }), /分辨率/);
    assert.throws(() => submitVideo('doubao-seedance-2-6-flash-261215', { web_search: true }), /搜索/);
    assert.throws(() => submitVideo('doubao-seedance-2-5-flash-261115', {}, { referenceImages: Array(11).fill(image) }), /数量/);
    assert.throws(() => submitVideo(model, { execution_expires_after: 300 }), /过期/);
    assert.throws(() => submitVideo('doubao-seedance-2-5', {}), /日期/);
});

test('Seedance accepts all listed IDs and the full unsigned seed range', () => {
    for (const suffix of ['2-0-260128', '2-0-fast-260128', '2-0-mini-260615', '2-5-260628',
        '2-5-flash-261115', '2-6-261215', '2-6-flash-261215']) {
        const model = 'doubao-seedance-' + suffix;
        const body = submitVideo(model, { resolution: '720p', duration: '15', seed: '4294967295' });
        assert.equal(body.model, model);
        assert.equal(body.seed, 4294967295);
        assert.throws(() => submitVideo(model, { seed: 4294967296 }), /种子/);
    }
});
