import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { withSite } from './helpers/web-site.mjs';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { buildWorkflowPackage, readWorkflowPackage } from '../js/features/workflow/workflow-package.js';

const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
const key = 'media:' + createHash('sha256').update(png).digest('hex');
const fixture = await buildWorkflowPackage({
    version: '1.3', canvas: { x: 10, y: 20, zoom: 1 }, nodes: [
        ...['source', 'copy'].map((id, i) => ({
            id, type: 'ImageImport', x: i * 420, y: 100, imageImportAssetKey: key, mediaAssetKeys: [key]
        })),
        { id: 'external', type: 'ImageImport', x: 900, y: 100, importMode: 'original',
            fileImport: { name: 'source.txt', kind: 'text', id: 'a'.repeat(32), path: 'C:/sentinel' } }
    ]
}, async () => new Blob([png], { type: 'image/png' }));

async function select({ evaluate }, blob) {
    const bytes = Buffer.from(await blob.arrayBuffer()).toString('base64');
    await evaluate(`(() => {
        const input = document.querySelector("#workflow-package-file");
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob('${bytes}'), c => c.charCodeAt(0))], 'test.cainflow'));
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
}

async function nameProject(app, file, name) {
    await select(app, file);
    await app.waitFor('document.activeElement?.id === "workflow-name-input"');
    await app.evaluate(`document.activeElement.value='${name}'; document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key:'Enter', bubbles:true, cancelable:true }))`);
}

async function exportProject(app, name) {
    await app.evaluate(`document.addEventListener('click', e => {
        if (!e.target.matches('a[download]')) return;
        e.preventDefault();
        window.filename = e.target.download;
        window.saved = fetch(e.target.href).then(r => r.arrayBuffer()).then(data => Array.from(new Uint8Array(data)));
    }, true);
    document.querySelector('#btn-export-package').click()`);
    await app.waitFor('!!window.saved');
    assert.equal(await app.evaluate('window.filename'), name + '.cainflow');
    return new Blob([new Uint8Array(await app.evaluate('window.saved'))]);
}

async function exchange(app, blob, name, testFailure = false) {
    await nameProject(app, blob, name);
    await app.waitFor(`document.querySelector('#toolbar-workflow-name').textContent === '${name}' &&
        document.querySelector('#workflow-name-dialog').classList.contains('hidden')`);
    await app.waitFor('document.body.innerText.includes("请重新定位 1 个外部原文件")');
    const loaded = '["source","copy"].every(id => [...document.getElementById(id).querySelectorAll("img")].some(img => img.naturalWidth > 0))';
    await app.waitFor(loaded);
    if (testFailure) {
        await select(app, blob.slice(0, -1));
        await app.waitFor('document.body.innerText.includes("项目包损坏")');
        await nameProject(app, blob, name);
        await app.waitFor('document.body.innerText.includes("已存在名为")');
        await app.evaluate("document.querySelector('#workflow-name-dialog [data-dialog-style-1-action=cancel]').click()");
        await app.waitFor(`document.querySelector('#workflow-name-dialog').classList.contains('hidden')`);
        assert.ok(await app.evaluate(loaded));
    }
    const next = await exportProject(app, name);
    const { graph, assets } = await readWorkflowPackage(next);
    const expected = (await readWorkflowPackage(blob)).assets;
    assert.deepEqual([...assets.keys()], [...expected.keys()]);
    if (expected.size > 1) {
        await app.waitFor('document.querySelector("#movie [data-file-import-video]")?.readyState >= 2');
        const mediaKey = graph.nodes.find(node => node.id === 'movie').videoAssetKey;
        assert.equal(assets.get(mediaKey).type, 'video/webm');
        assert.deepEqual(await assets.get(mediaKey).arrayBuffer(), await expected.get(mediaKey).arrayBuffer());
    }
    assert.deepEqual(graph.nodes.filter(n => n.imageImportAssetKey).map(n => n.imageImportAssetKey), [key, key]);
    assert.equal(graph.nodes.find(n => n.id === 'external').fileImport.name, 'source.txt');
    assert.doesNotMatch(await next.text(), /sentinel|a{32}/);
    return next;
}

test('static Web and Python exchange a shared managed image and video, retain external relocation and reject damaged or duplicate imports',
    { timeout: 120000 }, async () => {
        let project;
        await withSite('/preview/', async app => {
            const movie = new Blob([new Uint8Array(await app.evaluate(`(async () => {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 48;
                const stream = canvas.captureStream(12);
                const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
                const chunks = [];
                recorder.ondataavailable = e => chunks.push(e.data);
                const done = new Promise(resolve => recorder.onstop = resolve);
                recorder.start();
                for (let frame = 0; frame < 6; frame++) {
                    canvas.getContext('2d').fillRect(0, frame * 5, 30, 5);
                    await new Promise(resolve => setTimeout(resolve, 90));
                }
                recorder.stop();
                await done;
                stream.getTracks().forEach(track => track.stop());
                return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
            })()`))], { type: 'video/webm' });
            const videoAssetKey = 'media:' + createHash('sha256').update(Buffer.from(await movie.arrayBuffer())).digest('hex');
            const { graph, assets } = await readWorkflowPackage(fixture);
            graph.nodes.push({ id: 'movie', type: 'ImageImport', x: 0, y: 500, videoAssetKey });
            assets.set(videoAssetKey, movie);
            project = await exchange(app, await buildWorkflowPackage(graph, id => assets.get(id)), 'First', true);
        });
        await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
            project = await exchange(app, project, 'Local', true);
        });
        await withSite('/', async app => { await exchange(app, project, 'Returned'); });
    });

test('Web interrupted package publication does not replace the active graph or create a partial workflow', async () => {
    await withSite('/', async app => {
        await app.click('#btn-toggle-workflow');
        await app.click('#workflow-header-more summary');
        await app.waitFor(`['import-package', 'export-package'].every(id => {
            const button = document.getElementById('btn-' + id);
            const rect = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        })`);
        await app.click('#workflow-header-more summary');
        await nameProject(app, fixture, 'Saved');
        await app.waitFor('document.body.innerText.includes("项目包已导入")');
        await app.evaluate(`(async () => {
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const documents = await openWebDocuments(window.__cainflowRuntime.siteId);
            window.library = createWebWorkflows(documents).workflowServices;
            window.addRecord = IDBObjectStore.prototype.add;
            IDBObjectStore.prototype.add = function(record, ...args) {
                const request = addRecord.call(this, record, ...args);
                if (record?.value?.workflowId && record.value.nodes?.length) this.transaction.abort();
                return request;
            };
        })()`);
        // Compare user content and identity. Source protection can flush
        // layout defaults and increment the saved revision before switching.
        const readSource = async () => {
            const { workflowId, canvas, connections, nodes } = await app.evaluate("library.loadWorkflowFromFile('Saved')");
            return { workflowId, canvas, connections, nodes: nodes.map(({ id, x, y, type, imageImportAssetKey, fileImport }) =>
                ({ id, x, y, type, imageImportAssetKey, fileImport })) };
        };
        const original = await readSource();
        await nameProject(app, fixture, 'New');
        await app.waitFor('document.querySelector("#workflow-name-dialog [data-dialog-style-1-note]")?.textContent.includes("失败")');
        assert.deepEqual(await app.evaluate('library.fetchWorkflows()'), ['Saved']);
        assert.deepEqual(await readSource(), original);
        await app.evaluate(`IDBObjectStore.prototype.add = addRecord;
            document.querySelector('#workflow-name-dialog [data-dialog-style-1-action=confirm]').click()`);
        await app.waitFor('document.querySelector("#toolbar-workflow-name").textContent === "New"');
        const copy = await app.evaluate("library.loadWorkflowFromFile('New')");
        assert.notEqual(copy.workflowId, original.workflowId);
        assert.equal(copy.nodes[0].imageImportAssetKey, key);
        assert.deepEqual(await readSource(), original);
    });
});

test('a generated result, its preview and an editable unknown node survive edits on both runtimes', async () => {
    const blue = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));
    const output = 'media:' + createHash('sha256').update(blue).digest('hex');
    const { graph, assets } = await readWorkflowPackage(fixture);
    assets.set(output, new Blob([blue], { type: 'image/png' }));
    const result = { imageAssetKey: output, mediaAssetKeys: [output], imageCount: 1, isSucceeded: true };
    graph.nodes.push(
        { id: 'gen', type: 'ImageGenerate', x: 410, y: 550, prompt: 'paint', generationCount: 1, ...result },
        { id: 'sink', type: 'ImagePreview', x: 980, y: 550, ...result },
        { id: 'future', type: 'FutureFilter', x: 1480, y: 550, prompt: 'original', options: { strength: 7 } },
        { id: 'fragment', type: 'Text', x: 40, y: 990, text: 'text from template' }
    );
    graph.connections = [
        { id: 'ref', type: 'image', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'gen', port: 'referenceImages' }, order: 0 },
        { id: 'out', type: 'image', from: { nodeId: 'gen', port: 'image' }, to: { nodeId: 'sink', port: 'image' } }
    ];
    graph.promptAgent = { messages: [{ text: 'private-conversation' }] };
    graph.nodes.find(node => node.id === 'gen').mediaTaskBinding = { remoteTaskId: 'private-job' };
    let file = await buildWorkflowPackage(graph, id => assets.get(id));
    const layout = nodes => nodes.map(({ id, type, x, y }) => [id, type, x, y]).sort();
    async function transfer(app, name, previous) {
        assert.doesNotMatch(await file.text(), /private-conversation|private-job|private-original|sentinel/);
        await nameProject(app, file, name);
        await app.waitFor('document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
        await app.waitFor('document.body.innerText.includes("请重新定位 1 个外部原文件")');
        await app.waitFor('[...document.querySelectorAll("#sink img")].some(img => img.naturalWidth > 0)');
        assert.equal(await app.evaluate('document.querySelector("#future textarea").value'), previous);
        if (name === 'Web') {
            await app.evaluate(`(async () => {
                const handle = await (await navigator.storage.getDirectory()).getFileHandle('source.txt', { create: true });
                const writer = await handle.createWritable();
                await writer.write('private-original');
                await writer.close();
                window.showOpenFilePicker = async () => [handle];
            })()`);
            await app.click('#external [data-file-import-recover]');
            await app.waitFor('document.querySelector("#external [data-file-import-preview]").value === "private-original"');
        }
        await app.evaluate(`(() => {
            const input = document.querySelector('#future textarea');
            input.value = '${name}';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        file = await exportProject(app, name);
        const { graph: restored, assets: media } = await readWorkflowPackage(file);
        const node = id => restored.nodes.find(n => n.id === id);
        assert.deepEqual(layout(restored.nodes), layout(graph.nodes));
        assert.deepEqual(restored.connections, graph.connections);
        assert.equal(node('gen').prompt, 'paint');
        assert.equal(node('gen').generationCount, 1);
        assert.equal(node('fragment').text, 'text from template');
        assert.equal(node('future').options.strength, 7);
        assert.equal(node('future').prompt, name);
        assert.equal(node('external').fileImport.id, undefined);
        assert.equal(node('external').fileImport.name, 'source.txt');
        for (const id of ['gen', 'sink']) assert.deepEqual(node(id).mediaAssetKeys, [output]);
        assert.equal(media.size, 2);
        for (const [id, blob] of assets) assert.deepEqual(await media.get(id).arrayBuffer(), await blob.arrayBuffer());
    }
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, app => transfer(app, 'Local', 'original'));
    await withSite('/preview/', app => transfer(app, 'Web', 'Local'));
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, app => transfer(app, 'Returned', 'Web'));
    assert.doesNotMatch(await file.text(), /private-conversation|private-job|private-original|sentinel/);
});
