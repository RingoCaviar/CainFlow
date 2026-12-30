import assert from 'node:assert/strict';
import test from 'node:test';
import { protocolCatalog, createModelTransport } from '../js/features/model-api/index.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { generateSavedImages, generateSavedVideos } from '../js/features/canvas-mcp/saved-canvas-provider-execution.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import '../js/features/execution/protocols/veo-openai.js';
import '../js/features/execution/protocols/ark-video.js';
import '../js/features/execution/protocols/muse-video.js';
import '../js/features/execution/protocols/kling-video.js';
import { klingReply, videoCases } from './fixtures/model-api/openlux-video.mjs';

test('saved video keeps uncertain submissions and refuses results returned for a different task', async () => {
    const model = { id: 'v', providerModelId: 'local', providerId: 'p', providerIds: ['p'], taskType: 'video',
        protocol: 'veo-openai', protocolId: 'veo-openai', modelId: 'alias' };
    const endpoint = 'https://relay.invalid';
    const provider = { id: 'p', endpoint, connectionVersion: 1,
        modelAccess: { targets: [['create', ''], ['poll', '/{taskId}'], ['download', '/{taskId}/content']].map(
            ([operation, suffix]) => ({ operation, deploymentId: 'd', endpointId: operation, protocolId: model.protocolId,
                version: 1, url: endpoint + '/v1/videos' + suffix, authMethod: 'bearer' })) } };
    const document = { workflowId: 'w', connections: [], nodes: [
        { id: 'n', type: 'VideoGenerate', apiConfigId: 'v', providerId: 'p', prompt: 'boat', mediaAssetKeys: ['media:old'] }
    ] };
    for (const outcome of ['possibly_sent', 'response_received', 'mismatch']) {
        const calls = [], executionIds = new Set();
        let chunk;
        const transport = createModelTransport(({ action, data }) => {
            if (action === 'open') {
                calls.push(data.body.operation);
                executionIds.add(data.executionId);
                if (outcome === 'possibly_sent') return { error: { code: 'bridge_failed', delivery: outcome } };
                chunk = btoa(JSON.stringify(outcome === 'response_received' ? {} :
                    calls.length === 1 ? { id: 'original' } : { id: 'other', status: 'completed' }));
                return { result: { status: 200, headers: {} } };
            }
            const result = chunk ? { chunk } : { done: true };
            chunk = null;
            return { result };
        });
        const run = await executeSavedWorkflow({ document, providers: [provider], models: [model], transport,
            commitGeneration: async (_, result) => assert.ok(result.taskCheckpoint) });
        const mismatch = outcome === 'mismatch';
        assert.deepEqual(calls, mismatch ? ['create', 'poll'] : ['create']);
        assert.equal(run.outcome, 'failed');
        const { mediaTaskBinding: task, mediaAssetKeys } = run.document.nodes[0];
        assert.deepEqual(mediaAssetKeys, ['media:old']);
        assert.equal(task.providerId, 'p');
        assert.deepEqual([...executionIds], [task.executionId]);
        assert.equal(run.nodeResults[0].modelDelivery, undefined);
        assert.equal(task.remoteTaskId, mismatch ? 'original' : undefined);
        assert.equal(task.localStatus, 'interrupted');
        if (!mismatch) {
            assert.equal(run.nodeResults[0].failureCategory, 'submission_unknown');
            assert.equal(task.generation, 'unknown');
            assert.equal(task.delivery, outcome);
        }
    }
});

