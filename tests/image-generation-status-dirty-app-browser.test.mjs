import test from 'node:test';
import { confirmGeneration } from './helpers/confirm-image-generation.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser, delay, waitForAutosave } from './helpers/model-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';

const images = await Promise.all(['red', 'blue', 'orange'].map(async color => 'data:image/png;base64,' + (await readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url))).toString('base64')));
const configuration = {
    autoCheckUpdatesOnLoad: false, autoRetry: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] },
        { id: 'image-other', modelId: 'gpt-image-1.5', name: '另一图片配置', protocol: 'openai', taskType: 'image', providerIds: ['q'] },
        { id: 'google', modelId: 'gemini-image', name: '受控参考生图', protocol: 'google', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '供应商甲', endpoint: 'https://controlled.test/v1', apikey: 'test' }, { id: 'q', name: '供应商乙', endpoint: 'https://other-controlled.test/v1', apikey: 'test' }]
};
const node = (id, x, y, extra = {}) => ({ id, type: 'ImageGenerate', x, y, width: 330, height: 300, userResized: true, apiConfigId: 'image', providerId: 'p', prompt: id, ...extra });
const saved = app => app.evaluate("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value)");
const fullFailure = '本轮真实失败：' + 'ProviderUnbrokenFailureToken'.repeat(35) + ' · complete-cause-end';

async function controlled(app) {
    await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.confirm=()=>true;window.statusRequests=[];window.statusHold=[];window.statusPending={};window.statusRelease={};window.statusFailures={};window.statusMessages={};window.statusStatus={};const nativeFetch=window.fetch;window.fetch=async(url,options={})=>{if(String(url)==='/proxy'&&options.body){const form=options.body instanceof FormData,body=form?Object.fromEntries(options.body.entries()):JSON.parse(options.body);if(body.contents||typeof body.prompt==='string'){const label=body.contents?'target':body.prompt.split(' ')[0];const record=form?{prompt:body.prompt,mask:body.mask instanceof Blob,references:await Promise.all((options.body.getAll('image[]').length?options.body.getAll('image[]'):[options.body.get('image')].filter(Boolean)).map(async image=>btoa(String.fromCharCode(...new Uint8Array(await image.arrayBuffer())))))}:body;const encoded=new Headers(options.headers).get('x-target-url-b64');statusRequests.push({label,body:record,url:encoded?atob(encoded.replace(/-/g,'+').replace(/_/g,'/')):''});if(statusFailures[label]>0){statusRequests.at(-1).failed=true;statusFailures[label]--;return new Response(JSON.stringify({error:{message:statusMessages[label]||label+' 本轮真实失败'}}),{status:statusStatus[label]||500,headers:{'Content-Type':'application/json'}});}if(statusHold.includes(label)){statusPending[label]=true;try{await new Promise((resolve,reject)=>{statusRelease[label]=resolve;options.signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});});}finally{statusPending[label]=false;}}const originals=${JSON.stringify(images)},index=label==='target'?1:(statusRequests.filter(request=>request.label===label).length-1)%originals.length,b64=originals[index].split(',')[1];return new Response(JSON.stringify(body.contents?{candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:b64}}]}}]}:{data:[{b64_json:b64}]}),{headers:{'Content-Type':'application/json'}});}}return nativeFetch(url,options)};` });
    await reloadAppBrowser(app);
}

async function open(app, id, group) {
    if (group === 'reference') group = null;
    if (group === 'advanced') group = 'more';
    await app.evaluate(`document.querySelectorAll('.notice-close').forEach(button=>button.click());document.getElementById(${JSON.stringify(id)}).click()`);
    await app.waitFor(`!document.getElementById('image-parameter-panel').hidden&&document.getElementById('image-parameter-panel').dataset.nodeId===${JSON.stringify(id)}`);
    if (group) await app.evaluate(`(()=>{const button=document.querySelector('#image-parameter-panel [data-parameter-group-toggle=${group}]');if(button.getAttribute('aria-expanded')!=='true')button.click()})()`);
}

async function change(app, id, value) {
    await app.evaluate(`(()=>{const field=document.getElementById(${JSON.stringify(id)});field.value=${JSON.stringify(value)};field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new Event('change',{bubbles:true}));})()`);
}

async function start(app, id, selected = false) {
    await app.evaluate(`(()=>{const root=document.getElementById(${JSON.stringify(id)});${selected ? "root.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:600,clientY:200}));document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));" : ''}root.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:200}));document.getElementById('${selected ? 'context-menu-run-selected' : 'context-menu-run-to-here'}').click()})()`);
}

async function completed(app, id) {
    await app.waitFor(`document.getElementById('${id}-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled`);
}

