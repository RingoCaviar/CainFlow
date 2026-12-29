import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaPoller, cancelMediaTask, getTask, stopMediaTask } from '../js/features/model-api/index.js';
import { rememberMediaTask, resolveMediaTask, createAsyncMediaExecutionApi } from '../js/features/execution/async-media-execution.js';
import { onModelDelivery } from '../js/features/execution/model-runtime.js';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { saveTaskMedia } from '../js/features/execution/media-task-runtime.js';

test('Local recovers a completed video when the file host disallows browser reads', async () => {
    const node = { id: 'movie', data: { mediaTaskBinding: { localTaskId: 'task', remoteTaskId: 'existing' } } };
    const url = 'https://cdn.invalid/result?signature=fixture';
    const options = { temporaryResult: true, resultLink: true, provider: { modelAccess: {} } };
    const calls = [];
    const { downloadGeneratedVideo } = createExecutionCoreApi({
        state: {}, nodeConfigs: {}, windowRef: {}, documentRef: {},
        fetchRef: async (target, init) => {
            if (target === url) throw TypeError('Failed to fetch');
            calls.push({ target, ...init });
            return new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Array(1024).fill(0)]),
                { headers: { 'Content-Type': 'application/octet-stream' } });
        }
    });
    let saved;
    await saveTaskMedia(node, () => downloadGeneratedVideo(url, options), blob => { saved = blob; });
    assert.equal(saved.type, 'video/webm');
    assert.equal(saved.size, 1028);
    assert.deepEqual(calls.map(c => [c.method, c.target, JSON.parse(c.body).url]),
        [['POST', '/api/media/video-result', url]]);
    assert.equal(new Headers(calls[0].headers).has('Authorization'), false);
    assert.doesNotMatch(JSON.stringify(node.data), /signature/);
});

test('Web and Local distinguish video brands from image, audio and truncated headers on temporary links', async () => {
    const container = (brand, compatible = 'isom') =>
        Buffer.from('\0\0\0\x14ftyp' + brand + '\0\0\0\0' + compatible + '\0\0\0\x08mdat');
    for (const direct of [true, false]) {
        let response;
        const { downloadGeneratedVideo } = createExecutionCoreApi({
            state: {}, nodeConfigs: {}, windowRef: {}, documentRef: {}, mediaTransport: { direct },
            fetchRef: async () => response
        });
        const read = (bytes, type = 'application/octet-stream') => {
            response = new Response(bytes, { headers: { 'Content-Type': type } });
            return downloadGeneratedVideo('https://cdn.invalid/result', { temporaryResult: true, resultLink: true });
        };
        for (const brand of ['avif', 'avis', 'heic', 'mif1', 'M4A ', 'M4B ']) {
            await assert.rejects(read(container(brand)), /有效视频/, brand);
        }
        await assert.rejects(read(container('isom', 'avif'), 'video/mp4'), /有效视频/);
        await assert.rejects(read(container('isom'), 'audio/mp4'), /有效视频/);
        for (const length of [8, 12, 16, 20]) {
            await assert.rejects(read(container('mp42').subarray(0, length)), /有效视频/);
        }
        await assert.rejects(read(Buffer.from('RIFF\0\0\0\0AVI ')), /有效视频/);
        assert.equal((await read(container('mp42'))).type, 'video/mp4');
        assert.equal((await read(container('M4V '))).type, 'video/mp4');
        assert.equal((await read(container('qt  '))).type, 'video/quicktime');
    }
});

test('temporary videos distinguish bad links, non-video bytes and cancelled reads', async () => {
    const options = { temporaryResult: true, resultLink: true };
    for (const direct of [true, false]) {
        let response;
        const { downloadGeneratedVideo } = createExecutionCoreApi({
            state: {}, nodeConfigs: {}, windowRef: {}, documentRef: {}, mediaTransport: { direct },
            fetchRef: async () => response
        });
        const read = () => downloadGeneratedVideo('https://cdn.invalid/video?signature=fixture', options);
        response = new Response('', { status: 410 });
        await assert.rejects(read, /410.*原任务/);
        response = Response.json({ code: 'address_blocked', detail: 'private-link' }, { status: 422 });
        await assert.rejects(read, error => !error.message.includes('private-link') &&
            (direct ? !error.message.includes('DNS') : /DNS.*代理/.test(error.message)));
        response = Response.json({ code: 'dns_failed' }, { status: 502 });
        await assert.rejects(read, direct ? /502/ : /域名解析失败/);
        response = new Response('<html>', { headers: { 'Content-Type': 'video/mp4' } });
        await assert.rejects(read, /有效视频/);
        options.signal = AbortSignal.abort();
        await assert.rejects(read, { name: 'AbortError' });
        delete options.signal;
    }
});