test('the saved canvas blocks replay of unconfirmed image work and projects only public delivery facts', async () => {
    const model = { id: 'm', providerModelId: 'local', providerId: 'p', protocolId: 'openai', modelId: 'gpt-image-1', providerIds: ['p'], taskType: 'image', protocol: 'openai' };
    const provider = { id: 'p', name: 'Site A', endpoint: 'https://relay.invalid', modelAccess: { targets: [] } };
    const url = createImageRequestPlan({ model, provider, settings: {}, prompt: 'boat', inputs: {} }).url;
    const grant = { operation: 'create', url, version: 1, deploymentId: 'd', endpointId: 'create', protocolId: 'openai', authMethod: 'bearer' };
    provider.modelAccess.targets.push(grant, { ...grant, url: provider.endpoint + '/v1/images/edits', endpointId: 'edit' });
    let submissions = 0;
    const transport = createModelTransport(({ action }) => {
        if (action === 'open') submissions++;
        return { error: { code: 'connection', delivery: 'possibly_sent', message: 'Bearer private http://signed.invalid?token=private' } };
    });
    const input = { workflowId: 'w', nodes: [{ id: 'i', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: 'boat' }], connections: [] };
    const run = document => executeSavedWorkflow({ document, nodeIds: ['i'], models: [model], providers: [provider], transport });
    const result = await run(input);
    assert.equal(submissions, 1, JSON.stringify(result.nodeResults));
    assert.equal(result.nodeResults[0].succeeded, false);
    const record = result.document.nodes[0].concurrentRequestStatus;
    assert.match(record?.requests[0].error || '', /Site A.*gpt-image-1.*送达未知/s);
    assert.doesNotMatch(JSON.stringify(result), /private|signed\.invalid|Bearer/);
    const blocked = await run(result.document);
    assert.equal(blocked.nodeResults[0].failureCategory, 'image_recovery_required');
    assert.equal(submissions, 1);
});

test('two saved image requests share execution identity and both retain the failed history commit', async () => {
    const model = { id: 'm', providerModelId: 'local', providerId: 'p', protocolId: 'openai', modelId: 'gpt-image-1', providerIds: ['p'], taskType: 'image', protocol: 'openai' };
    const provider = { id: 'p', endpoint: 'https://relay.invalid', modelAccess: { targets: [] } };
    const url = createImageRequestPlan({ model, provider, settings: {}, prompt: 'boat', inputs: {} }).url;
    const grant = (url, endpointId) => ({ operation: 'create', url, version: 1, deploymentId: 'd', endpointId,
        protocolId: 'openai', authMethod: 'bearer' });
    provider.modelAccess.targets.push(grant(url, 'create'), grant(provider.endpoint + '/v1/images/edits', 'edit'));
    const requests = [], stages = [], pending = new Set();
    const transport = createModelTransport(({ action, data }) => {
        if (action === 'open') {
            requests.push(data);
            pending.add(data.attemptId);
            return { result: { status: 200, headers: {}, diagnosticId: data.attemptId } };
        }
        if (action === 'diagnosticStage') return { result: stages.push(data) };
        if (pending.delete(data.attemptId)) return { result: { chunk: btoa('{"data":[{"b64_json":"YQ=="}]}') } };
        return { result: { done: true } };
    });
    const document = { workflowId: 'w', nodes: [{ id: 'i', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: 'boat',
        generationCount: 2 }], connections: [] };
    const result = await executeSavedWorkflow({ document, nodeIds: ['i'], models: [model], providers: [provider], transport,
        saveMedia: async () => 'media:' + requests.length,
        commitGeneration: async () => { throw Object.assign(new Error('private'), { code: 'history_save_failed' }); } });
    assert.equal(result.nodeResults[0].failureCategory, 'history_save_failed');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].executionId, requests[1].executionId);
    assert.notEqual(requests[0].requestId, requests[1].requestId);
    assert.notEqual(requests[0].attemptId, requests[1].attemptId);
    for (const { attemptId } of requests) {
        assert.deepEqual(stages.filter(s => s.diagnosticId === attemptId).map(s => [s.stage, s.outcome]),
            [['parse', 'ok'], ['save', 'ok'], ['save', 'failed']]);
    }
    assert.doesNotMatch(JSON.stringify(stages), /boat|private|YQ==/);
    assert.doesNotMatch(JSON.stringify(document), /diagnosticId/);
});

