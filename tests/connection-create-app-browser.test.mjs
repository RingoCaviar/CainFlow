import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/model-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';
import { readFile } from 'node:fs/promises';

const session = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [{ id: 'source', type: 'ImageImport', x: 60, y: 320 }],
    connections: []
};

async function point(app, selector) {
    // Only the outside half of each port dot is visible and accepts pointer input.
    return app.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect(),direction=el.closest('.node-port')?.dataset.direction;return {x:r.x+r.width*(direction==='output'?0.75:direction==='input'?0.25:0.5),y:r.y+r.height/2}})()`);
}

async function click(app, selector) {
    await app.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(el?.matches('.node-picker-result'))el.scrollIntoView({block:'nearest'});})()`);
    const p = await point(app, selector);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...p, button: 'left', clickCount: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...p, button: 'left', clickCount: 1 });
}

async function dragFromPort(app, selector, destination, expectPopup = true) {
    const from = await point(app, selector);
    assert.ok(await app.evaluate(`!!document.elementFromPoint(${from.x},${from.y})?.closest('.node-port')`), `port is reachable at ${JSON.stringify(from)}: ${await app.evaluate(`document.elementFromPoint(${from.x},${from.y})?.outerHTML.slice(0,700)`)}`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from });
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', clickCount: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + 30, y: from.y + 20, button: 'left', buttons: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...destination, button: 'left', buttons: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...destination, button: 'left', clickCount: 1 });
    if (expectPopup) await app.waitFor("!document.getElementById('connection-create-popup').classList.contains('hidden')");
}

async function assertConnected(app, fromId, toId, toPort, { fromPort = '', connectionId = '' } = {}) {
    const expression = `(()=>{
        const path=document.querySelector('#connections-svg path[data-conn-id${connectionId ? `="${connectionId}"` : ''}]');
        const from=document.querySelector('#${fromId} .node-port[data-direction="output"]${fromPort ? `[data-port="${fromPort}"]` : ''} .port-dot');
        const input=document.querySelector('#${toId} .node-port[data-direction="input"][data-port="${toPort}"] .port-dot');
        const to=input?.checkVisibility() ? input : document.querySelector('#${toId} .universal-input .port-dot');
        if(!path?.getAttribute('d') || !from || !to) return false;
        const matrix=path.getScreenCTM(),start=path.getPointAtLength(0).matrixTransform(matrix),end=path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix);
        const a=from.getBoundingClientRect(),b=to.getBoundingClientRect();
        return Math.hypot(start.x-a.x-a.width/2,start.y-a.y-a.height/2)<2 && Math.hypot(end.x-b.x-b.width/2,end.y-b.y-b.height/2)<2;
    })()`;
    await app.waitFor(expression);
    assert.equal(await app.evaluate(expression), true, 'a visible path must reach both connected port dots without moving or zooming');
}

async function savedConnectionRecords(app, count = 1, newNodeId = '') {
    await app.waitFor(`(async()=>{const saved=await fetch('/api/storage/documents/session').then(r=>r.json());if(saved.value?.connections?.length!==${count} || (${JSON.stringify(newNodeId)} && !saved.value.connections.some(link=>[link.from.nodeId,link.to.nodeId].includes(${JSON.stringify(newNodeId)}))))return false;window.__cainflowTestConnectionSnapshot=saved.value.connections;return true})().catch(()=>false)`);
    return app.evaluate('window.__cainflowTestConnectionSnapshot');
}

async function savedConnections(app, count = 1, newNodeId = '') {
    return (await savedConnectionRecords(app, count, newNodeId)).map(({ from, to }) => ({ from, to }));
}

test('an original PDF connects to chat and Gemini image generation and sends its versioned bytes on run', { timeout: 45000 }, async () => {
    const reference = 'd'.repeat(32);
    const models = [...session.models, { id: 'gemini', modelId: 'gemini-nano-banana-2.1', name: '受控 Gemini', protocol: 'google', taskType: 'image', providerIds: ['google'] }];
    const providers = [...session.providers, { id: 'google', name: '受控 Google', endpoint: 'https://generativelanguage.googleapis.com', apikey: 'test' }];
    await withAppBrowser({ ...session, models, providers, nodes: [
        { id: 'original', type: 'ImageImport', x: 70, y: 220, importMode: 'original', fileImport: { id: reference, name: 'brief.pdf', kind: 'file', mime: 'application/pdf', size: 6 } },
        { id: 'target', type: 'TextChat', x: 530, y: 140, apiConfigId: 'chat', providerId: 'p', prompt: 'Read the brief' },
        { id: 'image-target', type: 'ImageGenerate', x: 530, y: 390, apiConfigId: 'gemini', providerId: 'google', prompt: 'Illustrate the brief' }
    ] }, async app => {
        const source = '#original [data-port="file"] .port-dot';
        for (const id of ['target', 'image-target']) {
            await dragFromPort(app, source, await point(app, `#${id} [data-port="fileAttachments"] .port-dot`), false);
        }
        assert.deepEqual(await savedConnections(app, 2), [
            { from: { nodeId: 'original', port: 'file' }, to: { nodeId: 'target', port: 'fileAttachments' } },
            { from: { nodeId: 'original', port: 'file' }, to: { nodeId: 'image-target', port: 'fileAttachments' } }
        ]);
        assert.equal(await app.evaluate('window.readAttachmentUrl'), undefined);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor('Boolean(window.fileAttachmentRequest && window.nativeImageAttachmentRequest)');
        assert.match(await app.evaluate('window.readAttachmentUrl'), /[?&]v=v1(?:&|$)/);
        assert.equal(await app.evaluate('window.fileAttachmentPrivate'), null);
        assert.deepEqual(await app.evaluate('window.fileAttachmentRequest.messages[0].content'), [
            { type: 'text', text: 'Read the brief' },
            { type: 'file', file: { filename: 'brief.pdf', file_data: 'data:application/pdf;base64,JVBERgD/' } }
        ]);
        assert.deepEqual(await app.evaluate('window.nativeImageAttachmentRequest.contents[0].parts'), [
            { text: 'Illustrate the brief' }, { inlineData: { mimeType: 'application/pdf', data: 'JVBERgD/' } }
        ]);
    }, { initScript: `(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                return Promise.resolve(Response.json({ name: 'brief.pdf', kind: 'file', mime: 'application/pdf', size: 6, version: 'v1' }));
            }
            if (String(url).startsWith('/api/storage/file-imports/content?')) {
                window.readAttachmentUrl = url;
                return Promise.resolve(new Response(new Uint8Array([37, 80, 68, 70, 0, 255])));
            }
            if (url === '/proxy') {
                const request = JSON.parse(options.body);
                if (request.contents) {
                    window.nativeImageAttachmentRequest = request;
                    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuoAAAAASUVORK5CYII=';
                    return Promise.resolve(Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data } }] } }] }));
                }
                window.fileAttachmentRequest = request;
                window.fileAttachmentPrivate = new Headers(options.headers).get('X-Cainflow-Private-Input');
                return Promise.resolve(Response.json({ choices: [{ message: { content: 'Received the PDF' } }] }));
            }
            return originalFetch(url, options);
        };
    })()` });
});

