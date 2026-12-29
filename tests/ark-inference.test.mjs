import assert from 'node:assert/strict';
import test from 'node:test';
import { createArkInferenceRequestPlan, executeArkInference } from '../js/features/execution/ark-inference.js';
import { executeArkPlan } from '../js/features/model-api/core.js';

const provider = { endpoint: 'https://ark.cn-beijing.volces.com/api/v3', apikey: 'test-key' };
const modelId = 'ep-opaque-CustomAlias-123';
const getModel = (protocol) => ({ modelId, protocol });

test('Ark polling stays on the planned endpoint and refuses a conflicting task ID', async () => {
    const current = { endpoint: provider.endpoint };
    const plan = createArkInferenceRequestPlan({ model: getModel('ark-3d'), provider: current, input: '山' });
    const calls = [];
    const requestProvider = async ({ url, method }) => {
        calls.push(url);
        if (method === 'POST') {
            current.endpoint = 'https://other.invalid';
            return Response.json({ id: 'job/12' });
        }
        return Response.json({ id: 'other', status: 'succeeded', content: { file_url: 'https://media.test/other.glb' } });
    };
    await assert.rejects(executeArkPlan(plan, { provider: current, requestProvider }), /任务 ID/);
    assert.deepEqual(calls, [plan.url, plan.url + '/job%2F12']);
    await assert.rejects(executeArkPlan(plan, { provider: current, requestProvider }), { failureCategory: 'provider_model_mismatch' });
    assert.equal(calls.length, 2, 'a mismatched binding must not submit another job');
});

test('Ark refusals and failed polls never display upstream tokens or signed links', async () => {
    const plan = createArkInferenceRequestPlan({ model: getModel('ark-3d'), provider, input: '山' });
    for (const [poll, message] of [
        [false, 'invalid token=private'],
        [false, 'invalid "api_key": "private value"'],
        [true, 'failed https://media.test/file?sig=private']
    ]) {
        const requestProvider = async ({ method }) => {
            if (poll && method === 'POST') return Response.json({ id: 'job' });
            return Response.json({ status: 'failed', error: { message } }, { status: poll ? 200 : 400 });
        };
        await assert.rejects(executeArkPlan(plan, { provider, requestProvider }), error => {
            assert.doesNotMatch(error.message, /private|value|media\.test/);
            assert.equal(error.failureCategory, poll ? 'provider_request_failed' : 'input');
            return true;
        });
    }
});

test('explicit Ark operations send the configured ID and use each API’s input schema', () => {
    const cases = [
        ['ark-audio', '/contents/generations', 'content', [{ type: 'text', text: '测试' }]],
        ['ark-text-embedding', '/embeddings', 'input', ['测试']],
        ['ark-multimodal-embedding', '/embeddings/multimodal', 'input', [{ type: 'text', text: '测试' }]],
        ['ark-tokenization', '/tokenization', 'text', '测试']
    ];
    for (const [protocol, path, field, value] of cases) {
        const plan = createArkInferenceRequestPlan({ model: getModel(protocol), provider, input: '测试' });
        assert.equal(plan.url, `${provider.endpoint}${path}`);
        assert.equal(plan.method, 'POST');
        assert.deepEqual(plan.requestBody, { model: modelId, [field]: value });
    }
});

test('Ark multimodal inference and audio generation retain media types and provider-specific parameters', () => {
    const vision = createArkInferenceRequestPlan({
        model: getModel('ark-multimodal-embedding'), provider, input: '一片海',
        media: [{ type: 'image', url: 'https://media.test/sea.png' }, { type: 'video', url: 'https://media.test/sea.mp4' }],
        params: { multi_embedding: { type: 'enabled' }, model: 'a-different-id' }
    });
    assert.deepEqual(vision.requestBody, {
        model: modelId,
        input: [{ type: 'text', text: '一片海' }, { type: 'image_url', image_url: { url: 'https://media.test/sea.png' } },
            { type: 'video_url', video_url: { url: 'https://media.test/sea.mp4' } }],
        multi_embedding: { type: 'enabled' }
    });
    const audio = createArkInferenceRequestPlan({
        model: getModel('ark-audio'), provider, input: '分离人声',
        media: [{ type: 'audio', url: 'https://media.test/song.wav', role: 'separate_audio' }],
        params: '{"audio_config":{"sample_rate":44100},"output_format":"wav"}'
    });
    assert.deepEqual(audio.requestBody, {
        model: modelId,
        content: [{ type: 'text', text: '分离人声' },
            { type: 'audio_url', audio_url: { url: 'https://media.test/song.wav' }, role: 'separate_audio' }],
        audio_config: { sample_rate: 44100 }, output_format: 'wav'
    });
});

