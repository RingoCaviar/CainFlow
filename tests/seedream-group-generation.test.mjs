import assert from 'node:assert/strict';
import test from 'node:test';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';

const model = { id: 'm', modelId: 'doubao-seedream-4-0-260415', taskType: 'image', protocol: 'seedream', providerIds: ['p'] };
const params = { sequential_image_generation: 'auto', max_images: '5' };
function savedGroup(requestProvider, options = {}) {
    const media = [];
    return executeSavedWorkflow({
        document: { workflowId: 'workflow', nodes: [{ id: 'g', type: 'ImageGenerate', apiConfigId: 'm',
            prompt: '一组图', protocolParams: params, ...options }], connections: [] },
        nodeIds: ['g'], models: [model], providers: [{ id: 'p', endpoint: 'https://ark.test', apikey: 'test' }],
        requestProvider, saveMedia: async image => { media.push(image); return 'media:' + image.split(',')[1]; }
    });
}
test('a saved canvas preserves successful group members in order and retains the failed member and usage', async () => {
    let calls = 0;
    const result = await savedGroup(async ({ body }) => {
        calls++;
        assert.equal(JSON.parse(body).sequential_image_generation, 'auto');
        assert.equal(JSON.parse(body).sequential_image_generation_options.max_images, 5);
        return Response.json({ usage: { generated_images: 2 }, data: [
            { b64_json: 'YQ==' }, { error: { code: 'Rejected', message: 'unavailable' } }, { b64_json: 'Yg==' }
        ] });
    });
    assert.equal(calls, 1);
    assert.equal(result.outcome, 'completed', JSON.stringify(result.nodeResults));
    const node = result.document.nodes[0];
    assert.deepEqual(node.mediaAssetKeys, ['media:YQ==', 'media:Yg==']);
    assert.deepEqual(node.seedreamResults.map(item => item.image_index), [0, 2]);
    assert.deepEqual(node.seedreamResults[0].group.errors, [{ image_index: 1, code: 'Rejected', message: 'unavailable' }]);
    assert.equal(node.seedreamResults[1].usage.generated_images, 2);
});

test('4.0 preview matches the text, ordered reference and single-stream encodings; 5.x omits all 4.0 options', () => {
    const provider = { endpoint: 'https://ark.example.test', apikey: 'test' };
    const request = (modelId, protocolParams, referenceImages) => {
        const plan = createImageRequestPlan({ model: { ...model, modelId }, provider, prompt: '组图', settings: { protocolParams },
            inputs: { referenceImages } });
        assert.deepEqual(plan.preview().requestBody, plan.buildBody());
        return plan.buildBody();
    };
    const first = 'https://img.example.test/first', second = 'https://img.example.test/second';
    for (const references of [[], [first], [first, second]]) {
        const body = request(model.modelId, { ...params, max_images: 15 }, references);
        assert.equal(body.sequential_image_generation_options.max_images, 15);
        assert.deepEqual(body.image, references.length > 1 ? references : references[0]);
    }
    const single = request(model.modelId, { sequential_image_generation: 'disabled', stream: true, max_images: 15 }, []);
    assert.equal(single.stream, true);
    assert.ok(!('sequential_image_generation_options' in single));
    assert.equal(request(model.modelId, { ...params, max_images: 1, stream: false }, []).stream, false);
    const newer = request('doubao-seedream-5-5-261028', { ...params, stream: true }, []);
    for (const key of ['sequential_image_generation', 'sequential_image_generation_options', 'stream']) assert.ok(!(key in newer));
});

test('an unavailable temporary group URL preserves the other downloaded member', async () => {
    const result = await savedGroup(({ method }) => method === 'GET' ? new Response('', { status: 404 })
        : Response.json({ data: [{ b64_json: 'YQ==' }, { url: 'https://img.example.test/expired' }] }));
    assert.equal(result.outcome, 'completed');
    const n = result.document.nodes[0];
    assert.deepEqual(n.mediaAssetKeys, ['media:YQ==']);
    assert.equal(n.seedreamResults[0].group.errors[0].code, 'image_unavailable');
});

function sse(parts) {
    return new Response(new ReadableStream({
        start(controller) {
            const bytes = new TextEncoder().encode(parts.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''));
            for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
            controller.close();
        }
    }), { headers: { 'content-type': 'text/event-stream' } });
}
const success = (image_index, b64_json) => ({ type: 'image_generation.partial_succeeded', image_index, b64_json });
const failed = { type: 'image_generation.partial_failed', image_index: 1, error: { code: 'Unsafe', message: '未通过审核' } };
const completed = { type: 'image_generation.completed', usage: { generated_images: 2 } };

