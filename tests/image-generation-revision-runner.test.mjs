import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createWorkflowRunnerApi, showNodeExecutionFailure } from '../js/features/execution/workflow-runner.js';
import { describeImageFailure, imageFailureReceipt, imageGenerationDecision, imageRecoverySummary } from '../js/features/execution/image-recovery.js';
import { createImageGenerationRevisionApi } from '../js/nodes/image-generation-revision.js';
import { registerProtocol } from '../js/features/execution/protocols/index.js';
import { OpenaiProtocol } from '../js/features/execution/protocols/openai.js';
import '../js/features/execution/protocols/newapi-image-async.js';
import { projectImageCardRunStatus } from '../js/nodes/image-node-run-state.js';
import { onModelDelivery } from '../js/features/execution/model-runtime.js';
import { createModelTransport, createHttpBridge } from '../js/features/model-api/index.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';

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
    for (const type of ['ImageGenerate', 'TextChat']) {
        const node = { type, runStatus: 'running', apiGenerationProgress: { completed: 0, total: 1 } };
        assert.equal(projectImageCardRunStatus(node, true).label, '运行中');
        node.apiGenerationProgress = { completed: 1, total: 3 };
        assert.equal(projectImageCardRunStatus(node, true).label, '运行中 · 1/3');
    }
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
function imageBridge(upstream) {
    const chunks = new Map();
    return async (_url, init) => {
        const { action, data } = JSON.parse(init.body);
        if (action !== 'open') {
            const chunk = chunks.get(data.attemptId);
            chunks.delete(data.attemptId);
            return Response.json({ result: chunk ? { chunk } : { done: true } });
        }
        const request = data.body;
        const body = request.multipart
            ? await new Response(Buffer.from(request.multipart, 'base64'), { headers: { 'content-type': request.contentType } }).formData()
            : JSON.stringify(request.json);
        const response = upstream ? await upstream('/local-image', { body, signal: init.signal })
            : Response.json({ data: [{ b64_json: png }] });
        chunks.set(data.attemptId, Buffer.from(await response.arrayBuffer()).toString('base64'));
        return Response.json({ result: { status: response.status, headers: Object.fromEntries(response.headers) } });
    };
}

function fixture({ fetchRef, gateway, onState = noop, confirmImageGeneration = () => true, showToast = noop, autoRetry = false, concurrent = false, count = 1, saveDelay = 0, saveMedia, executeNode,
    saveHistoryEntry = async () => true } = {}) {
    registerProtocol(OpenaiProtocol);
    const node = { id: 'target', type: 'ImageGenerate', enabled: true, apiConfigId: 'image', providerId: 'provider',
        data: { prompt: 'original prompt', resolution: 'auto', generationCount: count }, el: element() };
    const state = { activeWorkflowId: 'workflow-a', nodes: new Map([[node.id, node]]), connections: [], selectedNodes: new Set([node.id]),
        canvas: { zoom: 1, x: 0, y: 0 }, autoRetry, maxRetries: 1, concurrentRequestMode: concurrent, requestTimeoutEnabled: false,
        models: [{ id: 'image', modelId: 'controlled-image', name: 'controlled image', protocol: 'openai', providerIds: ['provider'], taskType: 'image' }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'fixture' }] };
    Object.assign(state.models[0], { providerId: 'provider', providerModelId: 'pm', protocolId: 'openai' });
    Object.assign(state.providers[0], { connectionVersion: 3, modelAccess: { targets: ['generations', 'edits'].map(endpointId => ({
        url: 'https://controlled.test/v1/images/' + endpointId, version: 1, operation: 'create',
        deploymentId: 'd', endpointId, protocolId: 'openai', authMethod: 'bearer'
    })) } });
    const documentRef = { getElementById: id => id === 'target-apiconfig' ? { value: 'image' } : id === 'target-provider' ? { value: node.providerId } : null,
        querySelectorAll: () => [], addEventListener: noop, createElement: element, defaultView: { requestAnimationFrame: callback => callback(), addEventListener: noop } };
    let serial = 0;
    const saveAsset = async () => { if (saveDelay) await new Promise(resolve => setTimeout(resolve, saveDelay)); return saveMedia ? saveMedia(++serial) : { asset_key: `media:output-${++serial}` }; };
    let revision;
    const core = createExecutionCoreApi({ state, nodeConfigs: {}, documentRef, windowRef: { requestAnimationFrame: callback => callback() },
        fetchRef: gateway || imageBridge(fetchRef),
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
        confirmRef: () => assert.fail('unexpected native confirmation'), confirmImageGeneration, normalizeRunOptions: core.normalizeRunOptions, resolveExecutionPlan: core.resolveExecutionPlan,
        getCachedOutputValue: core.getCachedOutputValue, executeNode: executeNode || core.executeNode, generationRevisionApi: revision,
        waitForPendingImageAssetSaves: core.waitForPendingImageAssetSaves,
        getActiveWorkflowId: () => state.activeWorkflowId, saveWorkflowNodeMediaAssets: images => Promise.all(images.map(saveAsset)),
        getImageAsset: async () => `data:image/png;base64,${png}`,
        onNodeRunStateChange: payload => onState(payload, node, state), showToast, addLog: noop, scheduleSave: noop, updatePortStyles: noop, getAbortMessage: () => '', playNotificationSound: noop });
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