test('port feedback names the intended role and explains a rejected target before release', { timeout: 30000 }, async () => {
    const nodes = [...session.nodes, { id: 'image-target', type: 'ImageGenerate', x: 420, y: 200 },
        { id: 'text-target', type: 'TextMerge', x: 860, y: 200 }];
    await withAppBrowser({ ...session, nodes }, async app => {
        const from = await point(app, '#source .node-port.output .port-dot');
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', clickCount: 1 });
        const compatible = await point(app, '#image-target .universal-input .port-dot');
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...compatible, button: 'left', buttons: 1 });
        await app.waitFor("document.querySelector('.canvas-connection-hint')?.textContent === '新增参考图 · 按图号顺序，最多 16 张'");
        assert.equal(await app.evaluate(`(() => {
            const hint = document.querySelector('.canvas-connection-hint');
            const port = document.querySelector('#image-target .universal-input .port-dot');
            return hint.getBoundingClientRect().right < port.getBoundingClientRect().left + port.offsetWidth / 2
                && getComputedStyle(hint).pointerEvents === 'none';
        })()`), true, 'feedback stays in the gutter and leaves hit testing alone');
        const incompatible = await point(app, '#text-target .node-port.input .port-dot');
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...incompatible, button: 'left', buttons: 1 });
        await app.waitFor("document.querySelector('.canvas-connection-hint.is-blocked')?.textContent.includes('类型不匹配')");
        assert.equal(await app.evaluate("document.querySelectorAll('#connections-svg path[data-conn-id]').length"), 0);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("!document.querySelector('.canvas-connection-hint')");
    });
});

