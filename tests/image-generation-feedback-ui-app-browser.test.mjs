import test from 'node:test';
import { confirmGeneration } from './helpers/confirm-image-generation.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser, delay } from './helpers/app-browser.mjs';

const configuration = {
    autoCheckUpdatesOnLoad: false, autoRetry: false,
    models: [{ id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '当前图片模型', protocol: 'openai', taskType: 'image', providerIds: ['p'] }],
    providers: [{ id: 'p', type: 'openai', name: '受控站', endpoint: 'http://127.0.0.1:1', apikey: 'test' }]
};
const generate = (id, x, y, width = 300) => ({ id, type: 'ImageGenerate', x, y, width, height: 220, userResized: true, apiConfigId: 'image', providerId: 'p', prompt: id });
const failure = '测试失败：' + 'unbroken-error-id'.repeat(8) + '\n完整错误尾标：保留所有排查细节';
const panel = '#image-parameter-panel';
const section = `${panel} .image-generation-batch`;
const toggle = `${section} [data-image-batch-toggle]`;
const submit = `${panel} [data-parameter-action=generate]`;

test('a generating node keeps one frame after a canvas pan and clears its running wire on completion', { timeout: 30000 }, async () => {
    const node = generate('edge-card', 500, 180, 320);
    const source = { id: 'input', type: 'Text', x: 20, y: 140, text: 'test prompt' };
    const wire = { id: 'wire', from: { nodeId: source.id, port: 'text' }, to: { nodeId: node.id, port: 'prompt' }, type: 'text' };
    await withAppBrowser({ ...configuration, nodes: [source, node], connections: [wire], canvas: { x: 0, y: 0, zoom: 0.72 } }, async app => {
        await controlled(app, true);
        await open(app, node.id);
        await press(app, submit);
        await app.waitFor("feedbackRequests.length === 1 && document.querySelector('#edge-card.running')");

        // Settling a canvas pan refreshes the execution decorations during the held request.
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 850, y: 150, button: 'middle', buttons: 4, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 870, y: 162, buttons: 4 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 870, y: 162, button: 'middle', buttons: 0, clickCount: 1 });
        await app.waitFor("document.querySelector('#edge-card > .node-execution-ribbon[data-state=running]')?.checkVisibility()");
        for (const selected of [true, false]) {
            if (!selected) {
                const point = { x: 870, y: 162, button: 'left', clickCount: 1 };
                await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
                await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
                await app.waitFor("!document.getElementById('edge-card').classList.contains('selected')");
            }
            const surface = await app.evaluate(`(() => {
                const card = document.getElementById('edge-card');
                const box = card.getBoundingClientRect();
                const stripes = [...card.children].filter(element => {
                    const rect = element.getBoundingClientRect();
                    return element.checkVisibility() && rect.width >= box.width * 0.95 && rect.height > 0 && rect.height <= 4
                        && Math.abs(box.bottom - rect.bottom) <= 2 && getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)';
                });
                return { selected: card.classList.contains('selected'), stripes: stripes.map(el => el.className),
                    status: card.querySelector('.node-card-run-status').innerText };
            })()`);
            assert.equal(surface.selected, selected);
            assert.match(surface.status, /运行中/);
            assert.deepEqual(surface.stripes, [], 'the bottom edge has no extra full-width stripe');
        }
        await app.waitFor("document.querySelector('[data-pulse-for=wire]')");
        await app.evaluate('releaseFeedback()');
        await app.waitFor("document.getElementById('edge-card-run-status').dataset.status === 'completed'");
        await app.waitFor(`document.querySelector('path[data-conn-id=wire]').dataset.edgeVisualState !== 'running'
            && !document.querySelector('[data-pulse-for=wire], [data-conn-flow-id=wire].active')`);
    });
});

// Keep these upstream fixtures on the same public bridge as the application.
const imageBridge = `
    const upstream = window.fetch.bind(window);
    const chunks = new Map();
    const pending = new Map();
    window.fetch = async (url, init = {}) => {
        if (url !== '/api/model/bridge') return upstream(url, init);
        const { action, data } = JSON.parse(init.body);
        if (action === 'cancel') {
            pending.get(data.attemptId)?.abort();
            return Response.json({ result: {} });
        }
        if (action === 'open' && data.body?.operation === 'create') {
            const control = new AbortController();
            pending.set(data.attemptId, control);
            const response = await upstream('/fixture-image', { body: JSON.stringify(data.body.json),
                signal: AbortSignal.any([control.signal, init.signal].filter(Boolean)) });
            chunks.set(data.attemptId, btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer()))));
            return Response.json({ result: { status: response.status, headers: Object.fromEntries(response.headers) } });
        }
        const chunk = chunks.get(data.attemptId);
        if (!chunks.has(data.attemptId)) return upstream(url, init);
        pending.delete(data.attemptId);
        if (chunk) chunks.set(data.attemptId, null);
        else chunks.delete(data.attemptId);
        return Response.json({ result: chunk ? { chunk } : { done: true } });
    };`;

