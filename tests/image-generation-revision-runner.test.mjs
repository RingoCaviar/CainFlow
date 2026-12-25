import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createWorkflowRunnerApi, showNodeExecutionFailure } from '../js/features/execution/workflow-runner.js';
import { createImageGenerationRevisionApi } from '../js/nodes/image-generation-revision.js';
import { registerProtocol } from '../js/features/execution/protocols/index.js';
import { OpenaiProtocol } from '../js/features/execution/protocols/openai.js';
import '../js/features/execution/protocols/newapi-image-async.js';
import { projectImageCardRunStatus } from '../js/nodes/image-node-run-state.js';
import { onModelDelivery } from '../js/features/execution/model-runtime.js';

const noop = () => {};
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';

test('card indicators report current work and never revive a restored attempt', () => {
    const requests = [{ status: 'success' }, { status: 'failed' }];
    const image = { type: 'ImageGenerate', data: { concurrentRequestStatus: { total: 2, requests } } };
    assert.equal(projectImageCardRunStatus(image, false), null, 'saved result receipts alone do not describe a live attempt');
    image.runStatus = 'waiting';
    assert.equal(projectImageCardRunStatus(image, false), null, 'detached waiting flags are ignored');
    assert.deepEqual(projectImageCardRunStatus(image, true), { status: 'waiting', label: '等待执行' });
    image.runStatus = 'running';
    assert.deepEqual(projectImageCardRunStatus(image, true), { status: 'running', label: '运行中 · 1/2' });
    image.runStatus = 'completed';
    assert.deepEqual(projectImageCardRunStatus(image, false), { status: 'partial', label: '部分完成 · 1/2' });
    requests[1].status = 'success';
    assert.equal(projectImageCardRunStatus(image, false), null);

    const commerce = { type: 'ECommerceImageSet', runStatus: 'completed', data: { mediaAssetKeys: ['media:prior'] } };
    assert.equal(projectImageCardRunStatus(commerce, false), null, 'planning does not report the prior set as a new result');
    commerce.commerceRunPartial = { completed: 1, total: 3 };
    assert.deepEqual(projectImageCardRunStatus(commerce, false), { status: 'partial', label: '部分完成 · 1/3' });
    commerce.runStatus = 'running';
    commerce.apiGenerationProgress = { completed: 1, total: 3 };
    assert.equal(projectImageCardRunStatus(commerce, true)?.label, '运行中 · 已完成 1/3');
});

const element = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    querySelector: () => null, querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 240 }), setAttribute: noop, removeAttribute: noop,
    appendChild: noop, remove: noop, addEventListener: noop });
