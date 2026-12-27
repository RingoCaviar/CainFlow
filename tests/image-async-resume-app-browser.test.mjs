import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stopMediaTask, submitTask } from '../js/features/model-api/index.js';
import { reloadAppBrowser } from './helpers/app-browser.mjs';
import { editAndReopen, savedSession, storePng, withArchivedImages } from './helpers/archived-image-browser.mjs';

const protocol = 'newapi-image-async';
function archivedTask(remoteTaskId) {
    return submitTask({ remoteTaskId, providerId: 'p', modelId: 'async', upstreamModelId: 'image-async',
        protocol, kind: 'image', deploymentId: 'original', endpointId: protocol + '/poll', revision: '1',
        binding: { endpoint: 'https://controlled.invalid/v1', autoComplete: true, grants: [] } });
}

test('retired async image tasks keep the original binding and completed image after switching providers and reopening', { timeout: 60000 }, async () => {
    const bytes = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));
    const pending = archivedTask('native-image-task-019');
    const stopped = stopMediaTask(pending);
    const completed = archivedTask('native-image-task-018');
    await withArchivedImages(async baseUrl => {
        const key = await storePng(baseUrl, 'async-original', bytes);
        Object.assign(completed, { localStatus: 'completed', remoteStatus: 'completed', generation: 'completed',
            acquisition: 'completed', persistence: 'completed', publication: 'completed', assetId: key });
        return { autoCheckUpdatesOnLoad: false,
            models: [{ id: 'async', name: '旧异步图片', modelId: 'image-async', protocol, taskType: 'image', providerIds: ['p'] },
                { id: 'other', name: '当前图片', modelId: 'editor', protocol: 'openai', taskType: 'image', providerIds: ['b'] }],
            providers: [{ id: 'p', endpoint: 'https://controlled.invalid/v1', apikey: 'test' },
                { id: 'b', endpoint: baseUrl + '/v1', apikey: 'second' }],
            nodes: [{ id: 'pending', type: 'ImageGenerate', x: 60, y: 140, apiConfigId: 'other', providerId: 'b',
                prompt: '已换供应商', imageTaskId: pending.taskId, mediaTaskBinding: pending,
                imageTaskStatus: 'interrupted', imageTaskStatusText: stopped },
            { id: 'done', type: 'ImageGenerate', x: 490, y: 140, apiConfigId: 'async', providerId: 'p',
                prompt: '原图', imageTaskId: completed.taskId, mediaTaskBinding: completed, imageTaskStatus: 'completed',
                imageCount: 1, imagePreviewIndex: 0, mediaAssetKeys: [key] }], connections: [] };
    }, async app => {
        const file = await editAndReopen(app, 'pending');
        await app.evaluate("document.getElementById('pending').click()");
        await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId==='pending'");
        assert.equal(await app.evaluate("document.getElementById('pending-resume-image').checkVisibility()"), false);
        // A stale resume action must not poll the new provider or create a replacement.
        await app.evaluate("document.getElementById('pending-resume-image').click()");
        await app.waitFor("document.getElementById('error-modal-msg').innerText.includes('检查供应商、模型用途和协议')");
        await reloadAppBrowser(app);
        for (const doc of [file, await app.evaluate(savedSession)]) {
            const interrupted = doc.nodes.find(n => n.id === 'pending');
            assert.equal(interrupted.providerId, 'b');
            assert.equal(interrupted.imageTaskId, pending.taskId);
            assert.equal(interrupted.imageTaskStatusText, stopped);
            assert.deepEqual(interrupted.mediaTaskBinding, pending);
            assert.doesNotMatch(JSON.stringify(interrupted.mediaTaskBinding), /apikey|Bearer/);
            assert.ok(!interrupted.mediaAssetKeys?.length);
            const result = doc.nodes.find(n => n.id === 'done');
            assert.equal(result.imageTaskId, completed.taskId);
            assert.equal(result.imageTaskStatus, 'completed');
            assert.deepEqual(result.mediaTaskBinding, completed);
            assert.deepEqual(result.mediaAssetKeys, [completed.assetId]);
            assert.equal(result.imagePreviewIndex ?? 0, 0);
        }
        await app.waitFor("document.querySelector('#done-image-results:not([hidden]) .image-node-result-preview img[src]')");
        const response = await fetch(app.server.baseUrl + '/api/storage/assets/' + encodeURIComponent(completed.assetId));
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    });
});
