import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createPromptAgentNodeAdapter } from '../js/features/prompt-agent/prompt-agent-node-adapter.js';
import { createPromptAgentExecutionAdapter } from '../js/features/prompt-agent/prompt-agent-execution-adapter.js';
import { orderInputConnections } from '../js/nodes/reference-image-ports.js';
import { createProxyHeadersGetter } from '../js/services/api-client.js';
import '../js/features/execution/protocols/openai.js';
import '../js/features/execution/protocols/agnesimage.js';

function createImageRequestHarness({
    captureOnly = false, generationCount = 1, concurrent = false, modelId = 'image-model', protocolParams = {},
    protocol = 'openai', provider = {}
} = {}) {
    const node = { id: 'image-generate', type: 'ImageGenerate', apiConfigId: 'model', data: { protocolParams }, enabled: true };
    const elements = new Map(Object.entries({
        'image-generate-apiconfig': { value: 'model' },
        'image-generate-provider': { value: 'provider' },
        'image-generate-aspect': { value: '1:1' },
        'image-generate-resolution': { value: '1024x1024' },
        'image-generate-quality': { value: 'auto' },
        'image-generate-moderation': { value: 'auto' },
        'image-generate-background': { value: 'auto' },
        'image-generate-search': { checked: false },
        'image-generate-generation-count': { value: String(generationCount) },
        'image-generate-prompt': { value: '保留主体并改变背景' },
    }));
    let capturedBody;
    const requests = [];
    const remoteImages = new Map();
    const state = {
            concurrentRequestMode: concurrent,
            nodes: new Map([[node.id, node]]),
            connections: [],
            models: [{ id: 'model', name: 'Image model', modelId, taskType: 'image', protocol, providerIds: ['provider'] }],
            providers: [{ id: 'provider', name: 'OpenAI', endpoint: 'https://api.openai.com/v1', apikey: '<REDACTED>', type: 'openai', ...provider }],
        };
    const api = createExecutionCoreApi({
        state,
        nodeConfigs: {},
        documentRef: {
            getElementById: (id) => elements.get(id) || null,
            querySelectorAll: () => [],
        },
        windowRef: { requestAnimationFrame: (callback) => callback() },
        fetchRef: async (_url, options) => {
            if (remoteImages.has(_url)) return new Response(remoteImages.get(_url));
            capturedBody = options.body;
            requests.push(new Request('http://localhost/proxy', options));
            if (captureOnly) throw new Error('stop after request capture');
            return Response.json({ data: [{ b64_json: 'cmVzdWx0' }] });
        },
        showToast: () => {},
        addLog: () => {},
        getProxyHeaders: createProxyHeadersGetter(() => state),
        classifyProviderError: () => ({ message: 'stop after request capture' }),
        logRequestToPanel: () => {},
        fitNodeToContent: () => {},
        refreshDependentImageResizePreviews: async () => {},
        saveHistoryEntry: async () => true,
        dataURLtoBlob: (value) => new Blob([Buffer.from(value.split(',')[1], 'base64')], {
            type: value.slice(5, value.indexOf(';')),
        }),
        getAbortMessage: () => '',
    });
    return { api, node, state, elements, requests, remoteImages, get capturedBody() { return capturedBody; } };
}

test('Seedream sends ordered references and explicit false on the same Ark JSON endpoint', async () => {
    const { loadBuiltInProtocols } = await import('../js/features/execution/protocols/index.js');
    await loadBuiltInProtocols();
    const { api, node, requests, elements } = createImageRequestHarness({
        protocol: 'seedream', modelId: 'doubao-seedream-5-5-261028',
        provider: { endpoint: 'https://ark.example.test/api/v3' },
        protocolParams: { watermark: 'false', output_format: 'png' }
    });
    elements.get('image-generate-resolution').value = '1.5K';
    const images = ['https://img.example.test/a.png', 'https://img.example.test/b.png'];
    await api.nodeHandlers.ImageGenerate(node, { referenceImages: images }, new AbortController().signal);
    assert.equal(requests.length, 1);
    assert.equal(Buffer.from(requests[0].headers.get('x-target-url-b64'), 'base64url').toString(), 'https://ark.example.test/api/v3/images/generations');
    assert.deepEqual(await requests[0].json(), {
        model: 'doubao-seedream-5-5-261028', prompt: '保留主体并改变背景', size: '1.5K',
        image: images, output_format: 'png', watermark: false
    });
});

