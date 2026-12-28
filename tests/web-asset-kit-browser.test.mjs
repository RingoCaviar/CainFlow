import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';

const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const setup = `(async () => {
    const { createWebWorkflows } = await import('./js/services/web-workflows.js');
    const { openWebDocuments, openOriginalsDirectory } = await import('./js/services/web-documents.js');
    const { createWebAssetKit } = await import('./js/services/web-asset-kit.js');
    const { createWebHistory } = await import('./js/services/web-history.js');
    window.db = await openWebDocuments(window.__cainflowRuntime.siteId);
    const api = createWebWorkflows(db);
    window.files = api.workflowServices;
    window.media = api.media;
    window.historyApi = createWebHistory(await openOriginalsDirectory(db.siteId), db);
    window.kit = createWebAssetKit(db, media, historyApi).request;
    window.picture = new File([Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))], 'copy.png', { type: 'image/png' });
    window.source = await (await navigator.storage.getDirectory()).getFileHandle('source.md', { create: true });
    window.showOpenFilePicker = async () => [source];
})()`;
const confirm = '#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]';
const image = '[...document.querySelectorAll(".node-import img")].some(img => img.naturalWidth > 0)';
const preview = '[...document.querySelectorAll("[data-file-import-preview]")].some(el => el.value === "only on disk")';
async function create({ click, waitFor, evaluate }, name) {
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value='${name}';document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await waitFor(`document.querySelector("#toolbar-workflow-name").textContent === "${name}" &&
        document.querySelector("#workflow-name-dialog").classList.contains("hidden")`);
}
async function reload({ evaluate, waitFor, send }) {
    await evaluate('window.wasOpen = true');
    await send('Page.reload');
    await waitFor('!window.wasOpen && window.__cainflowAppReady');
    await evaluate(setup);
}

