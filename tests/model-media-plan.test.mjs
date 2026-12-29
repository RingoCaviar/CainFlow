import { signObjectUrl } from '../js/features/model-api/transport/web-object-storage.js';
import { configureStorage, storageSettings, storeReference } from '../js/features/media/object-storage.js';
import { prepareModelFileAttachments, googleFileAttachmentParts } from '../js/features/execution/model-file-attachments.js';
import { createVideoReferences } from '../js/features/execution/video-references.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaPlan, createMediaPreparation, resolveSizeIntent, mediaRejection, videoParameterHint,
    protocolCatalog, videoRejection } from '../js/features/model-api/index.js';
import { buildVideoSubmission, planGenerationInputs, videoParameters } from '../js/features/execution/media-input-plan.js';
import { resolveProviderUrl, buildOpenAiVideoRequest } from '../js/features/execution/provider-request-utils.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { sanitizeLogText } from '../js/services/api-client.js';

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

function klingModel(kind, modelId) {
    const protocolId = 'openlux-kling-' + kind;
    return { id: 'v', providerModelId: 'row', providerId: 'p', taskType: 'video', modelId,
        protocolId, protocol: protocolCatalog.get(protocolId).adapter };
}

function kling(kind, modelId, protocolParams = {}, inputs = {}, prompt = '湖面') {
    return buildVideoSubmission({ model: klingModel(kind, modelId), provider: { id: 'p' },
        settings: { protocolParams }, inputs, prompt });
}

test('Kling standard validates model-specific controls and frame roles before any submission', () => {
    const frames = { image_1: 'data:image/jpeg;base64,AA==', image_2: 'data:image/png;base64,AQ==' };
    assert.deepEqual(kling('image', 'kling-v2-5-turbo', {}, frames),
        { model_name: 'kling-v2-5-turbo', prompt: '湖面', duration: 5, mode: 'std', image: 'AA==', image_tail: 'AQ==' });
    assert.deepEqual(kling('text', 'kling-v3', { duration: '15', mode: '4k', shot_type: 'intelligence' }),
        { model_name: 'kling-v3', prompt: '湖面', duration: 15, mode: '4k', multi_shot: true, shot_type: 'intelligence' });
    assert.throws(() => kling('text', 'kling-video'), /模型 ID/);
    assert.throws(() => kling('text', 'kling-v3', {}, frames), /图片/);
    assert.throws(() => kling('image', 'kling-v3', {}, { image_2: frames.image_2 }), /首帧/);
    assert.throws(() => kling('image', 'kling-v3', {}, { image_1: 'data:image/webp;base64,AA==' }), /JPEG/);
    assert.throws(() => kling('text', 'kling-v2-6', { duration: '6' }), /时长/);
    assert.throws(() => kling('text', 'kling-v2-6', { sound: 'on' }), /高品质/);
    assert.throws(() => kling('text', 'kling-video-v4', { resolution: '720p', dynamic_range: 'hdr' }), /HDR/);
    assert.throws(() => kling('text', 'kling-video-v4-flash', { duration: 21 }), /时长/);
    assert.throws(() => kling('text', 'kling-video-v4.5-preview', { mode: 'pro' }), /mode/);
    assert.throws(() => kling('text', 'kling-v3', {}, { params: { model_name: 'override' } }), /自定义/);
    assert.throws(() => kling('text', 'kling-v3', { mode: 'pro' }, { params: { mode: 'std' } }), /冲突/);
    const logged = sanitizeLogText(kling('image', 'kling-v3', { negative_prompt: 'private' }, frames));
    assert.doesNotMatch(logged, /private|AA==|AQ==/);
});

test('Kling Omni and motion distinguish media encodings, audio constraints and video editing', () => {
    const image_1 = 'data:image/png;base64,AA==', image_2 = 'https://example.invalid/end.jpg';
    const video = { referenceVideoUrls: 'https://example.invalid/clip.mp4?sig=x' };
    assert.deepEqual(kling('omni', 'kling-video-o1', {}, { image_1, image_2 }).image_list, [
        { type: 'first_frame', image_url: 'AA==' }, { type: 'end_frame', image_url: image_2 }]);
    assert.deepEqual(kling('omni', 'kling-v3-omni', { ...video, refer_type: 'base', sound: 'on' }), {
        model_name: 'kling-v3-omni', prompt: '湖面', sound: 'on', mode: 'pro',
        video_list: [{ video_url: video.referenceVideoUrls, refer_type: 'base' }] });
    assert.throws(() => kling('omni', 'kling-v3-omni', { ...video, sound: 'on' }), /声音/);
    assert.throws(() => kling('omni', 'kling-video-v4-flash', { ...video, refer_type: 'base' }), /refer_type/);
    assert.throws(() => kling('omni', 'kling-video-v4-flash', {}, { referenceImages: Array(11).fill(image_1) }), /数量/);
    assert.deepEqual(kling('motion', 'kling-v3', video, { image_1 }, ''), { model_name: 'kling-v3', image_url: image_1,
        video_url: video.referenceVideoUrls, mode: 'std', character_orientation: 'video' });
    assert.throws(() => kling('motion', 'kling-v3', {}, { image_1 }), /参考视频/);
    assert.throws(() => kling('motion', 'kling-v3', { referenceVideoUrls: 'https://example.invalid/x.webm' }, { image_1 }), /MP4/);
});

