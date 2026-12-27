import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser, waitForAutosave, expectToastDuring } from './helpers/model-browser.mjs';

test('restoring a deleted image node allows autosave, manual save and exit flush', { timeout: 60000 }, async () => {
    const graph = { workflowId: 'snapshot-save', nodes: [
        { id: 'original', type: 'ImageImport', x: 140, y: 160 },
        { id: 'caption', type: 'Text', x: 620, y: 160, text: 'First' }
    ], connections: [] };
    const name = 'Snapshot save';
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const save = method => app.evaluate(`import('/js/app/bootstrap.js').then(async m =>
            (await m.bootstrapCainFlowApp()).workflowManagerApi.${method})`);
        const owner = async () => (await fetch(app.server.baseUrl + '/api/storage/media-owners?workflowId=snapshot-save')
            .then(r => r.json())).owners.find(item => item.ownerId === 'original');
        assert.equal(await save('saveActiveWorkflow()'), true);
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('暂无快照')");
        await app.evaluate("document.getElementById('snapshot-name').value='Before'; document.getElementById('btn-create-snapshot').click()");
        await app.waitFor("document.querySelector('#workflow-snapshot-list article')");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        const point = await app.evaluate("document.getElementById('original-drop').getBoundingClientRect().toJSON()");
        for (const type of ['mousePressed', 'mouseReleased']) {
            await app.send('Input.dispatchMouseEvent', { type, x: point.x + 20, y: point.y + 20, button: 'left', clickCount: 1 });
        }
        await app.waitFor("document.querySelector('#original.selected')");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete' });
        await waitForAutosave(app);
        assert.equal((await owner()).tombstoned, true);
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('原地恢复')");
        await app.evaluate("[...document.querySelectorAll('#workflow-snapshot-list button')].find(b=>b.textContent==='原地恢复').click()");
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('自动保护')");
        assert.equal((await owner()).tombstoned, false);
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        const edit = text => app.evaluate(`(() => { const t = document.getElementById('caption-text');
            t.value = '${text}'; t.dispatchEvent(new Event('input',{bubbles:true}));
            t.dispatchEvent(new Event('change',{bubbles:true})); })()`);
        const readDisk = () => fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(name)).then(r => r.json());
        await edit('Autosaved');
        await waitForAutosave(app);
        assert.equal((await readDisk()).nodes.find(n => n.id === 'caption').text, 'Autosaved');
        assert.equal(await save('saveActiveWorkflow()'), true);
        await edit('Closing');
        const flush = await save('saveAllOpenWorkflows({dirtyOnly:true})');
        assert.equal(flush.results[0].status, 'committed');
        const disk = await readDisk();
        assert.equal(disk.nodes.find(n => n.id === 'caption').text, 'Closing');
        assert.ok(disk.nodes.some(n => n.id === 'original'));
    });
});

test('named snapshot restores a canvas and supports undo and an independent workflow copy', { timeout: 60000 }, async () => {
    const graph = { workflowId: 'snapshot-browser', nodes: [{ id: 'snapshot-text', type: 'Text', text: 'First', x: 100, y: 100 }], connections: [] };
    const name = 'Snapshot browser';
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('暂无快照')");
        await app.evaluate("document.getElementById('snapshot-name').value='Milestone'; document.getElementById('btn-create-snapshot').click()");
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        await app.evaluate("document.getElementById('snapshot-text-text').value='Second'; document.getElementById('snapshot-text-text').dispatchEvent(new Event('input',{bubbles:true}))");
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('变更 1')");
        const click = label => app.evaluate(`[...document.querySelectorAll('#workflow-snapshot-list button')].find(button=>button.textContent===${JSON.stringify(label)}).click()`);
        await click('原地恢复');
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=cancel]').click()");
        assert.equal(await app.evaluate("document.getElementById('snapshot-text-text').value"), 'Second');
        await click('原地恢复');
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.getElementById('snapshot-text-text').value === 'First'");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('自动保护')");
        const persisted = await fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(name)).then(response => response.json());
        assert.equal(persisted.nodes[0].text, 'First');
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node.selected').length"), 0);
        await click('新建副本');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('已新建工作流')");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.getElementById('snapshot-text-text').value === 'Second'");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 1);
    });
});