function promptBatches(options) {
    const f = fixture(options);
    f.state.nodes.set('prompts', { id: 'prompts', type: 'Text', enabled: true, data: { texts: ['first', 'second'] }, el: element() });
    f.state.connections.push({ id: 'batch-input', from: { nodeId: 'prompts', port: 'text' }, to: { nodeId: f.node.id, port: 'prompt' }, type: 'text' });
    return f;
}

for (const concurrent of [true, false]) test(`published image batches archive each member once and publish in input order (concurrent=${concurrent})`, async () => {
    const history = [], sent = [], gate = Promise.withResolvers();
    const f = promptBatches({ concurrent, count: 2,
        saveHistoryEntry: async ({ image }) => {
            const id = Buffer.from(image.split(',')[1], 'base64').toString();
            history.push(id);
            if (id === 'second-1') gate.resolve();
            return true;
        },
        fetchRef: async (_url, { body }) => {
            const { prompt } = JSON.parse(body);
            const id = prompt + '-' + (sent.filter(item => item.startsWith(prompt)).length + 1);
            sent.push(id);
            if (concurrent && id === 'first-1') await gate.promise;
            return Response.json({ data: [{ b64_json: btoa(id) }] });
        }
    });
    await f.run();
    const ids = ['first-1', 'first-2', 'second-1', 'second-2'];
    assert.equal(f.node.isSucceeded, true, f.node.executionFailure?.message);
    assert.deepEqual(sent.sort(), ids);
    assert.deepEqual(history.sort(), ids);
    assert.deepEqual(f.node.imageGenerationRequestImages.map(image => Buffer.from(image.split(',')[1], 'base64').toString()), ids);
    const { mediaAssetKeys, mediaResult } = f.node.data;
    assert.deepEqual(mediaResult.items.map(item => item.index), [0, 1, 2, 3]);
    assert.deepEqual(mediaResult.items.map(item => item.assetId), mediaAssetKeys);
    assert.deepEqual(mediaResult.items.map(item => item.status), ids.map(() => 'success'));
});

test('a failed image member keeps its original slot when the user retries only that member', async () => {
    const sent = [], published = [];
    const f = promptBatches({ concurrent: true, saveHistoryEntry: async entry => { published.push(entry.prompt); return true; },
        fetchRef: async (_url, { body }) => {
            const { prompt } = JSON.parse(body);
            sent.push(prompt);
            if (prompt === 'second' && sent.length === 2) return Response.json({}, { status: 400 });
            return Response.json({ data: [{ b64_json: png }] });
        }
    });
    await f.run();
    const { batchId } = f.node.data.concurrentRequestStatus;
    const original = structuredClone(f.node.data.mediaResult.items);
    assert.equal(original[0].assetId, f.node.data.mediaAssetKeys[0]);
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 1, imageRetryBatchId: batchId });
    const members = f.node.data.mediaResult.items;
    assert.deepEqual(sent, ['first', 'second', 'second']);
    assert.deepEqual(published, ['first', 'second']);
    assert.equal(members[1].index, 1);
    assert.equal(members[1].assetId, f.node.data.mediaAssetKeys[1]);
    assert.equal(members[0].id, original[0].id);
});