test('two portrait branches keep their own numbered reference order after disconnect and append', { timeout: 45000 }, async () => {
    const nodes = [
        { id: 'base', type: 'ImageImport', customTitle: '底图', x: 40, y: 90 },
        { id: 'face', type: 'ImageImport', customTitle: '肖像', x: 40, y: 440 },
        ...['branchA', 'branchB'].map((id, i) => ({ id, type: 'ImageGenerate', x: 650, y: 90 + i * 350, apiConfigId: 'image', providerId: 'p' }))
    ];
    const connections = ['branchA', 'branchB'].flatMap(nodeId => ['base', 'face'].map((source, order) => ({
        id: source + nodeId, from: { nodeId: source, port: 'image' }, to: { nodeId, port: 'referenceImages' }, type: 'image', order
    })));
    await withAppBrowser({ ...session, nodes, connections }, async app => {
        await uploadImageOriginal(app, 'base', 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-blue.png', import.meta.url))).toString('base64'));
        await uploadImageOriginal(app, 'face', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=');
        const checkOrder = async (id, titles) => {
            await app.evaluate(`document.getElementById('${id}').click()`);
            const selector = `#${id}-reference-sources [data-reference-number]`;
            await app.waitFor(`document.querySelectorAll('${selector}').length===2`);
            assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('${selector}')].map(el=>el.getAttribute('aria-label').split('，源批次')[0])`),
                titles.map((title, index) => `参考图 ${index + 1}，来自${title}`));
        };
        await checkOrder('branchA', ['底图', '肖像']);
        await checkOrder('branchB', ['底图', '肖像']);
        await app.evaluate("document.querySelector('[data-reference-connection=basebranchB] .image-reference-disconnect').click()");
        await app.waitFor("document.querySelectorAll('#branchB-reference-sources [data-reference-number]').length===1");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        const from = await point(app, '#base .node-port.output .port-dot');
        const to = await point(app, '#branchB .universal-input .port-dot');
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
        await app.waitFor("document.querySelector('.canvas-connection-hint')?.textContent.includes('追加参考图，保留已有图片 · 按图号顺序')");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 });
        await checkOrder('branchB', ['肖像', '底图']);
        await checkOrder('branchA', ['底图', '肖像']);
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(doc=>doc.value.connections.length===4 && !doc.value.connections.some(edge=>edge.id==='basebranchB'))");
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(doc=>doc.value.connections)");
        const order = id => saved.filter(edge => edge.to.nodeId === id).sort((a, b) => a.order - b.order).map(edge => edge.from.nodeId);
        assert.deepEqual(order('branchA'), ['base', 'face']);
        assert.deepEqual(order('branchB'), ['face', 'base']);
    });
});

test('focused ports support finding, canceling and committing a connection through the keyboard', { timeout: 30000 }, async () => {
    const nodes = [...session.nodes, { id: 'first', type: 'ImageGenerate', x: 420, y: 220, customTitle: '第一张' },
        { id: 'second', type: 'ImageGenerate', x: 720, y: 220, customTitle: '第二张' }];
    await withAppBrowser({ ...session, nodes }, async app => {
        const port = '#source .node-port.output';
        assert.equal(await app.evaluate(`document.querySelector('${port}').tabIndex`), 0);
        await app.evaluate(`document.querySelector('${port}').focus()`);
        const key = value => app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: value, code: value });
        await key('Enter');
        await app.waitFor("document.activeElement.textContent.includes('第一张') && document.activeElement.textContent.includes('新增参考图 · 按图号顺序，最多 16 张')");
        await key('ArrowDown');
        await app.waitFor("document.activeElement.textContent.includes('第二张')");
        await key('Escape');
        await app.waitFor(`document.activeElement.matches('${port}') && !document.querySelector('.canvas-connection-choice')`);
        assert.equal(await app.evaluate("document.querySelectorAll('#connections-svg path[data-conn-id]').length"), 0);
        await key('Enter');
        await key('ArrowDown');
        await key('Enter');
        await assertConnected(app, 'source', 'second', 'referenceImages');
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'second', port: 'referenceImages' } }]);
    });
});

test('the same anchored picker searches the catalog and compatible connection targets', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        const picker = '#connection-create-popup';
        const input = `${picker} input`;
        const key = async (key, modifiers = 0) => {
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers });
        };
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await key('n', 1);
        await app.waitFor(`document.activeElement.matches('${input}')`);
        assert.equal(await app.evaluate("document.querySelector('#btn-interactive-starter, #interactive-starter, .node-picker-result[data-type=BatchSweep]') === null"), true);
        await app.send('Input.insertText', { text: 'TextSplit' });
        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('${picker} .node-picker-result')].map(row=>row.dataset.type)`), ['TextSplit']);
        await key('Escape');
        assert.equal(await app.evaluate('document.activeElement.id'), 'canvas-container');
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer > .node').length"), 1);

        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 620, y: 200 });
        assert.ok(await app.evaluate(`document.activeElement.matches('${input}')`));
        await app.send('Input.insertText', { text: 'ImageGenerate' });
        const matches = await app.evaluate(`[...document.querySelectorAll('${picker} .node-picker-result')].map(row=>[row.dataset.popupNodeType,row.textContent])`);
        assert.equal(matches.length, 1);
        assert.equal(matches[0][0], 'ImageGenerate');
        assert.match(matches[0][1], /参考图/);
        await key('Enter');
        await app.waitFor("document.querySelectorAll('.node-generate').length===1");
        const target = await app.evaluate("document.querySelector('.node-generate').id");
        await assertConnected(app, 'source', target, 'referenceImages');

        await app.evaluate(`document.getElementById(${JSON.stringify(target)}).querySelector('.image-first-placeholder').click()`);
        await app.waitFor("document.querySelector('.canvas-run-scope-trigger')?.checkVisibility()");
        await app.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 640, deviceScaleFactor: 1, mobile: false });
        await app.waitFor(`(() => {
            const nav = document.querySelector('#canvas-navigation');
            const controls = [...nav.querySelectorAll('.canvas-run-scope-trigger, [data-nav], .canvas-zoom-menu')]
                .filter(control => control.checkVisibility());
            return innerWidth === 390 && controls.length === 6 && controls.every(control => {
                const rect = control.getBoundingClientRect();
                return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
            });
        })()`);
    });
});

test('dragging an image output onto blank canvas creates a node with an immediately visible reference connection', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 620, y: 200 });
        await click(app, '#connection-create-popup [data-popup-node-type="ImageGenerate"]');
        await app.waitFor("document.querySelectorAll('.node-generate').length===1");
        await app.waitFor("document.querySelectorAll('.image-reference-group').length===1");
        const target = await app.evaluate("document.querySelector('.node-generate').id");
        await assertConnected(app, 'source', target, 'referenceImages');
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: 'source', port: 'image' }, to: { nodeId: target, port: 'referenceImages' } }]);

        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.querySelectorAll('.node.node-generate').length===0 && document.querySelectorAll('#connections-svg path[data-conn-id]').length===0 && document.querySelectorAll('.image-reference-group').length===0 && [...document.querySelectorAll('.toast')].some(t=>t.textContent.includes('已撤回上一步操作'))");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'y',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.querySelectorAll('.image-reference-group').length===1");
        await assertConnected(app, 'source', target, 'referenceImages');
        await savedConnections(app);

        await reloadAppBrowser(app);
        await app.waitFor("document.querySelectorAll('.image-reference-group').length===1");
        await app.waitFor("Boolean(document.querySelector('#connections-svg path[data-conn-id]')?.getAttribute('d'))");
        await assertConnected(app, 'source', target, 'referenceImages');
    });
});

const allTypes = ['ImageImport', 'ImageCompare', 'ImageMerge', 'ImageResize', 'ColorReset', 'ImageGenerate', 'ECommerceImageSet', 'ProductRetouch', 'VideoGenerate', 'CameraControl', 'CustomParams', 'TextChat', 'ArkInference', 'Text', 'TextMerge', 'TextSplit', 'ImagePreview', 'VisualStyle'];

test('an original image can be wired through the canvas universal image input', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [
        { id: 'original', type: 'FileImport', x: 60, y: 260, fileImport: { name: 'reference.png', kind: 'image' } },
        { id: 'target', type: 'ImagePreview', x: 620, y: 240 }
    ] }, async app => {
        const destination = await point(app, '#target .universal-input .port-dot');
        await dragFromPort(app, '#original .node-port[data-port=image] .port-dot', destination, false);
        await assertConnected(app, 'original', 'target', 'image', { fromPort: 'image' });
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: 'original', port: 'image' }, to: { nodeId: 'target', port: 'image' } }]);
    });
});