function fixture({ fetchRef, onState = noop, autoRetry = false, concurrent = false, count = 1, saveDelay = 0, saveMedia,
    saveHistoryEntry = async () => true } = {}) {
    registerProtocol(OpenaiProtocol);
    const node = { id: 'target', type: 'ImageGenerate', enabled: true, apiConfigId: 'image', providerId: 'provider',
        data: { prompt: 'original prompt', resolution: 'auto', generationCount: count }, el: element() };
    const state = { activeWorkflowId: 'workflow-a', nodes: new Map([[node.id, node]]), connections: [], selectedNodes: new Set([node.id]),
        canvas: { zoom: 1, x: 0, y: 0 }, autoRetry, maxRetries: 1, concurrentRequestMode: concurrent, requestTimeoutEnabled: false,
        models: [{ id: 'image', modelId: 'controlled-image', name: 'controlled image', protocol: 'openai', providerIds: ['provider'], taskType: 'image' }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'fixture' }] };
    const documentRef = { getElementById: id => id === 'target-apiconfig' ? { value: 'image' } : id === 'target-provider' ? { value: node.providerId } : null,
        querySelectorAll: () => [], addEventListener: noop, createElement: element, defaultView: { requestAnimationFrame: callback => callback(), addEventListener: noop } };
    let serial = 0;
    const saveAsset = async () => { if (saveDelay) await new Promise(resolve => setTimeout(resolve, saveDelay)); return saveMedia ? saveMedia(++serial) : { asset_key: `media:output-${++serial}` }; };
    let revision;
    const core = createExecutionCoreApi({ state, nodeConfigs: {}, documentRef, windowRef: { requestAnimationFrame: callback => callback() },
        fetchRef: fetchRef || (async () => new Response(JSON.stringify({ data: [{ b64_json: png }] }), { headers: { 'Content-Type': 'application/json' } })),
        dataURLtoBlob: value => new Blob([Buffer.from(value.split(',')[1], 'base64')], { type: 'image/png' }),
        getActiveWorkflowId: () => state.activeWorkflowId, saveWorkflowNodeMediaAsset: saveAsset,
        saveWorkflowNodeMediaAssets: images => Promise.all(images.map(saveAsset)),
        getImageAsset: async () => `data:image/png;base64,${png}`,
        getProxyHeaders: url => ({ url }), showToast: noop, addLog: noop, logRequestToPanel: noop, recordNodeRequest: noop,
        blobToDataUrl: async blob => 'data:image/png;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64'),
        onNodeResultUpdated: () => revision?.observeAll(),
        saveHistoryEntry, refreshDependentImageResizePreviews: async () => {}, fitNodeToContent: noop, scheduleSave: noop, getAbortMessage: () => '' });
    revision = createImageGenerationRevisionApi({ state, documentRef, getActiveWorkflowId: () => state.activeWorkflowId, getCachedOutputValue: core.getCachedOutputValue });
    revision.initializeNode(node.id);
    const runner = createWorkflowRunnerApi({ state, nodeConfigs: { ImageGenerate: { title: 'image', outputs: [{ name: 'image', type: 'image' }] } }, documentRef,
        confirmRef: () => true, normalizeRunOptions: core.normalizeRunOptions, resolveExecutionPlan: core.resolveExecutionPlan,
        getCachedOutputValue: core.getCachedOutputValue, executeNode: core.executeNode, generationRevisionApi: revision,
        waitForPendingImageAssetSaves: core.waitForPendingImageAssetSaves,
        getActiveWorkflowId: () => state.activeWorkflowId, saveWorkflowNodeMediaAssets: images => Promise.all(images.map(saveAsset)),
        getImageAsset: async () => `data:image/png;base64,${png}`,
        onNodeRunStateChange: payload => onState(payload, node, state), showToast: noop, addLog: noop, scheduleSave: noop, updatePortStyles: noop, getAbortMessage: () => '', playNotificationSound: noop });
    return { node, state, revision, core, runner, run: () => runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [node.id] }) };
}

test('public generation completes the captured recipe, and records a minimal trusted revision after media persistence', async () => {
    const f = fixture(); f.node.data.prompt = 'edited'; f.revision.onSettingsChanged(f.node.id);
    assert.equal(f.node.generationDirty, true);
    const result = await f.run();
    assert.equal(result.reason, 'finished', f.node.executionFailure?.message);
    assert.equal(f.node.generationDirty, false);
    assert.match(f.node.data.generationRevision.successFingerprint, /^gen1-/);
    assert.equal(f.node.data.mediaAssetKeys.length, 1);
});

function asyncImageBatches(options) {
    const f = fixture(options);
    f.state.models[0].protocol = 'newapi-image-async';
    f.state.nodes.set('prompts', { id: 'prompts', type: 'Text', enabled: true, data: { texts: ['first', 'second'] }, el: element() });
    f.state.connections.push({ id: 'batch-input', from: { nodeId: 'prompts', port: 'text' }, to: { nodeId: f.node.id, port: 'prompt' }, type: 'text' });
    return f;
}

