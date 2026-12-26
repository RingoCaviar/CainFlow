import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createPromptAgentNodeAdapter } from '../js/features/prompt-agent/prompt-agent-node-adapter.js';
import { createPromptAgentExecutionAdapter } from '../js/features/prompt-agent/prompt-agent-execution-adapter.js';
import { orderInputConnections } from '../js/nodes/reference-image-ports.js';
import { protocolCatalog } from '../js/features/model-api/index.js';
import '../js/features/execution/protocols/openai.js';
import '../js/features/execution/protocols/google.js';
import '../js/features/execution/protocols/agnesimage.js';

function createImageRequestHarness({
    captureOnly = false, generationCount = 1, concurrent = false, modelId = 'image-model', protocolParams = {},
    protocol = 'openai', provider = {}, getImageAsset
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
    const binding = { providerId: 'provider', providerIds: ['provider'], providerModelId: 'image-slot',
        taskType: 'image', protocolId: protocol, protocol };
    const state = {
            concurrentRequestMode: concurrent,
            nodes: new Map([[node.id, node]]),
            connections: [],
            models: [{ id: 'model', name: 'Image model', modelId, ...binding }],
            providers: [{ id: 'provider', name: 'OpenAI', endpoint: 'https://api.openai.com/v1', modelAccess: { targets: [] }, type: 'openai', ...provider }],
        };
    const site = state.providers[0];
    for (const operation of protocol === 'google' ? ['create'] : ['create', 'edit']) {
        if (!protocolCatalog.get(protocol) || !URL.canParse(site.endpoint)) break;
        const url = protocolCatalog.mediaUrl(state.models[0], site, 'image', operation);
        if (site.modelAccess.targets.some(target => target.url === url)) continue;
        site.modelAccess.targets.push({ operation: 'create', deploymentId: 'd', endpointId: operation,
            protocolId: protocol, version: 1, authMethod: protocolCatalog.get(protocol).auth,
            url });
    }
    const pending = new Set();
    const api = createExecutionCoreApi({
        state,
        getImageAsset,
        getActiveWorkflowId: () => 'offline-workflow',
        nodeConfigs: {},
        documentRef: {
            getElementById: (id) => elements.get(id) || null,
            querySelectorAll: () => [],
        },
        windowRef: { requestAnimationFrame: (callback) => callback() },
        fetchRef: async (_url, options) => {
            if (remoteImages.has(_url)) return new Response(remoteImages.get(_url));
            assert.equal(_url, '/api/model/bridge');
            const { action, data } = JSON.parse(options.body);
            if (action !== 'open') {
                if (action === 'read' && pending.delete(data.attemptId)) {
                    const result = protocol === 'google'
                        ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'cmVzdWx0' } }] } }] }
                        : { data: [{ b64_json: 'cmVzdWx0' }] };
                    return Response.json({ result: { chunk: btoa(JSON.stringify(result)) } });
                }
                return Response.json({ result: { done: true } });
            }
            const target = site.modelAccess.targets.find(t => t.endpointId === data.endpointId);
            const form = data.body.multipart;
            const body = form ? Buffer.from(form, 'base64') : JSON.stringify(data.body.json);
            const request = new Request(target.url, { method: data.method, body,
                headers: { 'content-type': data.body.contentType || 'application/json' } });
            if (captureOnly) capturedBody = form ? await request.clone().formData() : body;
            requests.push(request);
            if (captureOnly) return Response.json({ error: { code: 'request_captured' } });
            pending.add(data.attemptId);
            return Response.json({ result: { status: 200, headers: { 'content-type': 'application/json' } } });
        },
        showToast: () => {},
        addLog: () => {},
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

// Check the offline encoder separately from the set of protocols available to send.
async function seedreamBody(modelId, images, resolution, values) {
    const { buildSeedreamRequest } = await import('../js/features/execution/seedream.js');
    const { getProtocolSnapshot, loadBuiltInProtocols } = await import('../js/features/execution/protocols/index.js');
    const { resolveDeclarativeProtocolVariant } = await import('../js/features/execution/protocols/declarative-protocol-schema.js');
    await loadBuiltInProtocols();
    const { configuration } = resolveDeclarativeProtocolVariant(getProtocolSnapshot('seedream'), modelId);
    return buildSeedreamRequest({ model: { modelId }, variantId: modelId, prompt: '保留主体并改变背景',
        resolution, images, parameters: configuration.parameters, values });
}