// An imported task for the retired async image protocol is not a new creation grant.
test('a stale async image binding cannot send the previous task to a newly selected site', async () => {
    const calls = [];
    const f = fixture({ gateway: async (url, options) => { calls.push({ url, options }); throw Error('unexpected model request'); } });
    const original = { remoteTaskId: 'original', taskId: 'original', localTaskId: 'local',
        providerId: 'provider', modelId: 'image', protocol: 'newapi-image-async' };
    f.node.data.mediaTaskBinding = structuredClone(original);
    f.node.data.imageTaskId = original.remoteTaskId;
    Object.assign(f.state.models[0], { protocol: original.protocol, protocolId: original.protocol });
    f.state.providers.push({ id: 'other', endpoint: 'https://other.invalid/v1' });
    f.node.providerId = 'other';
    const outcome = await f.run();
    assert.equal(outcome.executed, false);
    f.node.data = JSON.parse(JSON.stringify(f.node.data));
    await assert.rejects(f.core.resumeAsyncImageGeneration(f.node.id, new AbortController().signal), /协议|供应商|模型|任务/);
    assert.deepEqual(calls, []);
    assert.deepEqual(f.node.data.mediaTaskBinding, original);
    assert.equal(f.node.data.imageTaskId, 'original');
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

test('a canvas write failure reports a local cause and recovery only saves the generated image', async () => {
    for (const [code, reason] of [['cache_limit', /缓存.*上限/], ['storage_permission', /写入权限/],
        ['storage_connection', /本地存储服务.*中断/], ['invalid_media', /图片编码/]]) {
        const f = providerBatch({ count: 1, autoRetry: true, saveMedia: serial => {
            if (serial === 1) throw Object.assign(Error('private/path'), { code });
            return { asset_key: 'media:retried' };
        } });
        await f.run();
        const batch = f.node.data.concurrentRequestStatus;
        assert.match(f.node.executionFailure.message, reason);
        assert.match(batch.requests[0].error, reason);
        assert.doesNotMatch(JSON.stringify(batch), /private|可能计费/);
        assert.equal(batch.requests[0].recovery, 'save');
        await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
            imageRetryNodeId: f.node.id, imageRetryIndex: 0, imageRetryBatchId: batch.batchId });
        assert.equal(f.attempts.length, 1);
        assert.equal(f.node.isSucceeded, true);
    }
});

test('retry clears a settled local asset failure without paying for another generation', async () => {
    const f = providerBatch({ count: 1, autoRetry: true, saveMedia: serial => serial === 1 ? null : { asset_key: 'media:retried' } });
    await f.run();
    assert.equal(f.node.isSucceeded, false);
    assert.match(f.node.executionFailure.message, /保存/);
    const batch = f.node.data.concurrentRequestStatus;
    assert.equal(batch.requests[0].deliveryStage, 'save');
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 0, imageRetryBatchId: batch.batchId });
    assert.equal(f.attempts.length, 1);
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

test('a user-approved attempt enters waiting with old partial outputs, failure and progress cleared', async () => {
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
    await f.run();
    assert.equal(requests, 2, 'the HTTP rejection must not replay either request');
    assert.equal(waiting.length, 1);
    const result = await f.run();
    assert.equal(result.reason, 'finished', f.node.executionFailure?.message);
    assert.equal(waiting.length, 2, 'both the initial attempt and explicit new run must enter waiting');
    for (const snapshot of waiting) {
        assert.equal(snapshot.failure, undefined); assert.ok(!snapshot.image); assert.ok(!snapshot.list?.length); assert.ok(!snapshot.keys?.length); assert.equal(snapshot.progress, undefined);
    }
    assert.equal(outside.executionFailure.message, 'old outside'); assert.equal(disabled.executionFailure.message, 'old disabled');
    assert.equal(f.node.generationDirty, false);
});