test('a connection created under a hovered node loses emphasis when the pointer leaves', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [...session.nodes, { id: 'hover-target', type: 'ImageGenerate', x: 620, y: 240 }] }, async app => {
        const destination = await point(app, '#hover-target .universal-input .port-dot');
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', destination, false);
        await app.waitFor("document.querySelectorAll('#connections-svg path[data-conn-id]').length===1");
        await assertConnected(app, 'source', 'hover-target', 'referenceImages');
        assert.equal(await app.evaluate("document.querySelector('#connections-svg path[data-conn-id]').classList.contains('is-hovered')"), true, 'the new connection reflects the node currently under the pointer');
        await app.waitFor("Number.parseFloat(getComputedStyle(document.querySelector('#connections-svg path[data-conn-id]')).strokeWidth)===3");
        assert.equal(await app.evaluate("getComputedStyle(document.querySelector('#connections-svg path[data-conn-id]')).filter"), 'none', 'hover emphasis uses line weight and color without a glow');
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1150, y: 700 });
        await app.waitFor("!document.querySelector('#connections-svg path[data-conn-id]').classList.contains('is-hovered')");
        assert.equal(await app.evaluate("document.querySelector('#connections-svg path[data-conn-id]').classList.contains('is-hovered')"), false, 'leaving removes the new path highlight without another graph edit');
        await app.waitFor("Number.parseFloat(getComputedStyle(document.querySelector('#connections-svg path[data-conn-id]')).strokeWidth)===2.5");
    });
});

const inputCandidates = {
    image: ['ImageCompare', 'ImageMerge', 'ImageResize', 'ColorReset', 'ImageGenerate', 'ECommerceImageSet', 'ProductRetouch', 'VideoGenerate', 'CameraControl', 'TextChat', 'ImagePreview', 'VisualStyle'],
    text: ['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference', 'Text', 'TextMerge', 'TextSplit'],
    params: ['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference'], video: [], style: ['ImageGenerate', 'ECommerceImageSet']
};
const outputCandidates = {
    image: ['ImageImport', 'ImageCompare', 'ImageMerge', 'ImageResize', 'ColorReset', 'ImageGenerate', 'ECommerceImageSet', 'ProductRetouch', 'ImagePreview'],
    text: ['CameraControl', 'TextChat', 'ArkInference', 'Text', 'TextMerge', 'TextSplit'],
    params: ['CustomParams'], video: ['VideoGenerate'], style: ['VisualStyle'], file: [], any: allTypes
};
const retained = [
    { id: 'retained-b', from: { nodeId: 'old-b', port: 'image' }, to: { nodeId: 'old-target', port: 'referenceImages' }, type: 'image', order: 0 },
    { id: 'retained-a', from: { nodeId: 'old-a', port: 'image' }, to: { nodeId: 'old-target', port: 'referenceImages' }, type: 'image', order: 1 }
];
const matrixSession = {
    ...session,
    models: [...session.models, { id: 'video', modelId: 'veo-3', name: '受控视频', protocol: 'veo-openai', taskType: 'video', providerIds: ['p'] }],
    nodeDefaults: { VideoGenerate: { apiConfigId: 'video', providerId: 'p' } },
    connections: retained
};
const protectedNodes = [
    { id: 'old-a', type: 'ImageImport', x: 1800, y: 200 },
    { id: 'old-b', type: 'ImageImport', x: 1800, y: 600 },
    { id: 'old-target', type: 'ImageGenerate', x: 2300, y: 200 }
];
const dynamicData = {
    TextSplit: { outputCount: 3, text: 'one\n\ntwo\n\nthree' },
    TextMerge: { inputCount: 1 }, ImageMerge: { inputCount: 3 },
    CustomParams: { params: [{ key: 'payload', value: '' }, { key: 'other', value: '' }] }
};