test('a legacy OpenAI model on official Ark exposes its selected Seedream profile and sends the endpoint ID', async () => {
    const { imageParameterCapabilities } = await import('../js/features/prompt-agent/prompt-agent-model.js');
    const { api, node, requests, state, elements } = createImageRequestHarness({
        protocol: 'openai', modelId: 'ep-test', provider: {
            endpoint: 'ark.cn-beijing.volces.com/api/v3/images/edits', autoComplete: false
        }
    });
    await (await import('../js/features/execution/protocols/index.js')).loadBuiltInProtocols();
    state.models[0].seedreamModelId = 'doubao-seedream-4-0-260415';
    const projection = imageParameterCapabilities(state.models[0], state.providers[0]);
    assert.equal(projection.maxReferences, 14);
    assert.deepEqual(projection.parameters.protocolParams.properties.optimize_prompt_mode.enum, ['', 'standard', 'fast']);
    elements.get('image-generate-resolution').value = '4K';
    await api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);
    const body = await requests[0].json();
    assert.equal(Buffer.from(requests[0].headers.get('x-target-url-b64'), 'base64url').toString(),
        'https://ark.cn-beijing.volces.com/api/v3/images/generations');
    assert.equal(body.model, 'ep-test');
    assert.equal(body.size, '4K');
    assert.ok(!Object.hasOwn(body, 'image'));
});

test('restoring an OpenAI image config preserves its Seedream profile and routes each bound provider independently', async () => {
    const { normalizeModelConfig, resolveProviderUrl } = await import('../js/features/execution/provider-request-utils.js');
    const ark = { id: 'ark', endpoint: 'ark.cn-beijing.volces.com' };
    const relay = { id: 'relay', endpoint: 'https://my.example.test/v1' };
    const options = { inputs: { referenceImages: ['https://img.example.test/reference.png'] } };
    for (const providerIds of [[ark.id, relay.id], [relay.id, ark.id]]) {
        const model = normalizeModelConfig({ id: 'm', modelId: 'opaque-id', protocol: 'openai', taskType: 'image',
            providerIds, seedreamModelId: 'doubao-seedream-5-0-pro-260628' }, 0, [ark, relay]);
        assert.equal(model.protocol, 'openai');
        assert.equal(model.seedreamModelId, 'doubao-seedream-5-0-pro-260628');
        assert.equal(resolveProviderUrl(ark, model, 'image', options), 'https://ark.cn-beijing.volces.com/api/v3/images/generations');
        assert.equal(resolveProviderUrl(relay, model, 'image', options), 'https://my.example.test/v1/images/edits');
    }
});

test('Seedream enforces both generations of reference limits and rejects malformed image data before sending', async () => {
    for (const [modelId, limit] of [['doubao-seedream-4-0-260415', 14], ['doubao-seedream-5-0-flash-260915', 10]]) {
        const { api, node, elements, requests } = createImageRequestHarness({ protocol: 'seedream', modelId });
        elements.get('image-generate-resolution').value = '';
        const references = Array.from({ length: limit }, (_, i) => 'https://images.example.test/' + i);
        const run = referenceImages => api.nodeHandlers.ImageGenerate(node, { referenceImages }, new AbortController().signal);
        await run(references);
        assert.deepEqual((await requests[0].json()).image, references);
        await assert.rejects(run([...references, references[0]]), /参考图/);
        await assert.rejects(run(['data:image/png;base64,!!!!']), /参考图/);
        await assert.rejects(run(['https://']), /参考图/);
        const bmp = Buffer.alloc(58);
        bmp.write('BM'); bmp.writeUInt32LE(40, 14); bmp.writeUInt32LE(1, 18); bmp.writeUInt32LE(1, 22);
        await assert.rejects(run(['data:image/bmp;base64,' + bmp.toString('base64')]), /尺寸/);
        assert.equal(requests.length, 1);
    }
});