test('explicit native input permits audio dubbing without prompt and batched tokenization', () => {
    const content = [{ type: 'video_url', role: 'dubbing_video', video_url: { url: 'https://media.test/scene.mp4' } }];
    const dubbingConfig = { target_language: 'zh' };
    const audio = createArkInferenceRequestPlan({ model: getModel('ark-audio'), provider, params: { content, dubbing_config: dubbingConfig } });
    assert.deepEqual(audio.requestBody, { model: modelId, content, dubbing_config: dubbingConfig });
    const tokenization = createArkInferenceRequestPlan({ model: getModel('ark-tokenization'), provider, params: { text: ['甲', '乙'] } });
    assert.deepEqual(tokenization.requestBody, { model: modelId, text: ['甲', '乙'] });
    assert.throws(() => createArkInferenceRequestPlan({ model: getModel('ark-audio'), provider }), /输入/);
    assert.throws(() => createArkInferenceRequestPlan({ model: getModel('ark-tokenization'), provider, input: '甲', params: '[]' }), /JSON/);
});

test('Ark inference returns the full JSON including media artifacts and distinguishes upstream errors', async () => {
    const signal = new AbortController().signal;
    const response = { model: 'provider-resolved-version', content: { audios: [{ url: 'https://media.test/out.wav' }], subtitles: [] } };
    const common = { model: getModel('ark-audio'), provider, input: '生成配乐', signal };
    const result = await executeArkInference({ ...common, requestProvider: async (request) => {
        assert.equal(request.headers.Authorization, 'Bearer test-key');
        assert.equal(request.url, `${provider.endpoint}/contents/generations`);
        assert.equal(request.signal, signal);
        assert.deepEqual(JSON.parse(request.body), { model: modelId, content: [{ type: 'text', text: '生成配乐' }] });
        return Response.json(response);
    } });
    assert.deepEqual(result, response);
    await assert.rejects(executeArkInference({ ...common, requestProvider: async () => (
        Response.json({ error: { message: 'Unknown model' } }, { status: 404 })
    ) }), { failureCategory: 'model_not_found', status: 404 });
});

test('Ark 3D generation polls the original task with its encoded ID and returns the complete result', async () => {
    const taskResult = { status: 'succeeded', content: { file_url: 'https://media.test/model.glb' } };
    const requests = [];
    const result = await executeArkInference({ model: getModel('ark-3d'), provider, input: '生成一个雕塑',
        pollIntervalMs: 0, requestProvider: async (request) => {
            requests.push(request);
            if (requests.length === 1) return Response.json({ id: 'task/opaque' });
            return Response.json(requests.length === 2 ? { status: 'running' } : taskResult);
        } });
    const taskUrl = `${provider.endpoint}/contents/generations/tasks`;
    assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
        ['POST', taskUrl], ['GET', `${taskUrl}/task%2Fopaque`], ['GET', `${taskUrl}/task%2Fopaque`]
    ]);
    assert.deepEqual(result, taskResult);
});

test('Ark 3D polling stops on provider failure, workflow cancellation or timeout', async () => {
    const common = { model: getModel('ark-3d'), provider, media: [{ type: 'image', url: 'https://media.test/object.png' }] };
    let requestCount = 0;
    await assert.rejects(executeArkInference({ ...common, requestProvider: async ({ method, body }) => {
        requestCount += 1;
        if (method === 'GET') return Response.json({ status: 'failed', error: { message: 'Ark job failed' } });
        assert.deepEqual(JSON.parse(body).content, [{ type: 'image_url', image_url: { url: 'https://media.test/object.png' } }]);
        return Response.json({ id: 'task-id' });
    } }), { message: 'Ark job failed', failureCategory: 'provider_request_failed' });
    assert.equal(requestCount, 2);

    const controller = new AbortController();
    await assert.rejects(executeArkInference({ ...common, signal: controller.signal, requestProvider: async ({ method }) => {
        if (method === 'POST') return Response.json({ id: 'task-id' });
        controller.abort();
        return Response.json({ status: 'running' });
    } }), { name: 'AbortError' });

    await assert.rejects(executeArkInference({ ...common, maxPollAttempts: 1, requestProvider: async ({ method }) => (
        Response.json(method === 'POST' ? { id: 'task-id' } : { status: 'running' })
    ) }), { failureCategory: 'timeout' });
});
