import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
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
        await app.evaluate("document.querySelector('#nodes-layer .node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:200}))");
        await app.waitFor("document.getElementById('context-menu-add-asset-kit').getClientRects().length > 0");
        await app.evaluate("document.getElementById('context-menu-add-asset-kit').click()");
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.querySelector('#toast-container')?.textContent.includes('已在素材夹中')");
        assert.equal((await call('list')).length, 1);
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
        await app.evaluate("document.querySelector('#toast-container').replaceChildren()");
        await drop('preview');
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 4 && document.querySelector('#toast-container')?.textContent.includes('已插入素材')");
        await app.waitFor("fetch('/api/workflows/Kit%20drop').then(r=>r.json()).then(doc=>doc.nodes?.length===4 && doc.connections?.length===1)");
        await drop('text');
        await app.waitFor("document.querySelector('#toast-container')?.textContent.includes('没有兼容')");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 4);
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 3");
    });
});

test('directory history admission and external missing state update through the drawer', { timeout: 60000 }, async () => {
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        const path = join(app.server.dataDir, 'exports', 'kit-history.png');
        await writeFile(path, await readFile(new URL('./fixtures/reference-red.png', import.meta.url)));
        await app.evaluate("document.getElementById('btn-history').click()");
        await app.waitFor("document.querySelector('#history-list .history-card')");
        await app.evaluate("document.querySelector('#history-list .history-card').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:200}))");
        await app.waitFor("document.querySelector('.history-image-context-menu button')?.textContent === '收入素材夹'");
        await app.evaluate("document.querySelector('.history-image-context-menu button').click()");
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.querySelector('#asset-kit-drawer.active .asset-kit-item')?.draggable === true");
        await rename(path, join(app.server.dataDir, 'moved-history.png'));
        await app.waitFor("document.querySelector('#asset-kit-drawer.active .asset-kit-item')?.draggable === false");
        assert.match(await app.evaluate("document.querySelector('#asset-kit-items').textContent"), /缺失|不可用/);
    });
});

test('Prompt Agent mentions available asset kit images and confirms a file insertion', { timeout: 60000 }, async () => {
    const graph = { workflowId: 'kit-agent', nodes: [], connections: [] };
    await withAppBrowser({ ...graph, activeWorkflowId: graph.workflowId, activeWorkflowName: 'Kit Agent',
        workflowTabs: [{ name: 'Kit Agent', workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
        const asset = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
            method: 'PUT', headers: { 'Content-Type': 'image/png', 'X-CainFlow-Media-Owner-Type': 'test-fixture',
                'X-CainFlow-Media-Owner-Id': 'kit-agent-image' }, body: png
        }).then(res => res.json());
        const { result: { entry } } = await fetch(app.server.baseUrl + '/api/asset-kit', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'add', assetKey: asset.asset.asset_key, name: 'Agent red' })
        }).then(res => res.json());
        await app.evaluate("document.getElementById('btn-prompt-agent').click();const input=document.getElementById('prompt-agent-input');input.focus();input.value='@';input.setSelectionRange(1,1);input.dispatchEvent(new Event('input',{bubbles:true}))");
        await app.waitFor("document.querySelector('.image-mention-picker [data-mention-mode=asset-kit]')");
        await app.evaluate("document.querySelector('.image-mention-picker [data-mention-mode=asset-kit]').click()");
        await app.waitFor("document.querySelector('.image-mention-option img')?.naturalWidth > 0");
        await app.evaluate("document.querySelector('.image-mention-option').click()");
        await app.waitFor("document.getElementById('prompt-agent-input').value.includes('@图片1')");
        await app.evaluate(`(() => {const input=document.getElementById('prompt-agent-input');input.value='插入素材夹条目 ID ${entry.id}';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));})()`);
        await app.waitFor("[...document.querySelectorAll('#prompt-agent-messages button')].some(button=>button.textContent==='确认插入')");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 0);
        await app.evaluate("[...document.querySelectorAll('#prompt-agent-messages button')].find(button=>button.textContent==='确认插入').click()");
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 1 && document.querySelector('#toast-container')?.textContent.includes('已插入素材')");
    });
});
