import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';

const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const storage = `(async () => {
    const { createWebWorkflows } = await import('./js/services/web-workflows.js');
    const { openWebDocuments } = await import('./js/services/web-documents.js');
    window.db = await openWebDocuments(window.__cainflowRuntime.siteId);
    const api = createWebWorkflows(db);
    window.files = api.workflowServices;
    window.media = api.media;
    window.picture = new File([Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))], 'copy.png', { type: 'image/png' });
})()`;

async function reload({ evaluate, send, waitFor }) {
    await evaluate('window.wasOpen = true');
    await send('Page.reload');
    await waitFor('!window.wasOpen && window.__cainflowAppReady');
    await evaluate(storage);
}

async function nameWorkflow({ waitFor, evaluate }, name) {
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value='${name}';document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await waitFor(`document.querySelector("#toolbar-workflow-name").textContent === "${name}" &&
        document.querySelector("#workflow-name-dialog").classList.contains("hidden")`);
}

for (const kind of ['image', 'video']) {
    test('Web ' + kind + ' copy survives workflow duplication, deletion and reopen', { timeout: 90000 }, async () => {
        await withSite('/preview/', async app => {
            const { evaluate, click, waitFor } = app;
            await evaluate(storage);
            await click('#btn-toggle-workflow');
            await click('#btn-new-workflow');
            await nameWorkflow(app, 'Original');
            await click('#canvas-add-first-node');
            await click('.node-picker-result[data-type=ImageImport]');
            await waitFor('document.querySelector(".node-import")');
            if (kind === 'video') await evaluate(`(async () => {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 32;
                const stream = canvas.captureStream(10);
                const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
                const chunks = [];
                recorder.ondataavailable = event => chunks.push(event.data);
                const finished = new Promise(resolve => recorder.onstop = resolve);
                recorder.start();
                for (let i = 0; i < 5; i++) {
                    canvas.getContext('2d').fillRect(i, i, 12, 12);
                    await new Promise(resolve => setTimeout(resolve, 90));
                }
                recorder.stop();
                await finished;
                stream.getTracks().forEach(track => track.stop());
                window.movie = new File(chunks, 'video.webm', { type: 'video/webm' });
            })()`);
            await evaluate(`(() => {
                const transfer = new DataTransfer();
                transfer.items.add(${kind === 'video' ? 'movie' : 'picture'});
                const input = document.getElementById(document.querySelector('.node-import').id + '-file');
                input.files = transfer.files;
                input.dispatchEvent(new Event('change', { bubbles: true }));
            })()`);
            const keyName = kind === 'video' ? 'videoAssetKey' : 'imageImportAssetKey';
            const ready = kind === 'video'
                ? 'document.querySelector("[data-file-import-video]")?.readyState >= 2'
                : '[...document.querySelectorAll(".node-import img")].some(img => img.naturalWidth > 0)';
            await waitFor(ready);
            await waitFor(`files.loadWorkflowFromFile('Original').then(data => data.nodes?.[0]?.${keyName})`);
            const original = await evaluate("files.loadWorkflowFromFile('Original')");
            const key = original.nodes[0][keyName];
            assert.match(key, /^media:[a-f0-9]{64}$/);
            assert.doesNotMatch(JSON.stringify(original), /blob:|data:image|data:video|\/api\/storage/);
            await evaluate(`window.revoked = []; const revoke = URL.revokeObjectURL;
                URL.revokeObjectURL = url => { revoked.push(url); revoke.call(URL, url); };
                window.oldURL = document.querySelector('[data-file-import-video]').src;
                document.getElementById('workflow-context-menu').dataset.targetName = 'Original'`);
            await click('#menu-copy-workflow');
            await nameWorkflow(app, 'Copy');
            await waitFor(ready);
            if (kind === 'video') await waitFor('revoked.includes(oldURL)');
            await reload(app);
            await waitFor(ready);
            const copy = await evaluate("files.loadWorkflowFromFile('Copy')");
            assert.equal(copy.nodes[0][keyName], key);
            assert.notEqual(copy.workflowId, original.workflowId);
            await evaluate("document.getElementById('workflow-context-menu').dataset.targetName = 'Original'");
            await click('#menu-delete-workflow');
            await waitFor("document.querySelector('#workflow-delete-dialog:not(.hidden) [data-dialog-style-1-action=confirm]')");
            await click('#workflow-delete-dialog [data-dialog-style-1-action=confirm]');
            await waitFor("files.fetchWorkflows().then(names => names.length === 1 && names[0] === 'Copy')");
            await reload(app);
            await waitFor(ready);
            if (kind === 'video') {
                assert.ok(await evaluate("document.querySelector('.node-port.output[data-port=video]') !== null"));
                await evaluate("document.querySelector('[data-file-import-video]').muted = true; document.querySelector('[data-file-import-video]').play()");
                await waitFor("document.querySelector('[data-file-import-video]').currentTime > 0");
            }
            const owners = id => evaluate(`media.listMediaOwnerReferenceLists('${id}')`);
            assert.deepEqual(await owners(original.workflowId), []);
            assert.deepEqual((await owners(copy.workflowId)).map(row => row.assetKeys), [[key]]);
        });
    });
}