test('Seedream model IDs, file formats, safety identifier, optimization and size limits follow the selected version', async () => {
    const { resolveImageRequestSize } = await import('../js/features/execution/image-generation-size.js');
    const { resolveDesiredAgentAspect } = await import('../js/features/prompt-agent/prompt-agent-size.js');
    const { seedreamModels } = await import('../js/features/execution/seedream.js');
    const variants = [
        ['doubao-seedream-4-0-260415', true, false, '4K'],
        ['doubao-seedream-4-0-20260415', true, false, '4K'],
        ['doubao-seedream-5-0-pro-260628', true, true, '1.5K'],
        ['doubao-seedream-5-0-flash-260915', false, true, '1.5K'],
        ['doubao-seedream-5-5-261028', false, true, '1.5K']
    ];
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const image = 'data:image/png;base64,' + png.toString('base64');
    for (const [modelId, fast, output, preset] of variants) {
        const { api, node, elements, requests } = createImageRequestHarness({ protocol: 'seedream', modelId,
            protocolParams: { optimize_prompt_mode: fast ? 'fast' : 'standard', response_format: 'url',
                ...(output ? { output_format: 'jpeg', safety_identifier: 'session-01' } : {}) } });
        const size = resolution => resolveImageRequestSize({ protocol: 'seedream', modelId, resolution });
        for (const value of seedreamModels[modelId].sizes) assert.equal(size(value).resolution, value);
        assert.throws(() => size(output ? '4K' : '1.5K'));
        const custom = (w, h) => resolveImageRequestSize({ protocol: 'seedream', modelId, resolution: 'custom', customWidth: w, customHeight: h });
        assert.equal(custom(960, 960).resolution, '960x960');
        assert.throws(() => custom(959, 960));
        assert.throws(() => custom(8000, 480));
        if (modelId.includes('5-5') || !output) assert.equal(custom(3840, 2160).resolution, '3840x2160');
        else assert.throws(() => custom(3840, 2160));
        const aspect = resolveDesiredAgentAspect({ protocol: 'seedream', modelId, aspectRatio: '8:1' });
        assert.equal(aspect.customWidth, 8 * aspect.customHeight);
        elements.get('image-generate-resolution').value = preset;
        const run = referenceImages => api.nodeHandlers.ImageGenerate(node, { referenceImages }, new AbortController().signal);
        await run([image]);
        const body = await requests[0].json();
        assert.equal(body.image, image);
        assert.equal(body.model, modelId);
        assert.equal(body.optimize_prompt_options.mode, fast ? 'fast' : 'standard');
        assert.equal(body.response_format, 'url');
        assert.ok(!Object.hasOwn(body, 'watermark'));
        assert.equal(body.output_format, output ? 'jpeg' : undefined);
        assert.equal(body.safety_identifier, output ? 'session-01' : undefined);
        await assert.rejects(run(['data:image/png;base64,AAAA']), /参考图/);
        if (!fast) {
            node.data.protocolParams.optimize_prompt_mode = 'fast';
            await assert.rejects(run([]), /优化/);
        }
        assert.equal(requests.length, 1);
    }
});

test('Seedream preview uses the same ordered body as execution and excludes credentials', async () => {
    const { createImageRequestPlan } = await import('../js/features/execution/image-request-plan.js');
    const plan = createImageRequestPlan({
        model: { modelId: 'doubao-seedream-5-5-261028', protocol: 'seedream' },
        provider: { endpoint: 'https://ark.example.test/api/v3', apikey: 'local-preview-secret' },
        prompt: '改变背景', inputs: { referenceImages: ['https://img.example.test/first', 'https://img.example.test/second'] },
        settings: { resolution: 'custom', customWidth: '3840', customHeight: '2160', protocolParams: { watermark: false } }
    });
    const preview = plan.preview();
    assert.deepEqual(preview.requestBody, plan.buildBody());
    assert.equal(preview.requestBody.size, '3840x2160');
    assert.equal(preview.requestBody.watermark, false);
    assert.equal(preview.url, 'https://ark.example.test/api/v3/images/generations');
    assert.ok(!JSON.stringify(preview).includes('local-preview-secret'));
});

test('Seedream sends model and endpoint IDs without a matching capability profile', async () => {
    const { imageParameterCapabilities } = await import('../js/features/prompt-agent/prompt-agent-model.js');
    const { getModelConfigurationIssue } = await import('../js/features/execution/model-configuration-readiness.js');
    const { loadBuiltInProtocols } = await import('../js/features/execution/protocols/index.js');
    await loadBuiltInProtocols();

    for (const modelId of ['doubao-seedream-5-0-260128', 'ep-no-version', 'custom-image-alias', 'constructor', 'ep-legacy-openai']) {
        const { node, api, requests, elements, state } = createImageRequestHarness({ modelId,
            protocol: modelId === 'ep-legacy-openai' ? 'openai' : modelId === 'constructor' ? '' : 'seedream',
            provider: { endpoint: 'ark.cn-beijing.volces.com/api/v3' },
            protocolParams: { response_format: 'b64_json', watermark: 'false' } });
        const [model] = state.models;
        const [provider] = state.providers;
        const configurationIssue = getModelConfigurationIssue({ model, providers: [provider], taskType: 'image' });
        const projection = imageParameterCapabilities(model, provider);
        elements.get('image-generate-resolution').value = '3K';
        const references = Array.from({ length: 15 }, (_, index) => `https://img.example.test/reference-${index}.png`);

        await api.nodeHandlers.ImageGenerate(node, { referenceImages: references }, new AbortController().signal);

        assert.equal(configurationIssue, null);
        assert.equal(projection.maxReferences, undefined);
        assert.deepEqual(projection.parameters.protocolParams.properties.response_format.enum, ['', 'url', 'b64_json']);
        assert.equal(requests.length, 1);
        assert.deepEqual(await requests[0].json(), { model: modelId, size: '3K', image: references,
            prompt: '保留主体并改变背景', response_format: 'b64_json', watermark: false });
    }
});