function setup(protocol = 'veo-openai') {
    const model = { id: 'model', name: 'Model', modelId: 'alias', providerId: 'a', providerIds: ['a'],
        providerModelId: 'provider-model', protocolId: protocol, protocol,
        taskType: protocol === 'newapi-image-async' ? 'image' : 'video' };
    const a = { id: 'a', endpoint: 'https://a.invalid/v1', apikey: 'never-copy-this' };
    const b = { ...a, id: 'b', endpoint: 'https://b.invalid/v1' };
    const node = { type: 'ImageGenerate', id: 'n', providerId: 'b', data: { imageTaskId: 'job' } };
    const state = { nodes: new Map([['n', node]]), models: [model], providers: [a, b] };
    return { node, state, model, a, b };
}

test('reopening a video task locks the original alias, protocol, deployment and authorization revision', () => {
    const { node, model, state, a } = setup('veo-openai');
    const target = { endpointId: 'query', deploymentId: 'deployed', operation: 'poll', version: 7,
        url: a.endpoint + '/videos/{taskId}', protocolId: model.protocol };
    a.modelAccess = { targets: [target] };
    const first = rememberMediaTask(node, 'job', model, a);
    rememberMediaTask(node, 'job-2', model, a, 1);
    const reopened = JSON.parse(JSON.stringify(node));
    assert.doesNotMatch(JSON.stringify(reopened), /never-copy-this/);
    const resolve = () => resolveMediaTask(reopened, state, 'job', 'changed', 'b');
    assert.equal(resolve().apiCfg, a);
    assert.equal(reopened.data.mediaTaskBinding.localTaskId, first.localTaskId);
    assert.equal(getTask([first], first.localTaskId).deploymentId, 'deployed');
    for (const [object, field, value] of [[model, 'modelId', 'another'], [a, 'endpoint', 'https://changed.invalid'],
        [target, 'version', 8], [model, 'protocol', 'other'], [a.modelAccess, 'targets', []], [state, 'providers', [state.providers[1]]]]) {
        const before = object[field];
        object[field] = value;
        assert.throws(resolve, /原任务/);
        object[field] = before;
    }
});

test('Kling recovery keeps the original operation when two routes support the same model ID', () => {
    const { node, model, state, a } = setup('kling-image');
    Object.assign(node, { type: 'VideoGenerate', data: {} });
    Object.assign(model, { protocolId: 'openlux-kling-image', modelId: 'kling-v3' });
    a.modelAccess = { targets: ['text', 'image'].map(kind => ({ endpointId: kind, deploymentId: 'original',
        operation: 'poll', version: 1, protocolId: 'openlux-kling-' + kind,
        url: 'https://a.invalid/kling/v1/videos/' + kind + '2video/{taskId}' })) };
    rememberMediaTask(node, 'job', model, a);
    const reopened = JSON.parse(JSON.stringify(node));
    const resume = () => resolveMediaTask(reopened, state, 'job', 'another', 'b');
    assert.equal(resume().apiCfg, a);
    assert.equal(reopened.data.mediaTaskBinding.endpointId, 'image');
    Object.assign(model, { protocol: 'kling-text', protocolId: 'openlux-kling-text' });
    assert.throws(resume, /原任务/);
});

test('provider video recovery binds only the selected protocol on a shared polling URL', () => {
    const { node, model, state, a } = setup('veo-openai');
    Object.assign(model, { providerModelId: 'video', protocolId: model.protocol, providerId: a.id, providerIds: [a.id] });
    const poll = { endpointId: 'query', deploymentId: 'deployed', operation: 'poll', version: 7,
        url: a.endpoint + '/videos/{taskId}', protocolId: model.protocol };
    const other = { ...poll, protocolId: 'unrelated', endpointId: 'other' };
    a.modelAccess = { targets: [other, poll] };
    const task = rememberMediaTask(node, 'job', model, a);
    assert.equal(task.endpointId, poll.endpointId);
    const reopened = JSON.parse(JSON.stringify(node));
    const resolve = () => resolveMediaTask(reopened, state, 'job', 'changed', 'b');
    other.version++;
    assert.equal(resolve().apiCfg, a);
    poll.version++;
    assert.throws(resolve, /原任务/);
});

