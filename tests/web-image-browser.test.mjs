import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { withSite } from './helpers/web-site.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { readFile } from 'node:fs/promises';
const key = 'image-example-test';
const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
async function setup({ evaluate, waitFor, click }, endpoint) {
    await click('#btn-settings');
    await click('#btn-add-provider');
    await evaluate(`(() => {
        for (const [field, value] of Object.entries({name: 'Test', endpoint: '${endpoint}', apikey: '${key}'})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.value=value;
            input.dispatchEvent(new Event('input', { bubbles:true }));
            input.dispatchEvent(new Event('blur'));
        }
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]")?.readOnly');
    await click('#btn-add-model');
    await waitFor('!!document.querySelector("#manual-model-id")');
    await evaluate(`const input=document.querySelector('#manual-model-id');
        input.value='gpt-image-1'; input.dispatchEvent(new Event('blur'))`);
    const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
    await waitFor(ready);
    if (!await evaluate('document.querySelector(\'input[data-task=image]\').checked')) await click('input[data-task=image]');
    await waitFor(ready);
    await evaluate(`const control = document.querySelector('select[data-task=image]');
        control.value='openai'; control.dispatchEvent(new Event('change'))`);
    await waitFor(ready);
    await click('#settings-close');
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Image';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Image" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
    await evaluate(`(() => {
        const source = document.querySelector('#import-file');
        const files = new DataTransfer();
        const nodes = [{id:'gen',type:'ImageGenerate',prompt:'Example',x:450,y:100},
            {id:'source',type:'ImageImport',x:20,y:100}, {id:'sink',type:'ImagePreview',x:950,y:100}];
        const connections = [{id:'ref',type:'image',from:{nodeId:'source',port:'image'},to:{nodeId:'gen',port:'referenceImages'}},
            {id:'out',type:'image',from:{nodeId:'gen',port:'image'},to:{nodeId:'sink',port:'image'}}];
        files.items.add(new File([JSON.stringify({nodes,connections})], 'image.json', { type: 'application/json' }));
        source.files = files.files;
        source.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const confirm = 'document.querySelector("#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]")';
    await waitFor(confirm + ' !== null');
    await evaluate(confirm + '.click()');
    await waitFor('document.body.innerText.includes("导入成功")');
    await click('#gen-model-picker summary');
    await click('#gen-model-picker [data-site]');
    await click('#gen-model-picker [data-choice]');
}

const blue = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));
const state = `(async () => {
    const { openWebDocuments, openOriginalsDirectory } = await import('./js/services/web-documents.js');
    const { createWebWorkflows } = await import('./js/services/web-workflows.js');
    const { createWebHistory } = await import('./js/services/web-history.js');
    const { siteId } = window.__cainflowRuntime;
    const db = await openWebDocuments(siteId);
    const { workflowServices, media } = createWebWorkflows(db);
    window.graph = () => workflowServices.loadWorkflowFromFile('Image');
    window.originals = createWebHistory(await openOriginalsDirectory(siteId), db);
    window.media = media;
})()`;

async function run(t, mode, check) {
    const calls = [];
    const uploads = [];
    const server = createServer(async (request, response) => {
        const { method, url } = request;
        if (method === 'GET' && mode === 'acquire' && calls.length === 1) {
            calls.push(method);
            return response.writeHead(200).end(blue);
        }
        response.setHeader('Access-Control-Allow-Origin', request.headers.origin || '*');
        response.setHeader('Access-Control-Allow-Methods', 'POST, GET');
        response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        if (method === 'OPTIONS') return response.writeHead(mode === 'preflight' ? 403 : 204).end();
        calls.push(method);
        if (method === 'GET') {
            assert.equal(request.headers.authorization, undefined);
            return response.writeHead(200, { 'content-type': 'image/png' }).end(blue);
        }
        const parts = [];
        for await (const chunk of request) parts.push(chunk);
        uploads.push({ url, headers: request.headers, body: Buffer.concat(parts) });
        if (mode === 'reject') return response.writeHead(403).end('denied: ' + key);
        const data = mode === 'inline' ? { b64_json: blue.toString('base64') }
            : { url: 'http://127.0.0.1:' + server.address().port + '/generated.png?sig=hidden' };
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ data: [data] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    await withSite('/preview/', async app => {
        const { evaluate, waitFor, send } = app;
        if (mode === 'unavailable') {
            await send('Page.addScriptToEvaluateOnNewDocument', { source:
                "navigator.storage.getDirectory = async () => { throw new DOMException('denied','NotAllowedError'); }" });
            await evaluate('window.before = true');
            await send('Page.reload');
            await waitFor('!window.before && window.__cainflowAppReady');
        }
        await setup(app, 'http://127.0.0.1:' + server.address().port);
        await evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))], 'copy.png', {type:'image/png'}));
            const input = document.getElementById('source-file');
            input.files = transfer.files;
            input.dispatchEvent(new Event('change',{bubbles:true}));
        })()`);
        await waitFor('[...document.querySelectorAll(".node-import img")].some(img=>img.naturalWidth>0)');
        if (mode !== 'unavailable') await evaluate(state);
        if (mode === 'revoked') await evaluate("navigator.storage.getDirectory = async () => { throw new DOMException('revoked','NotAllowedError'); }");
        if (mode === 'save') await evaluate(`(() => {
            const original = FileSystemDirectoryHandle.prototype.getFileHandle;
            FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) {
                if (this.name === 'originals' && options?.create && !name.startsWith('.probe-') && !window.retrySave)
                    throw new DOMException('full', 'QuotaExceededError');
                return original.call(this,name,options);
            };
        })()`);
        await evaluate(runWorkflowShortcut);
        await check(app, calls);
        assert.doesNotMatch(await evaluate('document.body.innerText'), /image-example-test|sig=hidden/);
        if (['unavailable', 'revoked', 'preflight'].includes(mode)) return;
        assert.equal(uploads.length, 1);
        const [{ url, headers, body }] = uploads;
        assert.equal(url, '/v1/images/edits');
        assert.equal(headers.authorization, 'Bearer ' + key);
        assert.match(headers['content-type'], /^multipart\/form-data/);
        assert.ok(body.includes('gpt-image-1'));
        assert.ok(body.includes(Buffer.from(png, 'base64')));
    });
}

const complete = 'document.querySelector("#gen-run-status").textContent==="完成"';
const failed = 'document.querySelector("#gen-run-status").textContent==="失败"';
const saved = 'graph().then(g=>g.nodes?.find(n=>n.id==="gen")?.imageAssetKey)';
const preview = '[...document.querySelectorAll("#sink img")].some(img=>img.naturalWidth>0)';

test('Web edits a reference, saves its original and restores downstream pixels after reload', async t => {
    await run(t, 'inline', async ({ evaluate, waitFor, send }, calls) => {
        await waitFor(complete);
        await waitFor(preview);
        await evaluate('window.before = true');
        await send('Page.reload');
        await waitFor('!window.before && window.__cainflowAppReady');
        await evaluate(state);
        await waitFor(preview);
        const key = await evaluate(saved);
        assert.match(key, /^media:[0-9a-f]{64}$/);
        assert.deepEqual(await evaluate(`media.getImageAssetBlob('${key}').then(async blob=>Array.from(new Uint8Array(await blob.arrayBuffer())))`), [...blue]);
        assert.deepEqual(await evaluate('originals.getHistory().then(entries=>entries.map(e=>e.image))'), ['data:image/png;base64,' + blue.toString('base64')]);
        assert.deepEqual(calls, ['POST']);
    });
});

test('Web preserves failed acquisition on immediate reload without persisting a signed link', async t => {
    await run(t, 'acquire', async ({ evaluate, waitFor, send }, calls) => {
        await waitFor(failed);
        await evaluate('window.before = true');
        await send('Page.reload');
        await waitFor('!window.before && window.__cainflowAppReady');
        await evaluate(state);
        const graph = await evaluate('graph()');
        const node = graph.nodes.find(n => n.id === 'gen');
        assert.equal(node.concurrentRequestStatus.requests[0].recovery, 'acquire');
        assert.equal(node.mediaResult.publish, false);
        assert.doesNotMatch(JSON.stringify(graph), /image-example-test|sig=hidden/);
        assert.deepEqual(calls, ['POST', 'GET']);
    });
});

for (const mode of ['acquire', 'save']) test('Web retries only the failed image stage: ' + mode, async t => {
    await run(t, mode, async ({ evaluate, waitFor, click }, calls) => {
        await waitFor(failed);
        await waitFor('document.body.innerText.includes("执行错误")');
        assert.equal(await evaluate('originals.getHistoryCount()'), 0);
        assert.deepEqual(calls, ['POST', 'GET']);
        await evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText==='确定' && b.checkVisibility())?.click();
            window.retrySave=true;document.querySelector('#gen').click()`);
        const button = '#image-parameter-panel [data-image-batch-retry]';
        await waitFor(`document.querySelector('${button}')?.textContent==='${mode==='save'?'重新保存':'重新下载'}'`);
        await click(button);
        await waitFor(complete);
        await waitFor(saved);
        await waitFor('document.querySelector("[data-image-batch-preview] img")?.naturalWidth>0');
        assert.equal(await evaluate('originals.getHistoryCount()'), 1);
        assert.deepEqual(calls, mode === 'save' ? ['POST', 'GET'] : ['POST','GET','GET']);
        assert.doesNotMatch(await evaluate('graph().then(JSON.stringify)'), /image-example-test|sig=hidden/);
    });
});

test('Web reports rejection without replay or original', async t => {
    await run(t, 'reject', async ({ evaluate, waitFor }, calls) => {
        await waitFor(failed);
        assert.equal(await evaluate('originals.getHistoryCount()'), 0);
        assert.deepEqual(calls, ['POST']);
    });
});

for (const mode of ['unavailable', 'revoked']) test('Web suppresses image submission when the original directory is ' + mode, async t => {
    await run(t, mode, async ({ waitFor }, calls) => {
        await waitFor('document.body.innerText.includes("已停用生成")');
        assert.deepEqual(calls, []);
    });
});

test('Web preflight refusal reports uncertainty without creating another image', async t => {
    await run(t, 'preflight', async ({ evaluate, waitFor }, calls) => {
        await waitFor(failed);
        assert.match(await evaluate('document.body.innerText'), /跨域预检/);
        assert.equal(await evaluate('originals.getHistoryCount()'), 0);
        assert.deepEqual(calls, []);
    });
});
