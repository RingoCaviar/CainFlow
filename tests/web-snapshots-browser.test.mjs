import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';

const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const open = `(async () => {
    const { createWebWorkflows } = await import('./js/services/web-workflows.js');
    const { openWebDocuments } = await import('./js/services/web-documents.js');
    window.db = await openWebDocuments(window.__cainflowRuntime.siteId);
    window.api = createWebWorkflows(db);
    window.files = api.workflowServices;
    window.media = api.media;
    window.picture = new File([Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))], 'copy.png', { type: 'image/png' });
})()`;

test('Web protects the shared image through undo, redo, reopen and failed milestone restore', async () => {
    await withSite('/preview/', async ({ evaluate, click, waitFor, send }) => {
        await evaluate(open);
        await click('#btn-toggle-workflow');
        await click('#btn-new-workflow');
        await waitFor('document.activeElement.id === "workflow-name-input"');
        await evaluate(`document.activeElement.value='History';document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
        await waitFor(`document.querySelector("#toolbar-workflow-name").textContent === "History" &&
            document.querySelector("#workflow-name-dialog").classList.contains("hidden")`);
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageImport]');
        await waitFor('document.querySelector(".node-import")');
        await evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(picture);
            const input = document.getElementById(document.querySelector('.node-import').id + '-file');
            input.files = transfer.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const ready = '[...document.querySelectorAll(".node-import img")].some(img => img.naturalWidth > 0)';
        const saved = "files.loadWorkflowFromFile('History').then(data => data.nodes?.[0]?.imageImportAssetKey)";
        const empty = "files.loadWorkflowFromFile('History').then(data => data.nodes?.length === 0)";
        await waitFor(ready);
        await waitFor(saved);
        const key = await evaluate(saved);
        const retained = async () => {
            assert.equal(await evaluate("media.removeUnusedMediaAsset('" + key + "')"), false);
            assert.equal(await evaluate("media.mediaAssetExists('" + key + "')"), true);
        };
        await click('#btn-workflow-snapshots');
        await waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('暂无快照')");
        await evaluate("document.getElementById('snapshot-name').value='Picture'");
        await click('#btn-create-snapshot');
        await waitFor("document.querySelector('#workflow-snapshot-list article')");
        await click('#btn-close-workflow-snapshots');
        await evaluate(`document.querySelector('.node-import').dispatchEvent(new MouseEvent('contextmenu',
            { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }));
            document.getElementById('context-menu-delete-nodes').click()`);
        await waitFor(empty);
        await retained();
        const history = key => evaluate(`document.activeElement.blur();window.getSelection().removeAllRanges();
            document.querySelector('#canvas-container').dispatchEvent(new KeyboardEvent('keydown',
                { ctrlKey: true, key: '${key}', bubbles: true, cancelable: true }))`);
        await history('z');
        await waitFor(ready);
        await waitFor(saved);
        await history('y');
        await waitFor(empty);
        await evaluate('window.oldPage = true');
        await send('Page.reload');
        await waitFor('!window.oldPage && window.__cainflowAppReady');
        await evaluate(open);
        await retained();
        await click('#btn-workflow-snapshots');
        await waitFor("document.querySelector('#workflow-snapshot-list article input')?.value === 'Picture'");
        const restore = async () => {
            await evaluate(`[...document.querySelectorAll('#workflow-snapshot-list article button')]
                .find(button => button.textContent === '原地恢复' &&
                    button.closest('article').querySelector('input').value === 'Picture').click()`);
            await waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
            await click('#app-action-dialog [data-dialog-style-1-action=confirm]');
        };
        await evaluate(`window.put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function(value, key) {
                const result = put.call(this, value, key);
                if (String(key).startsWith('workflow:')) this.transaction.abort();
                return result;
            }; void 0`);
        await restore();
        await waitFor("document.querySelector('#snapshot-status').textContent.includes('保存失败')");
        assert.equal(await evaluate("!!document.querySelector('.node-import')"), false);
        assert.equal(await evaluate(empty), true);
        await evaluate('IDBObjectStore.prototype.put = put; void 0');
        await restore();
        await waitFor(ready);
        await waitFor(saved);
        await waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('自动保护')");
        await click('#btn-close-workflow-snapshots');
        await history('z');
        await waitFor(empty);
        await retained();
    });
});

test('Web cache removal respects independent undo slots, runtime and Agent owners', async () => {
    await withSite('/', async ({ evaluate }) => {
        await evaluate(open);
        const result = await evaluate(`(async () => {
            const { asset_key: key } = await media.putMediaAsset(picture, 'agent-result', 'a');
            const records = ['before', 'redo'].map(historyId => ({ historyId, nodes: [{ imageImportAssetKey: key }] }));
            for (const slot of records) media.undoProtection.protect(slot, 'workflow');
            await media.referenceMediaAsset('runtime', 'run', key);
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const other = createWebWorkflows(db).media;
            const prune = () => other.removeUnusedMediaAsset(key);
            const attempts = [await prune()];
            await media.removeMediaReference('runtime', 'run', key);
            attempts.push(await prune());
            await media.removeMediaReference('agent-result', 'a', key);
            attempts.push(await prune());
            await media.undoProtection.release(records[1]);
            attempts.push(await prune());
            await media.undoProtection.release(records[0]);
            attempts.push(await prune());
            attempts.push(await media.mediaAssetExists(key));
            return attempts;
        })()`);
        assert.deepEqual(result, [false, false, false, false, true, false]);
    });
});

test('Web snapshot references follow workflow identity, derive independently and cascade on delete', async () => {
    await withSite('/', async ({ evaluate }) => {
        await evaluate(open);
        const result = await evaluate(`(async () => {
            const { asset_key: key } = await media.putMediaAsset(picture, 'runtime', 'incoming');
            const { storageEpoch } = await media.getStorageSafetyStatus();
            const document = { workflowId: 'drawing', mediaOwnershipRevision: 1,
                mediaOwnershipStorageEpoch: storageEpoch, nodes: [
                    { id: 'image', type: 'ImageImport', imageImportAssetKey: key }
                ], connections: [], canvas: {}, promptAgent: { saved: 'private' } };
            const publish = async graph => {
                const outcome = await files.saveWorkflowToFile('First', graph, {
                    expectedMediaOwnershipRevision: graph.mediaOwnershipRevision - 1, expectedStorageEpoch: storageEpoch
                });
                if (outcome !== true) throw Error(outcome.message);
            };
            await publish(document);
            await media.removeMediaReference('runtime', 'incoming', key);
            const request = (action, args) => files.snapshotRequest(action, args, 'drawing');
            const checkpoint = await request('create_snapshot', { name: 'Picture', document, description: 'token: secret' });
            const snapshotId = checkpoint.id;
            const view = await request('get', { snapshotId });
            const text = { ...document, mediaOwnershipRevision: 2, nodes: [{ id: 'label', type: 'Text', text: 'draft' }] };
            await publish(text);
            await files.renameWorkflowFile('First', 'Renamed');
            const list = await request('list_snapshots', { document: text });
            for (let i = 0; i < 7; i++) {
                text.nodes[0].text = 'Version ' + i;
                await request('protect', { document: text, snapshotId });
            }
            await request('protect', { document: text, snapshotId });
            const rows = (await request('list', { document: text })).snapshots;
            const oldest = await request('get', { snapshotId: rows[4].id });
            const denied = [];
            for (const [method, args] of [
                ['protect', { document: text, snapshotId, expectedHash: list.currentHash }],
                ['delete_snapshot', { snapshotId }],
                ['list_snapshots', { document: text, limit: 51 }]
            ]) {
                try { await request(method, args); }
                catch { denied.push(method); }
            }
            const first = await media.removeUnusedMediaAsset(key);
            const copy = await request('derive_snapshot', { name: 'Second', snapshotId });
            const duplicate = await files.loadWorkflowFromFile('Second');
            const deleted = await files.deleteWorkflowFile('Renamed', 'drawing');
            const second = await media.removeUnusedMediaAsset(key);
            const present = await media.mediaAssetExists(key);
            await files.deleteWorkflowFile('Second', copy.workflowId);
            const last = await media.removeUnusedMediaAsset(key);
            return { description: checkpoint.description, archivedAgent: !!view.document.promptAgent,
                diff: list.snapshots[0].diff, total: rows.length,
                oldest: oldest.document.nodes[0].text, latest: rows[0].kind, denied,
                copied: duplicate.nodes[0].imageImportAssetKey === key && copy.workflowId !== 'drawing',
                deleted, first, second, present, last };
        })()`);
        assert.deepEqual(result, { description: '', archivedAgent: false, diff: { added: 1, removed: 1, changed: 0 },
            total: 6, oldest: 'Version 2', latest: 'auto_safety', copied: true,
            denied: ['protect', 'delete_snapshot', 'list_snapshots'],
            deleted: true, first: false, second: false, present: true, last: true });
    });
});