function feedbackScript(held) {
    return `window.feedbackRequests=[];window.feedbackAborted=false;window.feedbackSuccess=false;const feedbackFetch=window.fetch;window.fetch=async(url,options={})=>{if(String(url)==='/fixture-image'&&options.body){const body=JSON.parse(options.body);if(typeof body.prompt==='string'){feedbackRequests.push(body);const success=()=>new Response(JSON.stringify({data:[{b64_json:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='}]}),{headers:{'Content-Type':'application/json'}});if(feedbackSuccess)return success();if(${held})return await new Promise((resolve,reject)=>{window.releaseFeedback=()=>resolve(success());options.signal.addEventListener('abort',()=>{feedbackAborted=true;reject(new DOMException('The operation was aborted','AbortError'))},{once:true})});return new Response(JSON.stringify({error:{message:${JSON.stringify(failure)}}}),{status:400,headers:{'Content-Type':'application/json'}});}}return feedbackFetch(url,options)};${imageBridge}`;
}

async function controlled(app, held = false) {
    await app.send('Page.addScriptToEvaluateOnNewDocument', { source: feedbackScript(held) });
    await reloadAppBrowser(app);
}

async function open(app, id) {
    await app.evaluate(`document.querySelectorAll('.notice-close').forEach(button=>button.click());document.getElementById(${JSON.stringify(id)}).click()`);
    await app.waitFor(`!document.getElementById('image-parameter-panel').hidden&&document.getElementById('image-parameter-panel').dataset.nodeId===${JSON.stringify(id)}`);
}