function providerBatch({ timeout, rejected, faults = [], remoteImage, reply, rawReply, grouped = false, ...options }) {
    const attempts = [], chunks = new Map();
    const setup = grouped ? promptBatches : fixture;
    const f = setup({ count: 2, ...options, gateway: async (_url, init) => {
        const { action, data } = JSON.parse(init.body);
        if (action === 'open') {
            attempts.push(data);
            if (data.body.operation === 'download') {
                if (attempts.length === 2) return Response.json({ error: { code: 'connection', delivery: 'not_sent' } });
                chunks.set(data.attemptId, png);
                return Response.json({ result: { status: 200, headers: { 'content-type': 'image/png' } } });
            }
            const fault = faults.shift();
            if (fault) return Response.json({ error: fault });
            if (attempts.length === timeout) return Response.json({ error: { code: 'first_byte_timeout', delivery: 'possibly_sent' } });
            const failed = attempts.length === rejected;
            const success = reply === undefined ? { data: [remoteImage ? { url: remoteImage } : { b64_json: png }] } : reply;
            chunks.set(data.attemptId, btoa(rawReply ?? JSON.stringify(failed ? { error: { message: 'member rejected' } } : success)));
            return Response.json({ result: { status: failed ? 400 : 200, headers: { 'content-type': 'application/json' } } });
        }
        const chunk = chunks.get(data.attemptId);
        chunks.delete(data.attemptId);
        return Response.json({ result: chunk ? { chunk } : { done: true } });
    } });
    return { ...f, attempts };
}

test('an uncertain image submission names the original site, survives serialization and blocks unconfirmed replay', async () => {
    const f = providerBatch({ count: 1, timeout: 1, autoRetry: true });
    f.state.providers[0].name = '旧站';
    await f.run();
    assert.equal(f.attempts.length, 1);
    const { message } = f.node.executionFailure;
    for (const detail of ['旧站', 'controlled-image', '提交', '送达未知', '可能计费', '核对']) assert.ok(message.includes(detail), message);
    const batch = JSON.parse(JSON.stringify(f.node.data.concurrentRequestStatus));
    assert.equal(batch.requests[0].error, message);
    assert.equal(batch.requests[0].uncertain, true);
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 0, imageRetryBatchId: batch.batchId });
    assert.equal(f.attempts.length, 1);
    assert.deepEqual(f.node.data.concurrentRequestStatus, batch);
});

test('image recovery distinguishes response failures without exposing raw provider data', async () => {
    for (const [options, reason] of [
        [{ rawReply: '' }, /响应正文为空/],
        [{ rawReply: '<html>private</html>' }, /网页/],
        [{ rawReply: '{"private":' }, /JSON.*不完整|无法解析.*JSON/],
        [{ faults: [{ code: 'disconnected', delivery: 'response_received', status: 200 }] }, /连接中断/],
        [{ faults: [{ code: 'idle_timeout', delivery: 'response_received' }] }, /接收.*超时/]
    ]) {
        const f = providerBatch({ count: 1, autoRetry: true, ...options });
        await f.run();
        const request = f.node.data.concurrentRequestStatus.requests[0];
        assert.match(request.error, reason);
        assert.match(request.error, /可能计费/);
        assert.equal(request.error, f.node.executionFailure.message);
        assert.doesNotMatch(request.error, /private/);
        assert.equal(f.attempts.length, 1);
    }
});

const emptyImageReply = { data: [], error: { message: 'https://example.invalid/img?sig=fixture' } };
const resultlessReplies = [['provider details', emptyImageReply], ['null', null], ['false', false]];
for (const [label, reply] of resultlessReplies) test(`a result-less HTTP 200 (${label}) cannot be replayed by an agent`, async () => {
    const f = providerBatch({ count: 1, autoRetry: true, reply });
    await f.run();
    assert.equal(f.attempts.length, 1);
    const { message } = f.node.executionFailure;
    assert.doesNotMatch(JSON.stringify([message, f.node.data.concurrentRequestStatus]), /example\.invalid|sig=fixture/);
    assert.match(message, /收到响应.*结果未知/);
    assert.match(message, /没有.*图片/);
    assert.match(message, /HTTP 200/);
    assert.equal(f.node.data.concurrentRequestStatus.requests[0].recovery, 'response');
    const blocked = await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id], requestSource: 'agent' });
    assert.equal(blocked.reason, 'image-recovery-required');
    assert.equal(f.attempts.length, 1);
});