test('Web quarantines interrupted media writes and commits references with their graph', { timeout: 90000 }, async () => {
    await withSite('/', async app => {
        const { evaluate } = app;
        await evaluate(storage);
        await evaluate(`(async () => {
            const interrupted = async operation => {
                try { await operation(); } catch { return; }
                throw new Error('The interrupted operation was acknowledged');
            };
            // Stop after the durable intent, corrupt the staged file, then
            // abort after verification at the index + temporary owner boundary.
            const originalWrite = FileSystemWritableFileStream.prototype.write;
            const originalPut = IDBObjectStore.prototype.put;
            try {
                FileSystemWritableFileStream.prototype.write = () => Promise.reject(new Error('interrupted'));
                await interrupted(() => media.putMediaAsset(picture, 'workflow-operation', 'before-write'));
                FileSystemWritableFileStream.prototype.write = function() { return originalWrite.call(this, 'broken'); };
                await interrupted(() => media.putMediaAsset(picture, 'workflow-operation', 'corrupt'));
                FileSystemWritableFileStream.prototype.write = originalWrite;
                IDBObjectStore.prototype.put = function(value, key) {
                    if (key.startsWith('media-protection:')) this.transaction.abort();
                    return originalPut.call(this, value, key);
                };
                await interrupted(() => media.putMediaAsset(picture, 'workflow-operation', 'before-commit'));
            } finally {
                FileSystemWritableFileStream.prototype.write = originalWrite;
                IDBObjectStore.prototype.put = originalPut;
            }
        })()`);
        const keys = () => evaluate(`new Promise(resolve => {
            const request = db.openTransaction('readonly').objectStore('documents').getAllKeys();
            request.onsuccess = () => resolve(request.result.filter(k => /^(media[-:]|quarantine:)/.test(k)));
        })`);
        assert.equal((await keys()).filter(k => k.startsWith('media-intent:')).length, 3);
        await reload(app);
        const quarantined = await keys();
        assert.equal(quarantined.length, 3);
        assert.ok(quarantined.every(key => key.startsWith('quarantine:media-intent:')));
        await reload(app);
        assert.deepEqual(await keys(), quarantined);

        const result = await evaluate(`(async () => {
            const save = () => media.saveWorkflowImportMediaAsset(picture, 'sample', 'source', 'same-operation');
            const { asset_key: key, mediaTemporaryOwnerId: id } = await save();
            if ((await save()).asset_key !== key) throw new Error('Unstable asset ID');
            const { storageEpoch } = await media.getStorageSafetyStatus();
            const graph = { workflowId: 'sample', mediaOwnershipRevision: 1, mediaOwnershipStorageEpoch: storageEpoch,
                nodes: [{ id: 'source', type: 'ImageImport', imageImportAssetKey: key }], connections: [], canvas: {} };
            const publish = () => files.saveWorkflowToFile('Example', graph,
                { createOnly: true, expectedMediaOwnershipRevision: 0, expectedStorageEpoch: storageEpoch });
            const put = IDBObjectStore.prototype.put;
            try {
                IDBObjectStore.prototype.put = function(value, name) {
                    if (name === 'workflow-catalogue') this.transaction.abort();
                    return put.call(this, value, name);
                };
                if ((await publish()).ok !== false) throw new Error('Aborted workflow acknowledged');
            } finally { IDBObjectStore.prototype.put = put; }
            const before = await media.listMediaOwnerReferenceLists('sample');
            const missing = (await files.loadWorkflowFromFile('Example')).status;
            if (await publish() !== true) throw new Error('Retry failed');
            const stale = await media.removeMediaReference('workflow-operation', id, key,
                { workflowId: 'sample', documentRevision: 1, storageEpoch: 'stale' });
            const released = await media.removeMediaReference('workflow-operation', id, key,
                { workflowId: 'sample', documentRevision: 1, storageEpoch });
            return { key, before, missing, stale, released };
        })()`);
        assert.equal(result.missing, 404);
        assert.deepEqual(result.before, []);
        assert.equal(result.stale, false);
        assert.equal(result.released, true);
        for (let i = 0; i < 2; i++) {
            await reload(app);
            assert.deepEqual(await evaluate("media.listMediaOwnerReferenceLists('sample').then(rows => rows.map(r => r.assetKeys))"),
                [[result.key]]);
            assert.ok(await evaluate(`media.mediaAssetExists('${result.key}')`));
            assert.deepEqual((await keys()).filter(key => !quarantined.includes(key)).sort(),
                ['media-owners:sample', result.key].sort());
        }
    });
});

