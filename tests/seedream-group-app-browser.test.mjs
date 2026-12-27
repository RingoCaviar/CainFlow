import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { archivedSeedreamBody, seedreamDelivery } from './fixtures/model-api/seedream.mjs';
import { archivedMembers, editAndReopen, runWithoutProtocol, savedSession, withArchivedImages } from './helpers/archived-image-browser.mjs';

const model = { id: 'm', modelId: 'doubao-seedream-4-0-260415', protocol: 'seedream', taskType: 'image', providerIds: ['p'] };
function groupSession(protocolParams, result) {
    return { models: [model], providers: [{ id: 'p', name: '方舟', endpoint: 'https://ark.invalid', apikey: 'test' }],
        nodes: [{ id: 'g', type: 'ImageGenerate', x: 50, y: 50, apiConfigId: 'm', providerId: 'p', prompt: '组图',
            protocolParams, ...result }], connections: [] };
}

test('an archived failed Seedream group reopens with final usage and each member error', { timeout: 60000 }, async () => {
    const params = { sequential_image_generation: 'auto', max_images: 2 };
    const delivery = seedreamDelivery(model);
    const response = Response.json({ data: [{ error: { code: 'Rejected', message: '图片审核失败' } }],
        usage: { generated_images: 0 } }, { headers: { 'x-request-id': 'all-failed' } });
    let seedreamLastFailure;
    await assert.rejects(delivery.consume(response, archivedSeedreamBody(model, params, [], '', '组图')), error => {
        seedreamLastFailure = error.seedreamReport;
        return seedreamLastFailure?.completed === true;
    });
    assert.deepEqual(delivery.stored, []);
    await withArchivedImages(() => groupSession(params, { seedreamLastFailure }), async app => {
        const saved = await editAndReopen(app, 'g');
        assert.equal(saved.nodes[0].seedreamLastFailure.status, 'failed');
        const button = '#g-image-results:not([hidden]) details summary';
        await app.waitFor(`document.querySelector('${button}')?.textContent.includes('最近请求')`);
        await app.evaluate(`document.querySelector('${button}').click()`);
        const details = await app.evaluate("document.querySelector('#g-image-results').innerText");
        for (const expected of ['已收到终态', '成员 1', 'Rejected', '图片审核失败', 'generated_images', 'all-failed']) {
            assert.ok(details.includes(expected), expected);
        }
        await runWithoutProtocol(app);
        const after = (await app.evaluate(savedSession)).nodes[0];
        assert.deepEqual(after.seedreamLastFailure, saved.nodes[0].seedreamLastFailure);
        assert.ok(!after.mediaAssetKeys?.length);
    });
});

test('an archived mixed group keeps both ordered originals and a cancelled replacement without a new request', { timeout: 60000 }, async () => {
    const red = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const blue = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));
    const params = { sequential_image_generation: 'auto', max_images: 4, stream: 'true' };
    const body = archivedSeedreamBody(model, params, [], '', '组图');
    assert.equal(body.stream, true);
    assert.equal(body.sequential_image_generation_options.max_images, 4);
    const success = (image_index, bytes) => ({ type: 'image_generation.partial_succeeded', image_index,
        b64_json: bytes.toString('base64'), output_format: 'png' });
    const events = [success(2, blue), success(2, blue),
        { type: 'image_generation.partial_failed', image_index: 1, error: { code: 'Rejected', message: 'member unavailable' } },
        success(0, red), { type: 'image_generation.completed', usage: { generated_images: 2 } }];
    const delivery = seedreamDelivery(model);
    await delivery.consume(new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
        { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'series-1' } }), body);
    assert.equal(delivery.stored.length, 2, 'duplicate events do not create additional files');
    const seedreamLastFailure = { status: 'cancelled', completed: false, failure: '已停止', errors: [], requestId: 'series-2' };
    await withArchivedImages(async baseUrl => groupSession(params, { ...await archivedMembers(baseUrl, delivery.members), seedreamLastFailure }), async app => {
        const before = (await editAndReopen(app, 'g')).nodes[0];
        assert.deepEqual(before.seedreamResults.map(item => item.image_index), [0, 2]);
        assert.equal(before.seedreamResults[0].group.errors[0].code, 'Rejected');
        assert.equal(before.seedreamResults[0].group.completed, true);
        assert.equal(before.seedreamResults[0].usage.generated_images, 2);
        await app.waitFor("document.querySelector('#g-image-results:not([hidden]) .image-node-result-preview img[src]')");
        assert.match(await app.evaluate("document.querySelector('#g-image-results').textContent"), /部分失败.*Rejected/);
        await runWithoutProtocol(app);
        const after = (await app.evaluate(savedSession)).nodes[0];
        assert.deepEqual(after.mediaAssetKeys, before.mediaAssetKeys);
        assert.deepEqual(after.seedreamResults, before.seedreamResults);
        assert.deepEqual(after.seedreamLastFailure, seedreamLastFailure);
        assert.equal(after.mediaAssetKeys.length, 2);
        for (const [i, key] of after.mediaAssetKeys.entries()) {
            const response = await fetch(app.server.baseUrl + '/api/storage/assets/' + encodeURIComponent(key));
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), [red, blue][i]);
        }
    });
});