for (const reply of [null, false]) test(`direct image execution retains receipt of HTTP 200 carrying ${reply}`, async () => {
    const f = providerBatch({ count: 1, autoRetry: true, reply });
    await assert.rejects(f.core.executeNode(f.node, {}), { delivery: 'response_received' });
    assert.equal(f.attempts.length, 1);
});

test('a disconnected multi-result submission keeps its receipt for agents and the saved canvas', async () => {
    let requests = 0;
    const f = fixture({
        count: 1, autoRetry: true,
        // The legacy group protocol is not published by the fixture gateway.
        // Simulate the executor boundary after resolving the offline binding.
        onState: ({ status }, node, state) => {
            if (status === 'running') state.models[0].protocol = 'seedream';
        },
        executeNode: async (node, _inputs, _signal, context) => {
            requests++;
            assert.ok(context.seedreamRun);
            node.seedreamRequestSubmitted = true;
            throw Object.assign(new Error('connection'), { delivery: 'possibly_sent' });
        }
    });
    f.node.data.protocolParams = { sequential_image_generation: 'auto' };
    const first = await f.run();
    assert.equal(requests, 1, JSON.stringify(first));
    assert.match(f.node.executionFailure.message, /送达未知/);
    const receipt = structuredClone(f.node.data.concurrentRequestStatus);
    f.state.models[0].protocol = 'openai';
    const followup = await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id], requestSource: 'agent' });
    assert.equal(followup.reason, 'image-recovery-required');
    assert.deepEqual(f.node.data.concurrentRequestStatus, receipt);
    assert.equal(requests, 1);
    const saved = savedImageCase();
    const replay = await saved.execute({ workflowId: 'worker', nodes: [
        { id: f.node.id, type: f.node.type, apiConfigId: f.node.apiConfigId, providerId: f.node.providerId, ...structuredClone(f.node.data) }
    ], connections: [] });
    assert.equal(replay.nodeResults[0].failureCategory, 'image_recovery_required');
    assert.equal(saved.posts.length, 0);
});

function savedImageCase({ response, saveMedia, commitGeneration } = {}) {
    const { state, node } = fixture();
    const posts = [];
    const bridge = imageBridge(async (_url, init) => {
        posts.push(init.body);
        return response ? response() : Response.json({ data: [{ b64_json: png }] });
    });
    const source = { workflowId: 'saved', nodes: [{ id: 'target', type: 'ImageGenerate', prompt: 'boat',
        apiConfigId: node.apiConfigId, providerId: node.providerId, mediaAssetKeys: ['media:prior'] }], connections: [] };
    const execute = (document = source) => executeSavedWorkflow({ document, models: state.models,
        providers: state.providers, nodeIds: ['target'], transport: createModelTransport(createHttpBridge(bridge)),
        saveMedia: saveMedia ?? (async () => 'media:fixture'), commitGeneration });
    return { posts, execute };
}

const savedReplies = [['504', emptyImageReply, 504], ...resultlessReplies];
for (const [label, reply, status = 200] of savedReplies) test(`a saved canvas reopens after ${label} without sending the image request again`, async () => {
    const f = savedImageCase({ response: () => Response.json(reply, { status }) });
    const first = await f.execute();
    assert.equal(f.posts.length, 1, JSON.stringify(first.nodeResults));
    if (status === 504) assert.equal(first.nodeResults[0].failureCategory, 'timeout');
    const node = first.document.nodes[0];
    assert.deepEqual(node.mediaAssetKeys, ['media:prior']);
    assert.equal(node.concurrentRequestStatus?.requests[0].recovery, 'response');
    assert.match(node.concurrentRequestStatus.requests[0].error, status === 504 ? /网关超时/ : /没有.*图片/);
    assert.doesNotMatch(JSON.stringify(first), /example\.invalid|sig=fixture/);
    const replay = await f.execute(structuredClone(first.document));
    assert.equal(replay.nodeResults[0].failureCategory, 'image_recovery_required');
    assert.equal(f.posts.length, 1);
});