test('Seedream adapter preserves ordered references and explicit false', async () => {
    const images = ['https://img.example.test/a.png', 'https://img.example.test/b.png'];
    const body = await seedreamBody('doubao-seedream-5-5-261028', images, '1.5K', { watermark: 'false', output_format: 'png' });
    assert.deepEqual(body, {
        model: 'doubao-seedream-5-5-261028', prompt: '保留主体并改变背景', size: '1.5K',
        image: images, output_format: 'png', watermark: false
    });
});

test('an endpoint hostname cannot supersede an explicitly selected protocol', async () => {
    const { api, node, requests, state } = createImageRequestHarness({ protocol: 'openai', modelId: 'ep-test',
        provider: { endpoint: 'https://ark.example.test/api/v3' } });
    state.models[0].seedreamModelId = 'doubao-seedream-5-0-flash-260915';
    await api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal);
    assert.equal(requests[0].url, 'https://ark.example.test/api/v1/images/generations');
    assert.equal((await requests[0].json()).model, 'ep-test');
});

test('restoring an OpenAI image config preserves its Seedream profile and requires a single provider before execution', async () => {
    const { normalizeModelConfig, resolveProviderUrl } = await import('../js/features/execution/provider-request-utils.js');
    const ark = { id: 'ark', endpoint: 'ark.cn-beijing.volces.com' };
    const relay = { id: 'relay', endpoint: 'https://my.example.test/v1' };
    const options = { inputs: { referenceImages: ['https://img.example.test/reference.png'] } };
    for (const providerIds of [[ark.id, relay.id], [relay.id, ark.id]]) {
        const model = normalizeModelConfig({ id: 'm', modelId: 'opaque-id', protocol: 'openai', taskType: 'image',
            providerIds, seedreamModelId: 'doubao-seedream-5-0-pro-260628' }, 0, [ark, relay]);
        assert.equal(model.protocol, 'openai');
        assert.equal(model.seedreamModelId, 'doubao-seedream-5-0-pro-260628');
        assert.throws(() => resolveProviderUrl(ark, model, 'image', options), /供应商/);
        assert.throws(() => resolveProviderUrl(relay, model, 'image', options), /供应商/);
    }
});

test('Seedream enforces both generations of reference limits and rejects malformed image data before sending', async () => {
    for (const [modelId, limit] of [['doubao-seedream-4-0-260415', 14], ['doubao-seedream-5-0-flash-260915', 10]]) {
        const references = Array.from({ length: limit }, (_, i) => 'https://images.example.test/' + i);
        const run = images => seedreamBody(modelId, images, '', {});
        assert.deepEqual((await run(references)).image, references);
        await assert.rejects(run([...references, references[0]]), /参考图/);
        await assert.rejects(run(['data:image/png;base64,!!!!']), /参考图/);
        await assert.rejects(run(['https://']), /参考图/);
        const bmp = Buffer.alloc(58);
        bmp.write('BM'); bmp.writeUInt32LE(40, 14); bmp.writeUInt32LE(1, 18); bmp.writeUInt32LE(1, 22);
        await assert.rejects(run(['data:image/bmp;base64,' + bmp.toString('base64')]), /尺寸/);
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
        const values = { optimize_prompt_mode: fast ? 'fast' : 'standard', response_format: 'url',
            ...(output ? { output_format: 'jpeg', safety_identifier: 'session-01' } : {}) };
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
        const run = images => seedreamBody(modelId, images, preset, values);
        const body = await run([image]);
        assert.equal(body.image, image);
        assert.equal(body.model, modelId);
        assert.equal(body.optimize_prompt_options.mode, fast ? 'fast' : 'standard');
        assert.equal(body.response_format, 'url');
        assert.ok(!Object.hasOwn(body, 'watermark'));
        assert.equal(body.output_format, output ? 'jpeg' : undefined);
        assert.equal(body.safety_identifier, output ? 'session-01' : undefined);
        await assert.rejects(run(['data:image/png;base64,AAAA']), /参考图/);
        if (!fast) {
            values.optimize_prompt_mode = 'fast';
            await assert.rejects(run([]), /优化/);
        }
    }
});