test('Seedream preserves an image MIME from Base64 when an unbound endpoint omits format metadata', async () => {
    const { extractImageResult } = await import('../js/features/execution/provider-request-utils.js');
    const provider = { endpoint: 'https://ark.cn-beijing.volces.com/api/v3' };
    const model = { modelId: 'ep-no-version', protocol: 'seedream', taskType: 'image' };
    const result = { data: [{ b64_json: '/9j/4AAQSkZJRg==' }] };
    assert.deepEqual(extractImageResult(provider, result, model), { dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' });
});

test('Seedream blocks incompatible protocol overrides before sending', async t => {
    const { setProtocolOverride, clearProtocolOverride } = await import('../js/features/execution/protocols/index.js');
    const { node, api, requests, elements } = createImageRequestHarness({ modelId: 'ep-no-version', protocol: 'seedream' });
    elements.get('image-generate-resolution').value = '';
    const run = () => api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);
    t.after(() => clearProtocolOverride('seedream'));
    setProtocolOverride('seedream', { protocolId: 'seedream', baseSchemaVersion: 99, revision: 1,
        config: { id: 'seedream', label: '未来配置' } });
    await assert.rejects(run(), /更新版本/);
    assert.equal(requests.length, 0);
});

test('Seedream migration checks live nodes before changing the model or any existing connection', async () => {
    const { planSeedreamMigration } = await import('../js/features/settings/model-settings.js');
    const { node, state, elements } = createImageRequestHarness({ modelId: 'doubao-seedream-4-5-251128' });
    const dom = { getElementById: id => elements.get(id), querySelectorAll: () => [] };
    const result = planSeedreamMigration(state, state.models[0], dom);
    assert.equal(result.target.modelId, 'doubao-seedream-5-0-pro-260628');
    assert.equal(result.nodes[0].controls.customWidth, '1024');
    assert.equal(state.models[0].modelId, 'doubao-seedream-4-5-251128');
    elements.get('image-generate-resolution').value = '4K';
    assert.throws(() => planSeedreamMigration(state, state.models[0], dom), /分辨率/);
    elements.get('image-generate-resolution').value = '';
    state.connections.push({ from: { nodeId: 'source', port: 'image' }, to: { nodeId: node.id, port: 'mask' } });
    assert.throws(() => planSeedreamMigration(state, state.models[0], dom), /蒙版/);
    assert.equal(state.connections.length, 1);
});

test('OpenAI image edit uploads multiple references using the official image[] multipart field', async () => {
    const harness = createImageRequestHarness({ captureOnly: true });
    const { api, node, state, elements } = harness;

    await assert.rejects(
        api.nodeHandlers.ImageGenerate(node, {
            referenceImages: [
                'data:image/png;base64,Zmlyc3Q=',
                'data:image/png;base64,c2Vjb25k',
            ],
        }, new AbortController().signal),
        /stop after request capture/,
    );

    assert.ok(harness.capturedBody instanceof FormData);
    assert.equal(harness.capturedBody.getAll('image[]').length, 2);
    assert.equal(harness.capturedBody.has('image'), false);

    // Real Agent application -> selected-only execution plan -> cached image
    // inputs -> real OpenAI multipart request. No manually authored connections.
    const images = ['data:image/png;base64,Zmlyc3Q=', 'data:image/png;base64,c2Vjb25k'];
    images.forEach((image, index) => state.nodes.set(`source-${index}`, {
        id: `source-${index}`, type: 'ImageImport', enabled: true, data: { image }
    }));
    for (const element of elements.values()) element.dispatchEvent = () => {};
    const nodeAdapter = createPromptAgentNodeAdapter({ state,
        documentRef: { getElementById: (id) => elements.get(id) || null, querySelectorAll: () => [] }
    });
    const agent = createPromptAgentExecutionAdapter({ state, nodeAdapter,
        runWorkflow: async (options) => {
            const plan = api.resolveExecutionPlan(options);
            const connections = orderInputConnections(node.type, plan.inputConnectionsByNode[node.id]);
            const inputs = { referenceImages: connections.map((connection) => api.getCachedOutputValue(
                state.nodes.get(connection.from.nodeId), connection.from.port
            )) };
            await api.nodeHandlers.ImageGenerate(node, inputs, new AbortController().signal);
        }
    });
    await assert.rejects(agent.applyAndGenerate({ targetNodeId: node.id, prompt: '按两张参考图生成',
        referenceImages: [{ sourceNodeId: 'source-1' }, { sourceNodeId: 'source-0' }]
    }), /stop after request capture/);
    const wireBody = await harness.requests.at(-1).formData();
    assert.deepEqual(await Promise.all(wireBody.getAll('image[]').map((image) => image.text())), ['second', 'first']);
});

for (const concurrent of [false, true]) {
    test(`OpenAI ${concurrent ? 'concurrent' : 'sequential'} image edits serialize all references and a separate mask`, async () => {
        const { api, node, requests, remoteImages } = createImageRequestHarness({ generationCount: 2, concurrent });
        const remoteUrl = 'https://cdn.example.test/second.webp';
        remoteImages.set(remoteUrl, new Blob(['second'], { type: 'image/webp' }));
        const signal = new AbortController().signal;

        await api.nodeHandlers.ImageGenerate(node, {
            referenceImages: ['data:image/jpeg;base64,dGhpcmQ='],
            image_2: remoteUrl,
            image: 'data:image/png;base64,Zmlyc3Q=',
            mask: 'data:image/png;base64,bWFzaw==',
        }, signal);

        assert.equal(node.generationCompletedCount, 2);
        assert.equal(requests.length, 2);
        for (const request of requests) {
            assert.equal(Buffer.from(request.headers.get('x-target-url-b64'), 'base64url').toString(),
                'https://api.openai.com/v1/images/edits');
            assert.match(request.headers.get('content-type'), /^multipart\/form-data; boundary=/);
            const form = await request.formData();
            const images = form.getAll('image[]');
            assert.equal(form.has('image'), false);
            assert.deepEqual(await Promise.all(images.map((image) => image.text())), ['first', 'second', 'third']);
            assert.deepEqual(images.map((image) => [image.name, image.type]), [
                ['reference_1.png', 'image/png'],
                ['reference_2.webp', 'image/webp'],
                ['reference_3.jpg', 'image/jpeg'],
            ]);
            assert.equal(form.get('model'), 'image-model');
            assert.equal(form.get('prompt'), '保留主体并改变背景');
            assert.equal(form.get('size'), '1024x1024');
            assert.equal(form.getAll('mask').length, 1);
            assert.equal(form.get('mask').name, 'mask.png');
            assert.equal(await form.get('mask').text(), 'mask');
        }
    });
}

test('OpenAI single-reference edits keep the scalar image field', async () => {
    const { api, node, requests } = createImageRequestHarness();
    await api.nodeHandlers.ImageGenerate(node, {
        referenceImages: ['data:image/png;base64,Zmlyc3Q='],
    }, new AbortController().signal);

    assert.equal(node.generationCompletedCount, 1);
    const form = await requests[0].formData();
    assert.equal(form.getAll('image').length, 1);
    assert.equal(await form.get('image').text(), 'first');
    assert.equal(form.has('image[]'), false);
    assert.equal(form.has('mask'), false);
});

test('OpenAI edits upload all previewed images from an old numbered input', async () => {
    const { api, node, requests, state } = createImageRequestHarness({ modelId: 'gpt-image-2.5-sunburst' });
    const images = ['first', 'second'].map(value => `data:image/png;base64,${Buffer.from(value).toString('base64')}`);
    const source = { id: 'source', type: 'ImagePreview', enabled: true, data: { imageList: images, imageCount: 2 } };
    state.nodes.set(source.id, source);
    state.connections.push({
        type: 'image', from: { nodeId: source.id, port: 'image' }, to: { nodeId: node.id, port: 'image_1' }
    });
    const preview = api.buildNodeRequestPreview(node.id);
    assert.deepEqual(preview.requestBody.reference_images, images);
    await api.nodeHandlers.ImageGenerate(node, { image_1: images }, new AbortController().signal);

    const form = await requests[0].formData();
    assert.deepEqual(await Promise.all(form.getAll('image[]').map(image => image.text())), ['first', 'second']);
});

test('OpenAI GPT Image sends all 16 references in order and rejects a seventeenth before fetching', async () => {
    const { api, node, requests, elements } = createImageRequestHarness({ modelId: 'gpt-image-2.6-sunburst' });
    elements.get('image-generate-resolution').value = '1536x864';
    const references = Array.from({ length: 17 }, (_, index) => `reference ${index + 1}`);
    const referenceImages = references.map(value => `data:image/png;base64,${Buffer.from(value).toString('base64')}`);
    const signal = new AbortController().signal;

    await api.nodeHandlers.ImageGenerate(node, { referenceImages: referenceImages.slice(0, 16) }, signal);
    assert.equal(requests.length, 1);
    const form = await requests[0].formData();
    assert.equal(form.has('image'), false);
    assert.equal(form.get('size'), '1536x864');
    assert.deepEqual(await Promise.all(form.getAll('image[]').map(image => image.text())), references.slice(0, 16));

    await assert.rejects(api.nodeHandlers.ImageGenerate(node, { referenceImages }, signal), /最多.*16.*张参考图/);
    assert.equal(requests.length, 1);
});

test('OpenAI generation without references keeps the JSON generations request', async () => {
    const { api, node, requests } = createImageRequestHarness();
    await api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);

    assert.equal(node.generationCompletedCount, 1);
    assert.equal(Buffer.from(requests[0].headers.get('x-target-url-b64'), 'base64url').toString(),
        'https://api.openai.com/v1/images/generations');
    assert.equal(requests[0].headers.get('content-type'), 'application/json');
    const body = await requests[0].json();
    assert.equal(body.prompt, '保留主体并改变背景');
    assert.equal('image' in body, false);
    assert.equal('images' in body, false);
});