for (const concurrent of [true, false]) test(`async image batches archive each member once and publish in input order (concurrent=${concurrent})`, async () => {
    const history = [], sent = [], gate = Promise.withResolvers();
    const f = asyncImageBatches({ concurrent, count: 2,
        saveHistoryEntry: async ({ image }) => {
            const id = Buffer.from(image.split(',')[1], 'base64').toString();
            history.push(id);
            if (id === 'second-1') gate.resolve();
            return true;
        },
        fetchRef: async (url, { body, headers }) => {
            if (url !== '/proxy') return new Response(url.split('/').at(-1), { headers: { 'content-type': 'image/png' } });
            if (body) {
                const prompt = JSON.parse(body).prompt;
                const id = prompt + '-' + (sent.filter(value => value.startsWith(prompt)).length + 1);
                sent.push(id);
                return Response.json({ id, status: 'queued' });
            }
            const id = headers.url.split('/').at(-1);
            if (concurrent && id === 'first-1') await gate.promise;
            return Response.json({ id, status: 'completed', image_url: 'https://files.invalid/' + id });
        }
    });
    await f.run();
    const ids = ['first-1', 'first-2', 'second-1', 'second-2'];
    assert.equal(f.node.isSucceeded, true, f.node.executionFailure?.message);
    assert.deepEqual(sent.sort(), ids);
    assert.deepEqual(history.sort(), ids);
    assert.deepEqual(f.node.imageGenerationRequestImages.map(image => Buffer.from(image.split(',')[1], 'base64').toString()), ids);
    const { mediaTaskBinding: task, mediaAssetKeys, mediaResult } = f.node.data;
    const members = [...task.earlier, task].sort((a, b) => a.index - b.index);
    assert.deepEqual(members.map(m => m.remoteTaskId), ids);
    assert.deepEqual(members.map(m => m.index), [0, 1, 2, 3]);
    assert.deepEqual(members.map(m => m.assetId), mediaAssetKeys);
    assert.deepEqual(mediaResult.items.map(m => m.assetId), mediaAssetKeys);
    for (const item of members) {
        assert.equal(item.publication, 'completed');
        assert.deepEqual(item.counts, { generation: 1, poll: 1, download: 1 });
    }
});

test('a failed async image member keeps its original slot when the user retries only that member', async () => {
    const sent = [], published = [];
    const f = asyncImageBatches({ concurrent: true, saveHistoryEntry: async entry => { published.push(entry.prompt); return true; },
        fetchRef: async (url, { body, headers }) => {
            if (url !== '/proxy') return new Response('image', { headers: { 'content-type': 'image/png' } });
            if (body) {
                const { prompt } = JSON.parse(body);
                sent.push(prompt);
                if (prompt === 'second' && sent.length === 2) throw Error('creation rejected');
                return Response.json({ id: prompt, status: 'queued' });
            }
            const id = headers.url.split('/').at(-1);
            return Response.json({ id, status: 'completed', image_url: 'https://files.invalid/' + id });
        }
    });
    await f.run();
    const { batchId } = f.node.data.concurrentRequestStatus;
    const first = structuredClone(f.node.data.mediaTaskBinding);
    assert.equal(first.publication, 'completed');
    assert.equal(first.assetId, f.node.data.mediaAssetKeys[0]);
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 1, imageRetryBatchId: batchId });
    const task = f.node.data.mediaTaskBinding;
    assert.deepEqual(sent, ['first', 'second', 'second']);
    assert.deepEqual(published, ['first', 'second']);
    assert.equal(task.index, 1);
    assert.equal(task.assetId, f.node.data.mediaAssetKeys[1]);
    assert.deepEqual(task.earlier, [first]);
});

