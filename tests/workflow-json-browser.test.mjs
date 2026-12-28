import test from 'node:test';
import assert from 'node:assert/strict';
import { withSite } from './helpers/web-site.mjs';
import { withAppBrowser } from './helpers/app-browser.mjs';

const legacy = {
    version: '1.2', canvas: { x: 0, y: 0, zoom: 1 },
    providers: [{ apikey: 'sentinel-key' }],
    nodes: [
        { id: 'source', type: 'TextInput', x: 80, y: 100, text: 'legacy' },
        { id: 'future', type: 'NextFilter', x: 480, y: 100, prompt: 'editable',
            options: { strength: 7, apiKey: 'sentinel-key', temporary: 'blob:sentinel', path: 'C:/sentinel' } },
        { id: 'original', type: 'FileImport', x: 900, y: 100, fileImport: {
            name: 'source.txt', kind: 'text', id: 'a'.repeat(32), path: '/tmp/sentinel' }, text: 'sentinel-copy' }
    ],
    connections: [{ id: 'line', type: 'text', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'future', port: 'query' } }],
    groups: [{ id: 'group', title: '保留分组', x: 60, y: 60, width: 770, height: 450, nodeIds: ['source', 'future'], noteIds: [], color: 'teal' }]
};

async function selectFile(app, value) {
    await app.evaluate(`(() => {
        const input = document.querySelector('#import-file');
        const files = new DataTransfer();
        files.items.add(new File([${JSON.stringify(JSON.stringify(value))}], 'legacy.json', { type: 'application/json' }));
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
}

async function exchange(app, value, label) {
    await selectFile(app, value);
    const button = 'document.querySelector("#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]")';
    await app.waitFor(button + ' !== null');
    await app.evaluate(button + '.click()');
    await app.waitFor('document.body.innerText.includes("导入成功") || document.body.innerText.includes("导入失败")');
    assert.match(await app.evaluate('document.body.innerText.slice(-500)'), /导入成功/);
    assert.equal(await app.evaluate('document.querySelector("#source textarea").value'), 'legacy');
    assert.equal(await app.evaluate('document.querySelector("#future textarea").value'), value.nodes.find(n => n.id === 'future').prompt);
    await app.evaluate(`(() => {
        const input = document.querySelector('#future textarea');
        input.value = ${JSON.stringify(label)};
        input.dispatchEvent(new Event('input', {bubbles: true}));
        const canvas = document.querySelector('#canvas-container');
        canvas.focus();
        window.key = key => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }));
        key('Enter');
    })()`);
    await app.waitFor('document.body.innerText.includes("无法运行节点")');
    await selectFile(app, { connections: [] });
    await app.waitFor('document.body.innerText.includes("无效的 CainFlow")');
    await app.evaluate(`document.addEventListener('click', event => {
        if (!event.target.matches('a[download]')) return;
        event.preventDefault();
        window.exportName = event.target.download;
        window.exchange = fetch(event.target.href).then(res => res.json());
    }, true); key('e')`);
    await app.waitFor('!!window.exchange');
    assert.match(await app.evaluate('window.exportName'), /^CainFlow_Project_.*\.json$/);
    const graph = await app.evaluate('window.exchange');
    assert.equal(graph.version, '1.3');
    assert.equal(graph.nodes.find(n => n.id === 'future').prompt, label);
    assert.equal(graph.nodes.find(n => n.id === 'future').options.strength, 7);
    assert.equal(graph.nodes.find(n => n.id === 'future').type, 'NextFilter');
    assert.deepEqual(graph.groups[0].nodeIds, ['source', 'future']);
    assert.deepEqual(graph.connections[0].to, legacy.connections[0].to);
    assert.deepEqual(graph.nodes.find(n => n.id === 'original').fileImport, { name: 'source.txt', kind: 'text' });
    assert.doesNotMatch(JSON.stringify(graph), /sentinel|a{32}/);
    return graph;
}

test('legacy lightweight JSON round-trips from Web to Python and back without local capabilities', async () => {
    let graph;
    await withSite('/preview/', async app => { graph = await exchange(app, legacy, 'web'); });
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        graph = await exchange(app, graph, 'local');
    });
    await withSite('/', async app => { await exchange(app, graph, 'web-again'); });
});

test('Web Save As exports the active named graph and ignores a late desktop bridge', async () => {
    await withSite('/', async app => {
        await app.click('#btn-new-workflow');
        await app.waitFor('document.activeElement?.id === "workflow-name-input"');
        await app.evaluate(`document.activeElement.value='Exchange';document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}))`);
        await app.waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Exchange"');
        await app.waitFor('document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
        await exchange(app, legacy, 'named graph');
        await app.evaluate(`window.__cainflowDesktop = { saveFile: () => {window.desktopCalled = true;} };
            window.showSaveFilePicker = async () => ({createWritable: async () => ({
                write: async blob => {window.savedGraph = JSON.parse(await blob.text())},
                close: async () => {}
            })});
            document.getElementById('workflow-context-menu').dataset.targetName = 'Exchange';
            document.getElementById('menu-save-as-workflow').click()`);
        await app.waitFor('window.savedGraph || window.desktopCalled || document.body.innerText.includes("另存为失败")');
        assert.equal(await app.evaluate('!!window.desktopCalled'), false);
        const graph = await app.evaluate('window.savedGraph');
        assert.ok(graph.workflowId);
        assert.equal(graph.mediaOwnershipRevision, 0);
        assert.equal(graph.nodes.find(n => n.id === 'future').prompt, 'named graph');
        assert.deepEqual(graph.groups[0].nodeIds, ['source', 'future']);
        assert.doesNotMatch(JSON.stringify(graph), /sentinel|a{32}/);
        await app.evaluate(`(async () => {
            delete window.__cainflowDesktop;
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            window.files = createWebWorkflows(await openWebDocuments(__cainflowRuntime.siteId)).workflowServices;
        })()`);
        await app.waitFor("files.loadWorkflowFromFile('Exchange').then(data => data.nodes.some(node => node.prompt === 'named graph'))");
        await app.send('Page.reload');
        await app.waitFor('!window.files && window.__cainflowAppReady');
        await app.waitFor('document.querySelector("#future textarea")?.value === "named graph"');
        assert.ok(await app.evaluate('!!document.querySelector("#future [data-port=query]")'));
    });
});
