import assert from 'node:assert/strict';
import { previewCutover } from '../js/features/settings/model-cutover.js';
import { bindChat, fixtureGateway } from './fixtures/model-api/consumer.mjs';
import { createModelTransport, createHttpBridge } from '../js/features/model-api/index.js';

async function runConfigured(options) {
    const providers = (options.providers || []).map(({ apikey, ...provider }) => ({ ...provider, modelAccess: { targets: [...(provider.modelAccess?.targets || [])] } }));
    const models = (options.models || []).map(model => {
        const taskType = model.taskType || 'chat';
        const protocolId = taskType === 'chat' ? { openai: 'openai-chat', responses: 'openai-responses', google: 'google-generate-content' }[model.protocol] : model.protocol;
        const configured = { ...model, taskType, providerId: model.providerIds[0], providerModelId: 'local-' + model.id, protocolId };
        return taskType === 'chat' && protocolId ? bindChat(configured, providers) : configured;
    });
    const { batches } = previewCutover({ models, providers }, () => '');
    for (const provider of providers) {
        provider.modelAccess.targets.push(...batches.find(b => b.providerId === provider.id).targets.map(t => ({ ...t, version: 1 })));
    }
    let upstreamAssertion;
    const bridge = fixtureGateway(models, async (_, init) => {
        try {
            return await options.requestProvider({ ...init, url: atob(init.headers['X-Target-URL-B64']) });
        } catch (error) {
            if (error.code === 'ERR_ASSERTION') upstreamAssertion = error;
            throw error;
        }
    }, providers);
    const result = await executeSavedWorkflow({ ...options, models, providers, transport: createModelTransport(createHttpBridge(bridge)) });
    if (upstreamAssertion) throw upstreamAssertion;
    return result;
}
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { executeSavedWorkflow, planSavedWorkflowExecution, previewSavedWorkflowRun } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import { commerceImageSetReferenceContentKey } from '../js/features/ecommerce-image-set/commerce-image-set-plan.js';
import { createCanvasImageSourceId } from '../js/features/media/reference-image-identity.js';
import { listNodeDefinitions } from '../js/nodes/registry.js';
import '../js/features/execution/protocols/openai.js';
import '../js/features/execution/protocols/google.js';
import '../js/features/execution/protocols/newapi-image-async.js';
import '../js/features/execution/protocols/api6789-seedance.js';
import '../js/features/execution/protocols/ark-video.js';
import '../js/features/execution/protocols/veo-openai.js';

const document = (nodes, connections = []) => ({ workflowId: 'saved-workflow', nodes, connections });
const wire = (source, from, target, to, type = 'text', order = 0) => ({
    id: `${source}:${from}:${target}:${to}`, from: { nodeId: source, port: from }, to: { nodeId: target, port: to }, type, order
});

test('saved execution shares the preview scope and forwards frozen results across a bypass chain', async () => {
    const saved = document([
        { id: 'up', type: 'TextChat' },
        { id: 'frozen', type: 'TextChat', fixed: true, isSucceeded: true, lastText: '锁定的文本' },
        { id: 'pass', type: 'TextChat', executionMode: 'bypass', lastText: '陈旧的结果' },
        { id: 'pass2', type: 'Text', executionMode: 'bypass', text: '另一旧值' },
        { id: 'end', type: 'TextMerge' },
        { id: 'disabled', type: 'Text', enabled: true, executionMode: 'disabled' }
    ], [wire('up', 'text', 'frozen', 'prompt'), wire('frozen', 'text', 'pass', 'prompt'),
        wire('pass', 'text', 'pass2', 'text'), wire('pass2', 'text', 'end', 'text_1')]);
    const preview = previewSavedWorkflowRun({ document: saved });
    assert.deepEqual(preview.nodeIds, ['frozen', 'pass', 'pass2', 'end']);
    assert.deepEqual(preview.prunedNodeIds, ['up']);
    assert.deepEqual(preview.frozenNodeIds, ['frozen']);
    assert.deepEqual(preview.bypassedNodeIds, ['pass', 'pass2']);
    const result = await executeSavedWorkflow({ document: saved, requestProvider: assert.fail, commitGeneration: assert.fail });
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(result.nodeResults.map(r => r.nodeId), preview.nodeIds);
    assert.equal(result.document.nodes.find(n => n.id === 'end').text, '锁定的文本');
    assert.equal(result.document.nodes.find(n => n.id === 'pass').lastText, '陈旧的结果');
    const selected = await executeSavedWorkflow({ document: saved, nodeIds: ['end'] });
    assert.deepEqual(selected.nodeResults[0].texts, ['锁定的文本']);
    for (const scope of [{ targetNodeId: 'frozen' }, { targetNodeIds: ['end', 'frozen'] }, { nodeIds: ['frozen'] }]) {
        assert.throws(() => previewSavedWorkflowRun({ document: saved, ...scope }), { code: 'no_enabled_nodes' });
    }
});

test('every creatable node agrees with the saved executor capability reported in run preview', async () => {
    for (const { type } of listNodeDefinitions()) {
        const saved = document([{ id: 'node', type }]);
        const preview = previewSavedWorkflowRun({ document: saved });
        const run = await executeSavedWorkflow({ document: saved, requestProvider: assert.fail });
        const [result] = run.nodeResults;
        assert.equal(preview.unsupportedNodeIds.includes('node'), result.failureCategory === 'unsupported_node', type);
    }
});

