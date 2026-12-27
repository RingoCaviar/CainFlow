import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { archivedSeedreamBody, seedreamDelivery } from './fixtures/model-api/seedream.mjs';
import { editAndReopen, runWithoutProtocol, savedSession, storePng, withArchivedImages } from './helpers/archived-image-browser.mjs';
import { getProtocolSnapshot } from '../js/features/execution/protocols/index.js';
import { buildUrlFromTemplate } from '../js/features/execution/protocols/request-builder.js';
import { extractImageResult } from '../js/features/execution/provider-request-utils.js';
import { seedreamResultMetadata } from '../js/features/execution/seedream.js';
import { classifyProviderError } from '../js/services/api-client.js';

const provider = { id: 'p', name: '模拟方舟', endpoint: 'https://ark.invalid', apikey: 'test' };
const ark = { protocol: 'seedream', taskType: 'image', providerIds: ['p'] };
const source = { ...ark, id: 'image', name: '方舟', modelId: 'ep-canvas', seedreamModelId: 'doubao-seedream-5-5-261028' };
const edit = { ...ark, id: 'legacy', name: '方舟 5.0', modelId: 'doubao-seedream-5-0-260128' };
const four = { ...ark, id: 'four', name: '方舟 4.0', modelId: 'doubao-seedream-4-0-260415' };
const sourceParams = { watermark: 'false' };
const editParams = { response_format: 'b64_json' };

test('archived Seedream single-image exchanges retain request options and classify failures without replacing the original', async () => {
    const snapshot = getProtocolSnapshot('seedream');
    const url = buildUrlFromTemplate(snapshot, { apiConfig: provider, modelConfig: source, taskType: 'image' });
    assert.equal(url, 'https://ark.invalid/api/v3/images/generations');
    assert.deepEqual(snapshot.authentication, { location: 'header', field: 'Authorization', template: 'Bearer {apikey}' });
    assert.equal(snapshot.requestEncoding, 'json');
    const body = archivedSeedreamBody(source, sourceParams, [], '1.5K', '画一朵花');
    assert.equal(body.model, 'ep-canvas');
    assert.equal(body.watermark, false);
    assert.equal(body.size, '1.5K');
    const older = archivedSeedreamBody(four, { watermark: 'true' }, [], '4K', '画一朵花');
    assert.equal(older.watermark, true);
    assert.equal(older.size, '4K');

    const delivery = seedreamDelivery(source);
    const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    await delivery.consume(Response.json({ data: [{ b64_json: png, output_format: 'png' }] }), body);
    const original = structuredClone(delivery.members);
    assert.equal(original.length, 1);
    const downstream = archivedSeedreamBody(edit, editParams, [original[0].image], '3K', '改为蓝色');
    assert.equal(downstream.image, 'data:image/png;base64,' + png);
    assert.equal(downstream.model, 'doubao-seedream-5-0-260128');
    assert.equal(downstream.size, '3K');
    assert.equal(downstream.response_format, 'b64_json');
    for (const [status, message, title] of [
        [403, '模型未开通', '被禁止访问'], [429, 'Rate limit', '请求过于频繁或额度不足'], [500, 'Server error', 'API 请求失败']
    ]) {
        const response = Response.json({ error: { code: String(status), message } }, { status });
        assert.equal(classifyProviderError(status, await response.clone().text()).title, title);
        await assert.rejects(delivery.consume(response, body), error => {
            assert.equal(error.seedreamReport.status, 'failed');
            assert.equal(error.message, status + ' · ' + message);
            return true;
        });
        assert.deepEqual(delivery.members, original);
        assert.equal(delivery.stored.length, 1);
    }
});

async function singleResult(baseUrl, model, bytes, requestId) {
    const response = Response.json({ model: model.seedreamModelId || model.modelId, created: 42, usage: { generated_images: 1 },
        data: [{ b64_json: bytes.toString('base64'), output_format: 'png', size: '1536x1536' }] },
        { headers: { 'x-request-id': requestId } });
    const payload = await response.json();
    const image = extractImageResult(provider, payload, model);
    assert.equal(image.dataUrl, 'data:image/png;base64,' + bytes.toString('base64'));
    const key = await storePng(baseUrl, model.id, Buffer.from(image.dataUrl.split(',')[1], 'base64'));
    return { mediaAssetKeys: [key], imageCount: 1, seedreamResults: [seedreamResultMetadata(payload, response.headers)] };
}