test('GPT Image generation forwards raster output options and omits edit and DALL-E fields', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5',
        protocolParams: { output_format: 'jpeg', output_compression: '75', input_fidelity: 'high' }
    });
    await api.nodeHandlers.ImageGenerate(node, {
        params: { quality: 'max', response_format: 'url', style: 'natural', stream: true, seed: 42 }
    }, new AbortController().signal);

    const body = await requests[0].json();
    assert.equal(body.output_format, 'jpeg');
    assert.equal(body.output_compression, 75);
    for (const field of ['input_fidelity', 'response_format', 'style', 'stream', 'quality', 'seed']) {
        assert.equal(Object.hasOwn(body, field), false, field);
    }
    assert.deepEqual(node.data.imageList, ['data:image/jpeg;base64,cmVzdWx0']);
});

test('GPT Image edit fields reflect model support in sequential and concurrent requests', async () => {
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    for (const [modelId, concurrent, expectedFidelity] of [
        ['gpt-image-1.5', false, 'high'],
        ['gpt-image-1-mini', true, null],
        ['gpt-image-2-2026-04-21', true, null]
    ]) {
        const { api, node, requests } = createImageRequestHarness({
            modelId, concurrent, generationCount: 2,
            protocolParams: { input_fidelity: 'high', output_format: 'webp', output_compression: '0' }
        });
        await api.nodeHandlers.ImageGenerate(node, { referenceImages }, new AbortController().signal);
        assert.equal(requests.length, 2);
        for (const request of requests) {
            const form = await request.formData();
            assert.equal(form.get('input_fidelity'), expectedFidelity);
            assert.equal(form.get('output_format'), 'webp');
            assert.equal(form.get('output_compression'), '0');
        }
        assert.deepEqual(node.data.imageList, Array(2).fill('data:image/webp;base64,cmVzdWx0'));
    }
});

