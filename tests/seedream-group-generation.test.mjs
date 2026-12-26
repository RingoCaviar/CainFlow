import assert from 'node:assert/strict';
import test from 'node:test';
import { archivedSeedreamBody, seedreamDelivery } from './fixtures/model-api/seedream.mjs';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';

const model = { id: 'm', modelId: 'doubao-seedream-4-0-260415', taskType: 'image', protocol: 'seedream', providerIds: ['p'] };
const params = { sequential_image_generation: 'auto', max_images: '5' };
const groupBody = (options = params) => archivedSeedreamBody(model, options, [], '', '组图');

test('a stored group response retains all successful originals in order, its failed member and usage', async () => {
    const body = groupBody();
    assert.equal(body.sequential_image_generation, 'auto');
    assert.equal(body.sequential_image_generation_options.max_images, 5);
    const delivery = seedreamDelivery(model);
    await delivery.consume(Response.json({ usage: { generated_images: 2 }, data: [
        { b64_json: 'YQ==' }, { error: { code: 'Rejected', message: 'unavailable' } }, { b64_json: 'Yg==' }
    ] }), body);
    assert.deepEqual(delivery.stored, ['media:YQ==', 'media:Yg==']);
    assert.deepEqual(delivery.members.map(item => item.metadata.image_index), [0, 2]);
    assert.deepEqual(delivery.members[0].metadata.group.errors, [{ image_index: 1, code: 'Rejected', message: 'unavailable' }]);
    assert.equal(delivery.members[1].metadata.usage.generated_images, 2);
});

test('4.0 encodes text, ordered references and single-stream mode while 5.x omits 4.0 options', () => {
    const request = (modelId, values, images) => archivedSeedreamBody({ ...model, modelId }, values, images, '', '组图');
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
    const delivery = seedreamDelivery(model);
    let reads = 0;
    await delivery.consume(Response.json({ data: [{ b64_json: 'YQ==' }, { url: 'https://img.example.test/expired' }] }),
        groupBody(), () => { reads++; throw Error('expired'); });
    assert.equal(reads, 1);
    assert.deepEqual(delivery.stored, ['media:YQ==']);
    assert.equal(delivery.members[0].metadata.group.errors[0].code, 'image_unavailable');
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
    const delivery = seedreamDelivery(model);
    const body = groupBody({ ...params, stream: 'true' });
    assert.equal(body.stream, true);
    for (let run = 0; run < 2; run++) {
        await delivery.consume(sse([success(2, 'Yw=='), failed, success(0, 'YQ=='), success(2, 'Yw=='), completed]), body);
    }
    assert.equal(delivery.stored.length, 4);
    assert.deepEqual(delivery.members.map(item => item.asset), ['media:YQ==','media:Yw==','media:YQ==','media:Yw==']);
    assert.deepEqual(delivery.members.map(item => item.metadata.group.requestIndex), [0, 0, 1, 1]);
    assert.equal(delivery.members[2].metadata.group.errors[0].message, '未通过审核');
    assert.equal(delivery.members[0].metadata.group.completed, true);
});

test('interrupted SSE keeps received members and marks the result ineligible for publication', async () => {
    for (const tail of [[], [{ type: 'error', error: { code: 'Service', message: '失去连接' } }]]) {
        const delivery = seedreamDelivery(model);
        await assert.rejects(delivery.consume(sse([success(2, 'YQ=='), ...tail]), groupBody({ ...params, stream: 'true' })), error => {
            assert.equal(error.seedreamReport.result.items[0].index, 2);
            assert.equal(error.seedreamReport.result.publish, false);
            return true;
        });
        assert.deepEqual(delivery.stored, ['media:YQ==']);
        assert.equal(delivery.members.length, 1);
        assert.equal(delivery.members[0].metadata.group.completed, false);
        assert.match(delivery.members[0].metadata.group.failure, /中断|失去连接/);
    }
});

test('an entirely failed group preserves its error report and usage without saving replacements', async () => {
    const delivery = seedreamDelivery(model);
    const response = Response.json({ data: [{ error: { code: 'failed', message: '拒绝' } }] });
    await assert.rejects(delivery.consume(response, groupBody()), error => {
        const report = error.seedreamReport;
        assert.equal(report.completed, true);
        assert.deepEqual(report.errors, [{ image_index: 0, code: 'failed', message: '拒绝' }]);
        return true;
    });
    const stream = sse([failed, { ...completed, usage: { generated_images: 0 } }]);
    await assert.rejects(delivery.consume(stream, groupBody({ ...params, stream: 'true' })), error => {
        assert.equal(error.seedreamReport.status, 'failed');
        assert.deepEqual(error.seedreamReport.usage, { generated_images: 0 });
        assert.equal(error.seedreamReport.errors[0].code, failed.error.code);
        return true;
    });
    assert.deepEqual(delivery.stored, []);
    for (const max_images of [0, 16, 2.5]) assert.throws(() => groupBody({ ...params, max_images }), /1–15/);
});

test('a saved canvas pending protocol selection preserves prior assets and never reissues the legacy group', async () => {
    const prior = { mediaAssetKeys: ['media:older'], imageCount: 1, seedreamResults: [{ model: 'old' }] };
    const document = { workflowId: 'workflow', nodes: [{ id: 'g', type: 'ImageGenerate', apiConfigId: 'm',
        prompt: '一组图', protocolParams: params, ...prior }], connections: [] };
    let creates = 0;
    const result = await executeSavedWorkflow({ document, nodeIds: ['g'], models: [model],
        providers: [{ id: 'p', endpoint: 'https://ark.test', apikey: 'test' }],
        requestProvider: () => { creates++; }, saveMedia: () => assert.fail('no replacement asset expected') });
    assert.equal(creates, 0);
    assert.equal(result.outcome, 'failed');
    assert.deepEqual(result.document.nodes[0].mediaAssetKeys, prior.mediaAssetKeys);
    assert.deepEqual(result.document.nodes[0].seedreamResults, prior.seedreamResults);
});