test('unpublished image protocols are rejected in preview and execution before any network activity', async () => {
    for (const modelId of ['doubao-seedream-5-0-260128', 'ep-no-version', 'custom-image-alias', 'constructor', 'ep-legacy-openai']) {
        const { node, api, requests } = createImageRequestHarness({ modelId, protocol: 'seedream' });
        assert.throws(() => api.buildNodeRequestPreview(node.id), /供应商.*协议/);
        await assert.rejects(api.nodeHandlers.ImageGenerate(node, {}, new AbortController().signal), /供应商.*协议/);
        assert.equal(requests.length, 0);
        const references = Array.from({ length: 15 }, (_, index) => `https://img.example.test/reference-${index}.png`);
        const fields = { response_format: 'b64_json', watermark: 'false' };
        assert.deepEqual(await seedreamBody(modelId, references, '3K', fields), { model: modelId, size: '3K',
            image: references, prompt: '保留主体并改变背景', response_format: 'b64_json', watermark: false });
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
    await assert.rejects(run(), /供应商.*协议/);
    assert.equal(requests.length, 0);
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
        /request_captured/,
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
    }), /request_captured/);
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
            assert.equal(request.url,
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

test('preview reads a released image batch in connection and original order without executing a node', async () => {
    const images = ['first', 'second', 'third'].map(value => `data:image/png;base64,${Buffer.from(value).toString('base64')}`);
    const assets = new Map([['media:b', images[0]], ['media:a', images[1]], ['media:c', images[2]]]);
    const { api, node, requests, state } = createImageRequestHarness({
        modelId: 'gpt-image-2.5-sunburst', getImageAsset: async key => assets.get(key)
    });
    const source = { id: 'source', type: 'ImageGenerate', enabled: true, executionMode: 'freeze',
        data: { imageMemoryReleased: true, imageCount: 2, mediaAssetKeys: ['media:b', 'media:a'] } };
    const second = { id: 'second', type: 'ImageGenerate', enabled: true,
        data: { imageMemoryReleased: true, imageCount: 1, mediaAssetKeys: ['media:c'] } };
    for (const [index, upstream] of [second, source].entries()) {
        state.nodes.set(upstream.id, upstream);
        state.connections.push({ type: 'image', order: 1 - index,
            from: { nodeId: upstream.id, port: 'image' }, to: { nodeId: node.id, port: 'referenceImages' } });
    }
    const before = structuredClone([source, second, state.connections]);
    const preview = await api.buildNodeRequestPreview(node.id);
    assert.match(preview.url, /images\/edits$/);
    assert.equal(preview.contentType, 'multipart/form-data');
    assert.deepEqual(preview.requestBody.reference_images, images);
    assert.deepEqual([source, second, state.connections], before);
    assert.equal(requests.length, 0);
    await api.nodeHandlers.ImageGenerate(node, { referenceImages: images }, new AbortController().signal);
    const form = await requests[0].formData();
    assert.equal(form.get('model'), preview.requestBody.model);
    assert.equal(form.get('size'), preview.requestBody.size);
    assert.equal(form.get('quality'), preview.requestBody.quality);
    assert.deepEqual(await Promise.all(form.getAll('image[]').map(image => image.text())), ['first', 'second', 'third']);
});

test('preview names the missing original in a compacted batch and retries it without falling back to thumbnails', async () => {
    const originals = ['one', 'two', 'three'].map(item => `data:image/png;base64,${btoa(item)}`);
    const assets = new Map([['media:1', originals[0]], ['media:3', originals[2]]]);
    const { api, node, requests, state } = createImageRequestHarness({
        getImageAsset: async key => {
            if (!assets.has(key)) throw Error('C:/private/missing.png?token=private-key');
            return assets.get(key);
        }
    });
    const source = { id: 'batch', customTitle: '角色', type: 'ImageGenerate',
        data: { imageCount: 3, mediaAssetKeys: ['media:1', 'media:2', 'media:3'],
            mediaIntegrity: { state: 'missing', missingItems: [{ position: 1 }] },
            imageList: [originals[0], originals[2]], imagePreviewThumbnail: 'data:image/png;base64,VEhVTUI=' } };
    state.nodes.set(source.id, source);
    state.connections.push({ type: 'image', from: { nodeId: source.id, port: 'image' }, to: { nodeId: node.id, port: 'image_2' } });
    await assert.rejects(async () => api.buildNodeRequestPreview(node.id), error => {
        assert.match(error.message, /角色.*第 2 张.*重新读取/);
        assert.doesNotMatch(error.message, /private|VEhVTUI/);
        return true;
    });
    assets.set('media:2', originals[1]);
    const plan = await api.buildNodeRequestPreview(node.id);
    assert.deepEqual(plan.requestBody.reference_images, originals);
    assert.equal(requests.length, 0);
});

test('late original reads cannot publish a preview after disconnect, result selection, or workflow activation', async () => {
    for (const change of ['disconnect', 'choose', 'workflow', 'selection']) {
        const pending = Promise.withResolvers();
        const { api, state, node, requests } = createImageRequestHarness({ getImageAsset: () => pending.promise });
        const source = { id: 'linked', type: 'ImageGenerate', imagePreviewIndex: 0,
            data: { imageCount: 1, mediaAssetKeys: ['media:before'] } };
        state.nodes.set(source.id, source);
        state.connections.push({ type: 'image', from: { nodeId: source.id, port: 'image' }, to: { nodeId: node.id, port: 'image_1' } });
        const preview = api.buildNodeRequestPreview(node.id);
        if (change === 'selection') source.imagePreviewIndex = 1;
        if (change === 'disconnect') state.connections.length = 0;
        if (change === 'choose') source.data.mediaAssetKeys[0] = 'media:after';
        if (change === 'workflow') state.nodes.set(node.id, { ...node });
        pending.resolve('data:image/png;base64,b2xk');
        await assert.rejects(preview, /已变化.*重新读取/);
        assert.equal(requests.length, 0);
    }
});

test('a resize thumbnail alone cannot stand in for an upstream original', () => {
    const { api, state, node, requests } = createImageRequestHarness();
    state.nodes.set('resize', { id: 'resize', type: 'ImageResize', customTitle: '缩放',
        resizePreviewData: 'data:image/png;base64,VEhVTUI=' });
    state.connections.push({ type: 'image', from: { nodeId: 'resize', port: 'image' },
        to: { nodeId: node.id, port: 'referenceImages' } });
    assert.throws(() => api.buildNodeRequestPreview(node.id), /缩放.*第 1 张.*重新读取/);
    assert.equal(requests.length, 0);
});

test('a missing linked source cannot become a text-only draft while a disabled source is excluded', () => {
    const { api, state, node, requests } = createImageRequestHarness();
    const wire = { type: 'image', from: { nodeId: 'source', port: 'image' }, to: { nodeId: node.id, port: 'image_2' } };
    state.connections = [wire];
    assert.throws(() => api.buildNodeRequestPreview(node.id), /来源.*不存在/);
    state.nodes.set('source', { id: 'source', type: 'ImagePreview', enabled: false });
    const draft = api.buildNodeRequestPreview(node.id);
    assert.match(draft.url, /images\/generations$/);
    assert.equal(draft.contentType, 'application/json');
    assert.equal(draft.referenceCount, 0);
    assert.equal(requests.length, 0);
});

test('a Google preview keeps references inline and separates the changed draft from the prompt of the retained result', async () => {
    const { api, node, requests, state, elements } = createImageRequestHarness({
        modelId: 'gemini-2.5-flash-image', protocol: 'google', provider: { endpoint: 'https://local.invalid' }
    });
    const originals = ['one', 'two'].map(item => `data:image/png;base64,${btoa(item)}`);
    elements.get('image-generate-resolution').value = '1K';
    elements.get('image-generate-prompt').value = 'new draft';
    node.imagePromptList = ['first prompt', 'old draft'];
    node.imagePreviewIndex = 1;
    state.nodes.set('source', { id: 'source', type: 'ImagePreview', customTitle: 'Layout',
        data: { imageList: originals } });
    state.connections.push({ type: 'image', from: { nodeId: 'source', port: 'image' }, to: { nodeId: node.id, port: 'image_2' } });
    const draft = await api.buildNodeRequestPreview(node.id);
    assert.match(draft.url, /:generateContent$/);
    assert.equal(draft.contentType, 'application/json');
    assert.equal(draft.referenceCount, 2);
    assert.deepEqual(draft.referenceSources, [{ source: 'Layout', port: 'image_2', count: 2 }]);
    assert.deepEqual(draft.retainedResult, { position: 2, prompt: 'old draft' });
    const parts = draft.requestBody.contents[0].parts;
    assert.ok(parts.some(part => part.text?.includes('new draft')));
    assert.deepEqual(parts.filter(part => part.inlineData).map(part => atob(part.inlineData.data)), ['one', 'two']);
    assert.equal(requests.length, 0);
    await api.nodeHandlers.ImageGenerate(node, { referenceImages: originals }, new AbortController().signal);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, draft.url);
    assert.deepEqual(await requests[0].json(), draft.requestBody);
});

