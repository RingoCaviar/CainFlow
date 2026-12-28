import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';
import { setupImageWorkflow, state } from './helpers/web-image-workflow.mjs';
import { openParameters } from './helpers/image-first-integrated-fixture.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const red = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const blue = (await readFile(new URL('./fixtures/reference-blue.png', import.meta.url))).toString('base64');
const action = name => '#image-parameter-panel [data-commerce-action=' + name + ']';
const ready = name => '!!document.querySelector("' + action(name) + ':not([hidden]):enabled")';

test('Web settings and maintenance support Ctrl+F5 and keep local services separate', async () => {
    await withSite('/preview/', async ({ evaluate, click, waitFor, send }) => {
        for (const id of ['btn-toggle-cache', 'btn-hard-reload', 'btn-factory-reset']) {
            assert.ok(await evaluate(`!document.getElementById('${id}').disabled`));
        }
        assert.equal(await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'F5', ctrlKey: true, bubbles: true, cancelable: true
        }))`), false);
        await waitFor('location.search.includes("__hard_reload") && window.__cainflowAppReady');
        await click('#btn-toggle-cache');
        await waitFor('document.querySelector("#cache-sidebar").classList.contains("active")');
        await click('#btn-clear-temporary-cache');
        await waitFor('document.querySelector("#cache-temp-result").innerText.includes("已迁移")');
        await click('#btn-close-cache');
        await click('#btn-settings');
        assert.equal(await evaluate('!!document.querySelector("#settings-tab-button-proxy,#btn-choose-global-dir")'), false);
        assert.equal(await evaluate('!!document.querySelector("#settings-tab-general:not([hidden]),#settings-tab-proxy:not([hidden])")'), false);
        assert.equal(await evaluate('!!document.querySelector("#settings-tab-api")'), true);
        await click('#settings-tab-button-general');
        await waitFor('document.querySelector("#setting-connection-line-type")?.getClientRects().length');
        assert.equal(await evaluate('!!document.querySelector("#setting-canvas-mcp-enabled,#setting-diagnostic-level,#btn-migrate-browser-storage,#setting-global-export-dir")'), false);
        await evaluate('const line=document.querySelector("#setting-connection-line-type"); line.value="orthogonal"; line.dispatchEvent(new Event("change"))');
        await click('#general-settings-category-notifications');
        await evaluate('const vol=document.querySelector("#setting-notify-volume"); vol.value="0.25"; vol.dispatchEvent(new Event("input"))');
        await evaluate(`(async () => {
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(window.__cainflowRuntime.siteId);
            window.settingsSaved = async () => (await db.read('session')).value?.notificationVolume === 0.25;
        })()`);
        await waitFor('settingsSaved()');
        await send('Page.reload');
        await waitFor('!window.settingsSaved && window.__cainflowAppReady');
        await click('#btn-settings');
        await click('#settings-tab-button-general');
        await waitFor('!!document.querySelector("#setting-notify-volume")');
        assert.equal(await evaluate('document.querySelector("#setting-notify-volume").value'), '0.25');
        assert.equal(await evaluate('document.querySelector("#setting-connection-line-type").value'), 'orthogonal');
        await click('#settings-tab-button-api');
        await click('#btn-export-config');
        for (const section of ['settings', 'workflows']) {
            await evaluate(`(() => {
                const input = document.getElementById('config-export-${section}');
                if (input.disabled || !input.checked) throw Error('Missing portable section');
            })()`);
        }
        await evaluate(`HTMLAnchorElement.prototype.click = function () {
            window.archive = fetch(this.href).then(r => r.blob());
        }`);
        await click('#config-modal-action');
        await waitFor('!!window.archive');
        assert.deepEqual(await evaluate(`(async () => {
            const { readConfigArchive } = await import('./js/features/settings/config-archive.js');
            return [...(await readConfigArchive(await window.archive)).keys()].sort();
        })()`), ['manifest.json', 'media/index.json', 'models/models.json', 'prompts/prompt-library.json',
            'providers/providers.json', 'settings/settings.json', 'workflows/index.json']);
    });
});

test('Web scope menu and canvas shortcut both explain an unavailable node', async () => {
    await withSite('/preview/', async ({ click, evaluate, waitFor }) => {
        await click('#btn-new-workflow');
        await waitFor('document.activeElement?.id === "workflow-name-input"');
        await evaluate(`document.activeElement.value = '合并';
            document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
        await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "合并" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
        await click('#canvas-add-first-node');
        await waitFor('!!document.querySelector(".node-picker-result[data-type=ImageMerge]")');
        await click('.node-picker-result[data-type=ImageMerge]');
        await waitFor('!!document.querySelector(".canvas-run-scope-trigger:not([hidden])")');
        await click('.canvas-run-scope-trigger');
        assert.equal(await evaluate('document.querySelector("[data-confirm-run-scope]").disabled'), false);
        await click('.canvas-run-scope-trigger');
        await click('#context-menu-text-nodes [data-type=ArkInference]');
        await waitFor('!!document.querySelector(".node-ark-inference")');
        await click('.canvas-run-scope-trigger');
        await click('input[name=canvas-run-scope][value=all]');
        const message = '当前网页流程包含尚不支持的节点（方舟推理）';
        await waitFor(`document.querySelector(".canvas-run-scope-summary").textContent.includes("${message}")`);
        assert.equal(await evaluate('document.querySelector("[data-confirm-run-scope]").disabled'), true);
        await click('.canvas-run-scope-trigger');
        await evaluate(runWorkflowShortcut);
        await waitFor(`document.querySelector("#toast-container").textContent.includes("${message}")`);
    });
});