describe('port creation compatibility matrix', { concurrency: 2 }, () => {
for (const type of allTypes) for (const direction of ['input', 'output']) {
    if (type === 'ImageImport' && direction === 'input') continue;
    test(`all ${type} ${direction} creation candidates connect visible ports and preserve existing references`, { timeout: 180000 }, async t => {
        await withAppBrowser({ ...matrixSession, nodes: [...protectedNodes, { id: 'source', type, x: direction === 'output' ? 60 : 620, y: 260, ...dynamicData[type] }] }, async app => {
            const ports = await app.evaluate(`[...document.querySelectorAll('#source .node-port[data-direction="${direction}"]')].filter(p=>!p.classList.contains('hidden')&&p.offsetHeight>0).map(p=>({name:p.dataset.port,type:p.dataset.type}))`);
            assert.ok(ports.length > 0, `${type} exposes ${direction} ports`);
            if (direction === 'input' && type === 'ImageGenerate') {
                assert.ok(ports.some(port => port.name === 'mask' && port.type === 'image'), 'the mask has its own visible image input');
            }
            let checked = 0;
            for (const port of ports) {
                const selector = `#source .node-port[data-direction="${direction}"][data-port="${port.name}"] .port-dot`;
                const expected = direction === 'input' && type === 'ImageGenerate' && port.name === 'auto'
                    ? allTypes.filter(type => type !== 'VideoGenerate')
                    // A blank node cannot supply the one existing image required by a mask.
                    : direction === 'input' && type === 'ImageGenerate' && port.name === 'mask' ? []
                    : direction === 'input' && type === 'ImageSave' && port.name === 'auto' ? [...new Set([...outputCandidates.image, ...outputCandidates.video])]
                    : direction === 'input' && type === 'ECommerceImageSet' && port.name === 'auto' ? [...outputCandidates.image, ...outputCandidates.style]
                    : direction === 'input' && ['ImagePreview', 'ImageResize', 'ColorReset', 'ImageCompare', 'ImageMerge', 'CameraControl', 'ProductRetouch'].includes(type) && port.name === 'auto' ? outputCandidates.image
                    : (direction === 'output' ? inputCandidates : outputCandidates)[port.type];
                assert.ok(Array.isArray(expected), `known compatibility contract for ${type}.${port.name}`);
                if (!expected.length) {
                    await dragFromPort(app, selector, { x: direction === 'output' ? 620 : 200, y: 240 }, false);
                    assert.equal(await app.evaluate("document.getElementById('connection-create-popup').classList.contains('hidden')"), true,
                        `${type}.${port.name} has no compatible node to create from an empty canvas drop`);
                    assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer > .node').length"), 4);
                    assert.deepEqual(await savedConnectionRecords(app, 2), retained, `${type}.${port.name} preserves reference order`);
                    continue;
                }
                // Check the whole menu, then create one target per port. Style has
                // two distinct consumers that must both accept a link before model selection.
                const styleOutput = direction === 'output' && port.type === 'style';
                const creations = styleOutput ? expected : expected.slice(0, 1);
                for (const candidate of creations) {
                    t.diagnostic(`${type}.${port.name} ${direction}: create ${candidate}`);
                    await dragFromPort(app, selector, { x: direction === 'output' ? 620 : 200, y: 240 });
                    assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#connection-create-popup [data-popup-node-type]')].map(p=>p.dataset.popupNodeType).sort()"), [...expected].sort(), `${type}.${port.name} menu matches compatible node types`);
                    await click(app, `#connection-create-popup [data-popup-node-type="${candidate}"]`);
                    await app.waitFor("document.querySelectorAll('#nodes-layer > .node').length===5");
                    const id = await app.evaluate("[...document.querySelectorAll('#nodes-layer > .node')].find(n=>!['source','old-a','old-b','old-target'].includes(n.id)).id");
                    const links = await savedConnectionRecords(app, 3, id);
                    assert.deepEqual(links.filter(link => link.id.startsWith('retained-')), retained, `${type}.${port.name} -> ${candidate} leaves existing references and order intact`);
                    const link = links.find(link => !link.id.startsWith('retained-'));
                    if(type==='TextMerge'&&direction==='input') assert.equal(await app.evaluate("!!document.querySelector('#source .node-port.input[data-port=text_2]')"),true,'connecting text adds the next free input');
                    if (direction === 'input' && port.name === 'auto') {
                        assert.equal(link.to.nodeId, 'source');
                        assert.notEqual(link.to.port, 'auto', 'a visual universal input stores its real logical role');
                    } else assert.deepEqual(direction === 'output' ? link.from : link.to, { nodeId: 'source', port: port.name }, 'the connection retains the exact dragged port');
                    assert.equal(direction === 'output' ? link.to.nodeId : link.from.nodeId, id, 'the other endpoint is the newly created node');
                    if (styleOutput) assert.equal(link.to.port, 'style', candidate);
                    const types = await app.evaluate(`(()=>{const from=document.querySelector('#${link.from.nodeId} .node-port[data-direction="output"][data-port="${link.from.port}"]'),to=document.querySelector('#${link.to.nodeId} .node-port[data-direction="input"][data-port="${link.to.port}"]');return {from:from?.dataset.type,to:to?.dataset.type}})()`);
                    assert.ok(types.from && types.to && (types.to === 'any' || types.from === types.to), `${type}.${port.name} -> ${candidate} uses actual compatible ports`);
                    assert.equal(link.type, types.from, 'the stored type is the real source type');
                    await assertConnected(app, link.from.nodeId, link.to.nodeId, link.to.port, { fromPort: link.from.port, connectionId: link.id });
                    await app.evaluate(`document.getElementById('${id}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:220}));document.getElementById('context-menu-delete-nodes').click()`);
                    await app.waitFor("document.querySelectorAll('#nodes-layer > .node').length===4 && document.getElementById('context-menu').classList.contains('hidden')");
                    await savedConnections(app, 2);
                    checked++;
                }
            }
            t.diagnostic(`${ports.length} visible ports; ${checked} compatible creations; existing ordered reference edges preserved`);
        });
    });
}
});

test('dragging an image output to create a chat node connects its current multi-reference input', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 620, y: 200 });
        await click(app, '#connection-create-popup [data-popup-node-type="TextChat"]');
        await app.waitFor("document.querySelectorAll('.node-chat').length===1");
        const target = await app.evaluate("document.querySelector('.node-chat').id");
        await assertConnected(app, 'source', target, 'referenceImages');
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: 'source', port: 'image' }, to: { nodeId: target, port: 'referenceImages' } }]);
    });
});

test('dragging a reference input to create an image source keeps the connection direction', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [{ id: 'target', type: 'ImageGenerate', x: 620, y: 320 }] }, async app => {
        await dragFromPort(app, '#target .universal-input .port-dot', { x: 200, y: 260 });
        await click(app, '#connection-create-popup [data-popup-node-type="ImageImport"]');
        await app.waitFor("document.querySelectorAll('.node-import').length===1");
        const source = await app.evaluate("document.querySelector('.node-import').id");
        await assertConnected(app, source, 'target', 'referenceImages');
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: source, port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' } }]);
    });
});