async function point(app, selector) {
    return app.evaluate(`(()=>{const rect=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
}

async function press(app, selector, milliseconds = 0) {
    const position = await point(app, selector);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...position });
    const hit = await app.evaluate(`(()=>{const target=document.elementFromPoint(${position.x},${position.y});return {reachable:document.querySelector(${JSON.stringify(selector)}).contains(target),target:target?.outerHTML.slice(0,250),position:${JSON.stringify(position)}}})()`);
    assert.equal(hit.reachable, true, `the real control is reachable: ${selector} ${JSON.stringify(hit)}`);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...position, button: 'left', clickCount: 1 });
    if (milliseconds) await delay(milliseconds);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...position, button: 'left', clickCount: 1 });
}

test('failure feedback appears once in parameters and preserves complete modal details at normal and narrow widths', { timeout: 45000 }, async () => {
    const reason = `${section} [data-image-batch-error]`;
    const retry = `${section} [data-image-batch-retry]`;
    await withAppBrowser({ ...configuration, nodes: [generate('failed', 40, 40, 260)], connections: [] }, async app => {
        await controlled(app); await open(app, 'failed');
        await app.evaluate("document.querySelector('[data-parameter-action=generate]').click()");
        await app.waitFor("document.getElementById('failed-run-status')?.dataset.status==='error'&&document.getElementById('btn-stop').disabled");
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await app.evaluate("!!document.querySelector('#failed > .image-first-run-feedback')"), false);
        assert.equal(await app.evaluate("document.querySelector('#failed > .node-card-run-status:not([hidden])').textContent"), '执行失败');
        assert.match(await app.evaluate(`document.querySelector('${section}').innerText`), /生成失败/);
        assert.equal(await app.evaluate(`document.querySelector('${reason}')?.innerText.trim()`), '查看原因');
        assert.equal(await app.evaluate(`document.querySelector('${retry}')?.innerText.trim()`), '重试');
        assert.equal(await app.evaluate(`document.querySelector('${panel} .node-failure-summary')?.checkVisibility() ?? false`), false);
        assert.equal(await app.evaluate("document.getElementById('failed-error').checkVisibility()"), false, 'only the concise failure and detail entry are shown');
        assert.doesNotMatch(await app.evaluate(`document.querySelector('${section}').innerText`), /unbroken-error-id/);
        if (await app.evaluate("document.getElementById('modal-error').classList.contains('active')")) {
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
            await app.waitFor("!document.getElementById('modal-error').classList.contains('active')");
        }
        await app.evaluate("document.querySelector('[data-parameter-action=close]').click()");
        await press(app, '#failed > .node-card-run-status');
        await app.waitFor(`document.activeElement.matches('${reason}')`);
        await press(app, reason);
        await app.waitFor("document.getElementById('modal-error').classList.contains('active')");
        await app.evaluate("if(!document.getElementById('btn-show-full-log').classList.contains('hidden'))document.getElementById('btn-show-full-log').click()");
        assert.match(await app.evaluate("document.getElementById('error-modal-detail').textContent+document.getElementById('error-modal-msg').textContent"), /完整错误尾标：保留所有排查细节/);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("!document.getElementById('modal-error').classList.contains('active')");
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 500, deviceScaleFactor: 1, mobile: false });
        await open(app, 'failed');
        assert.equal(await app.evaluate("document.getElementById('failed-error').checkVisibility()"), false, 'the legacy full error must not duplicate the summary');
        assert.equal(await app.evaluate(`(() => {
            const status = document.querySelector('${section}');
            const footer = document.querySelector('${panel} footer');
            return status.scrollWidth <= status.clientWidth + 1 && status.nextElementSibling === footer;
        })()`), true, 'single-image failure actions fit the narrow panel');
        await app.evaluate("document.getElementById('btn-clear-logs').click()");
        await press(app, reason);
        await app.waitFor("document.getElementById('modal-error').classList.contains('active')");
        assert.match(await app.evaluate("document.getElementById('error-modal-msg').textContent"), /完整错误尾标：保留所有排查细节/);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("!document.getElementById('modal-error').classList.contains('active')");
        await app.evaluate('feedbackSuccess=true');
        await press(app, retry);
        await confirmGeneration(app, '重试 1 张');
        await app.waitFor("document.getElementById('failed-run-status').dataset.status==='completed'");
        await app.waitFor("document.querySelector('#failed > .node-card-run-status').hidden");
        assert.equal(await app.evaluate('feedbackRequests.length'), 2, 'the single-image retry sends exactly one more request');
        assert.equal(await app.evaluate(`document.querySelector('${reason}')?.checkVisibility() ?? false`), false, 'success clears the error action');
        assert.equal(await app.evaluate(`document.querySelector('${retry}')?.checkVisibility() ?? false`), false, 'success clears the retry action');
    });
});

test('a processing card failure reopens its current execution error', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [{ id: 'resize-error', type: 'ImageResize', x: 70, y: 90 }], connections: [] }, async app => {
        await app.evaluate(runWorkflowShortcut);
        const status = '#resize-error > .node-card-run-status[data-status="error"]:not([hidden])';
        await app.waitFor(`document.querySelector(${JSON.stringify(status)}) && document.getElementById('btn-stop').disabled`);
        if (await app.evaluate("document.getElementById('modal-error').classList.contains('active')")) {
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
            await app.waitFor("!document.getElementById('modal-error').classList.contains('active')");
        }
        await press(app, status);
        await app.waitFor("document.getElementById('modal-error').classList.contains('active')");
        assert.equal(await app.evaluate("document.getElementById('error-modal-msg').textContent"), '无输入图片');
    });
});

test('regenerating an image changes the card size only when a new aspect ratio arrives', { timeout: 30000 }, async () => {
    // A panorama is shorter than the loading placeholder's vertical padding.
    const panorama = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="40"><rect width="100%" height="100%" fill="red"/></svg>';
    const node = { ...generate('rerun', 110, 130, 360), userResized: false,
        images: ['data:image/svg+xml;base64,' + Buffer.from(panorama).toString('base64')], imageCount: 1 };
    await withAppBrowser({ ...configuration, nodes: [node], connections: [] }, async app => {
        await open(app, node.id);
        await app.waitFor("document.querySelector('#rerun .node-media-aspect-surface img')?.naturalWidth > 0");
        await app.evaluate(`(() => {
            const card = document.getElementById('rerun');
            window.cardSizes = [];
            new ResizeObserver(() => cardSizes.push([card.offsetWidth, card.offsetHeight])).observe(card);
        })()`);
        await app.waitFor('cardSizes.length > 0');
        const [width, height] = await app.evaluate('cardSizes[0]');
        assert.ok(height < 20, 'the previous result is a thin panorama');
        const expected = [[width, height]];
        for (const request of [1, 2]) {
            await press(app, submit);
            await app.waitFor(`feedbackRequests.length === ${request} && document.querySelector('#rerun.running')`);
            await app.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            assert.deepEqual(await app.evaluate('cardSizes'), expected, 'waiting keeps the previous size');
            await app.evaluate('releaseFeedback()');
            await app.waitFor(`document.getElementById('rerun-run-status')?.dataset.status === 'completed' &&
                document.querySelector('#rerun .image-node-result-preview img')?.naturalWidth > 0 &&
                document.getElementById('rerun').offsetHeight === ${width} && !document.querySelector('${submit}').disabled`);
            await app.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            if (request === 1) expected.push([width, width]);
            assert.deepEqual(await app.evaluate('cardSizes'), expected, 'only the first square result resizes the card');
        }
    }, { initScript: feedbackScript(true) });
});

test('a tight image editor anticipates both the cancel control and the single-image status row', { timeout: 30000 }, async () => {
    const node = { ...generate('tight', 740, 310, 300), prompt: '测试普通人像提示词。'.repeat(15) };
    await withAppBrowser({ ...configuration, nodes: [node], connections: [], canvas: { x: 0, y: 0, zoom: 1 } }, async app => {
        await open(app, node.id);
        const position = () => app.evaluate(`(async () => {
            const editor = document.querySelector('${panel}');
            await Promise.all(editor.getAnimations().map(a => a.finished));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const { left, top, right } = editor.getBoundingClientRect();
            return { left, top, right };
        })()`);
        const before = await position();
        assert.ok(before.right < node.x, 'start beside the card while there is still room for the idle editor below');
        await press(app, submit);
        await app.waitFor("typeof window.releaseFeedback === 'function'");
        await app.waitFor(`document.querySelector('#tight.running') && !document.querySelector('${section}').hidden`);
        assert.deepEqual(await position(), before);
        const cancel = '#tight .node-run-cancel-btn';
        const { x, y } = await point(app, cancel);
        assert.ok(await app.evaluate(`document.querySelector('${cancel}').contains(document.elementFromPoint(${x},${y}))`));
        await app.evaluate('releaseFeedback()');
    }, { initScript: feedbackScript(true) });
});

test('the editor follows the visible card, cancel button and result actions without reserving an empty row', { timeout: 30000 }, async () => {
    const node = generate('close-panel', 110, 190, 300);
    await withAppBrowser({ ...configuration, nodes: [node], connections: [], canvas: { x: 0, y: 0, zoom: 1 } }, async app => {
        await controlled(app, true);
        await open(app, node.id);
        const checkGap = async selector => {
            const gap = await app.evaluate(`(async () => {
                const editor = document.querySelector('${panel}');
                await Promise.all(editor.getAnimations().map(a => a.finished));
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const edge = document.querySelector('${selector}').getBoundingClientRect();
                return editor.getBoundingClientRect().top - edge.bottom;
            })()`);
            assert.ok(Math.abs(gap - 12) <= 1, `${selector} to editor: ${gap}px`);
        };
        await checkGap('#close-panel');
        await press(app, submit);
        await app.waitFor("typeof window.releaseFeedback === 'function' && document.querySelector('#close-panel.running .node-run-cancel-btn')");
        await checkGap('#close-panel .node-run-cancel-btn');
        await app.evaluate('releaseFeedback()');
        await app.waitFor("document.getElementById('close-panel-run-status').dataset.status === 'completed' && document.querySelector('#close-panel .image-node-result-preview img')?.naturalWidth > 0");
        await checkGap('#close-panel .image-result-actions');
    });
});

test('generating an image keeps a side panel in place from press through completion', { timeout: 30000 }, async () => {
    const node = generate('stable-panel', 110, 460, 300);
    await withAppBrowser({ ...configuration, nodes: [node], connections: [], canvas: { x: 0, y: 0, zoom: 1 } }, async app => {
        await controlled(app, true);
        await open(app, node.id);
        const cardHeight = await app.evaluate("document.getElementById('stable-panel').offsetHeight");
        await app.evaluate(`(async () => {
            const editor = document.querySelector('${panel}');
            await Promise.all(editor.getAnimations().map(animation => animation.finished));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            window.panelPositions = [];
            const sample = () => {
                const rect = editor.getBoundingClientRect();
                const position = [Math.round(rect.left), Math.round(rect.top)];
                const previous = panelPositions.at(-1);
                if (!previous || position.some((value, axis) => value !== previous[axis])) panelPositions.push(position);
                window.panelSampleFrame = requestAnimationFrame(sample);
            };
            sample();
        })()`);
        for (const requestCount of [1, 2]) {
            await press(app, submit);
            await app.waitFor(`feedbackRequests.length === ${requestCount} && typeof window.releaseFeedback === 'function'`);
            await app.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            await app.evaluate('releaseFeedback()');
            await app.waitFor(`document.getElementById('stable-panel-run-status')?.dataset.status === 'completed' &&
                document.querySelector('#stable-panel .image-node-result-preview img')?.naturalWidth > 0 &&
                !document.querySelector('${submit}').disabled`);
        }
        const positions = await app.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            cancelAnimationFrame(window.panelSampleFrame);
            resolve(panelPositions);
        })))`);
        assert.ok(await app.evaluate("document.getElementById('stable-panel').offsetHeight") > cardHeight, 'the result actually resized the card');
        assert.deepEqual(positions, [positions[0]], 'the floating editor stays at its click-time position');
    });
});