test('derived workflow retains frozen result media after snapshot deletion', { timeout: 30000 }, async () => {
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        const asset = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
            method: 'PUT', headers: { 'Content-Type': 'image/png',
                'X-CainFlow-Media-Owner-Type': 'test-fixture', 'X-CainFlow-Media-Owner-Id': 'snapshot-image' }, body: png
        }).then(res => res.json());
        const key = asset.asset?.asset_key;
        assert.ok(key);
        const call = async (action, args = {}) => {
            const response = await fetch(app.server.baseUrl + '/api/workflow-snapshots', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, workflowId: 'source-snapshot', ...args })
            });
            assert.equal(response.status, 200, await response.clone().text());
            return (await response.json()).result;
        };
        const created = await call('create', { name: 'Frozen', document: { workflowId: 'source-snapshot',
            promptAgent: { messages: [{ content: 'not included' }] }, nodes: [
                { id: 'frozen', type: 'ImageGenerate', executionMode: 'freeze', mediaAssetKeys: [key], imageCount: 1 }
            ], connections: [] } });
        assert.equal(created.summary.resultCount, 1);
        const derived = await call('derive', { snapshotId: created.id, name: 'Frozen copy' });
        const ownership = await fetch(app.server.baseUrl + '/api/storage/maintenance?workflowId=' + derived.workflowId).then(res => res.json());
        assert.equal(ownership.mediaReferenceDistribution['workflow-node'].assets, 1);
        await call('delete', { snapshotId: created.id });
        const copied = await fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(derived.name)).then(res => res.json());
        assert.equal(copied.nodes[0].executionMode, 'freeze');
        assert.deepEqual(copied.nodes[0].mediaAssetKeys, [key]);
        assert.equal(copied.promptAgent, undefined);
        assert.equal((await call('list')).snapshots.length, 0);
    });
});