test('polling obeys Retry-After, first delay, separate budgets and confirmed cancellation', async () => {
    const { node, model, a } = setup();
    const task = rememberMediaTask(node, 'job', model, a);
    let clock = 0;
    const poller = createMediaPoller({ now: () => clock, wait: async ms => { clock += ms; } });
    const options = { task, providerId: 'a', initialMs: 50, intervalMs: 100, timeoutMs: 3000, maxAttempts: 2, maxDownloads: 1 };
    const session = poller.session(options);
    const times = [];
    await session.query(({ attempt }) => {
        times.push(clock);
        return attempt === 1 ? new Response(null, { status: 429, headers: { 'retry-after': '2' } }) : Response.json({});
    });
    assert.deepEqual(times, [50, 2050]);
    await assert.rejects(session.query(assert.fail), /超时/);
    await session.download(() => 'ok');
    await assert.rejects(session.download(assert.fail), /超时/);
    await assert.rejects(poller.session({ ...options, timeoutMs: 30 }).query(assert.fail), /超时/);
    assert.deepEqual(task.counts, { generation: 1, poll: 2, download: 1 });
    assert.match(stopMediaTask(task), /计费/);
    assert.equal(await cancelMediaTask(task), false);
    assert.equal(await cancelMediaTask(task, () => ({ confirmed: true, remoteTaskId: 'wrong' })), false);
    assert.equal(task.remoteStatus, 'submitted');
    assert.equal(await cancelMediaTask(task, () => ({ confirmed: true, remoteTaskId: 'job' })), true);
    assert.equal(task.remoteStatus, 'cancelled');
});

test('unpublished async image protocol preserves the original task ID and blocks a new request', async () => {
    const { node, model, state, a } = setup('newapi-image-async');
    model.taskType = 'image';
    model.protocolId = '';
    const api = createAsyncMediaExecutionApi({ state, documentRef: { getElementById: () => null }, windowRef: {},
        fetchRef: assert.fail, addLog: () => {}, logRequestToPanel: () => {} });
    assert.throws(() => rememberMediaTask(node, 'job', model, a), /供应商|协议/);
    await assert.rejects(api.resumeAsyncImageGeneration(node.id, new AbortController().signal), /原任务|协议|模型|供应商/);
    assert.equal(node.data.mediaTaskBinding, undefined);
    assert.equal(node.data.imageTaskId, 'job');
});

test('waiting for a shared poll slot respects cancellation and does not spend a query', async () => {
    const poller = createMediaPoller({ concurrency: 1 });
    const { node, model, a } = setup();
    const task = rememberMediaTask(node, 'job', model, a);
    const options = { task, providerId: a.id, intervalMs: 1, maxAttempts: 1, timeoutMs: 3000 };
    let finish;
    const first = poller.session(options).query(() => new Promise(resolve => { finish = resolve; }));
    const controller = new AbortController();
    const queued = poller.session({ ...options, signal: controller.signal }).query(assert.fail);
    controller.abort();
    await assert.rejects(queued, { name: 'AbortError' });
    assert.equal(task.counts.poll, 1);
    finish(Response.json({}));
    await first;
    assert.equal((await poller.session(options).query(() => Response.json({}))).status, 200);
    assert.equal(task.counts.poll, 2);
});