async function runSuccess(app, id, selected = false) {
    const previous = await app.evaluate('statusRequests.length');
    await start(app, id, selected);
    await app.waitFor(`statusRequests.length>${previous}`);
    await completed(app, id);
}

async function activate(app, name, workflowId) {
    await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
    await app.waitFor(`Boolean(document.querySelector('.workflow-item[data-name=${JSON.stringify(name)}]'))`);
    await app.evaluate(`document.querySelector('.workflow-item[data-name=${JSON.stringify(name)}]').click()`);
    await app.waitFor(`document.querySelector('.workflow-item[data-name=${JSON.stringify(name)}]')?.classList.contains('is-active')===true`);
    await app.evaluate("document.getElementById('btn-close-workflow').click()");
    await app.waitFor(async () => (await saved(app))?.activeWorkflowId === workflowId);
}

async function click(app, selector, hold = 0) {
    await app.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(el.closest('#image-parameter-panel'))el.scrollIntoView({block:'center'})})()`);
    const center = `(()=>{const rect=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`;
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await app.evaluate(center) });
    try {
        await app.waitFor(`(()=>{const button=document.querySelector(${JSON.stringify(selector)}),rect=button.getBoundingClientRect();return button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))})()`);
    } catch (error) {
        throw new Error(`The native control remains unreachable: ${selector} ` + JSON.stringify(await app.evaluate(`(()=>{const button=document.querySelector(${JSON.stringify(selector)}),rect=button.getBoundingClientRect();return {rect:rect.toJSON(),hit:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.outerHTML.slice(0,400)}})()`)), { cause: error });
    }
    const point = await app.evaluate(center);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    if (hold) await delay(hold);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
}

async function upload(app, id, index = 0) {
    await uploadImageOriginal(app, id, images[index]);
}

async function expectDirty(app, id, dirty) {
    assert.equal(await app.evaluate(`document.querySelector('[data-node-id="${id}"] [data-image-generation-dirty]')`), null, 'pending settings do not add a presentation row');
    await app.waitFor(`fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>{const node=document.value?.nodes.find(node=>node.id===${JSON.stringify(id)});return !!node&&node.generationRevision?.dirty===${dirty}})`);
}

async function expectUnconfirmed(app, id) {
    assert.equal(await app.evaluate(`document.querySelector('[data-node-id="${id}"] [data-image-generation-dirty]')`), null);
    assert.equal((await saved(app)).nodes.find(node=>node.id===id).generationRevision, undefined, 'a node without generation history has no confirmed recipe');
}

async function expectSavedOutputCleared(app, id, oldKeys) {
    await waitForAutosave(app);
    await app.waitFor(`fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>{const node=document.value?.nodes.find(node=>node.id===${JSON.stringify(id)});return !!node&&!(node.mediaAssetKeys?.length)&&!node.imageAssetKey&&node.imageAssetReady!==true})`);
    const record = (await saved(app)).nodes.find(node => node.id === id);
    assert.deepEqual(record.mediaAssetKeys || [], [], 'an empty current attempt cannot serialize the previous result references');
    assert.ok(!oldKeys.includes(record.imageAssetKey), 'the previous asset pointer is not revived by saving');
    assert.notEqual(record.imageAssetReady, true, 'an empty attempt cannot advertise the old output as ready');
}

test('a held generation allows its node and an idle sibling to move together without unlocking edits', { timeout: 45000 }, async () => {
    const ids = ['moving', 'idle'];
    await withAppBrowser({ ...configuration, nodes: [node(ids[0], 140, 170),
        { id: ids[1], type: 'Text', x: 610, y: 170, text: 'idle group member' }], connections: [] }, async app => {
        await controlled(app);
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        await app.evaluate("statusHold=['moving']");
        await start(app, 'moving', true);
        await app.waitFor("statusPending.moving===true&&document.getElementById('moving-run-status').textContent==='运行中'");
        await open(app, 'moving');
        assert.equal(await app.evaluate("document.getElementById('moving-prompt').disabled"), true);
        assert.equal(await app.evaluate("document.querySelector('#moving .node-delete').disabled"), true);
        await app.evaluate("document.querySelector('#moving .node-delete').click();document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        assert.equal(await app.evaluate("!!document.getElementById('moving')"), true);

        const geometry = () => app.evaluate(`${JSON.stringify(ids)}.map(id=>{
            const {left,top}=document.getElementById(id).style;return {x:parseFloat(left),y:parseFloat(top)};})`);
        const pointer = (type, point) => app.send('Input.dispatchMouseEvent', {
            type, ...point, button: type === 'mouseMoved' ? 'none' : 'left',
            buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1
        });
        const [moving, idle] = await app.evaluate(`${JSON.stringify(ids)}.map(id=>document.getElementById(id).getBoundingClientRect().toJSON())`);
        const marqueeStart = { x: moving.left - 20, y: Math.min(moving.top, idle.top) - 20 };
        const marqueeEnd = { x: idle.right + 20, y: Math.max(moving.bottom, idle.bottom) + 20 };
        await pointer('mousePressed', marqueeStart);
        try {
            await pointer('mouseMoved', marqueeEnd);
            await app.waitFor("['moving','idle'].every(id=>document.getElementById(id).classList.contains('selected'))");
        } finally {
            await pointer('mouseReleased', marqueeEnd);
        }
        assert.equal(await app.evaluate("document.getElementById('idle').classList.contains('running')"), false);

        const before = await geometry();
        const from = { x: (moving.left + moving.right) / 2, y: (moving.top + moving.bottom) / 2 };
        const to = { x: from.x + 84, y: from.y + 56 };
        assert.equal(await app.evaluate(`document.elementFromPoint(${from.x},${from.y}).closest('.node').id`), 'moving');
        await pointer('mousePressed', from);
        try {
            await pointer('mouseMoved', to);
        } finally {
            await pointer('mouseReleased', to);
        }
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const moved = await geometry();
        const dx = moved[0].x - before[0].x;
        const dy = moved[0].y - before[0].y;
        assert.ok(dx > 40 && dy > 20, `the running node moves during the held response: ${JSON.stringify({ before, moved })}`);
        assert.deepEqual(moved[1], { x: before[1].x + dx, y: before[1].y + dy }, 'the idle selected node moves by the same delta');
        assert.equal(await app.evaluate("statusPending.moving===true&&document.getElementById('image-parameter-panel').hidden"), true);

        await app.evaluate("statusHold=[];statusRelease.moving()");
        await completed(app, 'moving');
        assert.deepEqual(await geometry(), moved, 'completing the request preserves the latest editor geometry');
        await waitForAutosave(app);
        const state = await saved(app);
        assert.deepEqual(ids.map(id => {
            const { x, y } = state.nodes.find(record => record.id === id);
            return { x, y };
        }), moved);
        await reloadAppBrowser(app);
        assert.deepEqual(await geometry(), moved);
        assert.equal(await app.evaluate('statusRequests.length'), 0, 'restoring the move does not start generation');
    });
});

test('waiting and running clear this attempt output and failure while preserving outside failures and locking the open reference editor', { timeout: 90000 }, async () => {
    const connection = { id: 'input-source', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, type: 'image', order: 0 };
    const failureReason = '#image-parameter-panel .image-generation-batch [data-image-batch-error]:not([hidden])';
    await withAppBrowser({ ...configuration, nodes: [node('source', 20, 120), node('target', 500, 120, { apiConfigId: 'google' }),
        { id: 'replacement', type: 'ImageImport', x: 20, y: 550 }, node('outside', 1000, 120), node('disabled-old', 1450, 120)], connections: [connection] }, async app => {
        await controlled(app); await upload(app, 'replacement', 1);
        await start(app, 'target'); await completed(app, 'target');
        await app.waitFor("document.querySelector('#target-image-results img')?.naturalWidth>0");
        for (const id of ['outside', 'disabled-old']) {
            await app.evaluate(`statusFailures[${JSON.stringify(id)}]=1`); await start(app, id);
            await app.waitFor(`document.getElementById('${id}-run-status').textContent==='失败'&&document.getElementById('btn-stop').disabled`);
            await app.evaluate("document.querySelector('#modal-error .modal-close')?.click()");
        }
        await waitForAutosave(app);
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.connections.length===1)");
        const originalConnections = (await saved(app)).connections;
        const oldKeys = (await saved(app)).nodes.find(node => node.id === 'target').mediaAssetKeys;
        assert.equal(oldKeys.length, 1);
        await app.evaluate("document.querySelector('#disabled-old .node-bypass-btn').click()");
        await open(app, 'target'); await change(app, 'target-prompt', 'target edited before cancelled attempt');
        await expectDirty(app, 'target', true);
        await open(app, 'target', 'reference');
        await app.evaluate("statusHold=['source','target']"); await start(app, 'target');
        await app.waitFor("statusPending.source===true&&document.getElementById('target-run-status').textContent==='待运行'");
        assert.equal(await app.evaluate("document.getElementById('target-image-results').hidden"), true, 'entering waiting immediately removes the previous successful result');
        await expectSavedOutputCleared(app, 'target', oldKeys);
        assert.equal(await app.evaluate("document.getElementById('target-generation-progress') === null"), true);
        assert.equal(await app.evaluate("(()=>{const controls=[...document.querySelectorAll('.image-reference-overview .image-reference-drag')];return controls.length===1&&controls.every(control=>control.dataset.reorderDisabled==='true')})()"), true, 'reference mutation obeys the runtime lock');
        assert.equal(await app.evaluate("document.getElementById('target-assistant')"), null);
        for (const id of ['outside', 'disabled-old']) assert.match(await app.evaluate(`document.querySelector('[data-node-id=${id}] .node-failure-summary').textContent`), /已收到响应，结果未知/);
        await app.evaluate("statusHold=['target'];statusRelease.source()");
        await app.waitFor("statusPending.target===true&&document.getElementById('target-run-status').textContent==='运行中'");
        assert.equal(await app.evaluate("document.querySelector('#target > .node-card-run-status').dataset.label"), '运行中');
        // A bottom-clamped parameter editor can overlap its card. Dismiss it
        // through the supported keyboard action before using the card cancel.
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        await click(app, '#target .node-run-cancel-btn', 150);
        assert.equal(await app.evaluate("statusPending.target&&document.getElementById('target-run-status').textContent==='运行中'"), true, 'a short native press cannot cancel the protected request');
        await click(app, '#target .node-run-cancel-btn', 2150);
        await app.waitFor("document.getElementById('target-run-status').textContent==='已取消'&&document.getElementById('btn-stop').disabled");
        await expectDirty(app, 'target', true);
        assert.equal(await app.evaluate("document.getElementById('target-image-results').hidden"), true);
        await expectSavedOutputCleared(app, 'target', oldKeys);
        await app.evaluate(`statusHold=[];statusFailures.target=1;statusMessages.target=${JSON.stringify(fullFailure)}`); await start(app, 'target', true);
        await confirmGeneration(app);
        await app.waitFor("document.getElementById('target-run-status').textContent==='失败'&&document.getElementById('btn-stop').disabled");
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click()");
        await expectSavedOutputCleared(app, 'target', oldKeys);
        await open(app, 'target', 'more');
        assert.match(await app.evaluate("document.querySelector('#image-parameter-panel .image-generation-batch').innerText"), /生成失败/);
        assert.doesNotMatch(await app.evaluate("document.querySelector('#image-parameter-panel .image-generation-batch').innerText"), /ProviderUnbrokenFailureToken/);
        await click(app, failureReason);
        await app.waitFor("!document.querySelector('.image-parameter-settings-popup:popover-open')");
        await app.waitFor("document.getElementById('modal-error').classList.contains('active')");
        assert.equal(await app.evaluate("document.getElementById('modal-error').classList.contains('active')"), true, 'the first direct click dismisses More settings and opens error details');
        await app.evaluate("(()=>{const full=document.getElementById('btn-show-full-log');if(!full.classList.contains('hidden'))full.click()})()");
        const errorDetail = await app.evaluate("document.getElementById('error-modal-msg').textContent+'\\n'+document.getElementById('error-modal-detail').textContent");
        assert.match(errorDetail, /HTTP 500/);
        assert.match(errorDetail, /供应商服务或网关处理请求失败/);
        assert.match(errorDetail, /结果未知/);
        assert.doesNotMatch(errorDetail, /ProviderUnbrokenFailureToken/, 'public details retain the staged failure without copying the raw provider cause');
        assert.doesNotMatch(errorDetail, /key=test|Bearer test|"apikey"\s*:\s*"test"/i, 'complete diagnostics still redact provider secrets');
        await app.evaluate("document.querySelector('#modal-error .modal-close').click()");
        await open(app, 'target');
        assert.equal(await app.evaluate("document.getElementById('target-error').checkVisibility()"), false, 'the full provider error is only visible in the details dialog');
        assert.equal(await app.evaluate("document.querySelector('[data-node-id=target] .node-failure-summary').checkVisibility()"), false, 'the batch failure row is the only visible failure feedback in parameters');
        assert.equal(await app.evaluate(`document.querySelector(${JSON.stringify(failureReason)})?.checkVisibility()`), true);
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click();statusHold=['source']"); await start(app, 'target');
        await confirmGeneration(app);
        await app.waitFor("statusPending.source===true&&document.getElementById('target-run-status').textContent==='待运行'");
        assert.equal(await app.evaluate("document.getElementById('target-error').textContent"), '');
        assert.equal(await app.evaluate("document.querySelector('[data-node-id=target] .node-failure-summary').classList.contains('hidden')"), true);
        for (const id of ['outside', 'disabled-old']) assert.match(await app.evaluate(`document.querySelector('[data-node-id=${id}] .node-failure-summary').textContent`), /已收到响应，结果未知/);
        await app.evaluate("statusHold=[];statusRelease.source()"); await completed(app, 'target');
        await expectDirty(app, 'target', false);
        assert.deepEqual((await saved(app)).connections, originalConnections);
        assert.equal(await app.evaluate("Boolean(document.getElementById('target-run-to-here')||document.getElementById('target-run-log'))"), false);
    });
});

test('effective settings mark generation pending while browsing, layout, selection, window presentation and reload preserve a confirmed recipe', { timeout: 90000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [node('dirty-node', 60, 120, { generationCount: 2 }), { id: 'note', type: 'Text', x: 900, y: 120, text: 'unrelated selection' }], connections: [] }, async app => {
        await controlled(app);
        await expectUnconfirmed(app, 'dirty-node');
        await runSuccess(app, 'dirty-node'); await expectDirty(app, 'dirty-node', false);
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.nodes.find(node=>node.id==='dirty-node')?.generationRevision?.dirty===false)");
        const baseline = (await saved(app)).nodes.find(node => node.id === 'dirty-node');
        assert.ok(typeof baseline.generationRevision.successFingerprint === 'string');
        await open(app, 'dirty-node');
        await app.evaluate("document.querySelector('#dirty-node-image-results .image-batch-pager [data-direction=\"-1\"]').click();document.querySelector('#image-parameter-panel .image-parameter-settings-entry').click();document.getElementById('btn-prompt-agent').click();document.getElementById('image-parameter-panel').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));document.getElementById('btn-prompt-agent').click();document.getElementById('btn-prompt-agent').click();document.querySelector('#image-parameter-panel [data-parameter-action=close]').click();document.getElementById('note').click()");
        await expectDirty(app, 'dirty-node', false);
        const startPoint = await app.evaluate("(()=>{const rect=document.querySelector('#dirty-node-image-results .image-node-result-preview').getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()");
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...startPoint, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startPoint.x + 40, y: startPoint.y + 25, button: 'left', buttons: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: startPoint.x + 40, y: startPoint.y + 25, button: 'left', buttons: 0, clickCount: 1 });
        await app.waitFor("parseFloat(document.getElementById('dirty-node').style.left)>80");
        await expectDirty(app, 'dirty-node', false);
        await waitForAutosave(app);
        await reloadAppBrowser(app); await expectDirty(app, 'dirty-node', false);
        assert.equal((await saved(app)).nodes.find(node => node.id === 'dirty-node').generationRevision.successFingerprint, baseline.generationRevision.successFingerprint);
        assert.equal(await app.evaluate('statusRequests.length'), 0);
        const edits = [
            ['dirty-node-prompt', 'dirty-node edited prompt', null],
            ['dirty-node-apiconfig', 'image-other', 'model'],
            ['dirty-node-quality', 'high', 'size']
        ];
        for (const [id, value, group] of edits) {
            await open(app, 'dirty-node', group);
            if (id === 'dirty-node-apiconfig') {
                await app.evaluate(`(()=>{const picker=document.getElementById('dirty-node-model-picker');picker.open=true;picker.querySelector('[data-site=q]').click();document.getElementById('dirty-node-model-picker').querySelector('[data-choice=image-other]').click();})()`);
            } else await change(app, id, value);
            assert.equal(await app.evaluate(`document.getElementById(${JSON.stringify(id)}).value`), value);
            await expectDirty(app, 'dirty-node', true);
            assert.ok(await app.evaluate("document.querySelector('#dirty-node-image-results img')?.naturalWidth>0"), 'editing retains the readable previous result without claiming it is current');
            await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click();document.getElementById('note').click()");
            await runSuccess(app, 'dirty-node'); await expectDirty(app, 'dirty-node', false);
        }
        assert.equal(await app.evaluate('statusRequests.at(-1).body.quality'), 'high');
        assert.equal(await app.evaluate('statusRequests.at(-1).body.model'), 'gpt-image-1.5');
        assert.equal(await app.evaluate('new URL(statusRequests.at(-1).url).origin'), 'https://other-controlled.test');
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>{const node=document.value?.nodes.find(node=>node.id==='dirty-node');return node?.apiConfigId==='image-other'&&node.providerId==='q'})");
        let record = (await saved(app)).nodes.find(node => node.id === 'dirty-node');
        assert.equal(record.apiConfigId, 'image-other'); assert.equal(record.providerId, 'q');
        await open(app, 'dirty-node'); await change(app, 'dirty-node-prompt', 'dirty-node pending after reopen');
        await expectDirty(app, 'dirty-node', true);
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        await waitForAutosave(app);
        await reloadAppBrowser(app); await expectDirty(app, 'dirty-node', true);
        assert.equal((await saved(app)).nodes.find(node => node.id === 'dirty-node').generationRevision.dirty, true);
        await app.evaluate("statusStatus['dirty-node']=400;statusFailures['dirty-node']=1"); await start(app, 'dirty-node');
        await app.waitFor("document.getElementById('dirty-node-run-status').dataset.status==='completed'&&document.getElementById('btn-stop').disabled");
        assert.equal(await app.evaluate("document.getElementById('dirty-node-run-status').textContent"), '部分完成');
        await expectDirty(app, 'dirty-node', true);
        assert.equal(await app.evaluate("document.querySelectorAll('#dirty-node-image-results .image-node-result-preview img').length===1"), true, 'a partially successful batch remains readable and pending');
        await waitForAutosave(app);
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.nodes.find(node=>node.id==='dirty-node')?.mediaAssetKeys?.length===1)");
        const partialKeys = (await saved(app)).nodes.find(node => node.id === 'dirty-node').mediaAssetKeys;
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click();statusStatus['dirty-node']=400;statusFailures['dirty-node']=2"); await start(app, 'dirty-node');
        await confirmGeneration(app, '重新生成 2 张');
        await app.waitFor("document.getElementById('dirty-node-run-status').textContent==='失败'&&document.getElementById('btn-stop').disabled");
        await expectDirty(app, 'dirty-node', true);
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click()");
        await expectSavedOutputCleared(app, 'dirty-node', [...baseline.mediaAssetKeys, ...partialKeys]);
        await start(app, 'dirty-node'); await confirmGeneration(app, '重新生成 2 张'); await completed(app, 'dirty-node');
        await expectDirty(app, 'dirty-node', false);
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.nodes.find(node=>node.id==='dirty-node')?.generationRevision?.dirty===false)");
        record = (await saved(app)).nodes.find(node => node.id === 'dirty-node');
        const legacy = { ...record }; delete legacy.generationRevision;
        const count = await app.evaluate('statusRequests.length');
        assert.equal(await app.evaluate(`fetch('/api/workflows/Legacy%20status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({ workflowId: 'legacy-status-recipe', nodes: [legacy], connections: [] })})}).then(response=>response.ok)`), true);
        await activate(app, 'Legacy status', 'legacy-status-recipe');
        await expectUnconfirmed(app, 'dirty-node');
        await app.waitFor("document.querySelector('#dirty-node-image-results img')?.naturalWidth>0");
        const restoredLegacy = (await saved(app)).nodes.find(node => node.id === 'dirty-node');
        assert.ok(!restoredLegacy.generationRevision?.successFingerprint, 'loading a real old image does not invent its historical generation configuration');
        assert.deepEqual(restoredLegacy.mediaAssetKeys, record.mediaAssetKeys);
        assert.equal(await app.evaluate('statusRequests.length'), count);
    });
});