test('Web asset kit places independent managed and external references across workflows', { timeout: 90000 }, async () => {
    await withSite('/preview/', async app => {
        const { evaluate, waitFor, click } = app;
        await evaluate(setup);
        await click('#btn-toggle-workflow');
        await create(app, 'First');
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageImport]');
        await waitFor('document.querySelector(".node-import")');
        await evaluate(`(async () => {
            const writer = await source.createWritable();
            await writer.write('only on disk');
            await writer.close();
            const transfer = new DataTransfer();
            transfer.items.add(picture);
            const input = document.getElementById(document.querySelector('.node-import').id + '-file');
            input.files = transfer.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(image);
        await waitFor("files.loadWorkflowFromFile('First').then(data => data.nodes?.[0]?.imageImportAssetKey)");
        const key = await evaluate("files.loadWorkflowFromFile('First').then(data => data.nodes[0].imageImportAssetKey)");
        await evaluate("document.querySelector('.node-import').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:200}))");
        await click('#context-menu-add-asset-kit');
        await waitFor(`document.querySelector('${confirm}')`);
        await click(confirm);
        await waitFor('document.querySelector(".asset-kit-item img")?.naturalWidth > 0');
        await click('#asset-kit-add');
        await waitFor('document.querySelectorAll(".asset-kit-item").length === 2');
        await click('#asset-kit-add');
        await waitFor('document.querySelector("#asset-kit-status").textContent.includes("已在素材夹中")');
        await click('#asset-kit-close');
        await create(app, 'Second');
        await click('#btn-asset-kit');
        await waitFor('!document.querySelector("#asset-kit-all").disabled');
        await click('#asset-kit-all');
        await click('#asset-kit-insert');
        await waitFor('document.querySelector("#toast-container").textContent.includes("已插入素材")');
        await waitFor(preview);
        await waitFor(image);
        const graph = await evaluate("files.loadWorkflowFromFile('Second')");
        assert.equal(graph.nodes.find(node => node.imageImportAssetKey)?.imageImportAssetKey, key);
        const reference = graph.nodes.find(node => node.fileImport).fileImport;
        const kit = await evaluate("db.read('asset-kit').then(row => row.value)");
        assert.notEqual(reference.id, kit.find(entry => entry.reference).reference.id);
        assert.doesNotMatch(JSON.stringify([kit, graph]), /only on disk|blob:|data:image/);
        await reload(app);
        await waitFor(image);
        await waitFor(preview);
        await waitFor("kit('list').then(items => items.length === 2 && items.every(item => item.available))");
        // Simulate forgetting the browser's file grants independently of documents.
        await evaluate(`new Promise((resolve, reject) => {
            const request = indexedDB.deleteDatabase('cainflow:' + window.__cainflowRuntime.siteId + ':handles');
            request.onsuccess = () => resolve(true);
            request.onerror = () => reject(request.error);
        })`);
        await reload(app);
        await waitFor(image);
        await waitFor('document.querySelector("[data-file-import-recover]:not([hidden])")');
        await click('#btn-asset-kit');
        await waitFor('document.querySelector("#asset-kit-items").textContent.includes("请重新定位原件")');
        await evaluate('[...document.querySelectorAll(".asset-kit-item button")].find(button => button.textContent === "重新定位").click()');
        await waitFor('document.querySelectorAll(".asset-kit-item[draggable=true]").length === 2');
        await click('#asset-kit-close');
        await click('[data-file-import-recover]:not([hidden])');
        await waitFor(preview);
        await click('#btn-asset-kit');
        for (const count of [1, 0]) {
            await evaluate('[...document.querySelectorAll(".asset-kit-item button")].find(button => button.textContent === "移除").click()');
            await waitFor(`document.querySelector('${confirm}')`);
            await click(confirm);
            await waitFor('document.querySelectorAll(".asset-kit-item").length === ' + count);
        }
        assert.equal(await evaluate(`media.removeUnusedMediaAsset('${key}')`), false);
        assert.ok(await evaluate(preview));
        await reload(app);
        await waitFor(image);
        assert.equal(await evaluate("kit('list').then(items => items.length)"), 0);
        assert.equal(await evaluate("source.getFile().then(file => file.text())"), 'only on disk');
    });
});

test('Web asset kit owns history copies independently of the original and exposes only public summaries', async () => {
    await withSite('/', async ({ evaluate }) => {
        await evaluate(setup);
        const result = await evaluate(`(async () => {
            const { dispatchAssetKitAction } = await import('./js/features/workflow/asset-kit-actions.js');
            const { fileId } = await historyApi.saveHistoryEntry({ image: picture });
            const item = await historyApi.getHistoryEntry(fileId);
            const args = { historyId: fileId, fileVersion: item.fileVersion, name: 'red', group: 'Main' };
            const { entry } = await kit('add', args);
            const duplicate = await kit('add', { ...args, group: 'Ignored' });
            await historyApi.deleteHistoryEntry(fileId, item);
            const key = (await db.read('asset-kit')).value[0].assetKey;
            const protectedByKit = !await media.removeUnusedMediaAsset(key);
            const response = await dispatchAssetKitAction('list_asset_kit', { group: 'Main' },
                { list: args => kit('list', args) }, {});
            const preview = await kit('preview', { id: entry.id });
            await kit('delete', { id: entry.id });
            const removed = await media.removeUnusedMediaAsset(key);
            return { response, protectedByKit, removed, duplicate: duplicate.duplicate, preview };
        })()`);
        assert.ok(result.duplicate && result.protectedByKit && result.removed);
        assert.equal(result.preview, 'data:image/png;base64,' + png);
        assert.equal(result.response.entries[0].name, 'red');
        assert.doesNotMatch(JSON.stringify(result.response), /media:|fileVersion|assetKey|reference|\.png/);
    });
});

test('Web drops replace an existing import atomically, then reuse its image on a compatible input', async () => {
    await withSite('/', async app => {
        const { evaluate, click, waitFor } = app;
        await evaluate(setup);
        await click('#btn-toggle-workflow');
        await create(app, 'Drop');
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageImport]');
        await waitFor('document.querySelector(".node-import")');
        const key = await evaluate(`(async () => {
            const { asset_key } = await media.putMediaAsset(picture, 'fixture', 'source');
            const { entry } = await kit('add', { assetKey: asset_key, name: 'Red' });
            await media.removeMediaReference('fixture', 'source', asset_key);
            window.dropKit = target => {
                document.getElementById('toast-container').replaceChildren();
                const dataTransfer = new DataTransfer();
                dataTransfer.setData('application/x-cainflow-asset-kit', JSON.stringify([entry.id]));
                target.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
            };
            dropKit(document.querySelector('.node-import'));
            return asset_key;
        })()`);
        await waitFor(image);
        await waitFor('document.querySelector("#toast-container").textContent.includes("已插入素材")');
        const graph = await evaluate("files.loadWorkflowFromFile('Drop')");
        assert.equal(graph.nodes.length, 1);
        assert.equal(graph.nodes[0].imageImportAssetKey, key);
        await create(app, 'Linked');
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImagePreview]');
        await waitFor('document.querySelector("#nodes-layer .node")');
        await evaluate('dropKit(document.querySelector("#nodes-layer .node"))');
        await waitFor('document.querySelector("#toast-container").textContent.includes("已插入素材")');
        const linked = await evaluate("files.loadWorkflowFromFile('Linked')");
        assert.equal(linked.connections.length, 1);
        assert.equal(linked.nodes.find(n => n.id === linked.connections[0].from.nodeId).imageImportAssetKey, key);
        assert.equal(linked.nodes.find(n => n.id === linked.connections[0].to.nodeId).type, 'ImagePreview');
        await reload(app);
        await waitFor(image);
    });
});
