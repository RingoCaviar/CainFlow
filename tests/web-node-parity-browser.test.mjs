import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';
import { setupImageWorkflow, state } from './helpers/web-image-workflow.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { webExecution } from '../js/app/web-execution.js';

const types = ['VisualStyle', 'CameraControl', 'ImageCompare', 'ImageResize', 'ImageMerge', 'ColorReset', 'ProductRetouch', 'CustomParams'];

test('Web pins a crowded editor to the bottom and scrolls below the card when space returns', async () => {
    await withSite('/preview/', async ({ send, click, waitFor, evaluate }) => {
        const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await resize(390, 720);
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageResize]');
        await waitFor('document.querySelector(".image-resize-preview")');
        await click('.image-resize-preview');
        await waitFor('document.querySelector("#image-parameter-panel:not([hidden])")');
        const boxes = () => evaluate(`(async () => {
            const panel = document.getElementById('image-parameter-panel');
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            await Promise.all(panel.getAnimations().map(a => a.finished.catch(() => {})));
            const card = document.querySelector('.image-resize-preview').closest('.node');
            const scroll = panel.querySelector('.image-parameter-scroll');
            return { panel: panel.getBoundingClientRect().toJSON(), card: card.getBoundingClientRect().toJSON(),
                nav: document.getElementById('canvas-navigation').getBoundingClientRect().top,
                overflow: scroll.scrollHeight - scroll.clientHeight };
        })()`);
        const narrow = await boxes();
        assert.ok(narrow.panel.bottom > narrow.card.top && Math.abs(narrow.panel.bottom - narrow.nav + 8) <= 1,
            JSON.stringify(narrow));
        // Allow 122px for the editor, enough for the footer and a scrollable field.
        await resize(1120, Math.ceil(narrow.card.bottom) + 12 + 122 + 12);
        const wide = await boxes();
        assert.ok(Math.abs(wide.panel.top - wide.card.bottom - 12) <= 1 && wide.overflow > 0, JSON.stringify(wide));
    });
});

test('Web checks the selected execution scope and keeps Ark and unknown nodes out', () => {
    const nodes = new Map([...types, 'ArkInference', 'unknown'].map(type => [type, { type }]));
    const validate = executionOrder => webExecution.validate({ state: { nodes }, plan: { executionOrder } });
    validate(types);
    for (const type of ['ArkInference', 'unknown', 'missing']) assert.throws(() => validate([type]), /尚不支持/);
});