test('archived Seedream originals, drafts and downstream references survive a save and a blocked rerun', { timeout: 90000 }, async () => {
    const red = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const blue = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));
    await withArchivedImages(async baseUrl => ({
        models: [source, edit, four], providers: [provider],
        nodes: [
            { id: 'source', type: 'ImageGenerate', apiConfigId: 'image', providerId: 'p', x: 80, y: 90,
                prompt: '画一朵花', resolution: '1.5K', protocolParams: sourceParams,
                ...await singleResult(baseUrl, source, red, 'local-request') },
            { id: 'edit', type: 'ImageGenerate', apiConfigId: 'legacy', providerId: 'p', x: 560, y: 90,
                prompt: '改为蓝色', resolution: '3K', protocolParams: editParams,
                ...await singleResult(baseUrl, edit, blue, 'local-edit') },
            { id: 'older', type: 'ImageGenerate', apiConfigId: 'four', providerId: 'p', x: 80, y: 640,
                prompt: '旧版草稿', resolution: '1K', protocolParams: { watermark: 'false' } }
        ],
        connections: [{ id: 'reuse', from: { nodeId: 'source', port: 'image' },
            to: { nodeId: 'edit', port: 'referenceImages' }, type: 'image', order: 0 }]
    }), async app => {
        // Unpublished models can still be read on their existing nodes, but cannot be selected for a new request.
        const readDraft = id => app.evaluate(`['apiconfig', 'resolution', 'param-watermark'].map(suffix =>
            document.getElementById(${JSON.stringify(id)} + '-' + suffix).value)`);
        assert.deepEqual(await readDraft('source'), ['image', '1.5K', 'false']);
        assert.deepEqual(await readDraft('older'), ['four', '1K', 'false']);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#source-apiconfig option[value=four]'))"), false);
        await app.evaluate(`(() => {
            for (const [suffix, value] of [['resolution', '4K'], ['param-watermark', 'true']]) {
                const field = document.getElementById('older-' + suffix);
                field.value = value;
                field.dispatchEvent(new Event('change', { bubbles: true }));
            }
        })()`);
        const checkDrafts = async () => {
            assert.deepEqual(await readDraft('source'), ['image', '1.5K', 'false']);
            assert.deepEqual(await readDraft('older'), ['four', '4K', 'true']);
        };
        await checkDrafts();
        const saved = await editAndReopen(app, 'source');
        await checkDrafts();
        const first = saved.nodes.find(n => n.id === 'source');
        const next = saved.nodes.find(n => n.id === 'edit');
        assert.equal(first.resolution, '1.5K');
        assert.equal(first.protocolParams.watermark, 'false');
        assert.equal(next.resolution, '3K');
        assert.equal(next.protocolParams.response_format, 'b64_json');
        assert.equal(first.seedreamResults[0].requestId, 'local-request');
        assert.equal(next.seedreamResults[0].requestId, 'local-edit');
        assert.deepEqual(first.seedreamResults[0].usage, { generated_images: 1 });
        assert.equal(first.seedreamResults[0].model, source.seedreamModelId);
        assert.equal(first.seedreamResults[0].size, '1536x1536');
        await app.waitFor("document.querySelector('#source-image-results .image-node-result-preview img[src]')");
        await app.waitFor("document.querySelector('#edit-reference-sources .image-reference-thumbnail[data-source-image-index]:not(:disabled)')");
        await runWithoutProtocol(app);
        await checkDrafts();
        const after = await app.evaluate(savedSession);
        assert.equal(after.connections.find(edge => edge.to.nodeId === 'edit').from.nodeId, 'source');
        for (const [before, bytes] of [[first, red], [next, blue]]) {
            const node = after.nodes.find(n => n.id === before.id);
            assert.equal(node.apiConfigId, before.apiConfigId);
            assert.equal(node.resolution, before.resolution);
            assert.deepEqual(node.protocolParams, before.protocolParams);
            assert.deepEqual(node.mediaAssetKeys, before.mediaAssetKeys);
            assert.deepEqual(node.seedreamResults, before.seedreamResults);
            assert.equal(node.mediaAssetKeys.length, 1);
            const response = await fetch(app.server.baseUrl + '/api/storage/assets/' + encodeURIComponent(node.mediaAssetKeys[0]));
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
        }
    });
});
