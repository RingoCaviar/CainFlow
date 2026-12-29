import { setupImageProvider, setupImageWorkflow, importCanvas, state } from './helpers/web-image-workflow.mjs';
import test from 'node:test';
import { openNodeFailure } from './helpers/node-failure.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { withSite } from './helpers/web-site.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { readFile } from 'node:fs/promises';
const key = 'image-example-test';
const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const blue = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));

async function startImageServer(t, mode) {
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
    return { endpoint: 'http://127.0.0.1:' + server.address().port, calls, uploads };
}

async function run(t, mode, check) {
    const { endpoint, calls, uploads } = await startImageServer(t, mode);
    await withSite('/preview/', async app => {
        const { evaluate, waitFor, send } = app;
        if (mode === 'unavailable') {
            await send('Page.addScriptToEvaluateOnNewDocument', { source:
                "navigator.storage.getDirectory = async () => { throw new DOMException('denied','NotAllowedError'); }" });
            await evaluate('window.before = true');
            await send('Page.reload');
            await waitFor('!window.before && window.__cainflowAppReady');
        }
        await setupImageWorkflow(app, endpoint, key);
        await importCanvas(app);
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
        if (mode === 'inline') {
            await evaluate(`window.showDirectoryPicker = async () => (await navigator.storage.getDirectory())
                .getDirectoryHandle('exports', { create: true })`);
            await app.click('#btn-settings');
            await app.click('#settings-tab-button-general');
            await app.click('#general-settings-category-generation');
            await waitFor('document.querySelector("#web-dir-choose")?.disabled === false');
            await app.click('#web-dir-choose');
            await waitFor('document.querySelector("#global-dir-badge").textContent.includes("自动保存到 exports")');
            await app.click('#setting-image-save-use-prompt-filename');
            await app.click('#settings-close');
        }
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

test('Web opens missing image details from the failure marker without sending a request', async t => {
    const { endpoint, calls } = await startImageServer(t, 'inline');
    await withSite('/preview/', async app => {
        await setupImageWorkflow(app, endpoint, key);
        await importCanvas(app);
        await app.evaluate(runWorkflowShortcut);
        await openNodeFailure(app, 'source');
        assert.match(await app.evaluate('document.querySelector("#error-modal-msg").textContent'), /未载入素材图片/);
        assert.doesNotMatch(await app.evaluate('document.querySelector("#toast-container").innerText'), /未载入素材图片|未加载图片/);
        assert.deepEqual(calls, []);
    });
});

test('first Web image run leaves no pending draft when leaving immediately after completion', async t => {
    const { endpoint, calls } = await startImageServer(t, 'inline');
    await withSite('/preview/', async app => {
        const { click, evaluate, waitFor, send } = app;
        await setupImageProvider(app, endpoint, key);
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageGenerate]');
        await waitFor('document.querySelector(".node-generate")');
        const id = await evaluate('document.querySelector(".node-generate").id');
        await evaluate(`(() => {
            const prompt = document.getElementById('${id}-prompt');
            prompt.value = 'blue';
            for (const type of ['input', 'change']) prompt.dispatchEvent(new Event(type, { bubbles: true }));
        })()`);
        for (const selector of ['summary', '[data-site]', '[data-choice]']) {
            await click('#' + id + '-model-picker ' + selector);
        }
        await evaluate(runWorkflowShortcut);
        await waitFor(`document.getElementById('${id}-run-status')?.textContent === '完成'`);
        // Wait for the final node state in either store, without waiting out the autosave delay.
        await evaluate(`(async () => {
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(__cainflowRuntime.siteId);
            window.finalState = async () => {
                const tx = db.openTransaction('readonly');
                const store = tx.objectStore('documents');
                const graphs = store.getAll(IDBKeyRange.bound('workflow:', 'workflow;'));
                const drafts = store.getAll(IDBKeyRange.bound('recovery:', 'recovery;'));
                await new Promise(resolve => tx.oncomplete = resolve);
                return { saved: graphs.result[0]?.value.nodes[0]?.isSucceeded === true,
                    pending: drafts.result.some(d => d.data.nodes[0]?.isSucceeded === true) };
            };
        })()`);
        await waitFor('finalState().then(s => s.saved || s.pending)');
        assert.deepEqual(await evaluate('finalState()'), { saved: true, pending: false });
        await waitFor('[...document.querySelectorAll(".node-generate img")].some(img => img.naturalWidth > 1)');
        // Let the decoded preview's automatic sizing run before checking the exit guard.
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
        assert.equal(await evaluate('dispatchEvent(new Event("beforeunload", { cancelable:true }))'), true);
        await send('Page.reload');
        await waitFor('!window.finalState && window.__cainflowAppReady');
        assert.equal(await evaluate('document.querySelector("#web-workflow-notice").open'), false);
        await evaluate(state);
        assert.deepEqual(await evaluate(`graph('未命名工作流').then(async g =>
            Array.from(new Uint8Array(await (await media.getImageAssetBlob(g.nodes[0].imageAssetKey)).arrayBuffer())))`), [...blue]);
        assert.deepEqual(calls, ['POST']);
    });
});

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
        const output = await evaluate(`(async () => {
            const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('exports');
            const names = await Array.fromAsync(dir.keys());
            const file = await (await dir.getFileHandle(names[0])).getFile();
            return { names, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) };
        })()`);
        assert.equal(output.names.length, 1);
        assert.match(output.names[0], /^Example_.*\.png$/);
        assert.deepEqual(output.bytes, [...blue]);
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
        await openNodeFailure({ evaluate, waitFor }, 'gen');
        await waitFor('document.body.innerText.includes("执行错误")');
        if (mode === 'acquire') assert.match(await evaluate('document.body.innerText'), /跨域/);
        assert.equal(await evaluate('originals.getHistoryCount()'), 0);
        assert.deepEqual(calls, ['POST', 'GET']);
        await evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText==='确定' && b.checkVisibility())?.click();
            window.retrySave=true;document.querySelector('#gen').click()`);
        const button = '#image-parameter-panel [data-image-batch-retry]';
        await waitFor(`document.querySelector('${button}')?.textContent==='${mode==='save'?'重新保存':'重新下载'}'`);
        await click(button);
        await waitFor(complete);
        assert.equal(await evaluate('document.querySelector("#gen .node-failure-indicator").checkVisibility()'), false);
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
        await openNodeFailure({ evaluate, waitFor }, 'gen');
        assert.match(await evaluate('document.body.innerText'), /跨域预检/);
        assert.equal(await evaluate('originals.getHistoryCount()'), 0);
        assert.deepEqual(calls, []);
    });
});
