import { setupImageWorkflow, importCanvas, state } from './helpers/web-image-workflow.mjs';
import { openNodeFailure } from './helpers/node-failure.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { withSite } from './helpers/web-site.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { readFile } from 'node:fs/promises';
const key = 'image-example-test';
const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');

const log = 'document.getElementById("prompt-agent-messages").textContent';
async function chat(app, message) {
    await app.evaluate(`(() => {
        const input = document.querySelector('#prompt-agent-input');
        input.value = ${JSON.stringify(message)};
        input.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true, cancelable:true}));
    })()`);
}

async function open(app) {
    if (!await app.evaluate('document.querySelector("#prompt-agent-panel.active")')) await app.click('#btn-prompt-agent');
    await app.waitFor('document.querySelector("#prompt-agent-panel.active")');
}

async function provider(t, app, reply = () => ({ intent: 'chat', message: '工作流独有回复' })) {
    const calls = [];
    const server = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Methods', 'POST');
        res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
        assert.equal(req.headers.authorization, 'Bearer ' + key);
        const chunks = [];
        for await (const part of req) chunks.push(part);
        calls.push({path: req.url, body: Buffer.concat(chunks)});
        if (req.url.includes('images')) return res.writeHead(200, {'Content-Type':'application/json'})
            .end(JSON.stringify({data:[{b64_json:png}]}));
        const result = await reply();
        if (result === null) {
            // A successful HTTP status with a truncated event stream.
            return res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': 4096, Connection: 'close' })
                .end('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
        }
        const content = JSON.stringify(result);
        if (!JSON.parse(calls.at(-1).body).stream) return res.writeHead(200, {'Content-Type':'application/json'})
            .end(JSON.stringify({choices:[{message:{content}}]}));
        res.writeHead(200, {'Content-Type':'text/event-stream'});
        res.end('data: ' + JSON.stringify({choices:[{index:0,delta:{content},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.close();server.closeAllConnections();});
    await setupImageWorkflow(app, 'http://127.0.0.1:' + server.address().port, key, { chat: true });
    await app.evaluate(state);
    return calls;
}

async function switchToOther(app) {
    const {click, evaluate, waitFor} = app;
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Other';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', bubbles:true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent==="Other" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
    await open(app);
}

test('Web Agent warns about billing after an interrupted reply and only resends on explicit retry', async t => withSite('/', async app => {
    const replies = [null, { intent: 'chat', message: '已手动重试' }];
    const calls = await provider(t, app, () => replies.shift());
    await open(app);
    await app.click('#prompt-agent-model + button');
    await app.click('#prompt-agent-model-menu [data-provider-id]');
    await chat(app, '检查背景色');
    await app.waitFor("document.querySelector('#prompt-agent-cancel').hidden && document.querySelector('#prompt-agent-send:enabled')");
    assert.equal(calls.length, 1);
    assert.match(await app.evaluate(log), /计费/);
    await app.click('.prompt-agent-message-error [data-agent-request-retry]');
    await app.waitFor(log + ".includes('已手动重试')");
    assert.equal(calls.length, 2);
}));

test('Web Agent keeps its draft on blank canvas clicks until explicitly closed', async () => withSite('/preview/', async app => {
    await open(app);
    assert.equal(await app.evaluate(`(() => {
        document.querySelector('#prompt-agent-input').value = '保留草稿';
        const canvas = document.querySelector('#canvas-container');
        for (const type of ['pointerdown', 'pointerup']) {
            canvas.dispatchEvent(new PointerEvent(type, { button: 0, pointerId: 1, bubbles: true }));
        }
        canvas.click();
        return document.querySelector('#prompt-agent-panel.active #prompt-agent-input')?.value;
    })()`), '保留草稿');
    await app.click('#btn-prompt-agent');
    await app.waitFor('!document.querySelector("#prompt-agent-panel.active")');
}));

test('Web Agent explains fresh batches before and after applying without running', async t => withSite('/', async app => {
    const calls = await provider(t, app, () => ({ intent: 'generate', canvasPlan: { version: 1,
        steps: [{ id: 'sunset', type: 'ImageGenerate', parameters: { prompt: 'harbor' } }], connections: [] } }));
    await importCanvas(app);
    await open(app);
    await app.click('#prompt-agent-model + button');
    await app.click('#prompt-agent-model-menu [data-provider-id]');
    await app.click('#prompt-agent-image-model + button');
    await app.click('#prompt-agent-image-model-menu [data-provider-id]');
    await chat(app, '新建一个生图节点，画海港');
    const footer = "document.querySelector('.prompt-agent-plan-footer')";
    await app.waitFor(footer + ' !== null');
    assert.match(await app.evaluate(footer + '.innerText'), /每次.*新建一批节点/);
    await app.evaluate(`[...${footer}.querySelectorAll('button')].find(button => button.textContent === '仅应用').click()`);
    await app.waitFor(footer + ".innerText.includes('已应用并保存')");
    assert.match(await app.evaluate(footer + '.innerText'), /在画布上操作/);
    assert.equal(calls.length, 1);
}));

test('Web Agent previews and saves edits and new nodes despite a step ID collision', async t => withSite('/', async app => {
    const calls = await provider(t, app, () => ({ intent: 'generate', canvasPlan: { version: 1,
        steps: [{ id: 'gen', type: 'Text', parameters: { text: 'independent' }, execute: false },
            { id: 'sink', nodeId: 'sink', type: 'ImagePreview', patch: { title: '成品预览' } }] } }));
    await importCanvas(app);
    await open(app);
    await app.click('#prompt-agent-model + button');
    await app.click('#prompt-agent-model-menu [data-provider-id]');
    await app.evaluate(`(() => {
        const node = document.getElementById('sink'), rect = node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: rect.left + 15, clientY: rect.top + 15 }));
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    })()`);
    await chat(app, '将选中节点改名为成品预览，另外新建一个文本节点');
    const card = 'document.querySelector(".prompt-agent-canvas-plan")';
    await app.waitFor(card + ' !== null');
    assert.equal(calls.length, 1);
    assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer>.node').length"), 3);
    await app.evaluate(`[...${card}.querySelectorAll('button')].find(button => button.textContent === '仅应用').click()`);
    await app.waitFor('graph().then(data => data.nodes.length === 4)');
    const nodes = await app.evaluate('graph().then(data => data.nodes.map(({ id, type, text, customTitle }) => ({ id, type, text, customTitle })))');
    assert.equal(nodes.find(node => node.id === 'gen').type, 'ImageGenerate');
    assert.equal(nodes.find(node => node.id === 'sink').customTitle, '成品预览');
    assert.ok(nodes.some(node => node.type === 'Text' && node.text === 'independent' && node.id !== 'gen'));
}));

test('Web Agent restores the active conversation and imports only user-confirmed originals without a desktop bridge', async t => withSite('/preview/', async app => {
    const { evaluate, click, waitFor, send } = app;
    const calls = await provider(t, app);
    await open(app);
    await click('#prompt-agent-model + button');
    await click('#prompt-agent-model-menu [data-provider-id]');
    await chat(app, '如何为作品搭配颜色？');
    await waitFor(log + '.includes("工作流独有回复")');
    await waitFor('graph().then(data=>JSON.stringify(data.promptAgent||{}).includes("工作流独有回复"))');
    assert.doesNotMatch(await evaluate('graph().then(data=>JSON.stringify(data))'), new RegExp(key));
    await switchToOther(app);
    assert.doesNotMatch(await evaluate(log), /工作流独有回复|如何为作品/);
    await click('#btn-toggle-workflow');
    await waitFor('document.querySelector(".workflow-item[data-name=Image]")');
    await click('.workflow-item[data-name=Image]');
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent==="Image"');
    await evaluate('window.oldPage = true');
    await send('Page.reload');
    await waitFor('!window.oldPage && window.__cainflowAppReady');
    await open(app);
    await waitFor(log + '.includes("工作流独有回复")');
    await evaluate('window.__cainflowDesktop={chooseAgentImages(){window.nativeCalled=true;}}');
    await evaluate(`window.showOpenFilePicker = async ({multiple}) => {
        if (!multiple) throw Error('multiple required');
        const dir = await navigator.storage.getDirectory();
        return Promise.all(['first.png','second.png'].map(async name => {
            const handle = await dir.getFileHandle(name, { create:true });
            const writer = await handle.createWritable();
            await writer.write(Uint8Array.from(atob('${png}'), c => c.charCodeAt(0)));
            await writer.close();
            return handle;
        }));
    }`);
    const pick = async () => {
        await chat(app, '导入本机原图');
        await waitFor('document.querySelector("#app-action-dialog .btn-primary")?.textContent==="选择图片"');
        await click('#app-action-dialog .btn-primary');
        await waitFor('document.querySelector("#app-action-dialog .btn-primary")?.textContent==="按此顺序导入"');
        assert.match(await evaluate('document.querySelector("#app-action-dialog").textContent'), /Image.*first\.png.*second\.png/s);
    };
    await pick();
    await click('#app-action-dialog .btn-secondary');
    await waitFor(log + '.includes("已取消导入")');
    assert.equal(await evaluate('document.querySelectorAll("#nodes-layer .node").length'), 0);
    await pick();
    await click('#app-action-dialog .btn-primary');
    await waitFor(log + '.includes("已导入 2 张本机原图")');
    await waitFor('document.querySelectorAll("[data-file-import-name]").length===2');
    assert.deepEqual(await evaluate('[...document.querySelectorAll("[data-file-import-name]")].map(e=>e.textContent)'), ['first.png','second.png']);
    await chat(app, '撤销');
    await waitFor(log + '.includes("已撤销上一步画布操作")');
    await waitFor('document.querySelectorAll("#nodes-layer .node").length===0');
    assert.equal(await evaluate('!!window.nativeCalled'), false);
    await chat(app, '重做');
    await waitFor(log + '.includes("已重做上一步画布操作")');
    await evaluate('window.oldPage=true');
    await send('Page.reload');
    await waitFor('!window.oldPage && window.__cainflowAppReady && document.querySelectorAll("[data-file-import-name]").length===2');
    await waitFor('[...document.querySelectorAll("[data-file-import-recover]")].every(e=>e.hidden)');
    assert.equal(calls.length, 1);
}));

test('Web Agent needs a click to load public search pixels and never sends credentials or follows redirects', async () => {
    await withSite('/preview/', async ({ evaluate, waitFor, click }) => {
        await evaluate(`(async () => {
            const { createAgentWebImageReader } = await import('./js/features/prompt-agent/prompt-agent-web-image.js');
            const { renderAgentSearch } = await import('./js/features/prompt-agent/prompt-agent-search-ui.js');
            window.pixelRequests = [];
            window.readPixel = createAgentWebImageReader({ direct:true, fetchRef: async (url, init) => {
                pixelRequests.push([url,init.credentials,init.mode,init.redirect,init.referrerPolicy,!!init.headers]);
                if (url.endsWith('/cors')) throw TypeError('blocked');
                if (url.endsWith('/huge')) return new Response('x', {headers:{'content-type':'image/png','content-length':'25000000'}});
                if (url.endsWith('/html')) return new Response('<svg>', {headers:{'content-type':'text/html'}});
                return new Response(Uint8Array.from(atob('${png}'), c => c.charCodeAt(0)), {headers:{'content-type':'image/png'}});
            }});
            const container = document.createElement('div');
            document.body.appendChild(container);
            renderAgentSearch({documentRef:document, container, body:document.createElement('div'), text:'图片', isCurrent:()=>true,
                search:{ searched:true, kind:'images', images:[{ id:'p', title:'pixel',
                    imageUrl:'https://cdn.example.com/pixel', pageUrl:'https://www.example.com/page' }] },
                readImage:readPixel, preview:([image])=>window.pixelPreview=image,
                importImage:async image=>window.addedPixel=await readPixel(image.imageUrl) });
        })()`);
        for (const url of ['https://localhost/a', 'https://127.0.0.1/a', 'https://0x7f000001/a',
            'https://[::1]/a', 'https://lan.internal/a', 'https://me:pass@host.example.com/a', 'file:///a', 'http://host.example.com/a']) {
            assert.equal(await evaluate(`readPixel(${JSON.stringify(url)}).then(()=>false,()=>true)`), true);
        }
        assert.deepEqual(await evaluate('pixelRequests'), []);
        await click('.prompt-agent-search-image > button');
        await waitFor('document.querySelector(".prompt-agent-search-image img").naturalWidth>0');
        await click('.prompt-agent-search-image .prompt-agent-actions button');
        await click('.prompt-agent-search-image .prompt-agent-actions button:last-child');
        await waitFor('window.addedPixel && window.addedPixel===window.pixelPreview');
        assert.equal(await evaluate('addedPixel'), 'data:image/png;base64,' + png);
        assert.deepEqual(await evaluate('pixelRequests'), [['https://cdn.example.com/pixel','omit','cors','error','no-referrer',false]]);
        for (const name of ['html','huge','cors']) {
            const message = await evaluate(`readPixel("https://cdn.example.com/${name}").then(()=>'',e=>e.message)`);
            assert.match(message, name === 'cors' ? /跨域/ : /无效/);
        }
    });
});

test('Agent and manual runs share scoped originals, history and delivery', async t => withSite('/', async app => {
    const {evaluate, waitFor} = app;
    const calls = await provider(t, app);
    await importCanvas(app);
    await evaluate(`(() => {
        const file = new File([Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))], 'selected.png', {type:'image/png'});
        window.showOpenFilePicker = async () => [{
            kind:'file', getFile:async () => { if(window.denied) throw new Error('no'); return file; }
        }];
        document.querySelector('#source .image-first-empty-action').click();
    })()`);
    const resultCount = 'originals.getHistoryCount()';
    const complete = 'document.querySelector("#gen-run-status").textContent==="完成" && document.querySelector("#btn-stop").disabled';
    await waitFor('document.querySelector("[data-file-import-name]").textContent==="selected.png"');
    await evaluate(runWorkflowShortcut);
    await waitFor(complete);
    assert.equal(await evaluate(resultCount), 1);
    const savedPreview = 'graph().then(({nodes}) => nodes.find(n=>n.id==="sink").imageAssetKey)';
    const manualPreview = await evaluate(savedPreview);
    assert.match(manualPreview, /^media:[0-9a-f]{64}$/);
    await open(app);
    await chat(app,'运行当前工作流');
    await waitFor(resultCount + '.then(n=>n===2)');
    await waitFor(complete);
    assert.equal(await evaluate(savedPreview), manualPreview);
    for (const call of calls) {
        assert.equal(call.path, '/v1/images/edits');
        assert.ok(call.body.includes(Buffer.from(png,'base64')));
    }
    assert.deepEqual(await evaluate('originals.getHistory().then(entries=>entries.map(e=>e.image))'), Array(2).fill('data:image/png;base64,'+png));
    await chat(app,'给最新历史图片添加备注「海报」');
    await waitFor(log + '.includes("已保存历史图片备注")');
    const projection = await evaluate(`(async () => {
        const {items:[first]} = await originals.listHistoryImages({});
        const {historyReference, readSelectedHistoryImage} = await import('./js/features/history/history-reference.js');
        const read = version => readSelectedHistoryImage(originals.getHistoryEntry, historyReference(first.id, version));
        return [first.note, 'relativePath' in first, 'thumb' in first, await read(first.fileVersion), await read('stale')];
    })()`);
    assert.deepEqual(projection, ['海报', false, false, 'data:image/png;base64,' + png, '']);
    await evaluate('window.denied=true');
    await waitFor('!document.querySelector("[data-file-import-recover]").hidden');
    // Revocation replaces the preview with a summary. Let the queued card resize
    // finish before Agent captures the canvas revision for this run.
    await evaluate('new Promise(resolve => requestAnimationFrame(resolve))');
    await chat(app,'运行当前工作流');
    await openNodeFailure(app, 'source');
    await waitFor('document.querySelector("#error-modal-msg").textContent.includes("重新定位")');
    await app.click('#modal-error .btn-primary');
    await waitFor('document.querySelector("#btn-stop").disabled');
    assert.equal(await evaluate('[...document.querySelectorAll("#setting-canvas-mcp-enabled")].filter(e=>e.getClientRects().length).length'), 0);
    await switchToOther(app);
    await chat(app, '运行节点 @图片[gen]');
    await waitFor(log + '.includes("当前画布找不到指定节点")');
    assert.equal(await evaluate(resultCount), 2);
    assert.equal(calls.length, 2);
}));

test('A late reply keeps the original workflow ID and cannot apply an instruction to the next canvas', { timeout: 45000 }, async t => withSite('/', async app => {
    const { evaluate, waitFor, click } = app;
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const calls = await provider(t, app, () => {
        started.resolve();
        return finish.promise;
    });
    await open(app);
    await click('#prompt-agent-model + button');
    await click('#prompt-agent-model-menu [data-provider-id]');
    await chat(app, '直接创建一个文本节点写入测试颜色。');
    await started.promise;
    await switchToOther(app);
    finish.resolve({intent:'generate', message:'仅供原画布确认', canvasPlan:{
        version:1, connections:[], steps:[{id:'add_text',type:'Text',parameters:{text:'测试颜色'},execute:false}]
    }});
    await waitFor('graph().then(data=>JSON.stringify(data.promptAgent||{}).includes("仅供原画布确认"))');
    assert.equal(await evaluate('graph().then(data=>data.nodes.length)'), 0);
    assert.equal(await evaluate('document.querySelectorAll("#nodes-layer .node").length'), 0);
    assert.doesNotMatch(await evaluate(log), /仅供原画布确认|直接创建/);
    assert.equal(calls.length, 1);
}));