test('a failed async image replacement cannot send the previous task to the newly selected site', async () => {
    const calls = [];
    const f = fixture({ fetchRef: async (url, { body, headers }) => {
        if (url !== '/proxy') return new Response('image', { headers: { 'content-type': 'image/png' } });
        calls.push(headers.url);
        if (body && calls.length === 1) return Response.json({ id: 'original', status: 'queued' });
        if (body) throw Error('new site rejected creation');
        if (calls.length === 2) throw Error('lost poll');
        return Response.json({ id: 'original', status: 'completed', image_url: 'https://files.invalid/original' });
    } });
    Object.assign(f.state.models[0], { protocol: 'newapi-image-async', providerIds: ['provider', 'other'] });
    f.state.providers.push({ id: 'other', endpoint: 'https://other.invalid/v1', apikey: 'fictional' });
    await f.run();
    const original = structuredClone(f.node.data.mediaTaskBinding);
    assert.equal(original.remoteTaskId, 'original');
    f.node.providerId = 'other';
    await f.run();
    assert.match(f.node.executionFailure.message, /new site rejected creation/);
    f.node.data = JSON.parse(JSON.stringify(f.node.data));
    f.node.data.imageTaskId = 'original';
    await f.core.resumeAsyncImageGeneration(f.node.id, new AbortController().signal);
    assert.equal(calls.length, 4);
    assert.match(calls[2], /^https:\/\/other\.invalid\//);
    assert.equal(calls[3], calls[1]);
    assert.equal(f.node.data.mediaTaskBinding.localTaskId, original.localTaskId);
    assert.equal(f.node.data.mediaTaskBinding.providerId, 'provider');
});

test('a delegated image batch bounds concurrency and finishes independent branches after a provider rejects one', async () => {
    let inFlight = 0, peak = 0;
    const started = [];
    const f = fixture({ autoRetry: true, fetchRef: async (_url, { body }) => {
        const { prompt } = JSON.parse(body);
        started.push(prompt);
        peak = Math.max(peak, ++inFlight);
        await new Promise(resolve => setTimeout(resolve, prompt === 'reject' ? 15 : 130));
        inFlight--;
        return prompt === 'reject' ? Response.json({ error: { message: 'controlled rejection' } }, { status: 400 })
            : Response.json({ data: [{ b64_json: png }] });
    } });
    f.node.data.prompt = 'reject';
    for (let index = 1; index <= 5; index++) {
        const id = `batch-${index}`;
        f.state.nodes.set(id, { ...f.node, id, el: element(), data: { ...f.node.data, prompt: id } });
        f.revision.initializeNode(id);
    }
    const status = await f.runner.runWorkflow({ mode: 'selected-only', imageBatch: true, selectedNodeIds: [...f.state.nodes.keys()] });
    assert.equal(status.outcome, 'failed');
    assert.equal(inFlight, 0);
    assert.equal(peak, 4);
    assert.deepEqual(started.sort(), ['batch-1', 'batch-2', 'batch-3', 'batch-4', 'batch-5', 'reject']);
    assert.equal(f.node.isSucceeded, false);
    assert.ok([...f.state.nodes.values()].slice(1).every(node => node.isSucceeded && node.data.mediaAssetKeys?.length === 1));
});

for (const concurrent of [false, true]) {
    for (const throws of [false, true]) {
        test(`media persistence failure rejects completion and a later run recovers (concurrent=${concurrent}, throws=${throws})`, async () => {
            let fail = true;
            const f = fixture({ concurrent, count: 2, saveMedia: serial => {
                if (fail) { if (throws) throw new Error('controlled media failure'); return null; }
                return { asset_key: `media:retry-${serial}` };
            } });
            await f.run();
            assert.equal(f.node.isSucceeded, false);
            assert.equal(f.node.isFailed, true);
            assert.match(f.node.executionFailure.message, /保存|持久化/);
            assert.equal(f.node.data.generationRevision?.successFingerprint, undefined);
            assert.equal(f.node.data.mediaAssetKeys, undefined);
            fail = false;
            await f.run();
            assert.equal(f.node.isSucceeded, true);
            assert.equal(f.node.executionFailure, undefined);
            assert.equal(f.node.data.mediaAssetKeys.length, 2);
            assert.ok(f.node.data.mediaAssetKeys.every(key => key.startsWith('media:retry-')));
            assert.equal(f.node.data.imageResultPersistence, undefined);
        });
    }
}

test('automatic retry clears a settled media failure before a new generation attempt', async () => {
    const f = fixture({ autoRetry: true, saveMedia: serial => serial === 1 ? null : { asset_key: 'media:retried' } });
    await f.run();
    assert.equal(f.node.isSucceeded, true);
    assert.equal(f.node.executionFailure, undefined);
    assert.deepEqual(f.node.data.mediaAssetKeys, ['media:retried']);
});

test('retrying as concurrent input batches cannot inherit an earlier serial media failure', async () => {
    let fail = true;
    const f = fixture({ saveMedia: serial => fail ? null : { asset_key: `media:retry-${serial}` } });
    await f.run();
    assert.equal(f.node.isFailed, true);
    fail = false;
    f.state.concurrentRequestMode = true;
    f.state.nodes.set('prompts', { id: 'prompts', type: 'Text', enabled: true, data: { texts: ['first', 'second'] }, el: element() });
    f.state.connections.push({ id: 'batch-input', from: { nodeId: 'prompts', port: 'text' }, to: { nodeId: f.node.id, port: 'prompt' }, type: 'text' });
    await f.run();
    assert.equal(f.node.isSucceeded, true, f.node.executionFailure?.message);
    assert.equal(f.node.executionFailure, undefined);
    assert.equal(f.node.data.mediaAssetKeys.length, 2);
});

for (const concurrent of [false, true]) {
    test(`input-batch media persistence cannot report success or reuse a partial batch key (concurrent=${concurrent})`, async () => {
        let fail = true;
        const prompts = [];
        const f = fixture({ concurrent,
            fetchRef: async (_url, { body }) => {
                prompts.push(JSON.parse(body).prompt);
                return Response.json({ data: [{ b64_json: png }] });
            },
            saveMedia: serial => fail
                ? (concurrent || serial > 2 ? null : { asset_key: `media:partial-${serial}` })
                : { asset_key: `media:complete-${serial}` } });
        f.state.nodes.set('prompts', { id: 'prompts', type: 'Text', enabled: true, data: { texts: ['first', 'second'] }, el: element() });
        f.state.connections.push({ id: 'batch-input', from: { nodeId: 'prompts', port: 'text' }, to: { nodeId: f.node.id, port: 'prompt' }, type: 'text' });
        await f.run();
        assert.equal(f.node.isSucceeded, false);
        assert.match(f.node.executionFailure.message, /媒体保存失败/);
        assert.equal(f.node.data.mediaAssetKeys, undefined);
        assert.equal(f.node.data.imageResultPersistence, 'transient');
        fail = false;
        prompts.length = 0;
        await f.run();
        assert.equal(f.node.isSucceeded, true);
        assert.equal(f.node.data.mediaAssetKeys.length, 2);
        assert.ok(f.node.data.mediaAssetKeys.every(key => key.startsWith('media:complete-')));
        assert.deepEqual(prompts, ['first', 'second']);
    });
}

test('automatic retry enters a new waiting attempt with the old partial outputs, failure and progress cleared', async () => {
    let requests = 0;
    const waiting = [];
    const f = fixture({ autoRetry: true, count: 2,
        fetchRef: async () => ++requests === 2
            ? new Response(JSON.stringify({ error: { message: 'controlled rejection' } }), { status: 400, headers: { 'Content-Type': 'application/json' } })
            : new Response(JSON.stringify({ data: [{ b64_json: png }] }), { headers: { 'Content-Type': 'application/json' } }),
        onState: (payload, node) => { if (payload.status === 'waiting') waiting.push({ failure: node.executionFailure, image: node.imageData,
            list: node.data.imageList, keys: node.data.mediaAssetKeys, progress: node.apiGenerationProgress }); } });
    const outside = { id: 'outside', type: 'ImageGenerate', data: {}, enabled: true, el: element() };
    const disabled = { id: 'disabled', type: 'ImageGenerate', data: {}, enabled: false, el: element() };
    for (const node of [f.node, outside, disabled]) { showNodeExecutionFailure(node, new Error(`old ${node.id}`)); f.state.nodes.set(node.id, node); }
    f.node.data.prompt = 'retry recipe'; f.revision.onSettingsChanged(f.node.id);
    const result = await f.run();
    assert.equal(result.reason, 'finished', f.node.executionFailure?.message);
    assert.equal(waiting.length, 2, 'both the initial attempt and automatic retry must enter waiting');
    for (const snapshot of waiting) {
        assert.equal(snapshot.failure, undefined); assert.ok(!snapshot.image); assert.ok(!snapshot.list?.length); assert.ok(!snapshot.keys?.length); assert.equal(snapshot.progress, undefined);
    }
    assert.equal(outside.executionFailure.message, 'old outside'); assert.equal(disabled.executionFailure.message, 'old disabled');
    assert.equal(f.node.generationDirty, false);
});

function providerBatch({ timeout, rejected, ...options }) {
    const attempts = [], chunks = new Map();
    const f = fixture({ count: 2, ...options, fetchRef: async (_url, init) => {
        const { action, data } = JSON.parse(init.body);
        if (action === 'open') {
            attempts.push(data);
            if (attempts.length === timeout) return Response.json({ error: { code: 'first_byte_timeout', delivery: 'possibly_sent' } });
            const failed = attempts.length === rejected;
            chunks.set(data.attemptId, btoa(JSON.stringify(failed ? { error: { message: 'member rejected' } } : { data: [{ b64_json: png }] })));
            return Response.json({ result: { status: failed ? 400 : 200, headers: { 'content-type': 'application/json' } } });
        }
        const chunk = chunks.get(data.attemptId);
        chunks.delete(data.attemptId);
        return Response.json({ result: chunk ? { chunk } : { done: true } });
    } });
    Object.assign(f.state.models[0], { providerId: 'provider', providerModelId: 'pm', protocolId: 'openai' });
    Object.assign(f.state.providers[0], { connectionVersion: 3, modelAccess: { targets: ['generations', 'edits'].map(endpointId => ({
        url: 'https://controlled.test/v1/images/' + endpointId, version: 1, operation: 'create',
        deploymentId: 'd', endpointId, protocolId: 'openai', authMethod: 'bearer'
    })) } });
    return { ...f, attempts };
}

test('a provider image batch records one success only after all output assets are saved', async () => {
    const deliveries = [];
    onModelDelivery(event => deliveries.push(event));
    for (const concurrent of [false, true]) {
        let failSave = true;
        const f = providerBatch({ concurrent, saveMedia: index => failSave ? null : { asset_key: 'media:photo-' + index } });
        deliveries.length = 0;
        const result = await f.run();
        assert.equal(f.attempts.length, 2, f.node.executionFailure?.message || JSON.stringify(result));
        assert.equal(f.node.isFailed, true);
        assert.equal(f.node.data.mediaResult.publish, false);
        assert.deepEqual(deliveries, []);
        failSave = false;
        await f.run();
        assert.equal(f.node.isSucceeded, true, f.node.executionFailure?.message);
        assert.deepEqual(deliveries.map(({ id, providerId, success }) => [id, providerId, success.connection]),
            [['image', 'provider', 3]]);
    }
});

test('a possibly sent image request never retries or replaces a previous batch on timeout', async () => {
    for (const [concurrent, replace] of [[false, false], [true, false], [false, true], [true, true]]) {
        const f = providerBatch({ concurrent, autoRetry: true, timeout: 2 });
        const { attempts } = f;
        if (replace) {
            f.node.data.mediaAssetKeys = ['media:previous'];
            f.node.data.mediaResult = { requestId: 'previous', publish: true };
        }
        await f.run();
        assert.deepEqual(attempts.map(a => a.firstByteTimeoutMs), [180000, 180000], f.node.executionFailure?.message);
        assert.equal(f.node.isSucceeded, false);
        if (replace) {
            assert.deepEqual(f.node.data.mediaAssetKeys, ['media:previous']);
            assert.equal(f.node.data.mediaResult.requestId, 'previous');
        } else {
            assert.equal(f.node.data.mediaAssetKeys.length, 1);
            assert.equal(f.node.data.mediaResult.items[0].assetId, f.node.data.mediaAssetKeys[0]);
        }
        const result = replace ? f.node.data.interruptedMediaResult : f.node.data.mediaResult;
        assert.equal(result.publish, false);
        assert.equal(result.origin.providerModelId, 'pm');
        assert.equal(result.origin.providerId, 'provider');
        assert.ok(result.items[0].assetId);
        assert.deepEqual(result.items.map(m => m.status), ['success', 'unknown']);
        await f.run();
        assert.equal(attempts.length, 4);
        assert.equal(f.node.data.interruptedMediaResult, undefined);
        assert.equal(f.node.data.mediaResult.publish, true);
        assert.equal(f.node.data.mediaAssetKeys.length, 2);
    }
});

test('a manual retry only replaces the failed member on the original provider connection', async () => {
    const f = providerBatch({ rejected: 2, concurrent: true, autoRetry: true });
    await f.run();
    const { requestId, items } = f.node.data.mediaResult;
    assert.deepEqual(items.map(m => m.status), ['success', 'failed']);
    const retry = () => f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 1, imageRetryBatchId: requestId });
    f.state.providers[0].connectionVersion++;
    await retry();
    assert.equal(f.attempts.length, 2);
    assert.match(f.node.executionFailure.message, /参数或输入已变更/);
    f.state.providers[0].connectionVersion--;
    await retry();
    assert.equal(f.attempts.length, 3, f.node.executionFailure?.message);
    assert.equal(f.node.data.mediaResult.requestId, requestId);
    assert.deepEqual(f.node.data.mediaResult.items.map(m => m.id), items.map(m => m.id));
    assert.deepEqual(f.node.data.mediaResult.items.map(m => m.status), ['success', 'success']);
});