test('successful status never covers the original result operations or the parameter editor', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [generate('success', 40, 40, 420)], connections: [] }, async app => {
        await controlled(app); await open(app, 'success');
        await app.evaluate("feedbackSuccess=true;document.querySelector('[data-parameter-action=generate]').click()");
        await app.waitFor("document.getElementById('success-run-status')?.dataset.status==='completed'&&document.querySelector('#success [data-result-action=reference]')");
        await app.waitFor("document.querySelector('#success .image-node-result-preview img')?.naturalWidth>0");
        assert.equal(await app.evaluate("document.querySelector('#success .image-result-actions').offsetParent === document.getElementById('success')"),
            true, 'the toolbar is anchored to the node even when the result preview changes size');
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await app.waitFor("document.getElementById('image-parameter-panel').getBoundingClientRect().top>=document.querySelector('#success .image-result-actions').getBoundingClientRect().bottom");
        await app.waitFor("(()=>{const el=document.querySelector('#success [data-result-action=reference]'),r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()");
        const referenceAction = await app.evaluate(`(()=>{
            const button=document.querySelector('#success [data-result-action=reference]');
            const rect=button.getBoundingClientRect();
            const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
            return {reachable:button.contains(hit),hit:hit?.outerHTML.slice(0,400),
                panel:document.getElementById('image-parameter-panel').getBoundingClientRect().toJSON(),button:rect.toJSON()};
        })()`);
        assert.ok(referenceAction.reachable, JSON.stringify(referenceAction));
        const geometry = await app.evaluate("(()=>{const node=document.getElementById('success'),actions=node.querySelector('.image-result-actions').getBoundingClientRect(),panel=document.getElementById('image-parameter-panel').getBoundingClientRect(),preview=node.querySelector('.image-node-result-preview');return {nodeWidth:node.clientWidth,previewWidth:preview.clientWidth,fit:getComputedStyle(preview.querySelector('img')).objectFit,nodeBottom:node.getBoundingClientRect().bottom,actionsTop:actions.top,actionsBottom:actions.bottom,panelTop:panel.top,font:parseFloat(getComputedStyle(document.getElementById('success-run-status')).fontSize)}})()");
        assert.ok(geometry.actionsTop >= geometry.nodeBottom + 4 && geometry.panelTop >= geometry.actionsBottom, JSON.stringify(geometry));
        assert.ok(geometry.previewWidth >= geometry.nodeWidth - 20, 'generated media uses the card width with a narrow gutter');
        assert.equal(geometry.fit, 'contain', 'the complete image remains visible');
        assert.ok(geometry.font >= 13);
    });
});

