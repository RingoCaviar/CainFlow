import { setupImageWorkflow, importCanvas, state } from './helpers/web-image-workflow.mjs';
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
        const content = JSON.stringify(await reply());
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

test('Web Agent restores only the active workflow conversation and rejects native capabilities', async t => withSite('/preview/', async app => {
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
    await chat(app, '导入本机原图');
    await waitFor('document.body.innerText.includes("请在画布中选择原文件")');
    assert.equal(await evaluate('!!window.nativeCalled'), false);
    assert.equal(await evaluate('document.querySelectorAll("#nodes-layer .node").length'), 0);
    assert.equal(calls.length, 1);
}));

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