test('Web commerce plans, retries a rejected batch member and downloads a complete archive', async t => {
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
        if (req.url.includes('images')) {
            if (calls.length === 3) return res.writeHead(400).end(JSON.stringify({error:{message:'Rejected'}}));
            return res.end(JSON.stringify({data:[{b64_json:blue}]}));
        }
        const plan = {sellingPoints:['可见杯盖'], shots:['angle','detail'].map(id => ({
            id, prompt:'套图测试图位 ' + id + '\n商品在画面右侧，近景构图与柔和光线。'
        }))};
        const content = JSON.stringify(plan);
        if (JSON.parse(Buffer.concat(chunks)).stream) {
            res.writeHead(200, {'Content-Type':'text/event-stream'});
            return res.end('data: ' + JSON.stringify({choices:[{index:0,delta:{content},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
        }
        res.end(JSON.stringify({choices:[{message:{content}}]}));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.close();server.closeAllConnections();});
    await withSite('/preview/', async app => {
        const { click, evaluate, waitFor } = app;
        await setupImageWorkflow(app, 'http://127.0.0.1:' + server.address().port, 'test-only', { chat:true });
        await evaluate(state);
        await evaluate(`(async () => {
            const {openWebDocuments} = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(window.__cainflowRuntime.siteId);
            const {models, providers} = (await db.read('session')).value;
            db.close();
            const providerId = providers[0].id;
            const nodes = [{ id: 'source', type: 'ImageImport', x: 40, y: 100 },
                { id: 'commerce', type: 'ECommerceImageSet', x: 440, y: 100, commerceImageSet: {
                    platformId: 'amazon', mainImageMode: 'original', selectedShotIds: ['main', 'angle', 'detail'],
                    plannerModelId: models.find(m=>m.taskType==='chat').id, plannerProviderId: providerId,
                    imageModelId: models.find(m=>m.taskType==='image').id, imageProviderId: providerId
                }}];
            const connections = [{ id: 'ref', from: {nodeId:'source',port:'image'},
                to: {nodeId:'commerce',port:'referenceImages'},type:'image',order:0 }];
            const attach = (id, file) => {
                const input=document.getElementById(id), files=new DataTransfer();
                files.items.add(file);
                input.files=files.files;
                input.dispatchEvent(new Event('change',{bubbles:true}));
            };
            window.product = () => attach('source-file', new File([Uint8Array.from(atob('${red}'), c=>c.charCodeAt(0))], 'red.png', {type:'image/png'}));
            attach('import-file', new File([JSON.stringify({nodes,connections})], 'commerce.json', {type:'application/json'}));
        })()`);
        const confirm = '#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]';
        await waitFor('!!document.querySelector("' + confirm + '")');
        await click(confirm);
        await waitFor('document.body.innerText.includes("导入成功")');
        await evaluate('product()');
        await waitFor('[...document.querySelectorAll(".node-import img")].some(img=>img.naturalWidth>0)');
        await openParameters(app,'commerce');
        try {
            await waitFor(ready('plan'));
            await click(action('plan'));
            await waitFor(ready('generate'));
            await click(action('generate'));
            await waitFor(ready('fill'));
            assert.equal(calls.length, 3);
            await click(action('fill'));
            await waitFor('document.querySelector(".commerce-image-set-plan-progress").textContent.includes("3/3")');
            assert.equal(calls.length, 4);
            await waitFor(ready('export'));
            await click(action('export'));
            const download = '#commerce-export-dialog [data-commerce-export-download]';
            const canDownload = '!!document.querySelector("' + download + ':enabled")';
            await waitFor(canDownload);
            await evaluate(`window.__cainflowDesktop = {saveFile(){window.nativeCalled=true}};
                window.showSaveFilePicker = async () => { throw new DOMException('cancel', 'AbortError'); };`);
            await click(download);
            await waitFor(canDownload);
            assert.doesNotMatch(await evaluate('document.querySelector(".commerce-export-summary").textContent'), /已保存|已开始下载/);
            await evaluate(`window.showSaveFilePicker = async () => ({
                createWritable: async () => ({
                    write: async blob => { window.zip = Array.from(new Uint8Array(await blob.arrayBuffer())); },
                    close: async () => {}
                })
            })`);
            await click(download);
            await waitFor('document.querySelector(".commerce-export-summary").textContent.includes("已保存 ZIP")');
            assert.equal(await evaluate('!!window.nativeCalled'), false);
            const zip = Buffer.from(await evaluate('window.zip'));
            assert.equal(zip.readUInt16LE(zip.length - 12), 3);
            for (const png of [red, blue]) assert.ok(zip.includes(Buffer.from(png, 'base64')));
            await click('[data-commerce-export-close]');
            await click('#btn-toggle-statistics');
            await waitFor('document.querySelector("#statistics-total-requests").textContent === "4"');
            assert.equal(await evaluate('document.querySelector("#statistics-success-rate").title'), '成功 3 次，失败 1 次');
        } catch (e) {
            console.log(calls, await evaluate('document.body.innerText.slice(-1700)'));
            throw e;
        }
    });
});