test('Web can reopen a cached copy without OPFS and rejects unknown storage versions', async () => {
    await withSite('/', async app => {
        const { evaluate } = app;
        await evaluate(storage);
        const key = await evaluate(`(async () => {
            Object.defineProperty(navigator.storage, 'getDirectory', { configurable: true,
                value: async () => { throw new DOMException('disabled', 'NotAllowedError'); } });
            const asset = await media.putMediaAsset(picture, 'workflow-operation', 'cached');
            return asset.asset_key;
        })()`);
        await reload(app);
        assert.equal(await evaluate(`media.getImageAsset('${key}')`), 'data:image/png;base64,' + png);
        assert.equal(await evaluate(`(async () => {
            const tx = db.openTransaction('readwrite');
            tx.objectStore('documents').put({ version: 99, value: 'future' }, '${key}');
            await new Promise(resolve => tx.oncomplete = resolve);
            try { await media.saveWorkflowImportMediaAsset(picture, 'copy', 'node'); }
            catch { return true; }
            return false;
        })()`), true);
        await reload(app);
        assert.deepEqual(await evaluate(`new Promise(resolve => {
            const request = db.openTransaction('readonly').objectStore('documents').get('${key}');
            request.onsuccess = () => resolve(request.result);
        })`), { version: 99, value: 'future' });
    });
});