function videoFixture({ status = 'completed', persist, onPoll, submission, pollResponse, localVideo } = {}) {
    const { node, model, a, state } = setup('veo-openai');
    Object.assign(model, { providerModelId: 'provider-model', protocolId: model.protocol, providerId: 'a', providerIds: ['a'] });
    Object.assign(node, { type: 'VideoGenerate', providerId: 'a', data: {}, apiConfigId: model.id });
    a.modelAccess = { targets: ['create', 'poll', 'download'].map((operation, index) => ({
        endpointId: operation, operation, version: 3, deploymentId: 'd', protocolId: model.protocol,
        url: a.endpoint + '/videos' + ['', '/{taskId}', '/{taskId}/content'][index]
    })) };
    const calls = [], saved = [], events = [], downloads = [], chunks = new Map();
    onModelDelivery(detail => events.push(detail));
    const noop = () => {};
    const api = createAsyncMediaExecutionApi({
        state, documentRef: { getElementById: () => null }, windowRef: {},
        addLog: noop, logRequestToPanel: noop, getNodeGenerationDurationSeconds: () => 1,
        notifyGenerationProgress: noop, completeNodeApiGenerationProgress: noop, incrementNodeApiGenerationProgress: noop,
        fetchRef: async (url, init) => {
            if (init.method === 'HEAD') return localVideo(url);
            assert.equal(url, '/api/model/bridge');
            const { action, data } = JSON.parse(init.body);
            if (action === 'open') {
                calls.push(data);
                if (submission === 'disconnect') throw Error('connection lost');
                if (data.body.operation === 'poll') onPoll?.(node);
                const next = data.body.operation === 'create' ? 'queued' : status;
                const jobId = data.body.taskId || (submission === 'concurrent' ? data.body.json.prompt : 'remote-job');
                chunks.set(data.attemptId, btoa(JSON.stringify({ id: submission === 'no-id' ? undefined : jobId,
                    status: next, ...(data.body.operation === 'poll' && pollResponse) })));
                return Response.json({ result: { status: 200, headers: { 'content-type': 'application/json' } } });
            }
            const chunk = chunks.get(data.attemptId);
            chunks.delete(data.attemptId);
            return Response.json({ result: chunk ? { chunk } : { done: true } });
        },
        parseJsonResponseOrThrow: response => response.json(),
        downloadGeneratedVideo: async (url, { provider, selectedProtocol, executionId }) => {
            downloads.push({ url, provider: provider.id, selectedProtocol, executionId });
            return new Blob([url.split('/').at(-2)], { type: 'video/mp4' });
        },
        saveVideoGenerationHistoryEntry: async entry => { saved.push(entry); },
        persistVideoGenerationResults: persist ?? (async () => ['media:stored'])
    });
    const controller = new AbortController();
    const submit = batchIndex => api.runVideoGenerateNode(node, {}, controller.signal, {
        valid: true, prompt: batchIndex == null ? 'film' : 'job-' + batchIndex, selection: { modelConfigId: model.id, providerId: 'a' },
        inputs: { image_1: 'https://fixture.invalid/first.png', image_2: 'https://fixture.invalid/last.png',
            referenceImages: ['https://fixture.invalid/blue.png', 'https://fixture.invalid/red.png'] },
        controls: { protocolParams: { duration: '10s' } }
    }, batchIndex);
    return { submit, controller, resume: () => api.resumeVideoGeneration(node.id, new AbortController().signal),
        node, state, calls, saved, events, downloads };
}

test('video task keeps ordered frames, phases and execution identity, then delivers only after asset recovery', async () => {
    let writes = 0;
    const fixture = videoFixture({
        onPoll: node => assert.equal(node.data.mediaTaskBinding.generation, 'queued'),
        persist: async () => ++writes === 1 ? [] : ['media:restored']
    });
    const { node, calls, events, saved, downloads } = fixture;
    await assert.rejects(fixture.submit(), { deliveryStage: 'save' });
    const task = node.data.mediaTaskBinding;
    assert.ok(task.localTaskId && task.remoteTaskId === 'remote-job');
    assert.deepEqual(JSON.parse(task.revision).slice(0, 3), ['provider-model', 'veo-openai', 1]);
    assert.deepEqual([task.acquisition, task.persistence, task.publication], ['completed', 'completed', 'pending']);
    assert.deepEqual(events, []);
    assert.deepEqual(calls[0].body.json.image, ['https://fixture.invalid/first.png', 'https://fixture.invalid/last.png']);
    assert.deepEqual(calls[0].body.json.Ingredients_images, ['https://fixture.invalid/blue.png', 'https://fixture.invalid/red.png']);
    node.providerId = 'b';
    await fixture.resume();
    assert.equal(events.length, 1);
    assert.equal(events[0].providerId, 'a');
    assert.equal(task.publication, 'completed');
    assert.equal(task.assetId, 'media:restored');
    assert.deepEqual(calls.map(c => c.body.operation), ['create', 'poll']);
    assert.ok(calls.every(c => c.executionId === task.executionId && c.providerId === 'a'));
    assert.deepEqual(downloads, [{ provider: 'a', executionId: task.executionId, selectedProtocol: 'veo-openai',
        url: 'https://a.invalid/v1/videos/remote-job/content' }]);
    assert.equal(saved.length, 1);
});