test('partial concurrent provider success keeps changed settings pending', async () => {
    let requests = 0;
    const f = fixture({ concurrent: true, count: 2, fetchRef: async () => ++requests === 2
        ? new Response(JSON.stringify({ error: { message: 'one request rejected' } }), { status: 400, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify({ data: [{ b64_json: png }] }), { headers: { 'Content-Type': 'application/json' } }) });
    f.node.data.prompt = 'partial recipe'; f.revision.onSettingsChanged(f.node.id);
    await f.run();
    assert.equal(f.node.generationCompletedCount, 1);
    assert.equal(f.node.generationDirty, true);
    assert.equal(f.node.data.generationRevision.successFingerprint, undefined);
});

test('a failed image slot rejects retry after its generation recipe changes', async () => {
    let requests = 0;
    const f = fixture({ concurrent: true, count: 2, fetchRef: async () => ++requests === 2
        ? Response.json({ error: { message: 'second image failed' } }, { status: 400 })
        : Response.json({ data: [{ b64_json: png }] }) });
    await f.run();
    const originalKeys = f.node.data.mediaAssetKeys.slice();
    const { batchId } = f.node.data.concurrentRequestStatus;
    f.node.data.prompt = 'different prompt';
    f.revision.onSettingsChanged(f.node.id);
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 1, imageRetryBatchId: batchId });
    assert.equal(requests, 2);
    assert.match(f.node.executionFailure.message, /参数或输入已变更/);
    assert.deepEqual(f.node.data.mediaAssetKeys, originalKeys);
    assert.deepEqual(f.node.data.concurrentRequestStatus.requests.map(request => request.status), ['success', 'failed']);
});