test('automatic retry clears the failed attempt and stale result before its held response, while top Stop preserves the pending generation marker', { timeout: 60000 }, async () => {
    await withAppBrowser({ ...configuration, autoRetry: true, maxRetries: 1, nodes: [node('retry-node', 100, 120)], connections: [] }, async app => {
        await controlled(app); await start(app, 'retry-node'); await completed(app, 'retry-node');
        await app.waitFor("document.querySelector('#retry-node-image-results img')?.naturalWidth>0");
        await waitForAutosave(app);
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.nodes.find(node=>node.id==='retry-node')?.mediaAssetKeys?.length===1)");
        const oldKeys = (await saved(app)).nodes.find(node => node.id === 'retry-node').mediaAssetKeys;
        await open(app, 'retry-node'); await change(app, 'retry-node-prompt', 'retry-node changed before retry');
        await expectDirty(app, 'retry-node', true);
        await app.evaluate("statusFailures['retry-node']=1"); await start(app, 'retry-node');
        await app.waitFor("statusRequests.some(request=>request.label==='retry-node'&&request.failed)&&document.getElementById('retry-node-run-status').textContent==='失败'");
        assert.equal(await app.evaluate("document.getElementById('retry-node-image-results').hidden"), true);
        await expectSavedOutputCleared(app, 'retry-node', oldKeys);
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click();statusHold=['retry-node']"); await start(app, 'retry-node');
        await confirmGeneration(app);
        await app.waitFor("statusPending['retry-node']===true&&document.getElementById('retry-node-run-status').textContent==='运行中'");
        assert.equal(await app.evaluate("document.getElementById('retry-node-error').textContent"), '');
        assert.equal(await app.evaluate("document.querySelector('[data-node-id=retry-node] .node-failure-summary').classList.contains('hidden')"), true);
        assert.equal(await app.evaluate("document.querySelector('#retry-node .node-failure-indicator').classList.contains('hidden')"), true);
        assert.equal(await app.evaluate("document.getElementById('retry-node-image-results').hidden"), true);
        await expectSavedOutputCleared(app, 'retry-node', oldKeys);
        assert.equal(await app.evaluate("document.getElementById('retry-node-generation-progress') === null"), true);
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click();document.getElementById('btn-stop').focus({preventScroll:true})");
        await click(app, '#btn-stop');
        await app.waitFor("document.getElementById('btn-stop').disabled&&document.getElementById('retry-node-run-status').textContent==='已取消'");
        assert.match(await app.evaluate("document.body.innerText"), /请求已经发出.*仍可能继续生成并扣费/);
        await expectDirty(app, 'retry-node', true);
        assert.equal(await app.evaluate("document.getElementById('retry-node-image-results').hidden"), true);
        await expectSavedOutputCleared(app, 'retry-node', oldKeys);
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]')?.click()");
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await expectDirty(app, 'retry-node', true);
        await start(app, 'retry-node'); await confirmGeneration(app); await completed(app, 'retry-node');
        await expectDirty(app, 'retry-node', false);
    });
});