test('GPT Image 2.6 accepts custom dimensions, complexity and extended quality without compression for PNG', async () => {
    const { api, node, requests, elements } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-flare',
        protocolParams: { output_format: 'png', output_compression: '75', complexity: 'low' }
    });
    elements.get('image-generate-quality').value = 'xhigh';
    elements.get('image-generate-resolution').value = '1920x1088';
    await api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);
    const body = await requests[0].json();
    assert.equal(body.size, '1920x1088');
    assert.equal(body.quality, 'xhigh');
    assert.equal(body.complexity, 'low');
    assert.equal(body.output_format, 'png');
    assert.equal(Object.hasOwn(body, 'output_compression'), false);
});

test('GPT Image 2.6 Flare encodes GIF frame settings in preview and generation and preserves the result MIME', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-flare',
        protocolParams: { output_format: 'gif', frame_count: 12, frame_duration_ms: '230', output_compression: 70 }
    });
    const { requestBody } = api.buildNodeRequestPreview(node.id);
    assert.equal(requestBody.output_format, 'gif');
    assert.equal(requestBody.frame_count, 12);
    assert.equal(requestBody.frame_duration_ms, 230);
    assert.equal(Object.hasOwn(requestBody, 'output_compression'), false);
    await api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);
    assert.deepEqual(await requests[0].json(), requestBody);
    assert.deepEqual(node.data.imageList, ['data:image/gif;base64,cmVzdWx0']);
});

test('GPT Image 2.6 Sunburst sends GIF edit fields as multipart and rejects GIF masks', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-sunburst',
        protocolParams: { output_format: 'gif', frame_count: 2, frame_duration_ms: 2000 }
    });
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    const mask = 'data:image/png;base64,bWFzaw==';
    const signal = new AbortController().signal;
    await api.nodeHandlers.ImageGenerate(node, { referenceImages }, signal);
    const form = await requests[0].formData();
    assert.equal(form.get('output_format'), 'gif');
    assert.equal(form.get('frame_count'), '2');
    assert.equal(form.get('frame_duration_ms'), '2000');
    assert.equal(form.has('mask'), false);
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, { referenceImages, mask }, signal), /GIF.*遮罩/);
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, { mask }, signal), /GIF.*遮罩/);
    assert.equal(requests.length, 1);
});