test('upstream original replacement marks a consumer pending and an in-scope run confirms the newly persisted source recipe', async () => {
    const f = fixture({ saveDelay: 30 });
    const source = { id: 'source', type: 'ImageGenerate', enabled: true, apiConfigId: 'image', providerId: 'provider',
        data: { prompt: 'source', resolution: 'auto', generationCount: 1, imageList: [`data:image/png;base64,${png}`], mediaAssetKeys: ['media:previous-original'], imageCount: 1 }, el: element() };
    f.state.nodes.set(source.id, source);
    f.state.connections.push({ id: 'source-ref', type: 'image', order: 0, from: { nodeId: source.id, port: 'image' }, to: { nodeId: f.node.id, port: 'referenceImages' } });
    f.revision.observeAll(); await f.run();
    assert.equal(f.node.generationDirty, false, f.node.executionFailure?.message);
    const previous = f.node.data.generationRevision.successFingerprint;
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [source.id] });
    assert.equal(f.node.generationDirty, true, 'a fresh source original changes the consumer recipe even when its pixels look the same');
    const result = await f.runner.runWorkflow({ mode: 'target-node', targetNodeId: f.node.id });
    assert.equal(result.reason, 'finished', f.node.executionFailure?.message);
    assert.equal(f.node.generationDirty, false, 'the target must capture the new durable keys, after the upstream media save completes');
    assert.notEqual(f.node.data.generationRevision.successFingerprint, previous);
});