test('reference order and replacing original bytes mark the effective recipe pending without destroying its previous image', { timeout: 90000 }, async () => {
    const edges = ['first', 'second'].map((id, index) => ({ id: `${id}-reference`, from: { nodeId: id, port: 'image' }, to: { nodeId: 'ref-target', port: 'referenceImages' }, type: 'image', order: index }));
    await withAppBrowser({ ...configuration, nodes: [node('ref-target', 500, 120), ...['first', 'second', 'replacement'].map((id, index) => ({ id, type: 'ImageImport', x: 30, y: 120 + index * 300 }))], connections: edges }, async app => {
        await controlled(app);
        await upload(app, 'first', 0); await upload(app, 'second', 1); await upload(app, 'replacement', 2);
        await runSuccess(app, 'ref-target', true); await expectDirty(app, 'ref-target', false);
        const originalAssets = (await saved(app)).nodes.filter(node => ['first', 'second', 'replacement'].includes(node.id)).map(node => [node.id, node.mediaAssetKeys]);
        assert.deepEqual(await app.evaluate("statusRequests.at(-1).body.references"), images.slice(0, 2).map(image => image.split(',')[1]));
        const pending = async () => {
            await expectDirty(app, 'ref-target', true);
            assert.ok(await app.evaluate("document.querySelector('#ref-target-image-results img')?.naturalWidth>0"), 'relationship edits retain the readable previous result');
        };
        await open(app, 'ref-target', 'reference');
        await app.evaluate("document.querySelector('[data-reference-connection=second-reference] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}))");
        await pending();
        await runSuccess(app, 'ref-target', true); await expectDirty(app, 'ref-target', false);
        assert.deepEqual(await app.evaluate("statusRequests.at(-1).body.references"), [images[1], images[0]].map(image => image.split(',')[1]));
        assert.deepEqual((await saved(app)).nodes.filter(node => ['first', 'second', 'replacement'].includes(node.id)).map(node => [node.id, node.mediaAssetKeys]), originalAssets);
        const count = await app.evaluate('statusRequests.length');
        await upload(app, 'first', 2); await pending();
        assert.equal(await app.evaluate('statusRequests.length'), count, 'replacing original bytes does not start generation');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        await waitForAutosave(app);
        await reloadAppBrowser(app); await expectDirty(app, 'ref-target', true);
        await runSuccess(app, 'ref-target', true); await expectDirty(app, 'ref-target', false);
    });
});