test('Kling normalizes both failure shapes, never accepting a stale success link', () => {
    const decode = result => protocolCatalog.decodeMedia(klingModel('image', 'kling-v3'), result);
    const data = { task_id: 'task', task_status: 'succeed', task_result: { videos: [{ url: 'https://example.invalid/out' }] } };
    assert.equal(decode({ data: { task_id: 'task', task_status: 'processing' } }).status, 'processing');
    for (const failure of [{ id: 'task', status: 'failed', error: 'bad clip token=private', data },
        { data: { ...data, task_status: 'failed', task_status_msg: 'bad clip token=private' } }]) {
        const result = decode(failure);
        assert.equal(result.status, 'failed');
        assert.equal(result.video_url, undefined);
        const error = videoRejection(result);
        assert.match(error.message, /bad clip/);
        assert.doesNotMatch(error.message, /private/);
    }
});

test('video rejections preserve the server reason and never expose the request or credentials', () => {
    const message = 'Duration must be between 4 and 15 seconds for this model.';
    for (const body of [{ error: { message, param: 'duration' } }, { message }, { error: message },
        { detail: { message } }, { detail: [{ msg: message }] }, { data: { error: { message } } }, { msg: message },
        { error: { message: JSON.stringify({ error: { message } }) } }]) {
        assert.equal(mediaRejection(JSON.stringify(body), 400, 'video').message, message);
    }
    assert.equal(mediaRejection(message, 422, 'video').message, message);
    assert.doesNotMatch(mediaRejection('Invalid input: original prompt text', 400, 'video', 'original prompt text').message, /original prompt text/);
    const sensitive = mediaRejection(JSON.stringify({ error: { message: 'Invalid duration for private-frame.png. '
        + 'https://private.invalid/?sig=test-value Bearer test-value data:image/png;base64,AA== token=test-value' },
        request: { prompt: 'private text' } }), 400, 'video');
    assert.match(sensitive.message, /Invalid duration/);
    assert.doesNotMatch(sensitive.message + JSON.stringify(sensitive), /private|test-value|data:image|AA==/);
    for (const raw of ['<html>private text</html>', '{"request":"private text"}', '{"error":{"message":"prompt: private text"}}']) {
        assert.doesNotMatch(mediaRejection(raw, 400, 'video').message, /private text/);
    }
});

test('video errors identify only supported parameter names without echoing original input', () => {
    const model = 'doubao-seedance-2-6-flash-261215';
    assert.equal(submitVideo(model, { duration: '30' }).duration, 30);
    assert.throws(() => submitVideo(model, { duration: '31' }), error => /时长/.test(videoParameterHint(error)));
    for (const [error, expected] of [
        [{ param: 'duration', message: 'private-frame.png data:image/png;base64,AA==' }, /时长/],
        [{ message: 'The parameter `duration` specified in the request is not valid' }, /时长/],
        [{ message: '视频时长超出范围' }, /时长/],
        [{ param: 'ratio', message: 'Invalid ratio' }, /比例/],
        [{ message: 'Invalid resolution' }, /分辨率/],
        [{ message: 'Rate limit exceeded, try again in 30 seconds' }, /^$/],
        [{ message: 'rate limit' }, /^$/]
    ]) {
        const failure = mediaRejection(JSON.stringify({ error }), 400, 'video');
        assert.match(videoParameterHint(failure), expected);
        assert.doesNotMatch(videoParameterHint(failure), /private-frame|data:image/);
    }
    assert.equal(videoParameterHint(new Error('private-frame.png')), '');
});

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

