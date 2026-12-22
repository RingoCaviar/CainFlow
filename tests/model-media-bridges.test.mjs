import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelTransport } from '../js/features/model-api/index.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { generateSavedImages } from '../js/features/canvas-mcp/saved-canvas-provider-execution.js';

test('canvas HTTP and saved MCP bind the same authorized file slot only during execution', async () => {
    const endpoint = 'https://relay.invalid';
    const upload = { url: endpoint + '/upload' };
    const model = { id: 'm', name: 'image', modelId: 'alias', providerIds: ['p'], taskType: 'image', protocol: 'google',
        mediaProfiles: { p: { upload } } };
    const provider = { id: 'p', endpoint, modelAccess: { targets: [] } };
    const target = (operation, url) => ({ operation, url, version: 2, deploymentId: 'd', endpointId: operation, protocolId: 'google' });
    provider.modelAccess.targets.push(target('upload', upload.url));
    const file = { fileImport: { id: 'asset' }, name: 'a.pdf', mimeType: 'application/pdf', version: 'v1', size: 3 };
    const inputs = { fileAttachments: [file] };
    const args = { model, provider, settings: {}, prompt: 'hello', inputs };
    const url = createImageRequestPlan(args).url;
    provider.modelAccess.targets.push(target('create', url));
    const calls = [], budgets = [], chunks = new Map();
    function bridge({ action, data }) {
        if (action === 'open') {
            calls.push(data.body);
            budgets.push(data.firstByteTimeoutMs);
            const reply = data.body.operation === 'upload' ? { fileUri: 'https://relay.invalid/files/temporary' } :
                { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'YWJj' } }] } }] };
            chunks.set(data.attemptId, btoa(JSON.stringify(reply)));
            return { result: { status: 200, headers: { 'content-type': 'application/json' } } };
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
    assert.equal(file.fileImport.id, 'asset');
});

test('generation and edit wait for synchronous results, async submission retains the default', () => {
    const provider = { id: 'p', endpoint: 'https://relay.invalid' };
    for (const [protocol, inputs, expected] of [
        ['openai', {}, 180000], ['openai', { referenceImages: ['data:image/png;base64,YQ=='] }, 180000],
        ['newapi-image-async', {}, undefined]
    ]) {
        const model = { id: 'm', modelId: 'gpt-image-1', providerIds: ['p'], taskType: 'image', protocol };
        const plan = createImageRequestPlan({ model, provider, settings: {}, prompt: 'test', inputs });
        assert.equal(plan.firstByteTimeoutMs, expected);
        if (inputs.referenceImages) assert.equal(plan.edit, true);
    }
});