test('a connected unauthorized original names the import without exposing a path or using the thumbnail', async t => {
    const { api, state, node, requests } = createImageRequestHarness();
    const source = { id: 'import', type: 'ImageImport', importMode: 'original', customTitle: '草图',
        fileImport: { id: 'fake-id', kind: 'image' }, data: { imagePreviewThumbnail: 'data:image/png;base64,VEhVTUI=' } };
    state.nodes.set(source.id, source);
    state.connections.push({ type: 'image', from: { nodeId: source.id, port: 'image' }, to: { nodeId: node.id, port: 'referenceImages' } });
    const read = t.mock.method(globalThis, 'fetch', async url => {
        assert.match(String(url), /^\/api\/storage\/file-imports\/info/);
        return Response.json({ code: 'forbidden', error: 'C:/private/original.png' }, { status: 403 });
    });
    await assert.rejects(async () => api.buildNodeRequestPreview(node.id), error => {
        assert.match(error.message, /草图.*原文件.*权限.*重新读取/);
        assert.doesNotMatch(error.message, /private|fake-id|VEhVTUI/);
        return true;
    });
    assert.equal(read.mock.callCount(), 1);
    assert.equal(requests.length, 0);
});

test('a preview validates a restored batch against the active image protocol limit before submitting', async () => {
    const images = Array.from({ length: 17 }, (_, i) => 'data:image/png;base64,' + btoa('original ' + i));
    const keys = images.map((_, index) => 'media:' + index);
    const { api, state, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-2.6-sunburst',
        getImageAsset: async key => images[keys.indexOf(key)]
    });
    const source = { id: 'batch', type: 'ImageGenerate', data: { imageMemoryReleased: true, mediaAssetKeys: keys.slice(0, 16) } };
    state.nodes.set(source.id, source);
    state.connections.push({ type: 'image', from: { nodeId: source.id, port: 'image' },
        to: { nodeId: node.id, port: 'referenceImages' } });
    assert.deepEqual((await api.buildNodeRequestPreview(node.id)).requestBody.reference_images, images.slice(0, 16));
    source.data.mediaAssetKeys.push(keys[16]);
    const before = structuredClone([source, state.connections]);
    await assert.rejects(async () => api.buildNodeRequestPreview(node.id), /16/);
    assert.deepEqual([source, state.connections], before);
    assert.equal(requests.length, 0);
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
    assert.equal(requests[0].url,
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
        params: { quality: 'max', stream: true, seed: 42 }
    }, new AbortController().signal);

    const body = await requests[0].json();
    assert.equal(body.output_format, 'jpeg');
    assert.equal(body.output_compression, 75);
    assert.equal(body.quality, 'max');
    for (const field of ['input_fidelity', 'response_format', 'style', 'stream', 'seed']) {
        assert.equal(Object.hasOwn(body, field), false, field);
    }
    assert.deepEqual(node.data.imageList, ['data:image/jpeg;base64,cmVzdWx0']);
});