test('image confirmations explain recovery and never display untrusted receipt text', () => {
    for (const [recovery, reason, danger] of [
        ['unknown', /有没有收到/, true], ['response', /没拿到图片/, true], ['task', /还在生成/, true],
        ['notSent', /没发出去/, false], ['rejected', /拒绝/, false],
        ['save', /保存到本地/, true], ['acquire', /下载到本地/, true], ['publish', /画布/, true]
    ]) {
        const delivery = ['save', 'acquire', 'publish'].includes(recovery);
        const decision = imageGenerationDecision({ recovery, deliveryStage: delivery ? recovery : undefined, error: 'private', reasonCode: 'private' },
            { quantity: '2 组', canRestore: delivery, target: '当前模型' });
        assert.match(decision.message, reason);
        assert.equal(decision.danger, danger);
        assert.equal(/重新下载|重新保存|恢复图片/.test(decision.message), delivery);
        assert.equal(decision.confirmLabel, '重新生成 2 组');
        assert.doesNotMatch(JSON.stringify(decision), /private/);
        if (!danger) assert.doesNotMatch(decision.title, /扣费/);
    }
    const options = { quantity: '3 张', target: '当前模型', completed: 2 };
    const failed = { recovery: 'rejected' };
    assert.match(imageGenerationDecision(failed, options).message, /已有 2 张成功.*整批/);
    assert.equal(imageGenerationDecision(failed, { ...options, retry: true }).danger, false);
    assert.match(imageRecoverySummary({ uncertain: true }), /上次生成失败的记录/);
    for (const [status, reason] of [[401, /密钥/], [403, /权限/], [429, /次数/], [503, /服务出了问题/], [504, /超时/]]) {
        const error = Object.assign(new Error('private'), { status, rejected: status < 500, delivery: 'response_received' });
        describeImageFailure(error, 'test');
        const receipt = imageFailureReceipt(error);
        assert.match(imageRecoverySummary(receipt.requests[0]), reason);
    }
});

for (const stop of ['node', 'workflow', 'before send']) {
    test(`manual stop (${stop}) only warns once for a dispatched generation`, { timeout: 5000 }, async () => {
        const notices = [];
        const controller = new AbortController();
        const { promise, resolve } = Promise.withResolvers();
        const waitForStop = signal => new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            resolve();
        });
        const f = fixture({ showToast: (message, type) => notices.push({ message, type }),
            executeNode: stop === 'before send' ? (_, inputs, signal, context) => {
                context.concurrentRequestStatus.markRequestStatus(0, 'running');
                return waitForStop(signal);
            } : undefined,
            fetchRef: (_, { signal }) => waitForStop(signal) });
        const run = f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id] }, { signal: controller.signal });
        await promise;
        if (stop === 'node') f.runner.cancelRunningNode(f.node.id);
        else controller.abort('manual');
        await run;
        const warnings = notices.filter(item => item.message.includes('扣费'));
        assert.equal(warnings.length, stop === 'before send' ? 0 : 1, JSON.stringify(notices));
        const request = f.node.data.concurrentRequestStatus.requests[0];
        assert.equal(request.recovery, stop === 'before send' ? 'notSent' : 'unknown');
        assert.match(imageRecoverySummary(request), stop === 'before send' ? /发出前就停止/ : /中途停止/);
        if (warnings.length) {
            assert.equal(warnings[0].type, 'warning');
            assert.match(warnings[0].message, /请求已经发出.*仍可能/);
        }
    });
}