test('GPT Image 2.6 emits SVG as vector MIME and rejects SVG edits', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-sunburst',
        protocolParams: { output_format: 'svg', frame_count: 4, output_compression: 25 }
    });
    const signal = new AbortController().signal;
    await api.nodeHandlers.ImageGenerate(node, {}, signal);
    const body = await requests[0].json();
    assert.equal(body.n, 1);
    assert.equal(body.output_format, 'svg');
    assert.equal(Object.hasOwn(body, 'frame_count'), false);
    assert.equal(Object.hasOwn(body, 'output_compression'), false);
    assert.deepEqual(node.data.imageList, ['data:image/svg+xml;base64,cmVzdWx0']);
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
        referenceImages: ['data:image/png;base64,Zmlyc3Q=']
    }, signal), /SVG.*编辑/);
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
        mask: 'data:image/png;base64,bWFzaw=='
    }, signal), /SVG.*编辑/);
    assert.equal(requests.length, 1);
});

for (const modelId of ['gpt-image-2.5-flare', 'custom-relay-model']) {
    test(`${modelId} rejects a retained GIF or SVG selection before sending a request`, async () => {
        const { api, node, requests } = createImageRequestHarness({
            modelId, protocolParams: { output_format: 'gif' }
        });
        const signal = new AbortController().signal;
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {}, signal), /不支持 GIF/);
        node.data.protocolParams.output_format = 'svg';
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {}, signal), /不支持 SVG/);
        assert.equal(requests.length, 0);
    });
}

test('SVG generation supports project-enabled authoring settings through the custom parameter input', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-flare', protocolParams: { output_format: 'svg' }
    });
    const signal = new AbortController().signal;
    const run = params => api.nodeHandlers.ImageGenerate(node, { params }, signal);
    await run({ svg: { model: 'author-model', reasoning: { effort: 'low' } }, prompt_rewriter: 'enabled' });
    const body = await requests[0].json();
    assert.deepEqual(body.svg, { model: 'author-model', reasoning: { effort: 'low' } });
    assert.equal(Object.hasOwn(body, 'prompt_rewriter'), false);
    await assert.rejects(run({ svg: { reasoning: { effort: 'low' } } }), /svg\.model/);
    await assert.rejects(run({ svg: { model: 'author-model', reasoning: { effort: 'unknown' } } }), /推理档位无效/);
    assert.equal(requests.length, 1);
    node.data.protocolParams.output_format = 'png';
    await run({ svg: { model: 'author-model' } });
    assert.equal(Object.hasOwn(await requests[1].json(), 'svg'), false);
});

for (const modelId of ['gpt-image-2.5-flare', 'gpt-image-2.6-sunburst']) {
    test(`${modelId} routes the connected annotation to the official markup field without turning it into a mask`, async () => {
        const { api, node, requests } = createImageRequestHarness({
            modelId, protocolParams: { edit_guide: 'markup' }
        });
        const referenceBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEklEQVR4nGNYuOnw/4uPPv8HABxLBrvCHrUpAAAAAElFTkSuQmCC';
        const reference = `data:image/png;base64,${referenceBase64}`;
        const markupBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNYuOkww38Ghv8AE3wEFcq2QBIAAAAASUVORK5CYII=';
        const markup = `data:image/png;base64,${markupBase64}`;
        const signal = new AbortController().signal;
        await api.nodeHandlers.ImageGenerate(node, { referenceImages: [reference], mask: markup }, signal);
        const form = await requests[0].formData();
        assert.equal(Buffer.from(await form.get('image').arrayBuffer()).toString('base64'), referenceBase64);
        assert.equal(form.get('markup').type, 'image/png');
        assert.equal(Buffer.from(await form.get('markup').arrayBuffer()).toString('base64'), markupBase64);
        assert.equal(form.has('mask'), false);
        assert.equal(form.has('edit_guide'), false);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
            referenceImages: [reference]
        }, signal), /需要连接一张标注图层/);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, { mask: markup }, signal), /需要第一张参考图/);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
            referenceImages: [reference], mask: 'data:image/webp;base64,b3ZlcmxheQ=='
        }, signal), /标注图层.*PNG/);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
            referenceImages: [reference], mask: 'data:image/png;base64,b3ZlcmxheQ=='
        }, signal), /有效的 PNG/);
        const oversizedMarkup = Buffer.from(markupBase64, 'base64');
        oversizedMarkup.writeUInt32BE(8192, 16);
        oversizedMarkup.writeUInt32BE(4096, 20);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
            referenceImages: [reference], mask: `data:image/png;base64,${oversizedMarkup.toString('base64')}`
        }, signal), /16,777,216/);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {
            referenceImages: [reference], mask: [markup, markup]
        }, signal), /只支持一张标注图层/);
        assert.equal(requests.length, 1);
    });
}