test('canvas HTTP and saved MCP bind the same authorized file slot only during execution', async () => {
    const endpoint = 'https://relay.invalid';
    const upload = { url: endpoint + '/upload' };
    const model = { id: 'm', providerModelId: 'local', providerId: 'p', protocolId: 'google', name: 'image', modelId: 'alias', providerIds: ['p'], taskType: 'image', protocol: 'google',
        mediaProfiles: { p: { upload } } };
    const provider = { id: 'p', endpoint, modelAccess: { targets: [] } };
    const target = (operation, url) => ({ operation, url, version: 2, deploymentId: 'd', endpointId: operation, protocolId: 'google', authMethod: 'google' });
    provider.modelAccess.targets.push(target('upload', upload.url));
    const file = { fileImport: { id: 'asset' }, name: 'a.pdf', mimeType: 'application/pdf', version: 'v1', size: 3 };
    const inputs = { fileAttachments: [file] };
    const args = { model, provider, settings: {}, prompt: 'hello', inputs };
    const url = createImageRequestPlan(args).url;
    provider.modelAccess.targets.push(target('create', url));
    const calls = [], budgets = [], chunks = new Map(), stages = [];
    function bridge({ action, data }) {
        if (action === 'diagnosticStage') return { result: stages.push(data) };
        if (action === 'open') {
            calls.push(data.body);
            budgets.push(data.firstByteTimeoutMs);
            const reply = data.body.operation === 'upload' ? { fileUri: 'https://relay.invalid/files/temporary' } :
                { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'YWJj' } }] } }] };
            chunks.set(data.attemptId, btoa(JSON.stringify(reply)));
            return { result: { status: 200, diagnosticId: data.body.operation, headers: { 'content-type': 'application/json' } } };
        }
        const chunk = chunks.get(data.attemptId);
        chunks.delete(data.attemptId);
        return { result: chunk ? { chunk } : { done: true } };
    }
    const plan = createImageRequestPlan(args);
    assert.match(JSON.stringify(plan.preview()), /file:attachment/);
    assert.equal(calls.length, 0);
    const read = async () => 'YWJj';
    const attachments = await plan.readAttachments({ read, fetchRef: async (url, init) => {
        assert.equal(url, '/api/model/bridge');
        return Response.json(bridge(JSON.parse(init.body)));
    } });
    const body = plan.buildBody(attachments);
    const node = { id: 'i', type: 'ImageGenerate', data: { apiConfigId: 'm', providerId: 'p', prompt: 'hello' } };
    const state = { models: [model], providers: [provider], connections: [], nodes: new Map([['i', node]]) };
    const published = [];
    await generateSavedImages(node, inputs, { state, transport: createModelTransport(bridge), readAttachment: read,
        resolveMentions: (_, inputs, prompts) => ({ inputs, prompts }), publishImage: image => published.push(image) });
    assert.deepEqual(calls.map(c => c.operation), ['upload', 'upload', 'create']);
    assert.deepEqual(budgets, [undefined, undefined, 180000]);
    assert.ok(!Object.hasOwn(calls[2].json, 'firstByteTimeoutMs'));
    assert.deepEqual(calls[0], calls[1]);
    assert.deepEqual(calls[2].json.contents, body.contents);
    assert.equal(body.contents[0].parts.at(-1).fileData.fileUri, 'https://relay.invalid/files/temporary');
    assert.equal(published.length, 1);
    assert.ok(stages.some(({ diagnosticId, stage, outcome }) => diagnosticId === 'create' && stage === 'parse' && outcome === 'ok'));
    assert.doesNotMatch(JSON.stringify(stages), /YWJj|hello|relay/);
    assert.equal(file.fileImport.id, 'asset');
});

test('synchronous generation and edits use the same first byte timeout across published image protocols', () => {
    const provider = { id: 'p', endpoint: 'https://relay.invalid' };
    for (const [protocol, inputs, expected] of [
        ['openai', {}, 180000], ['openai', { referenceImages: ['data:image/png;base64,YQ=='] }, 180000],
        ['google', {}, 180000]
    ]) {
        const model = { id: 'm', modelId: 'gpt-image-1', providerIds: ['p'], providerId: 'p',
            providerModelId: 'local', taskType: 'image', protocol, protocolId: protocol };
        const plan = createImageRequestPlan({ model, provider, settings: {}, prompt: 'test', inputs });
        assert.equal(plan.firstByteTimeoutMs, expected);
        if (inputs.referenceImages) assert.equal(plan.edit, true);
    }
});