for (const [type, port] of [['Text', 'prompt'], ['CameraControl', 'camera_prompt']]) {
    test(`dragging ${type} output to create an image node retains the preferred text input`, { timeout: 30000 }, async () => {
        await withAppBrowser({ ...session, nodes: [{ id: 'source', type, x: 60, y: 320 }] }, async app => {
            await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 620, y: 200 });
            await click(app, '#connection-create-popup [data-popup-node-type="ImageGenerate"]');
            await app.waitFor("document.querySelectorAll('.node-generate').length===1");
            const target = await app.evaluate("document.querySelector('.node-generate').id");
            await assertConnected(app, 'source', target, port);
            assert.deepEqual(await savedConnections(app), [{ from: { nodeId: 'source', port: 'text' }, to: { nodeId: target, port } }]);
        });
    });
}

test('creating a text split node from a prompt input connects the actual initial output', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [{ id: 'target', type: 'ImageGenerate', x: 620, y: 320 }] }, async app => {
        await dragFromPort(app, '#target .universal-input .port-dot', { x: 200, y: 260 });
        assert.match(await app.evaluate("document.querySelector('[data-popup-node-type=TextSplit] .node-picker-match').textContent"), /片段 1 · 接入主提示词/);
        await click(app, '#connection-create-popup [data-popup-node-type="TextSplit"]');
        await app.waitFor("document.querySelectorAll('.node-text-split').length===1");
        const source = await app.evaluate("document.querySelector('.node-text-split').id");
        await assertConnected(app, source, 'target', 'prompt');
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: source, port: 'part_1' }, to: { nodeId: 'target', port: 'prompt' } }]);
    });
});

test('creating a protocol-driven video node from an image output uses its selected model reference input', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session,
        models: [...session.models, { id: 'video', modelId: 'veo-3', name: '受控视频', protocol: 'veo-openai', taskType: 'video', providerIds: ['p'] }],
        nodeDefaults: { VideoGenerate: { apiConfigId: 'video', providerId: 'p' } }
    }, async app => {
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 620, y: 200 });
        await click(app, '#connection-create-popup [data-popup-node-type="VideoGenerate"]');
        await app.waitFor("document.querySelectorAll('.node-video-generate').length===1");
        const target = await app.evaluate("document.querySelector('.node-video-generate').id");
        await assertConnected(app, 'source', target, 'image_1');
        assert.equal(await app.evaluate(`document.querySelector('.node-video-generate [data-port="referenceImages"] .port-label').textContent`), '参考图');
        await app.evaluate("document.querySelector('#source .node-port.output').focus()");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await app.waitFor("document.querySelector('.canvas-connection-choice')?.textContent.includes('新增参考图')");
        assert.doesNotMatch(await app.evaluate("document.querySelector('.canvas-connection-choice').textContent"), /\{index\}/);
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: 'source', port: 'image' }, to: { nodeId: target, port: 'image_1' } }]);
    });
});

test('an any-type custom parameter input can create a typed source and retain the actual connection type', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [{ id: 'target', type: 'CustomParams', x: 620, y: 320, params: [{ key: 'payload', value: '' }] }] }, async app => {
        await dragFromPort(app, '#target .node-port[data-port="param_payload"] .port-dot', { x: 200, y: 260 });
        await click(app, '#connection-create-popup [data-popup-node-type="Text"]');
        await app.waitFor("document.querySelectorAll('.node-text:not(.node-text-split)').length===1");
        const source = await app.evaluate("document.querySelector('.node-text').id");
        await assertConnected(app, source, 'target', 'param_payload');
        assert.deepEqual(await savedConnections(app), [{ from: { nodeId: source, port: 'text' }, to: { nodeId: 'target', port: 'param_payload' } }]);
        assert.equal(await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(saved=>saved.value.connections[0].type)"), 'text');
    });
});

test('a dynamic output removed while the create menu is open cannot leave an invalid edge or orphan node', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [{ id: 'source', type: 'TextSplit', x: 60, y: 260, outputCount: 3, text: 'one\n\ntwo\n\nthree' }] }, async app => {
        await dragFromPort(app, '#source .node-port[data-port="part_3"] .port-dot', { x: 620, y: 240 });
        await app.evaluate("const count=document.getElementById('source-output-count');count.value='1';count.dispatchEvent(new Event('input',{bubbles:true}))");
        await app.waitFor("!document.querySelector('#source .node-port[data-port=part_3]')");
        await click(app, '#connection-create-popup [data-popup-node-type="ImageGenerate"]');
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer > .node').length"), 1, 'reject the stale source before creating a node');
        assert.equal(await app.evaluate("document.querySelectorAll('path[data-conn-id]').length"), 0);
    });
});

