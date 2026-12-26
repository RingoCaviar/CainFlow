import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { withAppBrowser, expectToastDuring } from './helpers/model-browser.mjs';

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
        const extras = [];
        for (const color of ['blue', 'green', 'orange', 'yellow']) {
            const image = await readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url));
            const result = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
                method: 'PUT', headers: { 'Content-Type': 'image/png',
                    'X-CainFlow-Media-Owner-Type': 'test-fixture', 'X-CainFlow-Media-Owner-Id': 'kit-' + color }, body: image
            }).then(response => response.json());
            extras.push((await call('add', { assetKey: result.asset.asset_key, name: color, group: 'Palette' })).entry);
        }
        await app.evaluate("document.getElementById('btn-asset-kit').click()");
        await app.waitFor("document.querySelectorAll('#asset-kit-items img').length === 5");
        assert.equal(await app.evaluate(`(() => {
            const [first, second] = document.querySelectorAll('.asset-kit-item');
            return first.offsetTop === second.offsetTop && first.scrollWidth <= first.clientWidth;
        })()`), true);
        await app.evaluate(`document.querySelector('.asset-kit-item img').click();
            document.querySelectorAll('.asset-kit-item')[2].dispatchEvent(new MouseEvent('click',{shiftKey:true,bubbles:true}))`);
        assert.equal(await app.evaluate("document.querySelectorAll('.asset-kit-item.selected input:checked').length"), 3);
        assert.equal(await app.evaluate("document.getElementById('asset-kit-all').indeterminate"), true);
        await app.waitFor("document.querySelector('.asset-kit-item img').getBoundingClientRect().right < innerWidth");
        await new Promise(resolve => setTimeout(resolve, 200));
        const { x, y } = await app.evaluate("document.querySelector('.asset-kit-item img').getBoundingClientRect().toJSON()");
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x + 45, y: y + 32, button: 'left', clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 39, y: y + 32, buttons: 1, button: 'left' });
        await app.waitFor("document.querySelector('.asset-kit-drag b')?.textContent === '3 项'");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 266, y: 218, buttons: 1, button: 'left' });
        assert.equal(await app.evaluate("document.querySelector('.asset-kit-drag').getBoundingClientRect().left"), 276);
        await expectToastDuring(app, '已插入素材', () =>
            app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 266, y: 218, button: 'left', clickCount: 1 }));
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 3 && !document.querySelector('.asset-kit-drag')");
        const rect = await app.evaluate("document.querySelector('#nodes-layer .node').getBoundingClientRect().toJSON()");
        assert.ok(Math.abs(rect.x - 266) < 3 && Math.abs(rect.y - 218) < 3, JSON.stringify(rect));
        assert.equal(await app.evaluate("document.querySelectorAll('.asset-kit-item.selected').length"), 3);
        await app.evaluate("document.getElementById('asset-kit-close').click()");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 0");
        await app.waitFor("import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp()).then(({ state }) => !state.historyTransitionInProgress && !state.canvasPlanApplying)");
        await app.evaluate("document.getElementById('btn-asset-kit').click()");
        await app.evaluate("document.getElementById('asset-kit-all').click();document.getElementById('asset-kit-all').click()");
        assert.equal(await app.evaluate("document.querySelectorAll('.asset-kit-item.selected').length"), 0);
        await app.evaluate("document.getElementById('asset-kit-all').click()");
        await app.evaluate("{const filter=document.getElementById('asset-kit-filter');filter.value='References';filter.dispatchEvent(new Event('change'))}");
        await app.waitFor("document.getElementById('asset-kit-count').textContent.includes('已选 5 项（含其他筛选下的 4 项）')");
        await app.evaluate("document.getElementById('asset-kit-clear').click()");
        assert.equal(await app.evaluate("document.getElementById('asset-kit-insert').disabled"), true);
        for (const extra of extras) await call('delete', { id: extra.id });
        await app.waitFor("document.querySelector('#asset-kit-items .asset-kit-item')?.textContent.includes('Reusable red')");
        await app.evaluate("document.querySelector('#asset-kit-items input[type=checkbox]').click();document.getElementById('asset-kit-insert').click()");
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 1");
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
        workflowTabs: [{ name: 'Kit Agent', workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false,
        providers: [{ id: 'p', name: 'test', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        models: [{ id: 'chat', name: 'test', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }] }, async app => {
        const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
        const asset = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
            method: 'PUT', headers: { 'Content-Type': 'image/png', 'X-CainFlow-Media-Owner-Type': 'test-fixture',
                'X-CainFlow-Media-Owner-Id': 'kit-agent-image' }, body: png
        }).then(res => res.json());
        const { result: { entry } } = await fetch(app.server.baseUrl + '/api/asset-kit', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'add', assetKey: asset.asset.asset_key, name: 'Agent red' })
        }).then(res => res.json());
        const missing = join(app.server.dataDir, 'exports', 'missing-image.png');
        await writeFile(missing, await readFile(new URL('./fixtures/reference-blue.png', import.meta.url)));
        const history = await fetch(app.server.baseUrl + '/api/storage/library').then(res => res.json());
        // A different original file avoids deduplication with the managed image.
        const historyItem = history.items.find(item => item.relativePath === 'missing-image.png');
        assert.ok(historyItem);
        await fetch(app.server.baseUrl + '/api/asset-kit', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'add', historyId: historyItem.id, fileVersion: historyItem.fileVersion, name: 'Missing image' }) });
        await rename(missing, join(app.server.dataDir, 'missing-image.png'));
        await app.evaluate("document.getElementById('btn-prompt-agent').click();const input=document.getElementById('prompt-agent-input');input.focus();input.value='@';input.setSelectionRange(1,1);input.dispatchEvent(new Event('input',{bubbles:true}))");
        await app.waitFor("document.querySelector('.image-mention-picker [data-mention-mode=asset-kit]')");
        await app.evaluate("document.querySelector('.image-mention-picker [data-mention-mode=asset-kit]').click()");
        await app.waitFor("document.querySelector('.image-mention-option img')?.naturalWidth > 0");
        assert.equal(await app.evaluate("[...document.querySelectorAll('.image-mention-option')].find(row=>row.textContent.includes('Missing image')).disabled"), true);
        await app.evaluate("[...document.querySelectorAll('.image-mention-option')].find(row=>row.textContent.includes('Agent red')).click()");
        await app.waitFor("document.getElementById('prompt-agent-input').value.includes('@图片1')");
        await app.waitFor("document.querySelector('#prompt-agent-references .prompt-agent-reference:not(.is-loading) img')?.src.startsWith('data:image/')");
        assert.equal(await app.evaluate("document.querySelector('#prompt-agent-references img').src"), `data:image/png;base64,${png.toString('base64')}`);
        await app.evaluate(`(() => {
            const original = window.fetch.bind(window);
            window.fetch = (url, options = {}) => {
                if (String(url).includes('/proxy')) {window.assetKitAgentPayload = options.body;return Promise.resolve(Response.json({choices:[{message:{content:JSON.stringify({intent:'chat',message:'参考图已收到',promptPlan:null})}}]}));}
                return original(url, options);
            };
            const input=document.getElementById('prompt-agent-input');input.value+=' 描述参考图';input.dispatchEvent(new Event('input',{bubbles:true}));
            document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
        })()`);
        await app.waitFor("Boolean(window.assetKitAgentPayload)");
        assert.match(await app.evaluate("String(window.assetKitAgentPayload)"), new RegExp(png.toString('base64').slice(0, 48)));
        await app.waitFor("document.querySelector('#prompt-agent-messages').textContent.includes('参考图已收到')");
        const before = await app.evaluate("document.querySelectorAll('#nodes-layer .node').length");
        await app.evaluate(`(() => {const input=document.getElementById('prompt-agent-input');input.value='插入素材夹条目 ID ${entry.id}';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));})()`);
        await app.waitFor("[...document.querySelectorAll('#prompt-agent-messages button')].some(button=>button.textContent==='确认插入')");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), before);
        await app.evaluate("[...document.querySelectorAll('#prompt-agent-messages button')].find(button=>button.textContent==='确认插入').click()");
        await app.waitFor(`document.querySelectorAll('#nodes-layer .node').length === ${before + 1} && document.querySelector('#toast-container')?.textContent.includes('已插入素材')`);
    });
});