test('mixed image failures warn about regenerating delivered work regardless of request order', async () => {
    const confirmations = [];
    const f = providerBatch({ confirmImageGeneration: decision => (confirmations.push(decision), false) });
    const rejected = { status: 'failed', recovery: 'rejected' };
    for (const [stage, action] of [['acquire', '重新下载'], ['save', '重新保存'], ['publish', '恢复图片']]) {
        const delivered = { status: 'failed', recovery: stage, deliveryStage: stage };
        for (const requests of [[rejected, delivered], [delivered, rejected]]) {
            f.node.data.concurrentRequestStatus = { batchId: 'prior', recipeFingerprint: 'recipe', total: 2, requests };
            await f.run();
            const decision = confirmations.shift();
            assert.match(decision.title, /再次扣费/);
            assert.equal(decision.danger, true);
            assert.ok(decision.message.includes(action), decision.message);
        }
    }
    assert.equal(f.attempts.length, 0, 'declining the batch must not submit another request');
});

test('confirmation accounts for every connected prompt before a fresh image request', async () => {
    const confirmations = [];
    const f = providerBatch({ count: 1, grouped: true, timeout: 1,
        confirmImageGeneration: async decision => (confirmations.push(decision), false) });
    await f.run();
    const sites = f.attempts.length;
    await f.run();
    assert.equal(confirmations[0].confirmLabel, '重新生成 2 张');
    assert.equal(f.attempts.length, sites);
});

test('saved canvas download recovery records the failed stage and keeps a signed task URL private', async () => {
    const f = savedImageCase({ response: () => Response.json({ data: [{ url: 'https://example.invalid/result?sig=fixture' }] }) });
    const first = await f.execute();
    assert.equal(f.posts.length, 1);
    assert.equal(first.document.nodes[0].concurrentRequestStatus?.requests[0].recovery, 'acquire');
    assert.doesNotMatch(JSON.stringify(first), /example\.invalid|sig=fixture/);
    assert.equal((await f.execute(first.document)).nodeResults[0].failureCategory, 'image_recovery_required');
    assert.equal(f.posts.length, 1);
});

for (const [step, recovery] of [['media', 'save'], ['history', 'publish']]) {
    test(`saved canvas ${step} failure after image delivery cannot restart generation`, async () => {
        let saves = 0, publications = 0;
        const f = savedImageCase({
            saveMedia: async () => {
                saves++;
                if (step === 'media') throw new Error('https://private.invalid/archive?token=fixture');
                return 'media:fixture';
            },
            commitGeneration: async () => {
                publications++;
                throw Object.assign(new Error('https://private.invalid/log?token=fixture'), { code: 'history_save_failed' });
            }
        });
        const first = await f.execute();
        assert.equal(saves, 1, JSON.stringify(first.nodeResults));
        assert.equal(publications, step === 'media' ? 0 : 1);
        assert.equal(first.outcome, 'failed');
        const node = first.document.nodes[0];
        assert.deepEqual(node.mediaAssetKeys, ['media:prior']);
        assert.equal(node.concurrentRequestStatus?.requests[0].recovery, recovery);
        assert.doesNotMatch(JSON.stringify(first), /private\.invalid|token=fixture/);
        const replay = await f.execute(structuredClone(first.document));
        assert.equal(replay.nodeResults[0].failureCategory, 'image_recovery_required');
        assert.equal(f.posts.length, 1);
    });
}

test('image create retries only a proven pre-send failure, in the original logical request and budget', async () => {
    const beforeSend = { code: 'connection', delivery: 'not_sent' };
    for (const [autoRetry, expected] of [[false, 1], [true, 2]]) {
        const f = providerBatch({ count: 1, autoRetry, faults: [beforeSend, beforeSend] });
        await f.run();
        assert.equal(f.attempts.length, expected, f.node.executionFailure?.message);
        assert.equal(new Set(f.attempts.map(item => item.requestId)).size, 1);
        assert.equal(new Set(f.attempts.map(item => item.attemptId)).size, expected);
        assert.match(f.node.executionFailure.message, new RegExp(`第 ${expected} 次尝试.*确定未发送`, 's'));
    }
    const failed = providerBatch({ count: 1, autoRetry: true, rejected: 1 });
    await failed.run();
    assert.equal(failed.attempts.length, 1);
    assert.match(failed.node.executionFailure.message, /HTTP 400.*拒绝响应/s);
    assert.equal(failed.node.data.concurrentRequestStatus.requests[0].uncertain, undefined);
});