test('current workflow running blocks original recovery while allowing snapshot copies', { timeout: 30000 }, async () => {
    const graph = { workflowId: 'snapshot-running', nodes: [
        { id: 'chat', type: 'TextChat', prompt: 'Hello', apiConfigId: 'model', providerId: 'provider', x: 100, y: 100 }
    ], connections: [], groups: [{ id: 'group', title: 'Run', nodeIds: ['chat'], noteIds: [], x: 60, y: 40, width: 400, height: 300 }] };
    const name = 'Snapshot running';
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', name: 'Test', modelId: 'chat', taskType: 'chat', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', name: 'Test', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
    }, async app => {
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const original = window.fetch.bind(window);
            window.fetch = async (url, options = {}) => {
                if (String(url).includes('/proxy')) {
                    window.snapshotRequestPending = true;
                    return new Promise(resolve => { window.finishSnapshotRequest = () => resolve(new Response(
                        JSON.stringify({choices:[{message:{content:'done'}}]}), { headers: {'Content-Type':'application/json'} }
                    )); });
                }
                return original(url, options);
            };
        })()` });
        await reloadAppBrowser(app);
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('暂无快照')");
        await app.evaluate("document.getElementById('snapshot-name').value='Running milestone'; document.getElementById('btn-create-snapshot').click()");
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        await app.evaluate(`
            document.querySelector('#group .canvas-group-header').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
            document.querySelector('[data-org-action="run-group"][data-org-group-id="group"]').click();
        `);
        await app.waitFor("window.snapshotRequestPending === true");
        assert.equal(await app.evaluate(`(() => {
            document.getElementById('btn-workflow-snapshots').click();
            return !document.querySelector('#workflow-snapshot-list button') &&
                document.getElementById('snapshot-status').textContent.includes('正在读取快照');
        })()`), true);
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        const click = label => app.evaluate(`[...document.querySelectorAll('#workflow-snapshot-list button')].find(button=>button.textContent===${JSON.stringify(label)}).click()`);
        await click('原地恢复');
        await app.waitFor("document.getElementById('snapshot-status').textContent.includes('正在运行')");
        await expectToastDuring(app, '已新建工作流', () => click('新建副本'));
        const snapshotId = await app.evaluate("document.querySelector('#workflow-snapshot-list article').dataset.snapshotId");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        await app.evaluate(`(() => {
            document.getElementById('btn-prompt-agent').click();
            const input = document.getElementById('prompt-agent-input');
            input.value = '基于工作流快照 ID ${snapshotId} 新建副本「运行中 Agent 副本」';
            input.dispatchEvent(new Event('input', {bubbles:true}));
            document.getElementById('prompt-agent-send').click();
        })()`);
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('已新建工作流「运行中 Agent 副本」')");
        await app.evaluate("window.finishSnapshotRequest()");
    });
});

test('a retired experiment snapshot restores its images as a locked preview', { timeout: 30000 }, async () => {
    const graph = { workflowId: 'archived-images', nodes: [], connections: [] };
    const name = 'Archived images';
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const keys = [];
        for (const color of ['red', 'blue']) {
            const response = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
                method: 'PUT', headers: { 'Content-Type': 'image/png', 'X-CainFlow-Media-Owner-Type': 'test-fixture',
                    'X-CainFlow-Media-Owner-Id': 'archive-' + color },
                body: await readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url))
            });
            keys.push((await response.json()).asset.asset_key);
        }
        const result = await fetch(app.server.baseUrl + '/api/workflow-snapshots', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'create', workflowId: graph.workflowId, name, document: {
                ...graph, nodes: [{ id: 'old-images', type: 'BatchSweep', x: 100, y: 100, mediaAssetKeys: keys }]
            } })
        });
        assert.equal(result.status, 200);
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        await app.evaluate("[...document.querySelectorAll('#workflow-snapshot-list button')].find(button=>button.textContent==='原地恢复').click()");
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await expectToastDuring(app, '已恢复工作流快照', () =>
            app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()"));
        await app.waitFor("document.querySelector('#old-images.node-preview')?.dataset.executionMode === 'freeze'");
        await app.waitFor("document.querySelector('#old-images img')?.naturalWidth > 0");
        await waitForAutosave(app);
        const response = await fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(name));
        assert.equal(response.status, 200);
        const saved = await response.json();
        assert.deepEqual(saved.nodes[0].mediaAssetKeys, keys);
        assert.equal(saved.nodes[0].type, 'ImagePreview');
    });
});

test('a missing result is restored as an explicit media placeholder', { timeout: 30000 }, async () => {
    const graph = { workflowId: 'snapshot-missing', nodes: [], connections: [] };
    const name = 'Snapshot missing';
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const response = await fetch(app.server.baseUrl + '/api/workflow-snapshots', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'create', workflowId: graph.workflowId, name: 'Missing result', document: {
                ...graph, nodes: [{ id: 'missing-image', type: 'ImageGenerate', x: 100, y: 100,
                    executionMode: 'freeze', mediaAssetKeys: ['media:' + 'a'.repeat(64)], imageCount: 1 }]
            } })
        });
        assert.equal(response.status, 200);
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        await app.evaluate("[...document.querySelectorAll('#workflow-snapshot-list button')].find(button=>button.textContent==='原地恢复').click()");
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.getElementById('toast-container').textContent.includes('部分媒体缺失')");
        await waitForAutosave(app);
        const persisted = await fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(name)).then(res => res.json());
        assert.equal(persisted.nodes[0].mediaIntegrity.state, 'missing');
        assert.equal(persisted.nodes[0].mediaIntegrity.missingItems.length, 1);
    });
});