test('GPT Image edit parameters survive aliases in sequential and concurrent requests', async () => {
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    for (const [modelId, concurrent, expectedFidelity] of [
        ['gpt-image-1.5', false, 'high'],
        ['gpt-image-1-mini', true, 'high'],
        ['gpt-image-2-2026-04-21', true, 'high']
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
    test(`${modelId} uses the protocol options for retained GIF and SVG selections`, async () => {
        const { api, node, requests } = createImageRequestHarness({
            modelId, protocolParams: { output_format: 'gif' }
        });
        const signal = new AbortController().signal;
        await api.nodeHandlers.ImageGenerate(node, {}, signal);
        assert.equal((await requests[0].json()).output_format, 'gif');
        node.data.protocolParams.output_format = 'svg';
        await api.nodeHandlers.ImageGenerate(node, {}, signal);
        assert.equal((await requests[1].json()).output_format, 'svg');
        assert.equal(requests.length, 2);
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

test('a model name never changes the published protocol or drops selected output fields', async () => {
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
    assert.equal(body.output_format, 'jpeg');
    await api.nodeHandlers.ImageGenerate(node, { referenceImages: ['data:image/png;base64,Zmlyc3Q='] }, new AbortController().signal);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, 'https://api.openai.com/v1/images/edits');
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

test('an unsupported adapter cannot send image references via the gateway', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5', protocol: 'agnesimage',
        provider: { endpoint: 'https://relay.example.test/v1/images/generations', autoComplete: false }
    });
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    await assert.rejects(api.nodeHandlers.ImageGenerate(node, { referenceImages, params: { seed: 42 } },
        new AbortController().signal), /供应商.*协议/);
    assert.equal(requests.length, 0);
});

test('reference images always select the published edit route and multipart encoding', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5',
        provider: { endpoint: 'https://relay.example.test/render/v1/images/generations', autoComplete: false }
    });
    const referenceImages = ['data:image/png;base64,Zmlyc3Q='];
    const inputs = { referenceImages, params: { seed: 42 } };
    await api.nodeHandlers.ImageGenerate(node, inputs, new AbortController().signal);
    assert.equal(requests[0].url, 'https://relay.example.test/render/v1/images/edits');
    assert.equal(await (await requests[0].formData()).get('image').text(), 'first');
});

test('manual OpenAI edits endpoint with a trailing slash still uploads multipart', async () => {
    const { api, node, requests } = createImageRequestHarness({
        modelId: 'gpt-image-1.5',
        provider: { endpoint: 'https://api.openai.com/v1/images/edits/', autoComplete: false }
    });
    await api.nodeHandlers.ImageGenerate(node, {
        referenceImages: ['data:image/png;base64,Zmlyc3Q=']
    }, new AbortController().signal);
    assert.equal(requests[0].url, 'https://api.openai.com/v1/images/edits');
    assert.match(requests[0].headers.get('content-type'), /^multipart\/form-data; boundary=/);
    assert.equal(await (await requests[0].formData()).get('image').text(), 'first');
});

test('startup keeps legacy Seedream IDs, original size and mask connections without substituting a newer model', async () => {
    const { importProviderSession } = await import('../js/features/settings/provider-import.js');
    const { resolveImageRequestSize } = await import('../js/features/execution/image-generation-size.js');
    const { state, node } = createImageRequestHarness({ modelId: 'doubao-seedream-4-5-251128', protocol: 'seedream' });
    delete state.models[0].providerModelId;
    delete state.models[0].protocolId;
    const mask = { from: { nodeId: 'source', port: 'image' }, to: { nodeId: node.id, port: 'mask' } };
    for (const resolution of ['1024x1024', '4K']) {
        const original = JSON.stringify({ ...state, nodes: [{ ...node, resolution }], connections: [mask] });
        let saved;
        await importProviderSession({ getItem: () => original, setItem: (_, raw) => { saved = JSON.parse(raw); },
            waitForKey() {} }, 'session', assert.fail, assert.fail);
        assert.equal(saved.models[0].modelId, state.models[0].modelId);
        assert.equal(saved.models[0].protocolId, '');
        assert.deepEqual(saved.connections, [mask]);
        assert.equal(saved.nodes[0].resolution, resolution);
    }
    assert.throws(() => resolveImageRequestSize({
        protocol: 'seedream', modelId: 'doubao-seedream-5-0-pro-260628', resolution: '4K'
    }), /分辨率/);
});