test('a held background run confirms only its own recipe while an identical node ID remains editable and clone reference permissions stay separate', { timeout: 90000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [], connections: [] }, async app => {
        await controlled(app);
        for (const [name, document] of [
            ['Status A', { workflowId: 'status-a', nodes: [node('shared', 50, 120)], connections: [] }],
            ['Status B', { workflowId: 'status-b', nodes: [node('shared', 50, 120, { prompt: 'shared B original' }), node('clone', 500, 120, { isClone: true, cloneSourceId: 'shared' }), { id: 'b-ref', type: 'ImageImport', x: 20, y: 500 }], connections: [{ id: 'clone-ref', from: { nodeId: 'b-ref', port: 'image' }, to: { nodeId: 'clone', port: 'referenceImages' }, type: 'image', order: 0 }] }]
        ]) assert.equal(await app.evaluate(`fetch('/api/workflows/${encodeURIComponent(name)}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(document)})}).then(response=>response.ok)`), true);
        await activate(app, 'Status A', 'status-a'); await expectUnconfirmed(app, 'shared');
        await open(app, 'shared'); await change(app, 'shared-prompt', 'shared A pending'); await expectDirty(app, 'shared', true);
        await app.evaluate("statusHold=['shared']"); await start(app, 'shared');
        await app.waitFor("statusPending.shared===true&&document.getElementById('shared-run-status').textContent==='运行中'");
        assert.equal(await app.evaluate("document.querySelector('#shared > .node-card-run-status:not([hidden])')?.dataset.status"), 'running');
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').disabled"), true);
        await activate(app, 'Status B', 'status-b'); await open(app, 'shared'); await expectUnconfirmed(app, 'shared');
        assert.equal(await app.evaluate("document.querySelector('#shared > .node-card-run-status').hidden"), true, 'the active card has no status from a same-ID background run');
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').disabled"), false, 'the background workflow cannot lock a different node with the same ID');
        const footerCount = "document.querySelector('#image-parameter-panel footer #shared-generation-count')";
        assert.equal(await app.evaluate(footerCount + '.disabled'), false);
        await activate(app, 'Status A', 'status-a'); await open(app, 'shared');
        assert.equal(await app.evaluate(footerCount + '.disabled'), true, 'returning to a running workflow restores its count lock');
        await activate(app, 'Status B', 'status-b'); await open(app, 'shared');
        assert.equal(await app.evaluate(footerCount + '.disabled'), false);
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').value"), 'shared B original');
        await change(app, 'shared-prompt', 'shared B edited during A'); await expectDirty(app, 'shared', true);
        await upload(app, 'b-ref', 1); await open(app, 'clone', 'reference');
        assert.equal(await app.evaluate("document.getElementById('clone-prompt').disabled"), true);
        assert.equal(await app.evaluate("document.querySelector('[data-reference-connection=clone-ref] .image-reference-drag').dataset.reorderDisabled"), 'false', 'an idle clone retains its own reference mutation permissions');
        await app.evaluate("statusHold=[];statusRelease.shared()");
        await app.waitFor("statusPending.shared===false&&document.getElementById('btn-stop').disabled");
        await expectDirty(app, 'shared', true);
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').value"), 'shared B edited during A');
        assert.equal(await app.evaluate("document.getElementById('shared-image-results').hidden"), true, 'background output never appears on the active same-ID node');
        await activate(app, 'Status A', 'status-a'); await expectDirty(app, 'shared', false);
        await app.waitFor("document.querySelector('#shared-image-results img')?.naturalWidth>0");
        assert.equal(await app.evaluate("document.querySelector('#shared > .node-card-run-status').hidden"), true, 'a completed background run does not leave a running indicator on return');
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').value"), 'shared A pending');
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').disabled"), false);
        await open(app, 'shared');
        assert.equal(await app.evaluate(footerCount + '.disabled'), false, 'completion restores editing on the original workflow');
        const graphA = await saved(app);
        assert.equal(graphA.nodes.find(node => node.id === 'shared').generationRevision.dirty, false);
        assert.equal(graphA.nodes.find(node => node.id === 'shared').mediaAssetKeys.length, 1);
        await activate(app, 'Status B', 'status-b'); await waitForAutosave(app);
        await waitForAutosave(app);
        await reloadAppBrowser(app); await expectDirty(app, 'shared', true);
        assert.equal(await app.evaluate("document.getElementById('shared-prompt').value"), 'shared B edited during A');
        assert.equal(await app.evaluate("document.getElementById('shared-image-results').hidden"), true);
    });
});