test('GIF settings use API defaults when empty and reject invalid frames before requesting', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-flare', protocolParams: { output_format: 'gif' }
    });
    const signal = new AbortController().signal;
    await api.nodeHandlers.ImageGenerate(node, {}, signal);
    const body = await requests[0].json();
    assert.equal(body.output_format, 'gif');
    assert.equal(Object.hasOwn(body, 'frame_count'), false);
    assert.equal(Object.hasOwn(body, 'frame_duration_ms'), false);
    node.data.protocolParams.frame_count = 17;
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, {}, signal), /frame_count.*2 至 16/);
    node.data.protocolParams.frame_count = 3;
    node.data.protocolParams.frame_duration_ms = '19.5';
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, {}, signal), /frame_duration_ms.*20 至 2000/);
    assert.equal(requests.length, 1);
});

test('DALL-E 3 compatibility keeps style and URL/base64 choice but omits GPT Image fields', async () => {
    const { api, node, requests, elements } = createImageRequestHarness({
        modelId: 'dall-e-3',
        protocolParams: { style: 'vivid', response_format: 'b64_json', output_format: 'jpeg' }
    });
    elements.get('image-generate-quality').value = 'hd';
    await api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);
    const body = await requests[0].json();
    assert.equal(body.style, 'vivid');
    assert.equal(body.response_format, 'b64_json');
    assert.equal(body.quality, 'hd');
    for (const field of ['background', 'moderation', 'output_format']) {
        assert.equal(Object.hasOwn(body, field), false, field);
    }
    await assert.rejects(
        api.nodeHandlers.ImageGenerate(node, { referenceImages: ['data:image/png;base64,Zmlyc3Q='] }, new AbortController().signal),
        /不支持参考图/
    );
    assert.equal(requests.length, 1);
});

test('known OpenAI model IDs preserve relay-only custom extensions on JSON requests', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5', provider: { endpoint: 'https://relay.example.test/v1' }
    });
    const params = { seed: 42, model: 'another-model', response_format: 'url', stream: true, n: 3 };
    await api.nodeHandlers.ImageGenerate(node, { params }, new AbortController().signal);
    const body = await requests[0].json();
    assert.equal(body.seed, 42);
    assert.equal(body.model, 'gpt-image-1.5');
    assert.equal(body.n, 1);
    assert.equal(Object.hasOwn(body, 'response_format'), false);
    assert.equal(Object.hasOwn(body, 'stream'), false);

    await api.nodeHandlers.ImageGenerate(node, {
        params,
        referenceImages: ['data:image/png;base64,Zmlyc3Q=']
    }, new AbortController().signal);
    const form = await requests[1].formData();
    assert.equal(form.has('seed'), false);
    assert.equal(form.get('model'), 'gpt-image-1.5');
});

test('other image compatibility formats keep their JSON references and custom parameters', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5', protocol: 'agnesimage',
        provider: { endpoint: 'https://relay.example.test/v1/images/generations', autoComplete: false }
    });
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    await api.nodeHandlers.ImageGenerate(node, { referenceImages, params: { seed: 42 } }, new AbortController().signal);
    const body = await requests[0].json();
    assert.deepEqual(body.reference_images, referenceImages);
    assert.equal(body.seed, 42);
});

test('manual relay endpoints can still accept reference images in JSON', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5', provider: { endpoint: 'https://relay.example.test/render', autoComplete: false }
    });
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    const inputs = { referenceImages, params: { seed: 42 } };
    await api.nodeHandlers.ImageGenerate(node, inputs, new AbortController().signal);
    const body = await requests[0].json();
    assert.deepEqual(body.reference_images, referenceImages);
    assert.equal(body.seed, 42);
});

test('manual OpenAI edits endpoint with a trailing slash still uploads multipart', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5',
        provider: { endpoint: 'https://api.openai.com/v1/images/edits/', autoComplete: false }
    });
    await api.nodeHandlers.ImageGenerate(node, {
        referenceImages: ['data:image/png;base64,Zmlyc3Q=']
    }, new AbortController().signal);
    assert.match(requests[0].headers.get('content-type'), /^multipart\/form-data; boundary=/);
    assert.equal(await (await requests[0].formData()).get('image').text(), 'first');
});