test('split SSE frames across two runs preserve upstream order, usage and only store each successful member once', async () => {
    let calls = 0;
    const result = await savedGroup(async ({ body }) => {
        calls++;
        assert.equal(JSON.parse(body).stream, true);
        return sse([success(2, 'Yw=='), failed, success(0, 'YQ=='), success(2, 'Yw=='), completed]);
    }, { generationCount: 2, protocolParams: { ...params, stream: 'true' } });
    assert.equal(result.outcome, 'completed');
    assert.equal(calls, 2);
    const n = result.document.nodes[0];
    assert.deepEqual(n.mediaAssetKeys, ['media:YQ==','media:Yw==','media:YQ==','media:Yw==']);
    assert.deepEqual(n.seedreamResults.map(item => item.group.requestIndex), [0, 0, 1, 1]);
    assert.equal(n.seedreamResults[2].group.errors[0].message, '未通过审核');
    assert.equal(n.seedreamResults[0].group.completed, true);
});

test('interrupted SSE keeps received members and does not submit another request', async () => {
    for (const tail of [[], [{ type: 'error', error: { code: 'Service', message: '失去连接' } }]]) {
        let calls = 0;
        const result = await savedGroup(() => { calls++; return sse([success(0, 'YQ=='), ...tail]); },
            { protocolParams: { ...params, stream: 'true' } });
        assert.equal(calls, 1);
        assert.equal(result.outcome, 'failed');
        const n = result.document.nodes[0];
        assert.deepEqual(n.mediaAssetKeys, ['media:YQ==']);
        assert.deepEqual(result.nodeResults[0].mediaAssetKeys, n.mediaAssetKeys);
        assert.equal(result.nodeResults[0].images.length, 1);
        assert.equal(n.seedreamResults[0].group.completed, false);
        assert.match(n.seedreamResults[0].group.failure, /中断|失去连接/);
    }
});

test('an interrupted replacement retains last formal output, stages new members and blocks downstream', async () => {
    const result = await savedGroup(() => sse([success(2, 'YQ==')]), {
        protocolParams: { ...params, stream: 'true' }, mediaAssetKeys: ['media:previous'], imageCount: 1
    });
    assert.equal(result.outcome, 'failed');
    assert.deepEqual(result.document.nodes[0].mediaAssetKeys, ['media:previous']);
    assert.equal(result.document.nodes[0].seedreamLastFailure.result.items[0].index, 2);
    assert.equal(result.document.nodes[0].seedreamLastFailure.result.publish, false);
    assert.deepEqual(result.nodeResults[0].mediaAssetKeys, ['media:YQ==']);
});

test('an entirely failed group preserves the prior result; illegal limits issue zero requests', async () => {
    const prior = { mediaAssetKeys: ['media:older'], imageCount: 1, seedreamResults: [{ model: 'old' }] };
    const result = await savedGroup(() => Response.json({ data: [{ error: { code: 'failed', message: '拒绝' } }] }), prior);
    assert.equal(result.outcome, 'failed');
    assert.deepEqual(result.document.nodes[0].mediaAssetKeys, prior.mediaAssetKeys);
    assert.deepEqual(result.document.nodes[0].seedreamResults, prior.seedreamResults);
    const report = result.document.nodes[0].seedreamLastFailure;
    assert.equal(report.completed, true);
    assert.deepEqual(report.errors, [{ image_index: 0, code: 'failed', message: '拒绝' }]);
    const streamed = await savedGroup(() => sse([failed, { ...completed, usage: { generated_images: 0 } }]),
        { ...prior, protocolParams: { ...params, stream: 'true' } });
    const lost = streamed.document.nodes[0].seedreamLastFailure;
    assert.equal(lost.status, 'failed');
    assert.deepEqual(lost.usage, { generated_images: 0 });
    assert.equal(lost.errors[0].code, failed.error.code);
    for (const max_images of [0, 16, 2.5]) {
        let calls = 0;
        const attempt = await savedGroup(() => { calls++; }, { protocolParams: { ...params, max_images } });
        assert.equal(attempt.outcome, 'failed');
        assert.equal(calls, 0);
    }
});
