import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateMediaResult, createMediaDelivery } from '../js/features/model-api/index.js';
import { consumeSeedreamResults, createSeedreamRunResults } from '../js/features/execution/seedream-group-response.js';
import { deliverImage, resetImageDeliveries, resumeImageDelivery } from '../js/features/execution/image-delivery.js';

const members = [2, 0, 2, 1, 3].map(index => ({ index, status: index % 2 ? 'failed' : 'success' }));
const group = { requestId: 'r', terminal: 'completed', members };
test('partial media delivery requires normal termination and retains original positions', () => {
    const normal = aggregateMediaResult(group);
    assert.equal(normal.publish, true);
    assert.deepEqual(normal.items.map(i => i.id), ['r/0','r/1','r/2','r/3']);
    assert.equal(aggregateMediaResult({ ...group, expected: 4 }).publish, false);
    assert.equal(aggregateMediaResult({ ...group, minimum: 3 }).publish, false);
    assert.equal(aggregateMediaResult({ ...group, policy: 'allowPartial', requiredIndexes: [1] }).publish, false);
    for (const terminal of ['cancelled','interrupted','receiving']) {
        const run = aggregateMediaResult({ ...group, terminal, expected: 4, members: members.slice(0,-1) });
        assert.equal(run.publish, false);
        assert.equal(run.items[3].status, 'unknown');
        assert.equal(aggregateMediaResult({ ...group, terminal, members: members.slice(0,-1) }).items.length, 3);
    }
});

test('normal JSON uses actual indexes, fixed policy blocks downstream even after saving successes', async () => {
    const updates = [];
    const response = Response.json({ data: [{ image_index: 2, b64_json: 'YQ==' }, { image_index: 1, error: { code: 'bad' } }] });
    await assert.rejects(consumeSeedreamResults(response, { sequential_image_generation: 'auto' }, {
        delivery: { expected: 3 }, resolveImage: item => item.b64_json, onUpdate: members => updates.push(members)
    }), /交付要求/);
    assert.equal(updates[0][0].metadata.image_index, 2);
    assert.deepEqual(updates[0][0].metadata.group.result.items.map(i => i.status), ['unknown', 'failed', 'success']);
});

test('a grouped response never stores a signed media location in a failure report', async () => {
    const response = Response.json({ data: [{ error: { code: 'upstream', message: 'https://private.invalid/x?sig=fixture' } }] });
    let failure;
    await assert.rejects(consumeSeedreamResults(response, {}, { onFailure: report => { failure = report; } }));
    assert.equal(failure.errors[0].code, 'upstream');
    assert.doesNotMatch(JSON.stringify(failure), /private\.invalid|sig=fixture/);
});

test('delivery retries a failed save or publish independently and shares simultaneous recovery', async () => {
    let downloads = 0, saves = 0, commits = 0;
    const item = createMediaDelivery({
        acquire: () => ++downloads, save: () => { if (!saves++) throw Error('disk'); return 'asset'; },
        publish: key => { if (!commits++) throw Error('revision'); return key; }
    });
    await assert.rejects(item.resume(), { deliveryStage: 'save' });
    await assert.rejects(item.resume(), { deliveryStage: 'publish' });
    assert.deepEqual(await Promise.all([item.resume(), item.resume()]), ['asset','asset']);
    assert.deepEqual([downloads,saves,commits], [1,2,2]);
});

test('retrying a canvas download never submits generation and cannot use a previous batch', async () => {
    const node = {};
    let calls = 0;
    const steps = { acquire() { if (!calls++) throw Error('network'); return 'pixels'; },
        save: image => image, publish: image => ({ image }) };
    await assert.rejects(deliverImage(node, 4, steps), { deliveryStage: 'acquire' });
    assert.deepEqual(await resumeImageDelivery(node, 4), { image: 'pixels' });
    resetImageDeliveries(node);
    await assert.rejects(resumeImageDelivery(node, 4), /临时结果已失效/);
});

test('a late download failure cannot replace the recovery for the next batch at the same index', async () => {
    const node = { id: 'same', deliveryBatchId: 'old' };
    const gate = Promise.withResolvers();
    function steps(first, value) {
        let initial = true;
        return {
            acquire() {
                if (!initial) return value;
                initial = false;
                return first();
            },
            save: image => image,
            publish: image => image
        };
    }
    const delayed = deliverImage(node, 0, steps(() => gate.promise, 'expired'));
    resetImageDeliveries(node);
    node.deliveryBatchId = 'current';
    await assert.rejects(deliverImage(node, 0, steps(() => { throw new Error('offline'); }, 'current')));
    gate.reject(new Error('late'));
    await assert.rejects(delayed);
    assert.equal(await resumeImageDelivery(node, 0), 'current');
});

for (const stage of ['save', 'publish']) test(`a completed image group reports its unfinished local ${stage} step`, async () => {
    const run = createSeedreamRunResults(async () => {
        if (stage === 'save') throw Error('disk');
        return 'media:stored';
    }, async () => { throw Error('history'); });
    const response = Response.json({ data: [{ image_index: 0, b64_json: 'YQ==' }] });
    await assert.rejects(consumeSeedreamResults(response, {}, {
        ...run.beginRequest(), resolveImage: item => item.b64_json
    }), { deliveryStage: stage });
});

test('a resumed download completing after a replacement cannot consume the new result', async () => {
    const node = { id: 'same', deliveryBatchId: 'before' };
    const ready = Promise.withResolvers();
    async function recover(late) {
        let attempt = 0;
        await assert.rejects(deliverImage(node, 0, {
            acquire() {
                if (!attempt++) throw new Error('offline');
                return late;
            },
            save: data => data, publish: data => data
        }));
    }
    await recover(ready.promise);
    const late = resumeImageDelivery(node, 0);
    resetImageDeliveries(node);
    node.deliveryBatchId = 'after';
    await recover('latest');
    ready.resolve('stale');
    await assert.rejects(late, /临时结果已失效/);
    assert.equal(await resumeImageDelivery(node, 0), 'latest');
});