test('a genuinely incomplete batch says partially completed with its real progress and original failure details, then a complete attempt clears that presentation', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [{ ...generate('partial', 40, 180, 420), generationCount: 2 }], connections: [] }, async app => {
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: "window.partialRequests=0;window.partialFail=true;const partialFetch=window.fetch;window.fetch=async(url,options={})=>{if(String(url)==='/fixture-image'&&options.body){const body=JSON.parse(options.body);if(typeof body.prompt==='string'){partialRequests++;if(partialFail&&partialRequests===1)return new Response(JSON.stringify({error:{message:'partial-provider-failure-detail'}}),{status:400,headers:{'Content-Type':'application/json'}});return new Response(JSON.stringify({data:[{b64_json:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='}]}),{headers:{'Content-Type':'application/json'}});}}return partialFetch(url,options)};" + imageBridge });
        await reloadAppBrowser(app); await open(app, 'partial');
        await app.evaluate("const prompt=document.querySelector('#partial textarea, #image-parameter-panel textarea, #partial-prompt'); if(!prompt) throw Error(document.querySelector('#image-parameter-panel').innerText); prompt.value='partial edited pending prompt';prompt.dispatchEvent(new Event('input',{bubbles:true}));prompt.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-parameter-action=generate]').click()");
        await app.waitFor("partialRequests===2&&document.getElementById('partial-run-status').dataset.status==='completed'&&document.getElementById('btn-stop').disabled");
        assert.equal(await app.evaluate("document.getElementById('partial-run-status').textContent"), '部分完成');
        assert.equal(await app.evaluate("document.querySelector('#partial > .node-card-run-status:not([hidden])').textContent"), '部分完成 · 1/2');
        assert.equal(await app.evaluate("document.getElementById('partial-generation-progress') === null"), true);
        assert.match(await app.evaluate(`document.querySelector('${section}').innerText`), /已完成 1\/2 张/);
        assert.equal(await app.evaluate("!document.querySelector('[data-node-id=partial] [data-image-generation-dirty]')"), true);
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value.nodes.find(n=>n.id==='partial')?.generationRevision?.dirty===true)");
        await app.evaluate("document.querySelector('[data-parameter-action=close]').click()");
        await press(app, '#partial .node-concurrent-status-dot[data-status=failed]');
        await app.evaluate("document.querySelector('#partial .node-concurrent-status-dot[data-status=failed]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
        assert.match(await app.evaluate("document.querySelector('.node-concurrent-status-error-popover:not(.hidden)').textContent"), /partial-provider-failure-detail/);
        await app.evaluate("document.querySelector('#partial > .node-card-run-status').click()");
        await app.waitFor(`document.querySelector('${toggle}')?.getAttribute('aria-expanded')==='true'`);
        assert.equal(await app.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`), 'true');
        await app.evaluate("partialFail=false;document.querySelector('[data-parameter-action=generate]').click()");
        await confirmGeneration(app, '重新生成 2 张');
        await app.waitFor("partialRequests===4&&document.getElementById('partial-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        assert.equal(await app.evaluate("document.getElementById('partial-generation-progress') === null"), true);
        assert.equal(await app.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`), 'false', 'a new batch starts with its details collapsed');
        assert.match(await app.evaluate(`document.querySelector('${section}').innerText`), /已完成 2\/2 张/);
        assert.equal(await app.evaluate("!document.querySelector('[data-node-id=partial] [data-image-generation-dirty]')"), true);
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value.nodes.find(n=>n.id==='partial')?.generationRevision?.dirty===false)");
        assert.equal(await app.evaluate("document.querySelector('#partial .node-concurrent-status-dot[data-status=failed]')===null"), true);
    });
});

