import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaPlan, createMediaPreparation, resolveSizeIntent } from '../js/features/model-api/index.js';
import { planGenerationInputs, videoParameters } from '../js/features/execution/media-input-plan.js';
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
