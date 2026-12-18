import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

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
        await app.evaluate("document.querySelector('#group [data-group-action=run]').click()");
        await app.waitFor("window.snapshotRequestPending === true");
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        const click = label => app.evaluate(`[...document.querySelectorAll('#workflow-snapshot-list button')].find(button=>button.textContent===${JSON.stringify(label)}).click()`);
        await click('原地恢复');
        await app.waitFor("document.getElementById('snapshot-status').textContent.includes('正在运行')");
        await click('新建副本');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('已新建工作流')");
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
        const persisted = await fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(name)).then(res => res.json());
        assert.equal(persisted.nodes[0].mediaIntegrity.state, 'missing');
        assert.equal(persisted.nodes[0].mediaIntegrity.missingItems.length, 1);
    });
});