test('selected-only captures external originals before waiting and cannot confirm a source replaced during the held upstream request', async () => {
    let releaseGate, enteredGate;
    const gateEntered = new Promise(resolve => { enteredGate = resolve; });
    const requests = [];
    const f = fixture({ fetchRef: async (_url, options) => {
        const body = options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : JSON.parse(options.body);
        requests.push(body);
        if (body.prompt === 'gate') { enteredGate(); await new Promise(resolve => { releaseGate = resolve; }); }
        return new Response(JSON.stringify({ data: [{ b64_json: png }] }), { headers: { 'Content-Type': 'application/json' } });
    } });
    const gate = { id: 'gate', type: 'ImageGenerate', enabled: true, apiConfigId: 'image', providerId: 'provider',
        data: { prompt: 'gate', resolution: 'auto', generationCount: 1 }, el: element() };
    const external = { id: 'external', type: 'ImagePreview', enabled: true,
        data: { imageList: [`data:image/png;base64,${png}`], mediaAssetKeys: ['media:external-before'], imageCount: 1 }, el: element() };
    for (const source of [gate, external]) f.state.nodes.set(source.id, source);
    f.state.connections.push(...[external, gate].map((source, order) => ({ id: `${source.id}-ref`, type: 'image', order,
        from: { nodeId: source.id, port: 'image' }, to: { nodeId: f.node.id, port: 'referenceImages' } })));
    f.revision.observeAll();
    const run = f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [gate.id, f.node.id] });
    await gateEntered;
    external.data.mediaAssetKeys = ['media:external-after']; f.revision.observeAll(); releaseGate();
    const result = await run;
    assert.equal(result.reason, 'finished', f.node.executionFailure?.message);
    assert.equal(requests.length, 2);
    assert.equal(f.node.generationDirty, true, 'the generated result consumed the captured prior external source, so the changed source is still pending');
    assert.equal(f.node.data.generationRevision.successFingerprint, undefined);
});