test('a locked image reuses its stored asset without a generation commit and reports a missing output', async () => {
    const image = 'data:image/png;base64,YQ==';
    const saved = document([{ id: 'draw', type: 'ImageGenerate', executionMode: 'freeze', mediaAssetKeys: ['media:one'] }]);
    let requests = 0, writes = 0;
    const run = loadMedia => executeSavedWorkflow({ document: saved, loadMedia,
        requestProvider() { requests++; }, saveMedia() { writes++; }, commitGeneration() { writes++; } });
    const success = await run(key => key === 'media:one' && image);
    assert.equal(success.outcome, 'completed');
    assert.deepEqual(success.nodeResults[0].images, [image]);
    assert.deepEqual(success.nodeResults[0].mediaAssetKeys, ['media:one']);
    const missing = await run(() => null);
    assert.equal(missing.outcome, 'failed');
    assert.equal(missing.nodeResults[0].failureCategory, 'frozen_output_missing');
    assert.deepEqual(missing.document.nodes, saved.nodes);
    assert.deepEqual([requests, writes], [0, 0]);
});

test('a stopped or disconnected synchronous batch keeps staged images without running downstream', async () => {
    for (const mode of ['cancel', 'disconnect', 'reject', 'first-failed', 'archive-failed']) {
        const controller = new AbortController();
        const prior = { mediaAssetKeys: ['media:old'], mediaResult: { publish: true, requestId: 'old' } };
        const saved = document([{ id: 'g', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: 'boat', generationCount: 2, ...prior },
            { id: 'next', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: 'next' }], [wire('g', 'image', 'next', 'referenceImages', 'image')]);
        let requests = 0, commits = 0, saves = 0;
        const result = await runConfigured({ document: saved, nodeIds: ['g', 'next'], signal: controller.signal,
            models: [{ id: 'm', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'] }],
            providers: [{ id: 'p', endpoint: 'https://example.invalid', apikey: 'test' }],
            async requestProvider() {
                requests++;
                if (mode === 'first-failed') return new Response('', { status: 400 });
                if (requests === 1) return Response.json({ data: [{ b64_json: 'YQ==' }] });
                if (mode === 'cancel') controller.abort();
                if (mode === 'reject') return new Response('', { status: 400 });
                throw new Error('offline disconnect');
            },
            async saveMedia() { saves++; return 'media:new'; },
            async commitGeneration(node, result) {
                commits++;
                assert.equal(result.partialGeneration, true);
                assert.deepEqual(result.mediaAssetKeys, ['media:new']);
                if (mode === 'archive-failed') throw Object.assign(new Error(), { code: 'history_save_failed' });
            }
        });
        assert.equal(requests, mode === 'first-failed' ? 1 : 2, mode);
        assert.equal(saves, mode === 'first-failed' ? 0 : 1);
        assert.equal(commits, saves);
        assert.equal(result.nodeResults[0].succeeded, false);
        assert.equal(result.outcome, mode === 'cancel' ? 'stopped' : 'failed');
        const node = result.document.nodes[0];
        assert.deepEqual(node.mediaAssetKeys, prior.mediaAssetKeys);
        assert.deepEqual(node.mediaResult, prior.mediaResult);
        if (mode === 'first-failed' || mode === 'archive-failed') {
            assert.equal(node.interruptedMediaResult, undefined);
        } else {
            assert.equal(node.interruptedMediaResult.publish, false);
            assert.deepEqual(node.interruptedMediaResult.items.map(m => m.status),
                ['success', mode === 'cancel' ? 'cancelled' : mode === 'reject' ? 'failed' : 'unknown']);
        }
    }
});

test('unavailable legacy protocols preserve existing results without submitting a replacement', async () => {
    for (const [type, taskType, protocol] of [
        ['ArkInference', 'inference', 'ark-text-embedding'], ['ImageGenerate', 'image', 'seedream'],
        ['ImageGenerate', 'image', 'newapi-image-async'], ['VideoGenerate', 'video', 'ark-video']
    ]) {
        const node = { id: 'old', type, apiConfigId: 'm', providerId: 'p', prompt: 'old draft',
            lastText: 'saved original', mediaAssetKeys: ['media:prior'], protocolParams: { prompt: 'saved settings' } };
        let requests = 0, writes = 0;
        const result = await executeSavedWorkflow({ document: document([node]),
            models: [{ id: 'm', modelId: 'original', taskType, protocol, providerIds: ['p'] }],
            providers: [{ id: 'p', endpoint: 'https://local.invalid', apikey: 'fixture' }],
            requestProvider() { requests++; }, commitGeneration() { writes++; } });
        assert.equal(result.outcome, 'failed', protocol);
        assert.equal(result.nodeResults[0].failureCategory, type === 'ArkInference' ? 'unsupported_node' : 'provider_model_mismatch');
        assert.deepEqual(result.document.nodes, [node]);
        assert.deepEqual([requests, writes], [0, 0]);
    }
});

test('a frozen legacy image supplies an active preview through its saved asset', async () => {
    const image = 'data:image/png;base64,YQ==';
    const saved = document([{ id: 'generate', type: 'ImageGenerate', apiConfigId: 'retired', executionMode: 'freeze',
        mediaAssetKeys: ['media:original'], seedreamResults: [{ requestId: 'saved-test' }] }, { id: 'preview', type: 'ImagePreview' }],
        [wire('generate', 'image', 'preview', 'image', 'image')]);
    const run = await executeSavedWorkflow({ document: saved, targetNodeId: 'preview',
        loadMedia: async key => key === 'media:original' && image, requestProvider: assert.fail, commitGeneration: assert.fail,
        saveMedia: async (data, id) => { assert.deepEqual([id, data], ['preview', image]); return 'media:preview'; } });
    assert.equal(run.outcome, 'completed');
    assert.deepEqual(run.document.nodes[0], saved.nodes[0]);
    assert.deepEqual(run.nodeResults[1].images, [image]);
});

test('saved workflow runs the target dependency graph and projects selected-only text inputs from storage', async () => {
    const saved = document([
        { id: 'source', type: 'Text', text: 'first\nsecond' },
        { id: 'parts', type: 'TextSplit', delimiter: '\\n', outputCount: 2 },
        { id: 'destination', type: 'Text' },
        { id: 'disabled', type: 'Text', data: { enabled: false, text: 'disabled' } },
        { id: 'other', type: 'UnknownNode' }
    ], [wire('source', 'text', 'parts', 'text'), wire('parts', 'part_2', 'destination', 'text'),
        wire('disabled', 'text', 'destination', 'text')]);

    const { enabledNodeIds } = planSavedWorkflowExecution({ document: saved, targetNodeId: 'destination' });
    assert.deepEqual(enabledNodeIds, ['source', 'parts', 'destination']);
    const run = await executeSavedWorkflow({ document: saved, targetNodeId: 'destination' });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(run.nodeResults.map(result => result.nodeId), enabledNodeIds);
    assert.deepEqual(run.nodeResults.at(-1).texts, ['second']);
    assert.equal(run.document.nodes[2].text, 'second');
    assert.equal(saved.nodes[2].text, undefined);

    const selection = { document: run.document, nodeIds: ['destination', 'disabled'] };
    assert.deepEqual(planSavedWorkflowExecution(selection).enabledNodeIds, ['destination']);
    const selected = await executeSavedWorkflow(selection);
    assert.deepEqual(selected.nodeResults.map(result => [result.nodeId, result.texts]), [['destination', ['second']]]);

    const selectedSplit = await executeSavedWorkflow({ document: run.document, nodeIds: ['parts'] });
    assert.deepEqual(selectedSplit.nodeResults.map(result => [result.nodeId, result.texts]), [['parts', ['first', 'second']]]);
});

test('saved image generation uses every cached reference in order and publishes real originals without an editor', async () => {
    const red = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    const blue = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-blue.png', import.meta.url))).toString('base64');
    const firstReference = wire('blue', 'image', 'generate', 'referenceImages', 'image', 0);
    const saved = document([
        { id: 'red', type: 'ImageImport', mediaAssetKeys: ['media:red'] },
        { id: 'blue', type: 'ImageImport', mediaAssetKeys: ['media:blue'] },
        { id: 'generate', type: 'ImageGenerate', apiConfigId: 'model', providerId: 'provider', prompt: 'adjust @图片1',
            imagePromptMentions: [{ token: '@图片1', source: { id: 'blue-reference', connectionId: firstReference.id,
                sourceNodeId: 'blue', sourcePort: 'image', targetPort: 'referenceImages', sourceImageIndex: 0 } }] },
        { id: 'preview', type: 'ImagePreview' }
    ], [wire('red', 'image', 'generate', 'referenceImages', 'image', 1),
        firstReference, wire('generate', 'image', 'preview', 'image', 'image')]);
    const stored = [];
    const run = await runConfigured({ document: saved, nodeIds: ['generate', 'preview'],
        models: [{ id: 'model', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        loadMedia: async assetKey => ({ 'media:red': red, 'media:blue': blue })[assetKey],
        saveMedia: async (dataUrl, nodeId) => { stored.push([nodeId, dataUrl]); return 'media:result'; },
        async requestProvider({ url, method, headers, body }) {
            assert.equal(url, 'https://controlled.test/v1/images/edits');
            assert.equal(method, 'POST');
            assert.equal(headers.Authorization, undefined);
            assert.equal(body.get('prompt'), 'adjust 参考图 1');
            const bytes = await Promise.all(body.getAll('image[]').map(async file => Buffer.from(await file.arrayBuffer()).toString('base64')));
            assert.deepEqual(bytes, [blue.split(',')[1], red.split(',')[1]]);
            return Response.json({ data: [{ b64_json: red.split(',')[1] }] });
        }
    });

    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults.map(result => result.failureCategory)));
    assert.deepEqual(run.nodeResults.map(result => result.nodeId), ['generate', 'preview']);
    assert.deepEqual(stored, [['generate', red], ['preview', red]]);
    assert.deepEqual(run.document.nodes[2].mediaAssetKeys, ['media:result']);
    assert.deepEqual(run.nodeResults.at(-1).images, [red]);
});

test('saved GPT Image 2.6 workflows publish GIF and SVG using the shared request and result types', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5"/></svg>').toString('base64');
    const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const formats = [
        { format: 'gif', mime: 'image/gif', value: gif, fields: { frame_count: 10, frame_duration_ms: 180 } },
        { format: 'svg', mime: 'image/svg+xml', value: svg, fields: {} }
    ];
    const model = { id: 'model', modelId: 'gpt-image-2.6-flare', taskType: 'image',
        protocol: 'openai', providerIds: ['provider'] };
    for (const { format, mime, value, fields } of formats) {
        const dataUrl = `data:${mime};base64,${value}`;
        const saved = document([{ id: 'image', type: 'ImageGenerate', apiConfigId: model.id,
            providerId: 'provider', prompt: 'A circle', protocolParams: { output_format: format, ...fields } }]);
        const run = await runConfigured({ document: saved, models: [model],
            providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
            async requestProvider({ url, body }) {
                assert.equal(url, 'https://controlled.test/v1/images/generations');
                const request = JSON.parse(body);
                assert.equal(request.n, 1);
                assert.equal(request.output_format, format);
                assert.equal(request.frame_count, fields.frame_count);
                assert.equal(request.frame_duration_ms, fields.frame_duration_ms);
                return Response.json({ data: [{ b64_json: value }] });
            },
            async saveMedia(result) {
                assert.equal(result, dataUrl);
                return `media:${format}`;
            }
        });
        assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
        assert.deepEqual(run.nodeResults[0].images, [dataUrl]);
        assert.deepEqual(run.document.nodes[0].mediaAssetKeys, [`media:${format}`]);
    }
});

test('saved GPT Image edits upload the connected markup separately from the first reference', async () => {
    const reference = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEklEQVR4nGNYuOnw/4uPPv8HABxLBrvCHrUpAAAAAElFTkSuQmCC';
    const markup = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNYuOkww38Ghv8AE3wEFcq2QBIAAAAASUVORK5CYII=';
    const saved = document([
        { id: 'photo', type: 'ImageImport', mediaAssetKeys: ['media:photo'] },
        { id: 'annotation', type: 'ImageImport', mediaAssetKeys: ['media:annotation'] },
        { id: 'edit', type: 'ImageGenerate', apiConfigId: 'model', providerId: 'provider',
            prompt: 'Apply the annotated change', protocolParams: { edit_guide: 'markup' } }
    ], [wire('photo', 'image', 'edit', 'referenceImages', 'image'),
        wire('annotation', 'image', 'edit', 'mask', 'image')]);
    const run = await runConfigured({
        document: saved, nodeIds: ['edit'],
        models: [{ id: 'model', modelId: 'gpt-image-2.6-sunburst', taskType: 'image', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        loadMedia: async key => `data:image/png;base64,${key === 'media:photo' ? reference : markup}`,
        async requestProvider({ url, body }) {
            assert.equal(url, 'https://controlled.test/v1/images/edits');
            assert.equal(body.has('mask'), false);
            assert.equal(Buffer.from(await body.get('image').arrayBuffer()).toString('base64'), reference);
            assert.equal(Buffer.from(await body.get('markup').arrayBuffer()).toString('base64'), markup);
            return Response.json({ data: [{ b64_json: reference }] });
        },
        saveMedia: async () => 'media:edit'
    });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(run.document.nodes.at(-1).mediaAssetKeys, ['media:edit']);
});

test('a stopped saved-workflow branch does not run dependents or prevent an independent branch', async () => {
    const saved = document([
        { id: 'stop', type: 'Text', text: 'A' }, { id: 'next', type: 'Text' }, { id: 'other', type: 'Text', text: 'B' }
    ], [wire('stop', 'text', 'next', 'text')]);
    const run = await executeSavedWorkflow({ document: saved, imageBatch: true,
        getNodeSignal: id => id === 'stop' ? AbortSignal.abort() : undefined });
    assert.equal(run.outcome, 'cancelled');
    assert.deepEqual(run.nodeResults.map(result => [result.nodeId, result.failureCategory || result.texts]), [
        ['stop', 'cancelled'], ['next', 'cancelled'], ['other', ['B']]
    ]);
});

test('saved image comparison keeps its B output asset and reads A through its source connection', async () => {
    const a = 'data:image/png;base64,AAAA';
    const b = 'data:image/png;base64,BBBB';
    const saved = document([
        { id: 'a', type: 'ImageImport', mediaAssetKeys: ['media:a'] },
        { id: 'b', type: 'ImageImport', mediaAssetKeys: ['media:b'] },
        { id: 'compare', type: 'ImageCompare', data: { compareImageA: a } }
    ], [wire('a', 'image', 'compare', 'imageA', 'image'), wire('b', 'image', 'compare', 'imageB', 'image')]);
    const staged = [];
    const run = await executeSavedWorkflow({ document: saved, targetNodeId: 'compare',
        loadMedia: async key => ({ 'media:a': a, 'media:b': b })[key],
        saveMedia: async (value, id) => { staged.push([id, value]); return 'media:compare'; }
    });
    assert.equal(run.outcome, 'completed');
    assert.deepEqual(staged, [['compare', b]]);
    assert.deepEqual(run.document.nodes.at(-1).mediaAssetKeys, ['media:compare']);
    assert.equal(JSON.stringify(run.document).includes(a), false);
});


test('saved conversation exposes plain reply text and encodes the restored editor representation', async () => {
    const node = { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider', prompt: 'Reply in plain text', search: true };
    const run = await runConfigured({ document: document([node]),
        models: [{ id: 'chat-model', modelId: 'gpt-4o', taskType: 'chat', protocol: 'responses', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        async requestProvider({ url, body }) {
            assert.equal(url, 'https://controlled.test/v1/responses');
            assert.equal(JSON.parse(body).input[0].content[0].text, 'Reply in plain text');
            assert.deepEqual(JSON.parse(body).tools, [{ type: 'web_search' }]);
            return Response.json({ output: [{ type: 'web_search_call', status: 'completed' }, { type: 'message', content: [{ type: 'output_text', text: '<b>Literal reply</b>\nNext line' }] }] });
        }
    });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults.map(result => result.failureCategory)));
    assert.deepEqual(run.nodeResults[0].texts, ['<b>Literal reply</b>\nNext line']);
    assert.equal(run.document.nodes[0].lastResponse, '&lt;b&gt;Literal reply&lt;/b&gt;<br>Next line');
});

test('saved Ark Responses rejects raw upstream input before dispatch', async () => {
    const input = [{ role: 'user', content: [{ type: 'input_audio', file_id: 'file-opaque' }] }];
    const saved = document([
        { id: 'params', type: 'CustomParams', params: [{ key: 'input', value: JSON.stringify(input) }] },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider' }
    ], [wire('params', 'params', 'chat', 'params', 'params')]);
    const run = await runConfigured({ document: saved, targetNodeId: 'chat',
        models: [{ id: 'chat-model', modelId: 'ep-opaque-asr', protocol: 'ark-responses', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://ark.cn-beijing.volces.com/api/v3', apikey: 'test' }],
        requestProvider: assert.fail
    });
    assert.equal(run.outcome, 'failed');
});

test('a saved workflow reads an original Markdown file into the conversation prompt', async () => {
    const saved = document([
        { id: 'file', type: 'ImageImport', importMode: 'original', fileImport: { id: 'd'.repeat(32), name: 'notes.md' } },
        { id: 'relay', type: 'Text', text: 'Keep this authored text' },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider', prompt: 'fallback' }
    ], [wire('file', 'text', 'relay', 'text'), wire('relay', 'text', 'chat', 'prompt')]);
    let calls = 0;
    const run = await runConfigured({ document: saved,
        models: [{ id: 'chat-model', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        async loadFileValue(nodeId, referenceId, kind, version) {
            assert.equal(nodeId, 'file');
            assert.equal(referenceId, 'd'.repeat(32));
            if (kind === 'original') return { kind: 'text', name: 'notes.md', version: 'v1' };
            assert.deepEqual([kind, version], ['text', 'v1']);
            return '# File input\n\n- 需求';
        },
        async requestProvider({ body }) {
            calls++;
            assert.equal(JSON.parse(body).messages[0].content, '# File input\n\n- 需求');
            return Response.json({ choices: [{ message: { content: 'Read the file' } }] });
        }
    });
    assert.equal(calls, 1);
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.equal(run.document.nodes[0].text, undefined);
    assert.equal(run.document.nodes[1].text, 'Keep this authored text');
    assert.deepEqual(run.nodeResults.find(node => node.nodeId === 'file').texts, []);
});

test('saved canvas uploads the same pinned original directly to chat and Gemini image generation', async () => {
    const reference = 'f'.repeat(32);
    const saved = document([
        { id: 'original', type: 'ImageImport', importMode: 'original', fileImport: { id: reference, name: 'brief.pdf', kind: 'file' } },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'openai', prompt: 'Read the brief' },
        { id: 'image', type: 'ImageGenerate', apiConfigId: 'image-model', providerId: 'gemini', prompt: 'Illustrate the brief' }
    ], [wire('original', 'file', 'chat', 'fileAttachments', 'file'), wire('original', 'file', 'image', 'fileAttachments', 'file')]);
    const reads = [];
    const requests = [];
    const run = await runConfigured({ document: saved,
        models: [
            { id: 'chat-model', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['openai'] },
            { id: 'image-model', modelId: 'gemini-nano-banana-2.1', taskType: 'image', protocol: 'google', providerIds: ['gemini'] }
        ],
        providers: [
            { id: 'openai', endpoint: 'https://api.openai.com/v1', apikey: 'test' },
            { id: 'gemini', endpoint: 'https://generativelanguage.googleapis.com', apikey: 'test' }
        ],
        async loadFileValue(nodeId, referenceId, kind, version) {
            assert.deepEqual([nodeId, referenceId], ['original', reference]);
            reads.push([kind, version]);
            if (kind === 'original') return { name: 'brief.pdf', kind: 'file', mime: 'application/pdf', size: 6, version: 'v1' };
            return 'JVBERgD/';
        },
        async saveMedia() { return 'media:image'; },
        async requestProvider({ body }) {
            const payload = JSON.parse(body);
            requests.push(payload);
            return payload.messages ? Response.json({ choices: [{ message: { content: 'Read it' } }] }) :
                Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'YQ==' } }] } }] });
        }
    });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(reads, [['original', undefined], ['attachment', 'v1'], ['attachment', 'v1']]);
    assert.deepEqual(requests.find(request => request.messages).messages[0].content, [
        { type: 'text', text: 'Read the brief' },
        { type: 'file', file: { filename: 'brief.pdf', file_data: 'data:application/pdf;base64,JVBERgD/' } }
    ]);
    assert.deepEqual(requests.find(request => request.contents).contents[0].parts, [
        { text: 'Illustrate the brief' }, { inlineData: { mimeType: 'application/pdf', data: 'JVBERgD/' } }
    ]);
    assert.doesNotMatch(JSON.stringify(run.document), /JVBERgD\//);
});