test('Web runs image tools, explicit visual style extraction and product retouch with a direct grant', async t => {
    const red = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    const blue = (await readFile(new URL('./fixtures/reference-blue.png', import.meta.url))).toString('base64');
    const calls = [];
    const server = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Methods', 'POST');
        res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
        assert.equal(req.headers.authorization, 'Bearer test-only');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push(req.url);
        res.setHeader('Content-Type', 'application/json');
        if (req.url.includes('images')) return res.end(JSON.stringify({ data: [{ b64_json: blue }] }));
        const body = JSON.parse(Buffer.concat(chunks));
        const content = JSON.stringify({ description: '暖棕色，柔和自然光', adjustments: [{ area: '背景', edit: '调亮' }] });
        if (body.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            return res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        }
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    await withSite('/preview/', async app => {
        const { click, evaluate, waitFor, send } = app;
        await setupImageWorkflow(app, 'http://127.0.0.1:' + server.address().port, 'test-only', { chat: true });
        await evaluate(state);
        await evaluate(`(async () => {
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(window.__cainflowRuntime.siteId);
            const { models, providers } = (await db.read('session')).value;
            db.close();
            const providerId = providers[0].id;
            const chat = models.find(m => m.taskType === 'chat').id;
            const modelId = models.find(m => m.taskType === 'image').id;
            const nodes = [{id:'source', type:'ImageImport', x:20, y:60},
                {id:'style', type:'VisualStyle', x:380, y:60, styleModelId:chat, styleProviderId:providerId},
                {id:'retouch', type:'ProductRetouch', x:740, y:60, productRetouch:{
                    modelId, providerId, analysisModelId:chat, analysisProviderId:providerId
                }},
                {id:'camera', type:'CameraControl', x:20, y:510},
                {id:'resize', type:'ImageResize', x:400, y:510, scalePercent:50},
                {id:'color', type:'ColorReset', x:800, y:510, temperature:21},
                {id:'compare', type:'ImageCompare', x:1150, y:510},
                {id:'merge', type:'ImageMerge', x:1500, y:510},
                {id:'params', type:'CustomParams', x:1120, y:60, params:[{key:'detail',value:'high'}]}];
            const connections = [
                ['source','style'], ['source','camera'], ['source','retouch'], ['source','resize'],
                ['resize','color'], ['source','compare','imageA'], ['color','compare','imageB'],
                ['source','merge','image_1'], ['color','merge','image_2']
            ].map(([from,to,port='image'],i) => ({id:'edge'+i, type:'image',
                from:{nodeId:from,port:'image'}, to:{nodeId:to,port},order:i}));
            const attach = (id, file) => {
                const input=document.getElementById(id), files=new DataTransfer();
                files.items.add(file);
                input.files=files.files;
                input.dispatchEvent(new Event('change',{bubbles:true}));
            };
            window.upload = () => attach('source-file', new File([Uint8Array.from(atob('${red}'), c=>c.charCodeAt(0))], 'red.png', {type:'image/png'}));
            attach('import-file', new File([JSON.stringify({nodes,connections})], 'tools.json', {type:'application/json'}));
        })()`);
        const confirm = '#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]';
        await waitFor('!!document.querySelector("' + confirm + '")');
        await click(confirm);
        await waitFor('document.body.innerText.includes("导入成功")');
        await evaluate('upload()');
        await waitFor('[...document.querySelectorAll(".node-import img")].some(img=>img.naturalWidth>0)');
        await waitFor('document.querySelector("#resize-resize-preview img")?.naturalWidth > 1 && document.getElementById("resize-resize-bytes-label").offsetHeight > 0');
        // Recalculate the same preview while its current image is still on screen.
        await click('#resize');
        const metadata = await evaluate(`(async () => {
            const label = document.getElementById('resize-resize-bytes-label');
            const scale = document.getElementById('resize-scale-percent');
            const before = label.offsetHeight;
            const refreshed = new Promise(resolve => {
                const observer = new MutationObserver(() => {
                    observer.disconnect();
                    resolve(label.offsetHeight);
                });
                observer.observe(document.getElementById('resize-resize-size-label'), { childList: true });
            });
            scale.dispatchEvent(new Event('input', { bubbles: true }));
            scale.dispatchEvent(new Event('change', { bubbles: true }));
            return [before, await refreshed];
        })()`);
        assert.equal(metadata[1], metadata[0], 'a preview refresh must keep the file size row in the layout');
        await click('#style [data-style-preview]');
        await waitFor('!!document.querySelector("#image-parameter-panel [data-parameter-action=generate]:enabled")');
        await click('#image-parameter-panel [data-parameter-action=generate]');
        await waitFor('document.getElementById("style-style-description").value.includes("暖棕色")');
        await waitFor('document.getElementById("btn-stop").disabled');
        await evaluate(runWorkflowShortcut);
        await waitFor('graph().then(g=>g.nodes?.find(n=>n.id==="retouch")?.imageAssetKey)');
        const comparison = 'document.querySelector("#retouch [data-retouch-original]")?.naturalWidth > 0 && document.querySelector("#retouch [data-retouch-result]")?.naturalWidth > 0';
        await waitFor(comparison);
        await waitFor('document.getElementById("btn-stop").disabled');
        assert.deepEqual(await evaluate('[...document.querySelectorAll(".node.completed")].map(el=>el.id).sort()'),
            ['camera','color','compare','merge','params','resize','retouch','source','style']);
        await send('Page.reload');
        await waitFor('!window.upload && window.__cainflowAppReady');
        await waitFor(comparison);
        assert.deepEqual(calls, ['/v1/chat/completions', '/v1/chat/completions', '/v1/images/edits']);
    });
});