test('Web maintenance migrates embedded assets, verifies repairs and keeps referenced media', async () => {
    await withSite('/', async ({ evaluate, click, waitFor }) => {
        await evaluate(storage);
        await evaluate(`(async () => {
            const { asset_key } = await media.putMediaAsset(picture, 'workflow-operation', 'protected');
            window.asset = asset_key;
            const tx = db.openTransaction('readwrite');
            tx.objectStore('documents').put({ version:1, key: asset, size: picture.size, blob: picture,
                path:'', mime_type: picture.type }, asset);
            await new Promise(resolve => tx.oncomplete = resolve);
            const stream = FileSystemWritableFileStream.prototype;
            const write = stream.write;
            try {
                stream.write = function(blob) { return write.call(this, new Uint8Array(blob.size)); };
                await media.restoreCacheFile(asset);
                throw new Error('Published corrupt migration');
            } catch (error) {
                if (error.message !== '迁移副本校验失败') throw error;
            } finally {
                stream.write = write;
            }
            navigator.storage.estimate = async () => ({ usage:95, quota:100 });
        })()`);
        assert.equal(await evaluate('media.getImageAssetBlob(asset).then(blob => blob?.size === picture.size)'), true);
        await click('#btn-toggle-cache');
        await waitFor('document.querySelector("#cache-sidebar").innerText.includes("空间不足")');
        await click('#btn-clear-temporary-cache');
        await waitFor('document.querySelector("#cache-temp-result").textContent.includes("已迁移 1")');
        assert.equal(await evaluate('document.querySelector(".cache-restore-file").checkVisibility()'), false);
        await evaluate(`(async () => {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('cainflow-' + db.siteId);
            await dir.removeEntry('cache', { recursive:true });
        })()`);
        await click('#btn-clear-temporary-cache');
        await waitFor('document.querySelector("#cache-temp-result").textContent.includes("损坏 1")');
        assert.ok(await evaluate('document.querySelector(".cache-restore-file").offsetWidth > 80'));
        assert.equal(await evaluate("media.restoreCacheFile(asset, new Blob([new Uint8Array(picture.size)]))"), false);
        await evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(picture);
            const picker = document.querySelector('#cache-sidebar input[type=file]');
            picker.files = transfer.files;
            picker.dispatchEvent(new Event('change'));
        })()`);
        await waitFor('document.querySelector("#cache-temp-result").textContent.includes("修复 1")');
        await click('#btn-clear-unused-assets');
        await waitFor('document.querySelector("#cache-assets-result").textContent.includes("已清理 0")');
        assert.ok(await evaluate('media.mediaAssetExists(asset)'));
        await evaluate("media.removeMediaReference('workflow-operation', 'protected', asset)");
        await click('#btn-clear-unused-assets');
        await waitFor('document.querySelector("#cache-assets-result").textContent.includes("已清理 1")');
        assert.equal(await evaluate('media.mediaAssetExists(asset)'), false);
        assert.deepEqual(await evaluate(`(async () => {
            const { listCachedMedia } = await import('./js/services/web-maintenance.js');
            const tx = db.openTransaction('readwrite');
            tx.objectStore('documents').put({version:1, owners:[{assetKeys:[asset]}]}, 'media-owners:missing');
            await new Promise(resolve => tx.oncomplete = resolve);
            const rows = await listCachedMedia(db, {checkReferences:true});
            return [rows[0].key === asset, await media.restoreCacheFile(asset, picture), await media.mediaAssetExists(asset)];
        })()`), [true, true, true]);
    });
});

test('Web reset requires confirmation, excludes other tabs and only deletes this site', async () => {
    await withSite('/', async ({ evaluate, click, waitFor }) => {
        await evaluate(storage);
        await evaluate(`(async () => {
            window.beforeReset = true;
            localStorage.setItem('unrelated', 'preserve');
            await media.putMediaAsset(picture, 'workflow-operation', 'protected');
            await new Promise(r => navigator.locks.request('cainflow:' + db.siteId + ':editor',
                {mode:'shared'}, () => new Promise(resolve => { window.unlock = resolve; r(); })));
        })()`);
        await click('#btn-settings');
        const confirm = '#app-action-dialog:not(.hidden) .btn-danger';
        await click('#btn-factory-reset');
        await click('#app-action-dialog:not(.hidden) .btn-secondary');
        await click('#btn-factory-reset');
        await click(confirm);
        await waitFor('document.body.innerText.includes("其他标签页后重试")');
        await evaluate('unlock()');
        await click('#btn-factory-reset');
        await click(confirm);
        await waitFor('!window.beforeReset && window.__cainflowAppReady');
        assert.equal(await evaluate('localStorage.unrelated'), 'preserve');
        await evaluate(storage);
        assert.equal(await evaluate("import('./js/services/web-maintenance.js').then(async api => (await api.listCachedMedia(db)).length)"), 0);
    });
});