for (const type of ['ImageImport', 'ImageGenerate']) test(`an in-scope ${type} retains reference descriptions as configuration and sends the described original recipe`, async () => {
    const requests = [], description = 'the original subject has a red silhouette';
    const f = fixture({ fetchRef: async (_url, options) => {
        requests.push(options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : JSON.parse(options.body));
        return new Response(JSON.stringify({ data: [{ b64_json: png }] }), { headers: { 'Content-Type': 'application/json' } });
    } });
    const source = { id: 'annotated', type, enabled: true, apiConfigId: 'image', providerId: 'provider', importMode: 'upload', imageImportAssetKey: 'media:original',
        data: { prompt: 'source generation', resolution: 'auto', generationCount: 1, image: `data:image/png;base64,${png}`,
            mediaAssetKeys: ['media:original'], imageCount: 1, imageDescription: description, imageDescriptions: [description] }, el: element() };
    f.state.nodes.set(source.id, source); f.state.connections.push({ id: 'described-reference', type: 'image', order: 7,
        from: { nodeId: source.id, port: 'image' }, to: { nodeId: f.node.id, port: 'referenceImages' } });
    f.revision.observeAll();
    const result = await f.runner.runWorkflow({ mode: 'target-node', targetNodeId: f.node.id });
    assert.equal(result.reason, 'finished', f.node.executionFailure?.message);
    assert.match(requests.at(-1).prompt, /参考图 1：the original subject has a red silhouette/);
    assert.equal(source.data.imageDescription, description); assert.deepEqual(source.data.imageDescriptions, [description]);
    assert.equal(f.node.generationDirty, false);
});
