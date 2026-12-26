import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelTransport, createRpcBridge } from '../js/features/model-api/index.js';
import { requestAccess, requestMedia, savedMediaRequester } from '../js/features/execution/provider-access.js';
import { createModelSettings } from '../js/features/settings/model-settings.js';
import { rememberMediaTask, resolveMediaTask } from '../js/features/execution/async-media-execution.js';
import { resolveAgentProvider } from '../js/features/prompt-agent/prompt-agent-provider.js';

test('changing the node provider never transfers an existing job to another grant', () => {
    const { provider } = setup();
    const model = { id: 'm', modelId: 'opaque', protocol: 'veo-openai', protocolId: 'veo-openai',
        taskType: 'video', providerId: 'p', providerModelId: 'owned', providerIds: ['p'] };
    const state = { models: [model], providers: [provider, { id: 'other' }] };
    const node = {};
    assert.equal(resolveAgentProvider(model, state.providers, 'p'), provider);
    rememberMediaTask(node, 'job', model, provider);
    assert.equal(resolveMediaTask(structuredClone(node), state, 'job', 'm', 'other').apiCfg.id, 'p');
    assert.throws(() => resolveMediaTask(node, state, 'other-job', 'm', 'other'), /原任务/);
    state.providers.shift();
    assert.throws(() => resolveMediaTask(node, state, 'job', 'm', 'other'), /原任务/);
});

function setup() {
    const endpoint = 'https://access.invalid';
    const targets = Object.entries({ models: '/v1/models', 'protocol-test': '/create', create: '/v1/videos',
        poll: '/v1/videos/{taskId}', download: '/v1/videos/{taskId}/content' }).map(([operation, path]) => ({
        operation, version: 2, url: endpoint + path, deploymentId: 'd', endpointId: operation,
        protocolId: 'veo-openai', authMethod: 'bearer'
    }));
    const provider = { id: 'p', endpoint, modelAccess: { targets }, get apikey() { throw Error('legacy secret'); } };
    const requests = [], readers = new Map();
    function call({ action, data }) {
        if (action === 'open') {
            requests.push(data);
            readers.set(data.attemptId, data.body.operation === 'download' ? '/wA=' : btoa('{"data":[{"id":"example"}]}'));
            return { result: { status: 200, headers: { 'content-type': 'application/octet-stream' } } };
        }
        const chunk = readers.get(data.attemptId);
        readers.delete(data.attemptId);
        return { result: chunk ? { chunk } : { done: true } };
    }
    const fetchImpl = async (url, init) => {
        assert.equal(url, '/api/model/bridge');
        return Response.json(call(JSON.parse(init.body)));
    };
    const transport = createModelTransport(createRpcBridge((method, frame) => {
        assert.equal(method, 'modelBridge');
        return call(frame);
    }));
    return { provider, endpoint, fetchImpl, requests, transport };
}

test('catalog uses a scoped reference and even a saved OPTIONS grant cannot start a retired probe', async () => {
    const { provider, endpoint, fetchImpl, requests } = setup();
    const settings = createModelSettings({ ctx: { state: {}, fetchImpl, windowRef: globalThis },
        store: { constants: { MODEL_FETCH_CLIENT_TIMEOUT_SECONDS: 5 } } });
    const result = await settings.fetchProviderModelPayload(endpoint + '/v1/models?pageToken=abc', provider);
    assert.equal(result.data[0].id, 'example');
    assert.equal(requests[0].body.pageToken, 'abc');
    await assert.rejects(requestAccess(provider, endpoint + '/create', 'protocol-test', {}, fetchImpl), /不支持/);
    await assert.rejects(requestAccess(provider, endpoint + '/wrong', 'models', {}, fetchImpl), /授权/);
    assert.equal(requests.length, 1);
});

test('HTTP and saved worker use scoped multipart, poll and binary download without exposing auth or URLs', async () => {
    const { provider, endpoint, fetchImpl, requests, transport } = setup();
    const model = { providerId: 'p', providerModelId: 'owned', protocolId: 'veo-openai' };
    const worker = savedMediaRequester(provider, assert.fail, transport, model);
    const form = new FormData();
    form.append('image', new Blob(['first']), 'first.png');
    form.append('image', new Blob(['second']), 'second.png');
    await (await requestMedia(fetchImpl, provider, endpoint + '/v1/videos', 'create', { body: form })).text();
    await (await worker({ method: 'POST', url: endpoint + '/v1/videos', body: form })).text();
    for (const { body } of requests) {
        assert.match(atob(body.multipart), /first.png[\s\S]*second.png/);
        assert.match(body.contentType, /boundary=/);
    }
    await (await worker({ method: 'GET', operation: 'poll', url: endpoint + '/v1/videos/t1' })).text();
    const response = await worker({ method: 'GET', headers: { Accept: 'application/json' }, url: endpoint + '/v1/videos/t1/content' });
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [255,0]);
    assert.equal(requests[2].body.taskId, 't1');
    assert.equal(requests[3].body.operation, 'download');
    assert.doesNotMatch(JSON.stringify(requests), /access.invalid|authorization":|apikey/i);
    await assert.rejects(worker({ method: 'GET', url: endpoint + '/v1/videos/../content' }), /授权/);
    assert.equal(requests.length, 4);
});
