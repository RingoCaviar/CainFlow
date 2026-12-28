import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';
import { makeVideo } from './helpers/web-test-video.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const secret = 'web-016-example';
const active = 'document.querySelector("#toolbar-workflow-name").textContent';

async function configure({evaluate, click, waitFor}, endpoint, kind) {
    await click('#btn-settings');
    await click('#btn-add-provider');
    await evaluate(`(() => {
        for (const [field, value] of Object.entries({name: 'Batch', endpoint: '${endpoint}', apikey: '${secret}'})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.value = value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('blur'));
        }
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]")?.readOnly');
    await click('#btn-add-model');
    await waitFor('!!document.querySelector("#manual-model-id")');
    await evaluate(`const input=document.querySelector('#manual-model-id');
        input.value='${kind === 'image' ? 'gpt-image-1' : 'Model.Example'}'; input.dispatchEvent(new Event('blur'))`);
    const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
    await waitFor(ready);
    if (!await evaluate(`document.querySelector("input[data-task=${kind}]").checked`)) await click(`input[data-task=${kind}]`);
    await waitFor(ready);
    await evaluate(`const control = document.querySelector('select[data-task=${kind}]');
        control.value='${kind === 'image' ? 'openai' : 'veo-openai'}'; control.dispatchEvent(new Event('change'))`);
    await waitFor(ready);
    await click('#settings-close');
}

async function create({click, waitFor, evaluate}, name) {
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = '${name}';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor(`${active} === "${name}" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")`);
}

async function prepare(app, kind) {
    await create(app, 'B');
    await create(app, 'A');
    const {evaluate, waitFor, click} = app;
    const graph = {
        nodes: [
            {id: 'start', type: 'TextInput', text: 'Alpha|Beta', x: 0, y: 400},
            {id: 'source', type: 'TextSplit', text: 'Alpha|Beta', mergeOutputEnabled: true, delimiter: '|', x: 30, y: 100},
            {id: 'gen', type: kind === 'image' ? 'ImageGenerate' : 'VideoGenerate', x: 430, y: 100}
        ],
        connections: [
            { id: 'in', type: 'text', from: { nodeId: 'start', port: 'text' }, to: { nodeId: 'source', port: 'text' } },
            { id: 'link', type: 'text', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'gen', port: 'prompt' } }
        ]
    };
    await evaluate(`(() => {
        const source = document.querySelector('#import-file');
        const files = new DataTransfer();
        files.items.add(new File([JSON.stringify(${JSON.stringify(graph)})], 'batch.json', { type: 'application/json' }));
        source.files = files.files;
        source.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const confirm = '#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]';
    await waitFor(`!!document.querySelector("${confirm}")`);
    await click(confirm);
    await waitFor('document.body.innerText.includes("导入成功")');
    if (kind === 'video') await evaluate(`document.getElementById('gen-model-picker').closest('.node-model-settings').open=true`);
    await click('#gen-model-picker summary');
    await click('#gen-model-picker [data-site]');
    await click('#gen-model-picker [data-choice]');
}

async function watch({ evaluate }) {
    await evaluate(`(async () => {
        const { openWebDocuments, openOriginalsDirectory } = await import('./js/services/web-documents.js');
        const { createWebWorkflows } = await import('./js/services/web-workflows.js');
        const { createWebHistory } = await import('./js/services/web-history.js');
        const { siteId } = window.__cainflowRuntime;
        const db = await openWebDocuments(siteId);
        const { workflowServices, media } = createWebWorkflows(db);
        window.docs = db; window.graph = (name='A') => workflowServices.loadWorkflowFromFile(name);
        window.gen = () => graph().then(g => g.nodes.find(n => n.id==='gen'));
        window.originals = createWebHistory(await openOriginalsDirectory(siteId), db);
        window.media = media;
    })()`);
}

async function provider(t, app, kind) {
    const bytes = kind === 'image'
        ? await Promise.all(['red', 'blue'].map(name => readFile(new URL(`./fixtures/reference-${name}.png`, import.meta.url))))
        : [await makeVideo(app), await makeVideo(app, 75)];
    const responses = new Map(), calls = [], retry = new Set();
    const server = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Methods', 'POST, GET');
        res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        if (req.method === 'OPTIONS') return res.writeHead(204, {Connection: 'close'}).end();
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const prompt = req.method === 'POST' ? JSON.parse(Buffer.concat(chunks)).prompt : req.url.split('/')[3];
        calls.push([req.method, req.url, prompt]);
        const index = prompt === 'Alpha' ? 0 : 1;
        if (req.url.endsWith('/content')) return res.writeHead(200, {'content-type' : 'video/webm'}).end(bytes[index]);
        res.setHeader('content-type', 'application/json');
        if (kind === 'video' && req.method === 'POST') return res.end(JSON.stringify({id:prompt, status: 'queued'}));
        if (retry.has(prompt)) return res.end(JSON.stringify({id:prompt, status: "completed"}));
        responses.set(prompt, (fail = false) => {
            if (fail) {
                retry.add(prompt);
                return res.writeHead(503).end("{}");
            }
            return res.end(JSON.stringify(kind === 'image'
            ? {data: [{b64_json:bytes[index].toString('base64')}]}
            : {id:prompt, status: 'completed'}));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    await configure(app, 'http://127.0.0.1:' + server.address().port, kind);
    await prepare(app, kind);
    await watch(app);
    await app.evaluate(runWorkflowShortcut);
    for (let i = 0; i < 150 && responses.size < 2; i++) await pause(100);

    assert.equal(responses.size, 2);
    await app.click('.workflow-item[data-name="B"]');
    await app.waitFor(`${active} === "B"`);
    responses.get('Beta')();
    await app.waitFor('originals.getHistoryCount().then(n => n === 1)');
    return {calls, responses, bytes};
}

async function reload({send, evaluate, waitFor}) {
    await evaluate('window.before=true');
    await send('Page.reload');
    await waitFor('!window.before && window.__cainflowAppReady');
    await watch({evaluate});
}

async function openA(app) {
    if (!await app.evaluate('!!document.querySelector("#workflow-sidebar.active")')) await app.click('#btn-toggle-workflow');
    await app.waitFor('!!document.querySelector(".workflow-item[data-name=A]")');
    await app.click('.workflow-item[data-name=A]');
    await app.waitFor(`${active} === "A" && !!document.querySelector("#gen")`);
}

async function verify(app, bytes) {
    const node = await app.evaluate('gen()');
    assert.deepEqual(await app.evaluate("graph('B').then(g => g.nodes)"), []);
    assert.doesNotMatch(JSON.stringify(node), /blob:|web-016-example|data:image/);
    assert.equal(node.mediaAssetKeys.length, bytes.length);
    for (const [index, key] of node.mediaAssetKeys.entries()) {
        assert.deepEqual(await app.evaluate(`media.getImageAssetBlob("${key}").then(async b => Array.from(new Uint8Array(await b.arrayBuffer())))`), [...bytes[index]]);
    }
    return node;
}

for (const kind of ['image', 'video']) test(`Web restores background ${kind} results by input order after a workflow switch`, async t => withSite('/preview/', async app => {
    const { calls, responses, bytes } = await provider(t, app, kind);
    responses.get('Alpha')();
    await app.waitFor('originals.getHistoryCount().then(n => n === 2)');
    await app.waitFor('!document.querySelector(".workflow-item[data-name=A]").classList.contains("is-running")');
    await reload(app);
    const node = await verify(app, bytes);
    if (kind === 'video') {
        assert.deepEqual(node.videos.map(v => v.id), ['Alpha', 'Beta']);
        assert.equal(node.videoId, 'Beta');
        assert.equal(node.videoAssetKey, node.mediaAssetKeys[1]);
        assert.match(node.videoStatusText, /Beta/);
    } else {
        assert.deepEqual(node.mediaResult.items.map(item => item.assetId), node.mediaAssetKeys);
    }
    assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
    await openA(app);
}));

for (const kind of ['image', 'video']) test(`Web keeps a successful background ${kind} when an earlier slot fails`, async t => withSite('/preview/', async app => {
    const { calls, responses, bytes } = await provider(t, app, kind);
    responses.get('Alpha')(true);
    await app.waitFor('!document.querySelector(".workflow-item[data-name=A]").classList.contains("is-running")');
    await reload(app);
    const node = await verify(app, [bytes[1]]);

    assert.equal(await app.evaluate('originals.getHistoryCount()'), 1);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
    await openA(app);
    if (kind === 'video') {
        assert.equal(node.videos[0].id, 'Beta');
        assert.match(node.videoStatusText, /Alpha.*恢复/);
        await app.waitFor('document.querySelector("#gen-resume-video-id").value==="Alpha"');
        await app.click('#btn-settings');
        await app.evaluate(`(() => {
            const input = document.querySelector('[data-field=apikey]');
            input.value = '${secret}'; input.dispatchEvent(new Event('input', {bubbles: true})); input.dispatchEvent(new Event('blur'));
        })()`);
        await app.waitFor('document.querySelector("[data-field=apikey]").readOnly');
        await app.click('#settings-close');
        await app.click('#gen-resume-video');
        await app.waitFor('gen().then(n => n.videos?.length === 2)');
        const restored = await verify(app, bytes);
        assert.deepEqual(restored.videos.map(v => v.id), ['Alpha', 'Beta']);
        assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
        assert.equal(calls.filter(([, url]) => url === '/v1/videos/Beta/content').length, 1);
        assert.equal(await app.evaluate('originals.getHistoryCount()'), 2);
    } else {
        assert.equal(node.concurrentRequestStatus.requests[0].uncertain, true);
        assert.deepEqual(node.concurrentRequestStatus.requests.map(r => r.status), ['failed', 'success']);
    }
}));

test('A stale background publication cannot replace a newer workflow revision', async t => withSite('/', async app => {
    const {calls, responses} = await provider(t, app, 'image');
    await app.waitFor('gen().then(Boolean)');
    // Advance the stored revision while B is visible, without notifying the in-flight editor.
    const newer = await app.evaluate(`(async () => {
        const graphA = await graph();
        const tx = docs.openTransaction('readwrite');
        const store = tx.objectStore('documents');
        const get = store.get('workflow-catalogue');
        return new Promise((resolve, reject) => {
            get.onsuccess = () => {
                const catalogue = get.result;
                const entry = catalogue.entries.find(e => e.workflowId === graphA.workflowId);
                graphA.mediaOwnershipRevision = ++entry.revision;
                graphA.nodes.find(node => node.id === 'start').text = 'Newer edit';
                store.put({ version: 1, value: graphA }, 'workflow:' + entry.workflowId);
                store.put(catalogue, 'workflow-catalogue');
            };
            tx.oncomplete = () => resolve(graphA);
            tx.onabort = () => reject(tx.error);
        });
    })()`);
    assert.deepEqual(await app.evaluate('graph()'), newer);
    responses.get('Alpha')();
    await app.waitFor('originals.getHistoryCount().then(n => n === 2)');
    await app.waitFor('document.body.innerText.includes("版本冲突")');
    assert.deepEqual(await app.evaluate('graph()'), newer);
    assert.deepEqual(await app.evaluate("graph('B').then(g => g.nodes)"), []);
    assert.equal(calls.length, 2);
}));