test('a stopped video delivery keeps its asset unannounced even if the save finishes late', async () => {
    const fixture = videoFixture({ persist: async () => { fixture.controller.abort(); return ['media:late']; } });
    await assert.rejects(fixture.submit(), { name: 'AbortError' });
    assert.equal(fixture.node.data.mediaTaskBinding.publication, 'pending');
    assert.deepEqual(fixture.events, []);
    assert.equal(fixture.saved.length, 1);
});

test('repeated video recovery checks local files first and repairs missing bytes without duplicating history', async () => {
    let status = 503;
    const fixture = videoFixture({ localVideo: url => {
        assert.equal(url, '/api/storage/assets/media%3Astored');
        return new Response(null, { status });
    } });
    await fixture.submit();
    const original = structuredClone(fixture.node.data.mediaTaskBinding);
    await assert.rejects(fixture.resume(), /无法检查已保存的视频/);
    status = 200;
    assert.equal((await fixture.resume()).alreadyDelivered, true);
    assert.deepEqual(fixture.node.data.mediaTaskBinding, original);
    status = 404;
    await fixture.resume();
    assert.deepEqual(fixture.calls.map(c => c.body.operation), ['create', 'poll', 'poll']);
    assert.equal(fixture.downloads.length, 2);
    assert.equal(fixture.saved.length, 1);
    assert.equal(fixture.events.length, 1);
    assert.equal(fixture.node.data.mediaTaskBinding.assetId, original.assetId);
});

test('concurrent video tasks publish only their own assets when downloads finish out of order', async () => {
    const gate = Promise.withResolvers();
    const fixture = videoFixture({ submission: 'concurrent', persist: async (_node, blobs) => {
        const id = await blobs[0].text();
        if (id === 'job-0') await gate.promise;
        return ['media:' + id];
    } });
    fixture.node.activeMediaOperationId = 'batch';
    const first = fixture.submit(0);
    await fixture.submit(1);
    gate.resolve();
    await first;
    const task = fixture.node.data.mediaTaskBinding;
    const results = [...task.earlier, task].sort((a, b) => a.index - b.index);
    assert.deepEqual(results.map(t => [t.index, t.remoteTaskId, t.assetId, t.counts.download, t.executionId]), [
        [0, 'job-0', 'media:job-0', 1, 'batch'], [1, 'job-1', 'media:job-1', 1, 'batch']
    ]);
});

test('restoring a failed video member preserves earlier deliveries and never falls back to another site', async () => {
    let writable = true;
    const fixture = videoFixture({ submission: 'concurrent', persist: async (_node, [blob]) =>
        writable ? ['media:' + await blob.text()] : [] });
    const { node, state, calls, saved, downloads } = fixture;
    node.activeMediaOperationId = 'same-execution';
    await fixture.submit(1);
    writable = false;
    await assert.rejects(fixture.submit(0), { deliveryStage: 'save' });
    const retained = structuredClone(node.data.videos);
    assert.equal(retained[0].assetKey, 'media:job-1');
    const [original, other] = state.providers;
    const [model] = state.models;
    state.models.push({ ...model, id: 'other', providerId: other.id, providerIds: [other.id] });
    node.providerId = other.id;
    node.apiConfigId = 'other';
    const before = structuredClone(node.data.mediaTaskBinding);
    for (const [object, field, invalid, message] of [
        [state, 'providers', [other], /原任务.*供应商/],
        [original, 'modelAccess', undefined, /原任务.*授权/],
        [model, 'protocolId', 'missing', /协议/],
        [model, 'protocolVersion', 100, /协议/]
    ]) {
        const previous = object[field];
        object[field] = invalid;
        await assert.rejects(fixture.resume(), message);
        object[field] = previous;
        assert.deepEqual(node.data.mediaTaskBinding, before);
        assert.deepEqual(node.data.videos, retained);
    }
    writable = true;
    await fixture.resume();
    assert.deepEqual(node.data.videos.map(v => v.id), ['job-0', 'job-1']);
    assert.deepEqual(node.data.mediaAssetKeys, ['media:job-0', 'media:job-1']);
    assert.deepEqual(node.data.videos[1], retained[0]);
    assert.equal(node.data.mediaTaskBinding.assetId, 'media:job-0');
    assert.deepEqual(node.data.mediaTaskBinding.earlier, before.earlier);
    assert.deepEqual(calls.map(call => call.body.operation), ['create', 'poll', 'create', 'poll']);
    assert.ok(calls.every(call => call.providerId === 'a' && call.executionId === 'same-execution'));
    assert.equal(downloads.length, 2);
    assert.deepEqual(saved.map(item => item.videoId), ['job-1', 'job-0']);
});