test('S3 signs the published AWS GET example, path style, STS and escaped prefixes', async () => {
    // Public AWS documentation example, not a live account.
    const config = { endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket',
        virtual: true, ttl: 1440, accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
    const get = await signObjectUrl(config, 'GET', 'test.txt', new Date('2013-05-24T00:00:00Z'));
    assert.equal(new URL(get).searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    const put = await signObjectUrl({ ...config, virtual: false, token: 'a+b/=' }, 'PUT', '目录/a b!.pdf');
    assert.ok(put.includes('/examplebucket/%E7%9B%AE%E5%BD%95/a%20b%21.pdf?'));
    assert.ok(put.includes('X-Amz-Security-Token=a%2Bb%2F%3D'));
});

test('storage is explicitly scoped, re-signs existing attachments and only publishes verified objects', async t => {
    const saved = new Map(), objects = new Set();
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        setItem: (k,v) => saved.set(k,v), getItem: k => saved.get(k), removeItem: k => saved.delete(k)
    } });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'localStorage', original);
        else delete globalThis.localStorage;
    });
    const provider = { id: 'a', endpoint: 'https://provider.invalid' };
    const config = { endpoint: 'https://s3.invalid', bucket: 'example', region: 'auto', prefix: 'refs', ttl: 30,
        accessKey: 'client', secretKey: 'private', files: true };
    const file = { fileImport: { id: 'doc' }, version: '1', name: 'sensitive.pdf', size: 3,
        url: '/api/storage/file-imports/content?id=doc' };
    const options = { task: 'chat', provider, protocol: 'responses' };
    let writes = 0, refuse = false, expired = false;
    const records = new Map();
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === '/api/model/bridge') {
            const { action, data } = JSON.parse(init.body);
            assert.equal(action, 'objectStorage');
            const { operation, site } = data;
            const record = records.get(site);
            if (operation === 'sign') {
                const key = [record.config.prefix, data.name].join('/');
                return Response.json({ result: await signObjectUrl({ ...record.config, ...record.secret }, data.method, key) });
            }
            if (operation === 'save') records.set(site, { ...data, version: crypto.randomUUID() });
            if (operation === 'forget') record.secret = null;
            if (operation === 'remove') records.delete(site);
            const current = records.get(site);
            return Response.json({ result: current ? { config: current.config, ready: !!current.secret, temporary: !!current.secret?.token, version: current.version } : null });
        }
        if (url === file.url) return new Response('pdf');
        if (expired) return new Response('<Code>ExpiredToken</Code>', { status: 403 });
        const address = new URL(url);
        assert.equal(address.origin, config.endpoint);
        assert.equal(init.credentials, 'omit');
        assert.ok(!url.includes('private') && !url.includes('sensitive'));
        if (init.method === 'PUT') {
            writes++;
            objects.add(address.pathname);
            return new Response('');
        }
        return new Response('p', { status: refuse ? 403 : objects.has(address.pathname) ? 206 : 404 });
    });
    await assert.rejects(configureStorage(provider, { ...config, endpoint: 'http://example.org' }));
    await configureStorage(provider, config);
    assert.ok(!JSON.stringify([...saved]).includes('private'));
    assert.equal(await storageSettings({ ...provider, endpoint: 'https://other.invalid' }), null);
    const [first] = await prepareModelFileAttachments(file, options);
    assert.equal(new URL(first.fileUri).searchParams.get('X-Amz-Expires'), '1800');
    assert.equal(first.data, undefined);
    await configureStorage(provider, { ...config, ttl: 10 });
    const next = await prepareModelFileAttachments(file, { ...options, task: 'image', protocol: 'google' });
    assert.equal(new URL(googleFileAttachmentParts(next)[0].fileData.fileUri).searchParams.get('X-Amz-Expires'), '600');
    const model = { id: 'm', providerModelId: 'pm', providerId: provider.id, protocol: 'google',
        protocolId: 'google', modelId: 'alias', taskType: 'image' };
    const plan = createImageRequestPlan({ model, provider, prompt: 'hello', inputs: { fileAttachments: [file] }, settings: {} });
    const [inline] = await plan.readAttachments({ read: async () => 'cGRm' });
    assert.equal(inline.data, 'cGRm', 'saved canvas uses its pinned reader even with storage configured');
    assert.equal(inline.fileUri, undefined);
    const [linked] = await plan.readAttachments({ allowObjectStorage: true });
    assert.equal(new URL(linked.fileUri).origin, config.endpoint);
    assert.equal(writes, 1);
    assert.equal((await prepareModelFileAttachments(file, { ...options, protocol: 'openai' }))[0].data, 'cGRm');
    objects.clear();
    await prepareModelFileAttachments(file, options);
    assert.equal(writes, 2);
    refuse = true;
    await assert.rejects(prepareModelFileAttachments(file, options), /验证失败/);
    expired = true;
    await configureStorage(provider, { ...config, token: 'temp' });
    await assert.rejects(prepareModelFileAttachments(file, options), /临时凭据已过期/);
    assert.equal((await storageSettings(provider)).ready, false);
    await configureStorage(provider, null);
    await assert.rejects(storeReference(provider, new Blob(['x'])), /对象存储/);
    assert.equal(saved.size, 0);
});

test('chained videos reuse a readable link, refresh the original task, then recover from cached bytes', async () => {
    const provider = { id: 'm', endpoint: 'https://m.invalid' };
    const options = { provider, inputs: { video: { id: 'task', assetKey: 'cache' } } };
    let valid = 1, refreshes = 0, uploads = 0;
    const refs = createVideoReferences({
        readMediaAsset: () => new Blob(['bytes'], { type: 'video/mp4' }),
        fetchRef: url => new Response('v', { status: url.endsWith(String(valid)) ? 206 : 403, headers: { 'Content-Type': 'video/mp4' } }),
        refreshLink: () => { refreshes++; return 'https://example.invalid/2'; },
        uploadVideo: () => { uploads++; return 'https://bucket.invalid/3'; }
    });
    refs.remember(provider, { videoId: 'task', videoAssetKey: 'cache', videoUrl: 'https://example.invalid/1' });
    for (valid = 1; valid <= 3; valid++) {
        const result = await refs.prepare(options, undefined, plan => plan.mediaBindings?.video[0]);
        assert.ok(result.endsWith('/' + valid));
        assert.equal(refreshes, valid - 1);
        assert.equal(uploads, Number(valid === 3));
    }
});