test('saved OpenAI conversation uses one TXT version for its prompt and raw Responses attachment', async () => {
    const reference = 'e'.repeat(32);
    const saved = document([
        { id: 'original', type: 'ImageImport', importMode: 'original', fileImport: { id: reference, name: 'notes.txt', kind: 'text' } },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'p', prompt: 'Read the notes' }
    ], [wire('original', 'text', 'chat', 'prompt'), wire('original', 'file', 'chat', 'fileAttachments', 'file')]);
    const requests = [];
    const result = await runConfigured({ document: saved,
        models: [{ id: 'chat-model', modelId: 'gpt-4.1-mini', taskType: 'chat', protocol: 'responses', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://api.openai.com/v1', apikey: 'test' }],
        async loadFileValue(nodeId, referenceId, mode, version) {
            assert.deepEqual([nodeId, referenceId], ['original', reference]);
            if (mode === 'original') return { name: 'notes.txt', kind: 'text', mime: 'text/plain', size: 6, version: 'v1' };
            if (mode === 'text') {
                assert.equal(version, 'v1');
                return 'hello';
            }
            assert.deepEqual([mode, version], ['attachment', 'v1']);
            return 'aGVsbG8K';
        },
        async requestProvider({ url, body }) {
            requests.push({ url, body: JSON.parse(body) });
            return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Read it' }] }] });
        }
    });
    assert.equal(result.outcome, 'completed', JSON.stringify(result.nodeResults));
    assert.equal(requests[0].url, 'https://api.openai.com/v1/responses');
    assert.deepEqual(requests[0].body.input[0].content[0], { type: 'input_text', text: 'hello' });
    assert.deepEqual(requests[0].body.input[0].content.at(-1), {
        type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,aGVsbG8K'
    });
    assert.deepEqual(result.nodeResults.find(node => node.nodeId === 'chat').texts, ['Read it']);
});

test('saved conversations use connected custom parameter values when running the graph or just the conversation', async () => {
    const saved = document([
        { id: 'temperature', type: 'Text', text: '0.25' },
        { id: 'params', type: 'CustomParams', params: [
            { key: 'temperature', value: '1' }, { key: 'top_p', value: '0.8' }
        ] },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider', prompt: 'Reply in plain text' }
    ], [wire('temperature', 'text', 'params', 'param_temperature'), wire('params', 'params', 'chat', 'params', 'params')]);

    const requests = [];
    for (const nodeIds of [undefined, ['chat']]) {
        const run = await runConfigured({ document: saved, nodeIds,
            models: [{ id: 'chat-model', modelId: 'configured-chat', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }],
            providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
            async requestProvider({ body }) {
                requests.push(JSON.parse(body));
                return Response.json({ choices: [{ message: { content: 'ok' } }] });
            }
        });
        assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    }
    assert.deepEqual(requests.map(({ temperature, top_p }) => ({ temperature, top_p })), [
        { temperature: 0.25, top_p: 0.8 }, { temperature: 0.25, top_p: 0.8 }
    ]);
});

test('original images pass through a saved preview into the provider without media owners', async () => {
    const saved = document([
        { id: 'original', type: 'FileImport', fileImport: { id: 'a'.repeat(32), name: 'cover.png', kind: 'image' } },
        { id: 'preview', type: 'ImagePreview' },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider', prompt: 'Describe it' }
    ], [wire('original', 'image', 'preview', 'image', 'image'), wire('preview', 'image', 'chat', 'image_1', 'image')]);
    const data = 'data:image/png;base64,YQ==';
    let reads = 0;
    const run = await runConfigured({ document: saved,
        models: [{ id: 'chat-model', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        async loadFileValue(nodeId, reference, kind, version) {
            assert.deepEqual([nodeId, reference], ['original', 'a'.repeat(32)]);
            if (kind === 'original') return { kind: 'image', name: 'cover.png', version: 'v1' };
            assert.deepEqual([kind, version], ['image', 'v1']);
            reads++;
            return data;
        },
        async saveMedia() { assert.fail('A preview must not create a copy of the original'); },
        async requestProvider({ body }) {
            assert.match(body, /data:image\/png;base64,YQ==/);
            return Response.json({ choices: [{ message: { content: 'Received image' } }] });
        }
    });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.equal(reads, 1);
    assert.doesNotMatch(JSON.stringify(run.document), /base64,YQ==/);
});

test('a text split keeps its output count without saving any original content', async () => {
    const saved = document([
        { id: 'original', type: 'FileImport', fileImport: { id: 'a'.repeat(32), name: 'notes.md' } },
        { id: 'split', type: 'TextSplit', delimiter: '|' }
    ], [wire('original', 'text', 'split', 'text')]);
    const run = await runConfigured({ document: saved, loadFileValue: async (_nodeId, _referenceId, kind) =>
        kind === 'original' ? { kind: 'text', name: 'notes.md', version: 'v1' } : 'secret-one|secret-two' });
    assert.equal(run.outcome, 'completed');
    assert.equal(run.document.nodes.find(node => node.id === 'split').fileTextPartCount, 2);
    assert.doesNotMatch(JSON.stringify([run.document, run.nodeResults]), /secret-one|secret-two/);
});

test('a changed original is read once per saved run for multiple conversations', async () => {
    const chat = { type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider' };
    const saved = document([
        { id: 'original', type: 'FileImport', fileImport: { id: 'a'.repeat(32), name: 'notes.md' } },
        { ...chat, id: 'first' },
        { ...chat, id: 'second' }
    ], [wire('original', 'text', 'first', 'prompt'), wire('original', 'text', 'second', 'prompt')]);
    let source = '# First version';
    let readCount = 0;
    const requests = [];
    const options = {
        document: saved,
        models: [{ id: 'chat-model', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        async loadFileValue(_nodeId, _referenceId, kind, version) {
            if (kind === 'original') return { kind: 'text', name: 'notes.md', version: source };
            assert.equal(kind, 'text');
            assert.equal(version, source);
            readCount++;
            return source;
        },
        async requestProvider({ body }) {
            requests.push(JSON.parse(body).messages.at(-1).content);
            source = '# Next version';
            return Response.json({ choices: [{ message: { content: 'Read the file' } }] });
        }
    };
    assert.equal((await runConfigured(options)).outcome, 'completed');
    assert.equal((await runConfigured(options)).outcome, 'completed');
    assert.equal(readCount, 2);
    assert.deepEqual(requests, ['# First version', '# First version', '# Next version', '# Next version']);
});

test('an unavailable original stops its branch while an independent text node completes', async () => {
    const saved = document([
        { id: 'original', type: 'FileImport', fileImport: { id: 'a'.repeat(32), name: 'notes.md' } },
        { id: 'dependent', type: 'Text' },
        { id: 'independent', type: 'Text', text: 'independent result' }
    ], [wire('original', 'text', 'dependent', 'text')]);
    const run = await runConfigured({ document: saved, loadFileValue: async () => { throw new Error('原件已变更，请重跑。'); } });
    assert.equal(run.outcome, 'failed');
    assert.equal(run.nodeResults.find(node => node.nodeId === 'dependent').succeeded, false);
    assert.deepEqual(run.nodeResults.find(node => node.nodeId === 'independent').texts, ['independent result']);
    assert.match(run.nodeResults.find(node => node.nodeId === 'original').failureMessage, /重跑/);
});

test('saved conversations attach canvas and pinned history mentions and reject missing originals before requesting', async () => {
    const red = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    const blue = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-blue.png', import.meta.url))).toString('base64');
    const sourceId = createCanvasImageSourceId('red', 'image', 0, 'media:red');
    const saved = document([
        { id: 'red', type: 'ImageImport', mediaAssetKeys: ['media:red'] },
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'provider', prompt: 'Compare @图片1 and @图片2',
            imagePromptMentions: [
                { token: '@图片1', source: { id: sourceId, sourceId, workflowId: 'saved-workflow', sourceNodeId: 'red', assetKey: 'media:red' } },
                { token: '@图片2', source: { id: 'history-blue', historyId: '12', historyVersion: '100:200' } }
            ] }
    ]);
    const requests = [];
    const historyReads = [];
    const runOptions = { document: saved, nodeIds: ['chat'],
        models: [{ id: 'chat-model', modelId: 'configured-chat', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        loadMedia: async key => key === 'media:red' ? red : null,
        async requestProvider({ body }) {
            requests.push(JSON.parse(body));
            return Response.json({ choices: [{ message: { content: 'ok' } }] });
        }
    };
    const run = await runConfigured({ ...runOptions, async getHistoryEntry(id, { fileVersion }) {
        historyReads.push([id, fileVersion]);
        return { fileVersion, image: blue };
    } });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(historyReads, [['12', '100:200']]);
    assert.deepEqual(requests[0].messages[0].content, [
        { type: 'text', text: 'Compare 参考图 1 and 参考图 2' },
        { type: 'image_url', image_url: { url: red } }, { type: 'image_url', image_url: { url: blue } }
    ]);
    const stale = await runConfigured({ ...runOptions, getHistoryEntry: async () => ({ fileVersion: '100:201', image: blue }) });
    assert.equal(stale.outcome, 'failed');
    assert.equal(stale.nodeResults[0].failureCategory, 'input');
    assert.equal(requests.length, 1);
});

test('saved video generation uses the registered declarative protocol and stores video media in both document projections', async () => {
    const controlledBytes = Buffer.from('00000018667479706d703432000000006d70343269736f6d000000086d646174', 'hex');
    const dataUrl = `data:video/mp4;base64,${controlledBytes.toString('base64')}`;
    const model = { id: 'video-model', modelId: 'seedance2.0', taskType: 'video', protocol: 'veo-openai', providerIds: ['provider'] };
    const imageUrl = 'https://controlled.test/reference.png';
    const sourceId = createCanvasImageSourceId('reference', 'image', 0, imageUrl);
    const saved = document([
        { id: 'video', type: 'VideoGenerate', apiConfigId: model.id, providerId: 'provider', prompt: 'Camera pans @图片1',
            imagePromptMentions: [{ token: '@图片1', source: { id: sourceId, sourceId, sourceNodeId: 'reference', imageUrl } }],
            mediaAssetKeys: ['media:previous'], data: { mediaAssetKeys: ['media:previous'], videoAssetKey: 'media:previous' } },
        { id: 'reference', type: 'ImageImport', importMode: 'url', imageUrl }
    ]);
    const calls = [];
    const execute = commitGeneration => runConfigured({ document: saved, nodeIds: ['video'], models: [model], commitGeneration,
        providers: [{ id: 'provider', endpoint: 'https://controlled.test', apikey: 'test' }],
        async requestProvider({ method, url, headers, body }) {
            calls.push([method, url]);
            if (method === 'POST') {
                const payload = JSON.parse(body);
                assert.equal(payload.prompt, 'Camera pans 参考图 1');
                assert.deepEqual(payload.Ingredients_images, [imageUrl]);
                assert.equal(headers.Authorization, undefined);
                return Response.json({ id: 'video-id' });
            }
            if (url.endsWith('/video-id')) return Response.json({ status: 'completed' });
            assert.equal(headers.Authorization, undefined);
            return new Response(controlledBytes, { headers: { 'Content-Type': 'video/mp4' } });
        },
        async saveMedia(value, nodeId) {
            assert.equal(nodeId, 'video');
            assert.equal(value, dataUrl);
            return 'media:video';
        }
    });
    const run = await execute();
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults.map(result => result.failureCategory)));
    assert.deepEqual(calls, [
        ['POST', 'https://controlled.test/v1/videos'], ['GET', 'https://controlled.test/v1/videos/video-id'], ['GET', 'https://controlled.test/v1/videos/video-id/content']
    ]);
    assert.deepEqual(run.nodeResults[0].mediaAssetKeys, ['media:video']);
    assert.deepEqual(run.document.nodes[0].mediaAssetKeys, ['media:video']);
    assert.deepEqual(run.document.nodes[0].data.mediaAssetKeys, ['media:video']);
    assert.equal(run.document.nodes[0].data.videoAssetKey, 'media:video');
    assert.equal(run.document.nodes[0].mediaTaskBinding.assetId, 'media:video');
    let checkpoints = 0;
    const failed = await execute(async (node, result) => {
        assert.equal(node.id, 'video');
        if (result.taskCheckpoint) {
            checkpoints++;
            assert.equal(calls.at(-1)[0], 'POST');
            assert.equal(node.videoId, 'video-id');
            assert.equal(node.mediaTaskBinding.providerId, 'provider');
            assert.deepEqual(node.mediaAssetKeys, ['media:previous']);
            return;
        }
        assert.deepEqual(result.mediaAssetKeys, ['media:video']);
        throw Object.assign(new Error('disk full'), { code: 'history_save_failed' });
    });
    assert.equal(failed.outcome, 'failed');
    assert.equal(failed.nodeResults[0].failureCategory, 'history_save_failed');
    assert.equal(checkpoints, 1);
    const restored = failed.document.nodes[0];
    assert.deepEqual(restored.mediaAssetKeys, saved.nodes[0].mediaAssetKeys);
    assert.equal(restored.data.videoAssetKey, 'media:previous');
    assert.equal(restored.videoId, 'video-id');
    assert.equal(restored.mediaTaskBinding.persistence, 'failed');
    assert.equal(restored.mediaTaskBinding.assetId, undefined);
    assert.deepEqual(restored.mediaTaskBinding.counts, { generation: 1, poll: 1, download: 1 });
});

test('preview flags unavailable active executors and permits a frozen saved result', async () => {
    const saved = document([{ id: 'embed', type: 'ArkInference', lastText: 'saved vector' }, { id: 'next', type: 'Text' }],
        [wire('embed', 'text', 'next', 'text')]);
    assert.deepEqual(previewSavedWorkflowRun({ document: saved }).unsupportedNodeIds, ['embed']);
    saved.nodes[0].executionMode = 'freeze';
    assert.deepEqual(previewSavedWorkflowRun({ document: saved }).unsupportedNodeIds, []);
    const run = await executeSavedWorkflow({ document: saved, requestProvider: assert.fail });
    assert.equal(run.outcome, 'completed');
    assert.deepEqual(run.nodeResults[1].texts, ['saved vector']);
});

test('saved downstream preview checks commerce reference identity before reading the adopted result', async () => {
    const source = { id: 'photo', type: 'ImageImport', mediaAssetKeys: ['media:replacement'] };
    const commerce = { id: 'set', type: 'ECommerceImageSet', mediaAssetKeys: ['media:old-result'],
        commerceImageSet: { plan: { sourceKey: 'plan', referenceRevision: 'v1:["media:original"]' } } };
    const saved = document([source, commerce, { id: 'preview', type: 'ImagePreview' }], [
        wire('photo', 'image', 'set', 'referenceImages', 'image'), wire('set', 'image', 'preview', 'image', 'image')
    ]);
    const reads = [];
    const execute = () => executeSavedWorkflow({ document: saved, nodeIds: ['preview'],
        loadMedia: async key => { reads.push(key); return 'data:image/png;base64,AAAA'; },
        saveMedia: async () => 'media:preview' });
    const stale = await execute();
    assert.equal(stale.nodeResults[0].failureCategory, 'commerce_reference');
    assert.equal(stale.nodeResults[0].commerceSourceId, 'set');
    assert.deepEqual(reads, []);
    source.mediaAssetKeys = ['media:original'];
    assert.equal((await execute()).outcome, 'completed');
    assert.deepEqual(reads, ['media:old-result']);

    const plan = commerce.commerceImageSet.plan;
    delete plan.referenceRevision;
    plan.referenceContentKey = await commerceImageSetReferenceContentKey(['data:image/png;base64,AAAA']);
    reads.length = 0;
    assert.equal((await execute()).outcome, 'completed');
    assert.deepEqual(reads, ['media:original', 'media:old-result']);

    source.mediaIntegrity = { state: 'missing', missingItems: [{ position: 0, assetKey: 'media:original' }] };
    reads.length = 0;
    assert.equal((await execute()).nodeResults[0].failureCategory, 'commerce_reference');
    assert.deepEqual(reads, []);
});

test('saved batch starts the fifth ready node while the first request is still pending', async () => {
    const ids = ['slow', 'a', 'b', 'c', 'fifth'];
    let releaseSlow;
    const slow = new Promise(resolve => { releaseSlow = resolve; });
    const started = [];
    const run = runConfigured({
        document: document(ids.map(id => ({ id, type: 'ImageGenerate', apiConfigId: 'model', providerId: 'provider', prompt: id }))),
        nodeIds: ids, imageBatch: true,
        models: [{ id: 'model', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        requestProvider: async ({ body }) => {
            const { prompt } = JSON.parse(body);
            started.push(prompt);
            if (prompt === 'slow') await slow;
            return Response.json({ data: [{ b64_json: 'AAAA' }] });
        },
        saveMedia: async (_, id) => 'media:' + id
    });
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(started, ids);
    } finally {
        releaseSlow();
    }
    assert.equal((await run).outcome, 'completed');
});