for (const { protocolId, modelId, path, params, photoPort } of videoCases) {
    test('saved video follows the declared result route for ' + protocolId, async () => {
        const model = { id: 'v', providerModelId: 'local', providerId: 'p', providerIds: ['p'], taskType: 'video',
            protocolId, modelId, protocol: protocolCatalog.get(protocolId).adapter };
        const endpoint = 'https://relay.invalid';
        const targets = [['create', ''], ['poll', '/{taskId}']];
        const kling = protocolId.startsWith('openlux-kling-');
        const link = protocolId !== 'openlux-muse';
        if (!link) targets.push(['download', '/{taskId}/content']);
        const provider = { id: 'p', endpoint, connectionVersion: 1, modelAccess: { targets: targets.map(
            ([operation, suffix]) => ({ operation, deploymentId: 'd', endpointId: operation, protocolId,
                version: 1, url: endpoint + path + suffix, authMethod: 'bearer' })) } };
        const node = { id: 'n', type: 'VideoGenerate', data: { prompt: 'boat', protocolParams: params, apiConfigId: 'v', providerId: 'p' } };
        const calls = [], published = [];
        let url = endpoint + '/clip.webm';
        const webm = Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810242858102', 'hex');
        let nativeVideo = webm;
        let resultResponse = () => new Response(webm, { headers: { 'content-type': 'application/octet-stream' } });
        let chunk;
        const transport = createModelTransport(({ action, data }) => {
            if (action === 'open') {
                const op = data.body.operation;
                calls.push(op);
                const poll = link ? { id: 't', status: 'succeeded', content: { video_url: url } } : { id: 't', status: 'completed' };
                const reply = kling ? klingReply('t', op === 'create' ? null : url) : op === 'create' ? { id: 't' } : poll;
                chunk = op === 'download' ? nativeVideo.toString('base64') : btoa(JSON.stringify(reply));
                return { result: { status: 200, headers: { 'content-type': op === 'download' ? 'video/webm' : 'application/json' } } };
            }
            const result = chunk ? { chunk } : { done: true };
            chunk = null;
            return { result };
        });
        const runVideo = () => generateSavedVideos(node, photoPort ? { [photoPort]: 'https://relay.invalid/image.png' } : {}, {
            state: { models: [model], providers: [provider], connections: [], nodes: new Map([['n', node]]) }, transport,
            resolveMentions: async (_, inputs, prompts) => ({ inputs, prompts }),
            requestProvider: async req => {
                assert.equal(req.url, url);
                assert.deepEqual(req.headers, {});
                calls.push('result');
                return resultResponse();
            },
            publishVideo: result => published.push(result.dataUrl)
        });
        await runVideo();
        assert.deepEqual(calls, ['create', 'poll', link ? 'result' : 'download']);
        assert.equal(node.data.mediaTaskBinding.acquisition, 'completed');
        const expected = ['data:video/webm;base64,' + webm.toString('base64')];
        if (!link) {
            calls.length = 0;
            nativeVideo = Buffer.from('not a video');
            await assert.rejects(runVideo, { failureCategory: 'no_video_in_response' });
            assert.deepEqual(calls, ['create', 'poll', 'download']);
            assert.equal(node.data.mediaTaskBinding.acquisition, 'failed');
            assert.deepEqual(published, expected);
        } else {
            calls.length = 0;
            resultResponse = () => new Response(webm, { headers: { 'content-type': 'video/webm' } });
            await runVideo();
            assert.deepEqual(calls, ['create', 'poll', 'result']);
            expected.push(expected[0]);

            for (const [body, type] of [
                ['upstream error', 'video/webm'],
                [Buffer.from('000000146674797061766966000000006d696631000000086d646174', 'hex'), 'image/avif'],
                [Buffer.from('00000014667479704d3441200000000069736f6d000000086d646174', 'hex'), 'application/octet-stream'],
                [webm.subarray(0, 4), 'video/webm']
            ]) {
                calls.length = 0;
                resultResponse = () => new Response(body, { headers: { 'content-type': type } });
                await assert.rejects(runVideo, { failureCategory: 'no_video_in_response' });
                assert.deepEqual(calls, ['create', 'poll', 'result']);
                assert.equal(node.data.mediaTaskBinding.acquisition, 'failed');
                assert.deepEqual(published, expected);
            }
            for (url of ['https://other.invalid/clip.webm', 'https://user@relay.invalid/clip.webm']) {
                calls.length = 0;
                await assert.rejects(runVideo, { failureCategory: 'provider_target_rejected' });
                assert.deepEqual(calls, ['create', 'poll']);
            }
        }
        assert.deepEqual(published, expected);
    });
}