test('a full reference input rejects creation before adding an orphan node and preserves every ordered edge', { timeout: 30000 }, async () => {
    const sources = Array.from({ length: 64 }, (_, index) => ({ id: `ref-${index}`, type: 'ImageImport', x: 1800, y: index * 400 }));
    const connections = sources.map((node, order) => ({ id: `ref-edge-${order}`, from: { nodeId: node.id, port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, type: 'image', order }));
    await withAppBrowser({ ...session, nodes: [...sources, { id: 'target', type: 'ImageGenerate', x: 620, y: 260 }], connections }, async app => {
        await dragFromPort(app, '#target .universal-input .port-dot', { x: 200, y: 240 });
        assert.equal(await app.evaluate("Boolean(document.querySelector('#connection-create-popup [data-popup-node-type=ImageImport]'))"), false, 'the menu excludes an image source when the current protocol capacity is full');
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer > .node').length"), 65, 'no source node is created when the input is full');
        await savedConnections(app, 64);
        assert.deepEqual(await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(s=>s.value.connections)"), connections);
    });
});

test('abandoning a drag from an already connected single input preserves the existing connection', { timeout: 30000 }, async () => {
    const edge = { id: 'existing', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'target', port: 'text' }, type: 'text' };
    await withAppBrowser({ ...session, nodes: [{ id: 'source', type: 'Text', x: 60, y: 260 }, { id: 'target', type: 'Text', x: 620, y: 260 }], connections: [edge] }, async app => {
        await dragFromPort(app, '#target .node-port[data-direction="input"] .port-dot', { x: 420, y: 600 }, false);
        assert.equal(await app.evaluate("Boolean(document.querySelector('path[data-conn-id=existing]')?.getAttribute('d'))"), true, 'an unfinished rewire must retain the old edge');
        await assertConnected(app, 'source', 'target', 'text', { connectionId: 'existing' });
        await savedConnections(app);
        assert.deepEqual(await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(s=>s.value.connections)"), [edge]);
    });
});

test('a successful rewire replaces only its original edge and supports undo and redo', { timeout: 30000 }, async () => {
    const original = { id: 'existing', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'target', port: 'text' }, type: 'text' };
    await withAppBrowser({ ...session, nodes: [
        { id: 'source', type: 'Text', x: 60, y: 260 }, { id: 'target', type: 'Text', x: 620, y: 260 },
        { id: 'destination', type: 'Text', x: 620, y: 580 }
    ], connections: [original] }, async app => {
        await dragFromPort(app, '#target .node-port[data-direction="input"] .port-dot', await point(app, '#destination .node-port[data-direction="input"] .port-dot'), false);
        await app.waitFor("(async()=>{const s=await fetch('/api/storage/documents/session').then(r=>r.json());return s.value.connections.length===1&&s.value.connections[0].to.nodeId==='destination'})()");
        const current = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(s=>s.value.connections[0])");
        await assertConnected(app, 'source', 'destination', 'text', { connectionId: current.id });
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("[...document.querySelectorAll('.toast')].some(t=>t.textContent.includes('已撤回上一步操作'))");
        await assertConnected(app, 'source', 'target', 'text', { connectionId: 'existing' });
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'y',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("[...document.querySelectorAll('.toast')].some(t=>t.textContent.includes('已重做上一步操作'))");
        await assertConnected(app, 'source', 'destination', 'text', { connectionId: current.id });
        assert.equal(await app.evaluate("document.querySelectorAll('path[data-conn-id]').length"), 1);
    });
});

test('creating another reference source appends after existing sources and cancellation leaves their order intact', { timeout: 30000 }, async () => {
    const connections = retained.map(link => ({ ...link, to: { nodeId: 'target', port: 'referenceImages' } }));
    await withAppBrowser({ ...session, nodes: [...protectedNodes.slice(0, 2), { id: 'target', type: 'ImageGenerate', x: 620, y: 260 }], connections }, async app => {
        await dragFromPort(app, '#target .universal-input .port-dot', { x: 200, y: 240 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("document.getElementById('connection-create-popup').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.querySelectorAll('#target-reference-sources .image-reference-group').length"), 2);
        await dragFromPort(app, '#target .universal-input .port-dot', { x: 200, y: 240 });
        await click(app, '#connection-create-popup [data-popup-node-type="ImageImport"]');
        await savedConnections(app, 3);
        const links = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(s=>s.value.connections)");
        assert.deepEqual(links.slice(0, 2), connections);
        const added = links[2];
        assert.equal(added.order, 2);
        await assertConnected(app, added.from.nodeId, 'target', 'referenceImages', { connectionId: added.id });
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#target-reference-sources .image-reference-group')].map(p=>p.dataset.referenceConnection)"), links.map(link=>link.id));
    });
});

for (const [type, sourceType, prefix, mediaType] of [['ImageMerge', 'ImageImport', 'image', 'image'], ['TextMerge', 'Text', 'text', 'text']]) {
    test(`${type} creates from its dynamic third input and retains the first two source connections`, { timeout: 30000 }, async () => {
        const connections = ['a', 'b'].map((id, index) => ({ id: `input-${id}`, from: { nodeId: id, port: mediaType }, to: { nodeId: 'target', port: `${prefix}_${index + 1}` }, type: mediaType }));
        await withAppBrowser({ ...session, nodes: [
            { id: 'a', type: sourceType, x: 1800, y: 200 }, { id: 'b', type: sourceType, x: 1800, y: 600 },
            { id: 'target', type, x: 620, y: 260 }
        ], connections }, async app => {
            const port = `${prefix}_3`;
            await app.waitFor(`Boolean(document.querySelector('#target .node-port[data-port="${port}"]'))`);
            await dragFromPort(app, type === 'ImageMerge' ? '#target .universal-input .port-dot' : `#target .node-port[data-port="${port}"] .port-dot`, { x: 200, y: 240 });
            await click(app, `#connection-create-popup [data-popup-node-type="${sourceType}"]`);
            await savedConnections(app, 3);
            const links = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(s=>s.value.connections)");
            assert.deepEqual(links.slice(0, 2), connections);
            const added = links[2];
            assert.equal(added.to.port, port);
            await assertConnected(app, added.from.nodeId, 'target', port, { connectionId: added.id });
            assert.ok(await app.evaluate(`Boolean(document.querySelector('#target .node-port[data-port="${prefix}_4"]'))`), 'the next free dynamic input remains available');
        });
    });
}

test('a text split merged output can create a downstream node using its current output name', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [{ id: 'source', type: 'TextSplit', x: 60, y: 260, mergeOutputEnabled: true, text: 'one\n\ntwo' }] }, async app => {
        await dragFromPort(app, '#source .node-port[data-port="text"][data-direction="output"] .port-dot', { x: 620, y: 240 });
        await click(app, '#connection-create-popup [data-popup-node-type="Text"]');
        await savedConnections(app);
        const [link] = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(s=>s.value.connections)");
        assert.equal(link.from.port, 'text');
        await assertConnected(app, 'source', link.to.nodeId, 'text', { fromPort: 'text', connectionId: link.id });
    });
});

