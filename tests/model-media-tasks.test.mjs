import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaPoller, cancelMediaTask, getTask, stopMediaTask } from '../js/features/model-api/index.js';
import { rememberMediaTask, resolveMediaTask, createAsyncMediaExecutionApi } from '../js/features/execution/async-media-execution.js';

function setup(protocol = 'newapi-image-async') {
    const model = { id: 'model', name: 'Model', modelId: 'alias', providerIds: ['a', 'b'], protocol,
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

test('image recovery refreshes expired links and retries a failed archive without another generation', async () => {
    const { node, model, state, a } = setup();
    rememberMediaTask(node, 'job', model, a);
    node.data = JSON.parse(JSON.stringify(node.data));
    let polls = 0, downloads = 0, saves = 0, commits = 0;
    const noop = () => {};
    const api = createAsyncMediaExecutionApi({
        state, documentRef: { getElementById: () => null }, windowRef: {},
        addLog: noop, logRequestToPanel: noop, getProxyHeaders: url => ({ url }),
        parseJsonResponseOrThrow: response => response.json(),
        fetchRef: async (path, options) => {
            assert.equal(path, '/proxy');
            assert.equal(options.headers.url, a.endpoint + '/videos/job');
            assert.equal(options.body, undefined);
            return Response.json({ id: 'job', status: 'completed', image_url: 'https://files.invalid/' + ++polls });
        },
        downloadGeneratedImage: async url => {
            assert.equal(url, 'https://files.invalid/' + ++downloads);
            if (downloads === 1) throw Error('403 expired');
            return new Blob(['image']);
        },
        blobToDataUrl: async () => 'data:image/png;base64,AA==',
        saveImageGenerationHistoryEntry: async () => { if (++saves === 1) throw Error('disk full'); },
        commitImageGenerateOutputs: () => { if (++commits === 1) throw Error('publish interrupted'); },
        getNodeGenerationDurationSeconds: () => 1, renderNodeApiGenerationProgress: noop,
        completeNodeApiGenerationProgress: noop, refreshDependentImageResizePreviews: noop
    });
    const resume = () => api.resumeAsyncImageGeneration(node.id, new AbortController().signal);
    await assert.rejects(resume(), { deliveryStage: 'acquire' });
    await assert.rejects(resume(), { deliveryStage: 'save' });
    assert.match(node.data.imageTaskStatusText, /远程生成已完成/);
    await assert.rejects(resume(), /publish interrupted/);
    assert.equal(node.data.mediaTaskBinding.persistence, 'completed');
    await resume();
    assert.deepEqual({ downloads, saves, commits }, { downloads: 2, saves: 2, commits: 2 });
    assert.deepEqual(node.data.mediaTaskBinding.counts, { generation: 1, poll: 2, download: 2 });
    assert.equal(node.data.mediaTaskBinding.publication, 'completed');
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
