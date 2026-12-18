import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('asset kit displays managed images and inserts an independently owned file with undo', { timeout: 60000 }, async () => {
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const graph = { workflowId: 'kit-browser', nodes: [], connections: [] };
    await withAppBrowser({ ...graph, activeWorkflowName: 'Kit browser', activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name: 'Kit browser', workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const asset = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
            method: 'PUT', headers: { 'Content-Type': 'image/png',
                'X-CainFlow-Media-Owner-Type': 'test-fixture', 'X-CainFlow-Media-Owner-Id': 'kit-image' }, body: png
        }).then(res => res.json());
        const key = asset.asset.asset_key;
        const call = async (action, args = {}) => {
            const response = await fetch(app.server.baseUrl + '/api/asset-kit', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...args })
            });
            assert.equal(response.status, 200, await response.clone().text());
            return (await response.json()).result;
        };
        const { entry } = await call('add', { assetKey: key, name: 'Reusable red', group: 'References' });
        await app.evaluate("document.getElementById('btn-asset-kit').click()");
        await app.waitFor("document.querySelector('#asset-kit-items .asset-kit-item')?.textContent.includes('Reusable red')");
        await app.evaluate("document.querySelector('#asset-kit-items input[type=checkbox]').click();document.getElementById('asset-kit-insert').click()");
        await app.waitFor("document.querySelector('#toast-container')?.textContent.includes('已插入素材')");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 1);
        await call('delete', { id: entry.id });
        await app.evaluate("document.getElementById('asset-kit-close').click()");
        await app.waitFor("document.querySelector('#nodes-layer [data-file-import-image]')?.naturalWidth > 0");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 0");
    });
});

test('asset kit drop replaces an import and connects a compatible idle target atomically', { timeout: 60000 }, async () => {
    const graph = { workflowId: 'kit-drop', nodes: [
        { id: 'existing', type: 'ImageImport', x: 100, y: 100 },
        { id: 'preview', type: 'ImagePreview', x: 450, y: 100 },
        { id: 'text', type: 'Text', x: 450, y: 400 }
    ], connections: [] };
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    await withAppBrowser({ ...graph, activeWorkflowId: graph.workflowId, activeWorkflowName: 'Kit drop',
        workflowTabs: [{ name: 'Kit drop', workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const asset = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
            method: 'PUT', headers: { 'Content-Type': 'image/png',
                'X-CainFlow-Media-Owner-Type': 'test-fixture', 'X-CainFlow-Media-Owner-Id': 'kit-drop-image' }, body: png
        }).then(res => res.json());
        const { result: { entry } } = await fetch(app.server.baseUrl + '/api/asset-kit', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'add', assetKey: asset.asset.asset_key, name: 'Red' })
        }).then(res => res.json());
        const drop = target => app.evaluate(`(() => {
            const dataTransfer = new DataTransfer();
            dataTransfer.setData('application/x-cainflow-asset-kit', ${JSON.stringify(JSON.stringify([entry.id]))});
            document.getElementById(${JSON.stringify(target)}).dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
        })()`);
        await drop('existing');
        await app.waitFor("document.querySelector('#existing [data-file-import-image]')?.naturalWidth > 0");
        await app.waitFor("document.querySelector('#toast-container')?.textContent.includes('已插入素材')");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 3);
        await drop('preview');
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 4 && document.querySelector('#toast-container')?.textContent.includes('已插入素材')");
        await app.waitFor("fetch('/api/workflows/Kit%20drop').then(r=>r.json()).then(doc=>doc.nodes?.length===4 && doc.connections?.length===1)");
        await drop('text');
        await app.waitFor("document.querySelector('#toast-container')?.textContent.includes('没有兼容')");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 4);
    });
});