test('a signed result URL stays private and a failed download resumes with no new creation', async () => {
    const remoteImage = 'https://controlled.test/result?signature=private';
    const f = providerBatch({ count: 1, autoRetry: true, remoteImage });
    const targets = f.state.providers[0].modelAccess.targets;
    targets.push({ ...targets[0], operation: 'download', endpointId: 'result', url: remoteImage });
    await f.run();
    const batch = f.node.data.concurrentRequestStatus;
    assert.equal(batch.requests[0].deliveryStage, 'acquire', f.node.executionFailure?.message);
    assert.match(batch.requests[0].error, /下载.*仅恢复下载/);
    assert.doesNotMatch(JSON.stringify([batch, f.node.executionFailure]), /private|signature|https:/);
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 0, imageRetryBatchId: batch.batchId });
    assert.deepEqual(f.attempts.map(item => item.body.operation), ['create', 'download', 'download']);
    assert.equal(f.node.isSucceeded, true, f.node.executionFailure?.message);
});

test('failed local image delivery resumes the same output without a second generation or secret-bearing detail', async () => {
    let writes = 0;
    const f = providerBatch({ count: 1, autoRetry: true, saveHistoryEntry: async () => {
        if (++writes === 1) throw Error('Authorization: Bearer private https://signed.invalid/file?sig=private data:image/png;base64,abcdef');
        return true;
    } });
    await f.run();
    assert.equal(f.attempts.length, 1);
    const batch = f.node.data.concurrentRequestStatus;
    assert.match(batch.requests[0].error, /保存失败.*恢复保存/);
    assert.doesNotMatch(JSON.stringify([batch, f.node.executionFailure]), /private|signed\.invalid|Bearer|data:image/);
    await f.runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [f.node.id],
        imageRetryNodeId: f.node.id, imageRetryIndex: 0, imageRetryBatchId: batch.batchId });
    assert.equal(f.attempts.length, 1);
    assert.equal(writes, 2);
    assert.equal(f.node.data.concurrentRequestStatus.requests[0].status, 'success', f.node.executionFailure?.message);
});

test('an agent, cancellation and a stale retry cannot replace the old image or create another submission', async () => {
    const warnings = [];
    const f = providerBatch({ count: 1, faults: [{ code: 'connection' }], confirmImageGeneration: decision => {
        warnings.push(decision);
        return false;
    } });
    await f.run();
    const batch = f.node.data.concurrentRequestStatus;
    const input = { mode: 'selected-only', selectedNodeIds: [f.node.id] };
    const blocked = await f.runner.runWorkflow({ ...input, requestSource: 'agent' });
    assert.equal(blocked.reason, 'image-recovery-required');
    assert.equal(warnings.length, 0);
    batch.requests[0].error += '\nhttps://archived.invalid/result?sig=fixture';
    await f.run();
    assert.doesNotMatch(JSON.stringify(warnings[0]), /archived\.invalid|sig=fixture/);
    assert.equal(warnings[0].confirmLabel, '重新生成 1 张');
    assert.match(warnings[0].title, /可能会再次扣费/);
    assert.equal(f.attempts.length, 1);
    assert.equal(f.node.data.concurrentRequestStatus.batchId, batch.batchId);
    const other = providerBatch({ count: 1, rejected: 1 });
    await other.run();
    const retry = () => other.runner.runWorkflow({ ...input,
        imageRetryNodeId: other.node.id, imageRetryIndex: 0, imageRetryBatchId: other.node.data.concurrentRequestStatus.batchId });
    await retry();
    assert.equal(other.attempts.length, 2);
    assert.equal(other.node.isSucceeded, true);
    const recovered = structuredClone(other.node.data.concurrentRequestStatus);
    assert.match(recovered.requests[0].priorFailure, /HTTP 400/);
    await retry();
    assert.equal(other.attempts.length, 2);
    assert.equal(other.node.isSucceeded, true);
    assert.deepEqual(other.node.data.concurrentRequestStatus, recovered);
});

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