test('an in-flight poll interrupted by the budget reports timeout, distinct from user cancellation', async () => {
    const session = createMediaPoller().session({ providerId: 'a', intervalMs: 1, maxAttempts: 1, timeoutMs: 40 });
    await assert.rejects(session.query(({ signal }) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({})), 1000);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    })), { failureCategory: 'timeout' });
});

test('failed video polling keeps the provider explanation instead of only the task state', async () => {
    const message = 'First frame aspect ratio is not supported in this mode.';
    const fixture = videoFixture({ status: 'failed', pollResponse: { error: { message } } });
    await assert.rejects(fixture.submit(), { message });
});

test('video timeout stops local polling and requires remote confirmation for the original job', async () => {
    const fixture = videoFixture({ status: 'processing', pollResponse: { url: 'https://fixture.invalid/preview' } });
    Object.assign(fixture.state, { videoRequestTimeoutEnabled: true, videoRequestTimeoutSeconds: 2 });
    await assert.rejects(fixture.submit(), { failureCategory: 'timeout' });
    const task = fixture.node.data.mediaTaskBinding;
    assert.equal(task.remoteStatus, 'processing');
    assert.equal(task.generation, 'running');
    assert.match(fixture.node.data.videoStatusText, /超时.*仍在执行并计费/);
    assert.equal(fixture.downloads.length, 0);
    assert.equal(task.localStatus, 'interrupted');
    const cancellations = [];
    const cancel = remoteTaskId => cancelMediaTask(task, async request => {
        cancellations.push([request.providerId, request.executionId, request.remoteTaskId]);
        return { confirmed: true, remoteTaskId };
    });
    assert.equal(await cancel('other-job'), false);
    assert.equal(task.remoteStatus, 'processing');
    assert.equal(await cancel('remote-job'), true);
    assert.deepEqual(cancellations, Array(2).fill(['a', task.executionId, 'remote-job']));
    assert.equal(task.remoteStatus, 'cancelled');
    assert.equal(task.localStatus, 'cancelled');
    await assert.rejects(fixture.resume(), /供应商确认取消/);
    assert.deepEqual(fixture.events, []);
    assert.deepEqual(fixture.calls.map(c => c.body.operation), ['create', 'poll']);
});

test('a completed reply for another remote task cannot publish a video or change the local binding', async () => {
    const fixture = videoFixture({ pollResponse: { id: 'another-job' } });
    await assert.rejects(fixture.submit(), /与原任务不匹配/);
    assert.equal(fixture.node.data.mediaTaskBinding.remoteTaskId, 'remote-job');
    assert.equal(fixture.node.data.mediaTaskBinding.localStatus, 'interrupted');
    assert.deepEqual(fixture.events, []);
    assert.deepEqual(fixture.downloads, []);
});

test('lost and incomplete video acknowledgements retain the original execution without inventing a remote id', async () => {
    for (const [submission, delivery] of [['disconnect', 'possibly_sent'], ['no-id', 'response_received']]) {
        const fixture = videoFixture({ submission });
        await assert.rejects(fixture.submit(), { delivery, message: /可能已开始计费/ });
        const task = JSON.parse(JSON.stringify(fixture.node.data.mediaTaskBinding));
        assert.equal(task.delivery, delivery);
        assert.equal(task.providerId, 'a');
        assert.equal(task.executionId, fixture.calls[0].executionId);
        assert.equal(task.remoteTaskId, undefined);
        assert.equal(task.generation, 'unknown');
        assert.equal(task.publication, 'pending');
        assert.equal(await cancelMediaTask(task, assert.fail), false);
        await assert.rejects(fixture.resume(), /请先在原供应商处核实/);
        assert.deepEqual(fixture.events, []);
        assert.deepEqual(fixture.calls.map(c => c.body.operation), ['create']);
    }
});