test('the parameter panel tracks individual images and retries just the failed slot without replacing or reordering successful results', { timeout: 45000 }, async () => {
    const id = 'batch-retry';
    const slotFailure = JSON.stringify({ error: { message: `fixture failure for image 2\n${'provider-id'.repeat(60)}` } }, null, 2);
    const originals = await Promise.all(['red', 'green', 'blue'].map(color => readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url))));
    const hashes = originals.map(image => createHash('sha256').update(image).digest('hex'));
    const initScript = `
        const originalFetch = window.fetch.bind(window);
        const images = ${JSON.stringify(originals.map(image => image.toString('base64')))};
        window.imageBatchRequests = [];
        window.releaseImageBatchRequest = [];
        window.fetch = async (url, options = {}) => {
            if (String(url) !== '/fixture-image' || typeof options.body !== 'string') return originalFetch(url, options);
            const request = JSON.parse(options.body);
            if (request.prompt !== ${JSON.stringify(id)}) return originalFetch(url, options);
            const index = imageBatchRequests.push(request) - 1;
            return new Promise((resolve, reject) => {
                const onAbort = () => reject(options.signal.reason);
                options.signal?.addEventListener('abort', onAbort, { once: true });
                releaseImageBatchRequest[index] = imageIndex => {
                    options.signal?.removeEventListener('abort', onAbort);
                    resolve(imageIndex < 0
                        ? new Response(${JSON.stringify(slotFailure)}, { status: 400, headers: { 'Content-Type': 'application/json' } })
                        : Response.json({ data: [{ b64_json: images[imageIndex] }] }));
                };
            });
        };` + imageBridge;
    const failedSlot = `${section} [data-image-batch-slot="1"]`;
    const retry = `${failedSlot} [data-image-batch-retry]`;
    const errorDetails = `${failedSlot} button[data-image-batch-error]`;
    const preview = `${failedSlot} [data-image-batch-preview]`;
    const rows = `Array.from(document.querySelectorAll('${section} [data-image-batch-slot]'))`;
    const statuses = `${rows}.map(row=>row.dataset.status)`;
    const assetKeys = `fetch('/api/storage/documents/session').then(response=>response.json())
        .then(document=>document.value?.nodes.find(node=>node.id===${JSON.stringify(id)})?.mediaAssetKeys || [])`;
    const waitForStates = (app, expected) => app.waitFor(`JSON.stringify(${statuses})===${JSON.stringify(JSON.stringify(expected))}`);

    await withAppBrowser({ ...configuration, concurrentRequestMode: true, nodes: [{ ...generate(id, 40, 80, 320), generationCount: 3 }], connections: [] }, async app => {
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
        await reloadAppBrowser(app);
        await open(app, id);
        await app.evaluate(`document.querySelector('${panel} [data-parameter-action=generate]').click()`);
        await app.waitFor('releaseImageBatchRequest.length===3');
        await waitForStates(app, ['running', 'running', 'running']);
        const titleGap = await app.evaluate(`(() => {
            const node = document.getElementById('${id}');
            const header = node.querySelector('.node-header').getBoundingClientRect();
            const dots = node.querySelector('.node-concurrent-status-panel').getBoundingClientRect();
            return header.height && dots.height && header.top - dots.bottom;
        })()`);
        assert.ok(titleGap >= 2 && titleGap <= 4, `batch status must sit just above the title row, gap ${titleGap}px`);
        assert.deepEqual(await app.evaluate(`${rows}.map(row=>row.dataset.imageBatchSlot)`), ['0', '1', '2']);
        assert.equal(await app.evaluate(`document.querySelector('${toggle}')?.innerText.trim()`), '查看明细');
        assert.equal(await app.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`), 'false');
        assert.equal(await app.evaluate(`${rows}.some(row=>row.checkVisibility())`), false, 'individual images start collapsed');

        await app.evaluate('releaseImageBatchRequest[2](2);releaseImageBatchRequest[1](-1)');
        await waitForStates(app, ['running', 'failed', 'completed']);
        assert.equal(await app.evaluate(`document.querySelector('#${id} > .node-card-run-status:not([hidden])')?.textContent`), '运行中 · 1/3');
        const summary = await app.evaluate(`document.querySelector('${section}').innerText`);
        assert.match(summary, /已完成 1\/3 张/);
        assert.match(summary, /1 张失败/);
        assert.equal(await app.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`), 'false', 'updates keep the current batch collapsed');
        await app.evaluate(`document.querySelector('${toggle}').focus()`);
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
        assert.equal(await app.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`), 'true');
        assert.equal(await app.evaluate(`(()=>{const preview=document.querySelector('${section} [data-image-batch-slot="2"] [data-image-batch-preview]');return preview.checkVisibility()&&!preview.disabled})()`), true, 'completed images can be previewed while other slots run');
        await app.evaluate(`window.showSaveFilePicker = async ({ suggestedName }) => {
            window.batchDownload = suggestedName;
            throw new DOMException('Cancelled', 'AbortError');
        };
        document.querySelector('${section} [data-image-batch-slot="2"] [data-image-batch-preview]').click()`);
        await app.waitFor("Boolean(document.querySelector('.fullscreen-download-btn'))");
        await app.evaluate("document.querySelector('.fullscreen-download-btn').click()");
        assert.equal(await app.evaluate('window.batchDownload'), 'cainflow_生成结果_3.png', 'the first ready image keeps its original slot');
        await app.evaluate("document.querySelector('.fullscreen-close').click()");
        await app.waitFor("!document.querySelector('.fullscreen-overlay')");
        assert.equal(await app.evaluate(`document.querySelector('${retry}')?.checkVisibility() === true && document.querySelector('${retry}').disabled`), true);
        assert.equal(await app.evaluate(`document.querySelector('${failedSlot}').innerText.includes('fixture failure for image 2')`), false);
        assert.equal(await app.evaluate(`document.querySelector('${errorDetails}')?.textContent`), '查看原因');
        await app.evaluate(`document.querySelector('${errorDetails}').scrollIntoView({block:'nearest'})`);
        await app.evaluate(`document.querySelector('${errorDetails}').focus()`);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
        await app.waitFor("document.getElementById('modal-error').classList.contains('active')");
        assert.match(await app.evaluate("document.getElementById('error-modal-title').textContent"), /第 2 张/);
        const errorText = await app.evaluate("document.getElementById('error-modal-msg').innerText");
        assert.match(errorText, /fixture failure for image 2/);
        assert.match(errorText, /\n/, 'provider error line breaks are preserved');
        assert.equal(await app.evaluate("(()=>{const reason=document.getElementById('error-modal-msg');return reason.scrollWidth<=reason.clientWidth+1})()"), true);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        await app.waitFor("!document.getElementById('modal-error').classList.contains('active')");

        await app.evaluate('releaseImageBatchRequest[0](0)');
        await waitForStates(app, ['completed', 'failed', 'completed']);
        assert.equal(await app.evaluate(`document.querySelector('${toggle}').getAttribute('aria-expanded')`), 'true', 'updates keep the expanded details open');
        await app.waitFor(`document.querySelector('${retry}')?.disabled===false&&(${assetKeys}).then(keys=>keys.length===2)`);
        const successes = await app.evaluate(assetKeys);

        await app.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 680, deviceScaleFactor: 1, mobile: false });
        await open(app, id);
        await app.evaluate(`document.querySelector('${retry}').scrollIntoView({block:'nearest'})`);
        assert.equal(await app.evaluate(`(()=>{const section=document.querySelector('${section}');return section.scrollWidth<=section.clientWidth+1})()`), true, 'individual status rows fit the narrow panel');
        await app.waitFor(`document.getElementById('toast-container').getBoundingClientRect().bottom<=document.querySelector('${panel}').getBoundingClientRect().top`, 1000);
        await press(app, retry);
        await confirmGeneration(app, '重试 1 张');
        await app.waitFor('releaseImageBatchRequest.length===4');
        await waitForStates(app, ['completed', 'running', 'completed']);
        assert.equal(await app.evaluate('imageBatchRequests.length'), 4, 'retrying the middle image sends only one more provider request');

        await app.evaluate('releaseImageBatchRequest[3](1)');
        await waitForStates(app, ['completed', 'completed', 'completed']);
        assert.equal(await app.evaluate(`document.querySelector('${errorDetails}').checkVisibility()`), false);
        await app.waitFor(`(${assetKeys}).then(keys=>keys.length===3)`);
        const saved = await app.evaluate(assetKeys);
        assert.deepEqual([saved[0], saved[2]], successes, 'retry preserves the identities of the two already-saved images');
        const savedHashes = await app.evaluate(`Promise.all(${JSON.stringify(saved)}.map(async key=>{
            const response=await fetch('/api/storage/assets/'+encodeURIComponent(key));
            const hash=await crypto.subtle.digest('SHA-256',await response.arrayBuffer());
            return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
        }))`);
        assert.deepEqual(savedHashes, hashes, 'all three original files remain in slot order after a partial retry');
        assert.equal(await app.evaluate('imageBatchRequests.length'), 4);
        await app.waitFor(`document.querySelector('${preview} img')?.naturalWidth>0`);
        await app.evaluate(`document.querySelector('${preview}').scrollIntoView({block:'nearest'})`);
        await press(app, preview);
        await app.waitFor("document.querySelector('.fullscreen-img-wrapper > img')?.naturalWidth>0");
        assert.equal(await app.evaluate(`document.querySelector('.fullscreen-img-wrapper > img').src===document.querySelector('${preview} img').src`), true);
    });
});

for (const startOpen of [true, false]) {
    test(`generation count locks and unlocks in the footer when the run starts ${startOpen ? 'open' : 'parked'}`, { timeout: 45000 }, async () => {
        const upstream = generate('upstream', 40, 80);
        await withAppBrowser({ ...configuration, nodes: [upstream, generate('target', 600, 80)], connections: [
            { id: 'ref', from: { nodeId: 'upstream', port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, type: 'image', order: 0 }
        ] }, async app => {
            await controlled(app, true);
            await open(app, startOpen ? 'upstream' : 'target');
            if (startOpen) await app.evaluate(`document.querySelector('${submit}').click()`);
            else await app.evaluate("document.getElementById('target').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}));document.getElementById('context-menu-run-to-here').click()");
            await app.waitFor("feedbackRequests.length===1");
            if (!startOpen) await open(app, 'upstream');
            const footer = '#image-parameter-panel .image-parameter-count-slot';
            const disabled = () => app.evaluate(`[...document.querySelectorAll('${footer} input, ${footer} button')].map(c=>c.disabled)`);
            assert.deepEqual(await disabled(), [true, true, true]);
            await app.evaluate(`document.querySelector('${footer} [data-delta="1"]').click()`);
            assert.equal(await app.evaluate("document.getElementById('upstream-generation-count').value"), '1');
            await app.evaluate("feedbackSuccess=true;releaseFeedback()");
            await app.waitFor("document.getElementById('btn-stop').disabled");
            assert.deepEqual(await disabled(), [false, false, false]);
            await app.evaluate(`document.querySelector('${footer} [data-delta="1"]').click()`);
            assert.equal(await app.evaluate("document.getElementById('upstream-generation-count').value"), '2');
        });
    });
}

test('waiting has no fabricated progress and the original reachable two-second cancel still protects a held upstream run outside locked parameters', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [generate('upstream', 40, 80), generate('target', 600, 80)], connections: [
        { id: 'reference-edge', from: { nodeId: 'upstream', port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, type: 'image', order: 0 }
    ] }, async app => {
        await controlled(app, true); await open(app, 'target');
        // Running upstream is explicit; the parameter button only reuses its cache.
        await app.evaluate("document.querySelector('[data-parameter-group-toggle=more]').click();document.getElementById('target').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}));document.getElementById('context-menu-run-to-here').click()");
        await app.waitFor("feedbackRequests.length===1&&document.getElementById('target-run-status')?.dataset.status==='waiting'");
        assert.equal(await app.evaluate("document.querySelector('#target > .node-card-run-status:not([hidden])')?.textContent"), '等待执行');
        assert.match(await app.evaluate("document.querySelector('#upstream > .node-card-run-status:not([hidden])')?.textContent"), /^运行中/);
        const runningEdge = () => app.evaluate(`(() => {
            const node = document.getElementById('upstream');
            const style = getComputedStyle(node);
            const track = node.querySelector('.node-run-cancel-btn__progress-track');
            return {
                selected: node.classList.contains('selected'),
                outline: style.outlineStyle !== 'none' && style.outlineWidth !== '0px',
                ring: / 0px 0px 0px [1-9]/.test(style.boxShadow),
                filter: style.filter,
                track: track.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            };
        })()`);
        assert.deepEqual(await runningEdge(), { selected: false, outline: true, ring: false, filter: 'none', track: false });
        assert.equal(await app.evaluate("document.getElementById('target-generation-progress') === null"), true);
        assert.doesNotMatch(await app.evaluate(`document.querySelector('${section}')?.checkVisibility() ? document.querySelector('${section}').innerText : ''`), /\d+\/\d+/);
        assert.equal(await app.evaluate("document.querySelector('[data-parameter-action=generate]').disabled"), true);
        assert.equal(await app.evaluate("(()=>{const controls=[...document.querySelectorAll('.image-reference-overview .image-reference-drag')];return controls.length>0&&controls.every(control=>control.dataset.reorderDisabled==='true')})()"), true);
        assert.equal(await app.evaluate("document.querySelector('#upstream .node-run-cancel-btn').closest('fieldset[disabled]')===null"), true);
        assert.equal(await app.evaluate("(() => { const button = document.querySelector('#upstream .node-run-cancel-btn'); button.focus(); return document.activeElement === button; })()"), true);
        await press(app, '#upstream .node-run-cancel-btn', 150);
        await delay(350);
        assert.equal(await app.evaluate('feedbackAborted'), false, 'a normal click never cancels the request');
        await open(app, 'upstream');
        const compact = await app.evaluate(`(() => {
            const status = document.querySelector('${section}');
            const button = document.querySelector('${submit}');
            const rect = status.getBoundingClientRect();
            return {
                text: status.innerText.trim(),
                height: rect.height,
                aboveFooter: rect.bottom <= button.closest('footer').getBoundingClientRect().top + 1,
                hasProgress: !!document.getElementById('upstream-generation-progress'),
                button: button.innerText.trim(),
                disabled: button.disabled
            };
        })()`);
        assert.equal(compact.text, '正在生成 1 张图片');
        assert.ok(compact.height > 0 && compact.height <= 40 && compact.aboveFooter, JSON.stringify(compact));
        assert.equal(compact.hasProgress, false);
        assert.equal(compact.button, '生成');
        assert.equal(compact.disabled, true);
        assert.deepEqual(await runningEdge(), { selected: true, outline: false, ring: true, filter: 'none', track: false });
        const selectedOutlines = await app.evaluate(`(() => {
            const root = document.documentElement;
            const previous = root.dataset.appTheme;
            try {
                return ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink'].filter(theme => {
                    root.dataset.appTheme = theme;
                    return getComputedStyle(document.getElementById('upstream')).outlineStyle !== 'none';
                });
            } finally {
                root.dataset.appTheme = previous;
            }
        })()`);
        assert.deepEqual(selectedOutlines, [], 'the selected ring replaces both theme and running outlines');
        const cancelPoint = await point(app, '#upstream .node-run-cancel-btn');
        assert.equal(await app.evaluate(`document.querySelector('#upstream .node-run-cancel-btn').contains(document.elementFromPoint(${cancelPoint.x},${cancelPoint.y}))`), true, 'the selected running node keeps its original cancel reachable above its parameter editor');
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...cancelPoint, button: 'left', clickCount: 1 });
        await app.waitFor("document.querySelector('#upstream .node-run-cancel-btn.is-holding')");
        assert.equal((await runningEdge()).track, true, 'hold progress is visible only while pressing cancel');
        await delay(2150);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...cancelPoint, button: 'left', clickCount: 1 });
        await app.waitFor("feedbackAborted&&document.getElementById('upstream-run-status')?.dataset.status==='aborted'&&document.getElementById('btn-stop').disabled");
        assert.equal(await app.evaluate('feedbackRequests.length'), 1, 'cancellation never sends a replacement generation');
        assert.match(await app.evaluate("document.body.innerText"), /请求已经发出.*仍可能继续生成并扣费/);
        await app.waitFor("document.querySelector('#image-parameter-panel .image-generation-batch [data-image-batch-slot=\"0\"][data-status=cancelled]')?.checkVisibility()");
        assert.match(await app.evaluate(`document.querySelector('${section}').innerText`), /已取消/);
        assert.equal(await app.evaluate("document.querySelector('#upstream .node-run-cancel-btn').checkVisibility()"), false);
        assert.equal(await app.evaluate("['upstream','target'].every(id=>document.getElementById(id))&&[...document.querySelectorAll('#nodes-layer>.node')].filter(node=>!['upstream','target'].includes(node.id)).every(node=>node.classList.contains('node-save'))"), true);
    });
});