test('drag-to-blank keeps temp wire anchored, cancels batch drag, aligns forward/reverse ports and supports alias search', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...session, nodes: [
        { id: 'source', type: 'ImageImport', x: 60, y: 260 },
        { id: 'source2', type: 'ImageImport', x: 60, y: 560 },
        { id: 'target', type: 'ImageGenerate', x: 860, y: 420 }
    ] }, async app => {
        // 1. Multi-select batch drag to blank canvas cancels without opening popup
        await app.evaluate(`(() => {
            const s1 = document.getElementById('source'), r1 = s1.getBoundingClientRect();
            s1.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r1.left + 15, clientY: r1.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            const s2 = document.getElementById('source2'), r2 = s2.getBoundingClientRect();
            s2.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: r2.left + 15, clientY: r2.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await app.waitFor("document.querySelectorAll('#nodes-layer .node.selected').length === 2");
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 420, y: 120 }, false);
        assert.equal(await app.evaluate("document.getElementById('connection-create-popup').classList.contains('hidden')"), true, 'batch drag to blank must not open create popup');
        assert.equal(await app.evaluate("document.getElementById('temp-connection').getAttribute('d') || ''"), '', 'batch drag cancel clears temp wire');

        // Clear multi-selection
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: 500, clientY: 80 })); window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, clientX: 500, clientY: 80 }));");
        await app.waitFor("document.querySelectorAll('#nodes-layer .node.selected').length === 0");

        // 2. Single-port forward drag keeps temp wire open; Escape clears temp wire and restores focus to canvas
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 520, y: 180 });
        assert.ok(await app.evaluate("Boolean(document.getElementById('temp-connection').getAttribute('d'))"), 'temp wire remains visible while menu is open');
        const groupLabels = await app.evaluate("[...document.querySelectorAll('#connection-create-popup [role=group]')].map(g => g.getAttribute('aria-label'))");
        assert.ok(groupLabels.includes('推荐连接'), `expected recommended group, got ${JSON.stringify(groupLabels)}`);
        await app.send('Input.insertText', { text: '拼图' });
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#connection-create-popup .node-picker-result')].map(b => b.dataset.type)"), ['ImageMerge']);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("document.getElementById('connection-create-popup').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.getElementById('temp-connection').getAttribute('d') || ''"), '', 'Escape clears temp wire');
        assert.equal(await app.evaluate("document.activeElement.id"), 'canvas-container', 'Escape restores focus to canvas');

        // 2b. Clicking blank canvas also closes popup and clears temp wire
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', { x: 520, y: 180 });
        assert.ok(await app.evaluate("Boolean(document.getElementById('temp-connection').getAttribute('d'))"), 'temp wire visible before blank-click cancel');
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 500, y: 80, button: 'left', clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 500, y: 80, button: 'left', clickCount: 1 });
        await app.waitFor("document.getElementById('connection-create-popup').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.getElementById('temp-connection').getAttribute('d') || ''"), '', 'clicking blank canvas clears temp wire');

        // 3. Forward drag aligns new node's target input port near release point (node body to the right)
        const forwardRelease = { x: 520, y: 180 };
        await dragFromPort(app, '#source .node-port[data-direction="output"] .port-dot', forwardRelease);
        await click(app, '#connection-create-popup [data-popup-node-type="ImageResize"]');
        await app.waitFor("document.querySelectorAll('.node-image-resize').length === 1");
        assert.equal(await app.evaluate("document.getElementById('temp-connection').getAttribute('d') || ''"), '', 'commit clears temp wire');
        const fwdGeom = await app.evaluate(`(() => {
            const node = document.querySelector('.node-image-resize');
            const rect = node.getBoundingClientRect();
            const port = node.querySelector('.node-port[data-direction="input"] .port-dot').getBoundingClientRect();
            return { nodeLeft: rect.left, portX: port.left + port.width / 2, portY: port.top + port.height / 2 };
        })()`);
        assert.ok(Math.abs(fwdGeom.portX - forwardRelease.x) <= 20, `forward input port X (${fwdGeom.portX}) should align near release X (${forwardRelease.x})`);
        assert.ok(Math.abs(fwdGeom.portY - forwardRelease.y) <= 20, `forward input port Y (${fwdGeom.portY}) should align near release Y (${forwardRelease.y})`);

        // 4. Reverse drag aligns new node's target output port near release point (node body extends to the left)
        const reverseRelease = { x: 520, y: 520 };
        await dragFromPort(app, '#target .universal-input .port-dot', reverseRelease);
        await click(app, '#connection-create-popup [data-popup-node-type="Text"]');
        await app.waitFor("document.querySelectorAll('.node-text:not(.node-text-split)').length === 1");
        const revGeom = await app.evaluate(`(() => {
            const node = document.querySelector('.node-text:not(.node-text-split)');
            const rect = node.getBoundingClientRect();
            const port = node.querySelector('.node-port[data-direction="output"] .port-dot').getBoundingClientRect();
            return { nodeLeft: rect.left, nodeRight: rect.right, portX: port.left + port.width / 2, portY: port.top + port.height / 2 };
        })()`);
        assert.ok(revGeom.nodeLeft < reverseRelease.x - 100, `reverse node body should extend left of release X (${revGeom.nodeLeft} vs ${reverseRelease.x})`);
        assert.ok(Math.abs(revGeom.portX - reverseRelease.x) <= 20, `reverse output port X (${revGeom.portX}) should align near release X (${reverseRelease.x})`);
        assert.ok(Math.abs(revGeom.portY - reverseRelease.y) <= 20, `reverse output port Y (${revGeom.portY}) should align near release Y (${reverseRelease.y})`);

        // 5. Single atomic undo removes both reverse-created node and its connection
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.querySelectorAll('.node-text:not(.node-text-split)').length === 0 && document.querySelectorAll('#connections-svg path[data-conn-id]').length === 1");
    });
});
