import test from 'node:test';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import assert from 'node:assert/strict';
import { withAppBrowser, delay, reloadAppBrowser } from './helpers/model-browser.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const session = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [{ id: 'gesture-image', type: 'ImageGenerate', x: 150, y: 120, apiConfigId: 'image', providerId: 'p', prompt: 'gesture image' }],
    connections: []
};

async function pointer(app, type, point, clickCount = 1) {
    await app.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: type === 'mouseReleased' ? 0 : 1, clickCount });
}

test('dense port columns stay inside the card while resizing and after restore', async () => {
    const chat = { id: 'dense-chat', type: 'TextChat', x: 150, y: 120, apiConfigId: 'chat', providerId: 'p',
        width: 360, height: 310, chatLayoutVersion: 3, userResized: true };
    await withAppBrowser({ ...session, nodes: [chat] }, async app => {
        const bounds = () => app.evaluate(`(() => {
            const card = document.getElementById('dense-chat');
            const rect = card.getBoundingClientRect();
            const column = side => [...card.querySelectorAll('.node-port.' + side + ' .port-dot')]
                .filter(dot => dot.offsetHeight).map(dot => {
                    const box = dot.getBoundingClientRect();
                    const x = box.left + box.width / 2 + (side === 'input' ? -5 : 5);
                    return [box.top - rect.top, box.bottom - rect.top,
                        document.elementFromPoint(x, box.top + box.height / 2) === dot];
                });
            return { height: rect.height, input: column('input'), output: column('output') };
        })()`);
        const check = ({ height, input, output }) => {
            for (const column of [input, output]) {
                assert.ok(column.length > 0);
                let previous = 0;
                for (const [top, bottom, hittable] of column) {
                    assert.ok(top >= previous && bottom <= height && hittable, JSON.stringify({ height, column }));
                    previous = bottom;
                }
            }
        };
        const start = await app.evaluate(`(() => {
            const rect = document.querySelector('#dense-chat .node-resize-handle--bottom').getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        })()`);
        const end = { x: start.x, y: start.y - 220 };
        const initial = await bounds();
        await pointer(app, 'mousePressed', start);
        await pointer(app, 'mouseMoved', end);
        await pointer(app, 'mouseReleased', end);
        const small = await bounds();
        assert.ok(small.height < initial.height, JSON.stringify(small));
        assert.ok(small.input.length >= 4 && small.height <= 160, JSON.stringify(small));
        check(small);
        // Exercise a dense output column with the same port markup as the input column.
        await app.evaluate(`(() => {
            const port = document.querySelector('#dense-chat .node-port.output');
            for (let i = 1; i < 5; i++) port.after(port.cloneNode(true));
        })()`);
        const dense = await bounds();
        assert.ok(dense.output.length >= 5);
        check(dense);
        await reloadAppBrowser(app);
        const restored = await bounds();
        assert.equal(restored.height, small.height);
        check(restored);
    });
});

async function clickPreview(app, clickCount = 1) {
    const point = await app.evaluate(`(()=>{const rect=document.querySelector('#gesture-image .image-node-result-preview').getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
    await pointer(app, 'mousePressed', point, clickCount);
    await pointer(app, 'mouseReleased', point, clickCount);
}

test('opening an image node by double click keeps its saved workflow revision', async () => {
    await withAppBrowser(session, async app => {
        const before = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { workflowManagerApi: manager, state } = await bootstrapCainFlowApp();
            await manager.saveActiveWorkflow();
            window.readGestureRevision = async () => {
                const name = manager.getActiveWorkflow().label;
                const response = await fetch('/api/workflows/' + encodeURIComponent(name), { cache: 'no-store' });
                return (await response.json()).mediaOwnershipRevision;
            };
            window.flushGesture = () => manager.flushAutosave();
            window.readGestureState = async () => [await readGestureRevision(), state.undoStack.length, state.redoStack.length];
            return readGestureState();
        })()`);
        const point = await app.evaluate(`(() => {
            const rect = document.querySelector('#gesture-image .image-first-placeholder').getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        })()`);
        for (const count of [1, 2]) {
            await pointer(app, 'mousePressed', point, count);
            await pointer(app, 'mouseReleased', point, count);
        }
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        await delay(500);
        await app.evaluate('flushGesture()');
        assert.deepEqual(await app.evaluate('readGestureState()'), before);
    });
});

test('pressing a card shows its usable parameters on the first frame, before release', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [
        session.nodes[0],
        { id: 'gesture-import', type: 'ImageImport', x: 700, y: 120 },
        { id: 'gesture-retouch', type: 'ProductRetouch', x: 180, y: 550 }
    ] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
        const press = async (id, target, control, mode = 'normal') => {
            const point = await app.evaluate(`(() => {
                const card = document.getElementById('${id}');
                const rect = card.querySelector('${target}').getBoundingClientRect();
                window.firstPressFrame = new Promise(resolve => card.addEventListener('mousedown', () => {
                    requestAnimationFrame(() => {
                        const panel = document.getElementById('image-parameter-panel');
                        const field = panel.querySelector('${control}');
                        resolve({ id: panel.dataset.nodeId, mode: panel.dataset.mode,
                            ready: !panel.inert && !!field?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) });
                    });
                }, { once: true }));
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            })()`);
            await pointer(app, 'mousePressed', point);
            assert.deepEqual(await app.evaluate('firstPressFrame'), { id, mode, ready: true });
            await pointer(app, 'mouseReleased', point);
        };
        await press('gesture-image', '.image-first-placeholder', '#gesture-image-prompt');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        await press('gesture-image', '.image-first-placeholder', '#gesture-image-prompt');
        await press('gesture-import', '.file-drop-zone', '.image-import-mode-btn');
        await press('gesture-retouch', '.node-body', '[data-retouch-action=run]', 'docked');
        // Bringing the node to the front can suppress click. Release in the same
        // task so the pending frame cannot have rendered the new editor yet.
        assert.equal(await app.evaluate(`(() => {
            const target = document.querySelector('#gesture-image .image-first-placeholder');
            const rect = target.getBoundingClientRect();
            for (const type of ['mousedown', 'mouseup']) target.dispatchEvent(new MouseEvent(type, {
                bubbles: true, cancelable: true, button: 0, detail: 1, buttons: type === 'mousedown' ? 1 : 0,
                clientX: rect.left + 20, clientY: rect.top + 20
            }));
            return document.querySelector('#image-parameter-panel #gesture-image-prompt')?.checkVisibility();
        })()`), true, 'a quick tap commits without a subsequent click');
    });
});

test('node drag release does not open parameters and the next genuine click still works', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]')?.click()");
        await app.evaluate("document.getElementById('btn-history').click()");
        await app.waitFor("document.querySelector('#history-sidebar.active')");
        const start = await app.evaluate(`(()=>{const r=document.querySelector('#gesture-image .image-first-placeholder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await pointer(app, 'mousePressed', start);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        await pointer(app, 'mouseMoved', { x: start.x + 80, y: start.y + 50 });
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true,
            'crossing the drag threshold withdraws the newly opened editor before release');
        await pointer(app, 'mouseReleased', { x: start.x + 80, y: start.y + 50 });
        await delay(100);
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true,
            'releasing a moved node must not be treated as a click opening its parameters');
        assert.ok(await app.evaluate("!!document.querySelector('#history-sidebar.active')"), 'dragging leaves the history drawer open');
        const moved = await app.evaluate(`(()=>{const r=document.querySelector('#gesture-image .image-first-placeholder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        assert.ok(moved.x > start.x + 40, 'the gesture really moved the node');
        await pointer(app, 'mousePressed', moved);
        await pointer(app, 'mouseReleased', moved);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        assert.equal(await app.evaluate("!!document.querySelector('#history-sidebar.active')"), false, 'a click still dismisses history');
    });
});

test('a node drag returning to its origin is not a double click and an immediate fresh click opens parameters', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]')?.click()");
        const start = await app.evaluate("(()=>{const r=document.querySelector('#gesture-image .image-first-placeholder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        await pointer(app, 'mousePressed', start, 2);
        await pointer(app, 'mouseMoved', { x: start.x + 55, y: start.y + 30 });
        await pointer(app, 'mouseMoved', start);
        await pointer(app, 'mouseReleased', start, 2);
        assert.deepEqual(await app.evaluate("({hidden:document.getElementById('image-parameter-panel').hidden,fullscreen:!!document.querySelector('.fullscreen-overlay')})"),
            { hidden: true, fullscreen: false }, 'crossing the drag threshold remains a drag even after returning to the initial position');
        // Do not sleep through the former 100ms suppression window: the next
        // independent pointer gesture must be usable immediately.
        await pointer(app, 'mousePressed', start);
        await pointer(app, 'mouseReleased', start);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        assert.equal(await app.evaluate("!!document.querySelector('.fullscreen-overlay')"), false);
    });
});

test('a held marquee keeps parameters closed through single and multiple selection, release, and a fresh click', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [
        { ...session.nodes[0], x: 200, y: 180, width: 240, height: 220, userResized: true },
        { ...session.nodes[0], id: 'gesture-second', x: 550, y: 180, width: 240, height: 220, userResized: true }
    ] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]')?.click()");
        const [first, second] = await app.evaluate("['gesture-image','gesture-second'].map(id=>document.getElementById(id).getBoundingClientRect().toJSON())");
        const from = { x: first.left - 20, y: first.top - 25 };
        const overFirst = { x: first.right + 10, y: first.bottom + 10 };
        const overBoth = { x: second.right + 10, y: second.bottom + 10 };
        const frame = () => app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const selection = () => app.evaluate("['gesture-image','gesture-second'].map(id=>document.getElementById(id).classList.contains('selected'))");
        const hidden = () => app.evaluate("document.getElementById('image-parameter-panel').hidden");
        let release = overFirst;
        await pointer(app, 'mousePressed', from);
        try {
            await pointer(app, 'mouseMoved', overFirst);
            await frame();
            assert.deepEqual(await selection(), [true, false], 'the still-held marquee has selected only the first node');
            assert.equal(await hidden(), true,
                'the first node becoming selected during a held marquee must not open its parameters');
            for (const [point, expected] of [[overBoth, [true, true]], [overFirst, [true, false]], [overBoth, [true, true]]]) {
                release = point;
                await pointer(app, 'mouseMoved', point);
                await frame();
                assert.deepEqual(await selection(), expected);
                assert.equal(await hidden(), true, 'growing or shrinking the held selection must not open parameters');
            }
        } finally {
            await pointer(app, 'mouseReleased', release);
        }
        await frame();
        assert.deepEqual(await selection(), [true, true]);
        assert.equal(await hidden(), true, 'releasing the multiple selection leaves parameters closed');

        await pointer(app, 'mousePressed', from);
        await pointer(app, 'mouseMoved', overFirst);
        await frame();
        assert.deepEqual(await selection(), [true, false]);
        assert.equal(await hidden(), true, 'a separate single-node marquee also stays closed while held');
        await pointer(app, 'mouseReleased', overFirst);
        await frame();
        assert.equal(await hidden(), true, 'releasing a single-node marquee must not queue an opening');
        const center = await app.evaluate("(()=>{const r=document.querySelector('#gesture-image .image-first-placeholder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        await pointer(app, 'mousePressed', center);
        await pointer(app, 'mouseReleased', center);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden && document.getElementById('image-parameter-panel').dataset.nodeId==='gesture-image'");
    });
});

test('a quick marquee released before the next frame does not open parameters later', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]')?.click()");
        const rect = await app.evaluate("document.getElementById('gesture-image').getBoundingClientRect().toJSON()");
        const from = { x: rect.left - 20, y: rect.top - 25 };
        const to = { x: rect.right + 10, y: rect.bottom + 10 };
        await app.evaluate(`window.quickMarqueeReleased=false;window.quickMarqueeFramedWhileHeld=false;
            document.addEventListener('mousedown',()=>requestAnimationFrame(()=>{
                if(!window.quickMarqueeReleased)window.quickMarqueeFramedWhileHeld=true;
            }),{once:true});
            document.addEventListener('mouseup',()=>{window.quickMarqueeReleased=true},{once:true});`);
        await app.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
        // Queue the entire native gesture before resuming the frame clock: a
        // paused renderer can hold the CDP input acknowledgement until resumed.
        const gesture = Promise.all([
            pointer(app, 'mousePressed', from),
            pointer(app, 'mouseMoved', to),
            pointer(app, 'mouseReleased', to)
        ]);
        const frames = app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await app.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 100 });
        await gesture;
        await frames;
        assert.equal(await app.evaluate("document.getElementById('gesture-image').classList.contains('selected')"), true,
            'the native quick marquee selected the node before the pending frame can run');
        assert.equal(await app.evaluate('window.quickMarqueeFramedWhileHeld'), false,
            'this gesture releases before its first scheduled animation frame');
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true,
            'a queued selection refresh after release must not reopen parameters');
    });
});

test('marquee-selected nodes stay selected after dragging and an already open editor retains its controls', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [
        { ...session.nodes[0], x: 200, y: 180, width: 240, height: 220, userResized: true },
        { ...session.nodes[0], id: 'gesture-second', x: 550, y: 180, width: 240, height: 220, userResized: true }
    ] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]')?.click()");
        const nodes = () => app.evaluate("['gesture-image','gesture-second'].map(id=>{const el=document.getElementById(id),r=el.getBoundingClientRect();return {id,x:r.x,y:r.y,right:r.right,bottom:r.bottom,selected:el.classList.contains('selected')}})");
        const before = await nodes();
        const from = { x: Math.min(...before.map(node => node.x)) - 20, y: Math.min(...before.map(node => node.y)) - 25 };
        const to = { x: Math.max(...before.map(node => node.right)) + 20, y: Math.max(...before.map(node => node.bottom)) + 20 };
        await pointer(app, 'mousePressed', from);
        await pointer(app, 'mouseMoved', to);
        await pointer(app, 'mouseReleased', to);
        assert.deepEqual((await nodes()).map(node => node.selected), [true, true], 'the native marquee selected both nodes');
        const center = () => app.evaluate("(()=>{const r=document.querySelector('#gesture-image .image-first-placeholder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        const start = await center();
        await pointer(app, 'mousePressed', start);
        await pointer(app, 'mouseMoved', { x: start.x + 60, y: start.y + 25 });
        await pointer(app, 'mouseReleased', { x: start.x + 60, y: start.y + 25 });
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const after = await nodes();
        assert.deepEqual(after.map(node => node.selected), [true, true], 'release does not narrow the selection to the pressed node');
        for (let index = 0; index < after.length; index++) {
            assert.ok(Math.abs(after[index].x - before[index].x - 60) < 2);
            assert.ok(Math.abs(after[index].y - before[index].y - 25) < 2);
        }
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true);

        const selected = await center();
        await pointer(app, 'mousePressed', selected);
        await pointer(app, 'mouseReleased', selected);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        await app.evaluate("window.retainedDragPrompt=document.getElementById('gesture-image-prompt');retainedDragPrompt.value='preserve the open editor draft'");
        const dragStart = await center();
        await pointer(app, 'mousePressed', dragStart);
        await pointer(app, 'mouseMoved', { x: dragStart.x + 35, y: dragStart.y + 20 });
        await pointer(app, 'mouseReleased', { x: dragStart.x + 35, y: dragStart.y + 20 });
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.deepEqual(await app.evaluate("({hidden:document.getElementById('image-parameter-panel').hidden,same:document.getElementById('gesture-image-prompt')===retainedDragPrompt,value:retainedDragPrompt.value})"),
            { hidden: false, same: true, value: 'preserve the open editor draft' }, 'dragging the current node preserves its already open editor');
        const other = await app.evaluate("(()=>{const r=document.querySelector('#gesture-second .image-first-placeholder').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        await pointer(app, 'mousePressed', other);
        await pointer(app, 'mouseMoved', { x: other.x + 25, y: other.y + 20 });
        await pointer(app, 'mouseReleased', { x: other.x + 25, y: other.y + 20 });
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true,
            'dragging another node closes the stale editor without opening a replacement');
        assert.deepEqual((await nodes()).map(node => node.selected), [false, true]);
        await app.evaluate("document.getElementById('gesture-second').click()");
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden && document.getElementById('image-parameter-panel').dataset.nodeId==='gesture-second'");
    });
});

test('parameter overlay follows a held canvas pan and clamps before release without replacing controls', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await app.evaluate("document.getElementById('gesture-image').click()");
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        const snapshot = () => app.evaluate(`(()=>{
            const panel=document.getElementById('image-parameter-panel'), rect=panel.getBoundingClientRect();
            const node=document.getElementById('gesture-image').getBoundingClientRect();
            const navigation=document.getElementById('canvas-navigation').getBoundingClientRect();
            return {left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,panelHeight:rect.height,
                nodeLeft:node.left,nodeTop:node.top,width:innerWidth,height:innerHeight,navigationTop:navigation.top,navigationLeft:navigation.left};
        })()`);
        await app.evaluate(`window.panPrompt=document.getElementById('gesture-image-prompt');
            panPrompt.value='retained draft';panPrompt.focus();panPrompt.setSelectionRange(2,5);
            window.moves=[];
            const overlay=document.getElementById('image-parameter-panel');
            const animate=overlay.animate.bind(overlay);
            overlay.animate=(frames,options)=>{
                const animation=animate(frames,options);
                queueMicrotask(()=>{if(animation.id==='node-parameter-relocate')moves.push(options.duration)});
                return animation;
            };
            Promise.all(overlay.getAnimations().map(animation=>animation.finished.catch(()=>{})))`);
        const before = await snapshot();
        await app.evaluate(`(() => {
            const layoutElements = '.node-port .port-dot, #gesture-image, #gesture-image .image-result-actions, #gesture-image .node-run-cancel-btn,' +
                '#canvas-container, #canvas-navigation, #workflow-sidebar, #prompt-agent-panel, #prompt-agent-form,' +
                '#image-parameter-panel, #image-parameter-panel .image-parameter-footer, #gesture-image-prompt';
            let reads = null;
            window.panFrameLayoutReads = [];
            document.addEventListener('cainflow:canvas-pan-frame', () => { reads = 0; }, true);
            document.addEventListener('cainflow:canvas-pan-frame', () => {
                panFrameLayoutReads.push(reads);
                reads = null;
            });
            for (const method of ['getBoundingClientRect', 'getClientRects']) {
                const readRect = Element.prototype[method];
                Element.prototype[method] = function () {
                    if (reads !== null && this.matches(layoutElements)) reads++;
                    return readRect.call(this);
                };
            }
        })()`);
        const start = { x: 650, y: 180 };
        const edgePoint = { x: before.width - 80, y: before.height - 100 };
        const pan = async (type, x, y) => app.send('Input.dispatchMouseEvent', {
            type, x, y, button: type === 'mouseMoved' ? 'none' : 'middle',
            buttons: type === 'mouseReleased' ? 0 : 4, clickCount: 1
        });
        let held;
        await pan('mousePressed', start.x, start.y);
        try {
            await pan('mouseMoved', start.x + 60, start.y + 40);
            await app.waitFor(`document.getElementById('gesture-image').getBoundingClientRect().left > ${before.nodeLeft + 30}`);
            const during = await snapshot();
            assert.ok(Math.abs(during.left - before.left - 60) < 2, 'overlay moves while middle button remains held');
            const stableReads = [];
            for (const offset of [80, 100, 120]) {
                const count = await app.evaluate('panFrameLayoutReads.length');
                await pan('mouseMoved', start.x + offset, start.y + 40);
                await app.waitFor(`panFrameLayoutReads.length > ${count}`);
                stableReads.push(await app.evaluate(`panFrameLayoutReads[${count}]`));
            }
            assert.deepEqual(stableReads, [0, 0, 0],
                'each warm pan frame reuses the measured node, viewport and overlay rectangles');
            const framesBeforeBottom = await app.evaluate('panFrameLayoutReads.length');
            await pan('mouseMoved', start.x, edgePoint.y);
            await app.waitFor(`panFrameLayoutReads.length > ${framesBeforeBottom}`);
            const bottom = await snapshot();
            assert.ok(bottom.right < bottom.navigationLeft && Math.abs(bottom.bottom - bottom.height + 12) < 2,
                `the empty space beside the run controls stays available: ${JSON.stringify(bottom)}`);
            const framesBeforeEdge = await app.evaluate('panFrameLayoutReads.length');
            await pan('mouseMoved', edgePoint.x, edgePoint.y);
            await app.waitFor(`panFrameLayoutReads.length > ${framesBeforeEdge}`);
            const edge = await snapshot();
            assert.ok(Math.abs(edge.nodeTop - before.nodeTop - (edgePoint.y - start.y)) < 2,
                'the final held input moved the node by the expected distance');
            assert.ok(edge.left >= 0 && edge.right <= edge.width && edge.right > edge.navigationLeft && Math.abs(edge.bottom - edge.navigationTop + 8) < 2
                && Math.abs(edge.left - before.left - (edgePoint.x - start.x)) < 2,
                `held pan keeps the original alignment and stops at the navigation: ${JSON.stringify(edge)}`);
            await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-footer').style.paddingBottom='56px'");
            await app.waitFor(`(() => {
                const rect = document.getElementById('image-parameter-panel').getBoundingClientRect();
                return rect.height > ${edge.panelHeight + 20} && rect.top < ${edge.top - 20};
            })()`);
            held = await snapshot();
            assert.ok(Math.abs(held.bottom - edge.bottom) < 2,
                'a taller overlay recomputes its clamp while the middle button remains held');
            assert.deepEqual(await app.evaluate('moves'), []);
            assert.deepEqual(await app.evaluate(`({same:panPrompt===document.getElementById('gesture-image-prompt'),
                value:panPrompt.value,start:panPrompt.selectionStart,end:panPrompt.selectionEnd})`),
                { same: true, value: 'retained draft', start: 2, end: 5 });
        } finally {
            await pan('mouseReleased', edgePoint.x, edgePoint.y);
        }
        await app.waitFor('moves.length > 0');
        await app.evaluate("Promise.all(document.getElementById('image-parameter-panel').getAnimations().map(a=>a.finished.catch(()=>{})))");
        assert.deepEqual(await app.evaluate('moves'), [150]);
        const released = await snapshot();
        assert.ok(released.bottom > released.nodeTop && released.bottom <= released.height - 11,
            `release keeps the editor in view without flipping above the card: ${JSON.stringify(released)}`);
        await app.evaluate(`new Promise(resolve => {
            window.dispatchEvent(new Event('resize'));
            requestAnimationFrame(() => requestAnimationFrame(resolve));
        })`);
        const settled = await snapshot();
        for (const side of ['left', 'right', 'top', 'bottom']) {
            assert.ok(Math.abs(settled[side] - released[side]) < 1, `remeasuring after release moved the ${side} edge`);
        }
        // Start on blank canvas just above the side editor, clear of its footer.
        const returnY = Math.floor(settled.top) - 12;
        await pan('mousePressed', 420, returnY);
        try {
            await pan('mouseMoved', 50, returnY - 600);
            await app.waitFor("document.getElementById('gesture-image').getBoundingClientRect().top < 80");
            assert.deepEqual(await app.evaluate('moves'), [150], 'do not switch back while held');
        } finally {
            await pan('mouseReleased', 50, returnY - 600);
        }
        await app.waitFor(`document.getElementById('image-parameter-panel').getBoundingClientRect().top >
            document.getElementById('gesture-image').getBoundingClientRect().bottom`);
        assert.deepEqual(await app.evaluate('moves'), [150, 150], 'return below once after release');
    });
});

const tallCardSession = { ...session, nodes: [{ ...session.nodes[0], height: 350, userResized: true }] };

test('bottom alerts only reserve space over the notification, independently of navigation', { timeout: 30000 }, async () => {
    await withAppBrowser(tallCardSession, async app => {
        await app.evaluate(`(async () => {
            const { registry } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            window.showPanelAlert = type => registry.toastControllerApi.showToast('保存失败，请稍后重试', type, 0);
            window.warning = showPanelAlert('warning');
            window.failure = showPanelAlert('error');
            document.getElementById('gesture-image').click();
            window.panelEdges = () => {
                const box = document.getElementById('image-parameter-panel').getBoundingClientRect();
                const toast = document.getElementById('toast-container').getBoundingClientRect();
                const nav = document.getElementById('canvas-navigation').getBoundingClientRect();
                return { right: box.right, bottom: box.bottom, limit: innerHeight - 12,
                    toastLeft: toast.left, toastTop: toast.top, navLeft: nav.left, navTop: nav.top };
            };
            window.panelFrames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        })()`);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        const pan = (type, x, y) => app.send('Input.dispatchMouseEvent', {
            type, x, y, button: type === 'mouseMoved' ? 'none' : 'middle',
            buttons: type === 'mouseReleased' ? 0 : 4, clickCount: 1
        });
        const edges = () => app.evaluate('panelFrames().then(panelEdges)');
        // Measure the resting edge, not the scaled bounds of the opening panel.
        await app.waitFor("!document.getElementById('image-parameter-panel').getAnimations().length");
        const opened = await edges();
        assert.ok(opened.right < opened.toastLeft && opened.bottom > opened.toastTop, JSON.stringify(opened));
        await app.evaluate('failure.dismiss(); warning.dismiss()');
        await app.waitFor('!failure.element.isConnected && !warning.element.isConnected');
        await pan('mousePressed', 650, 180);
        try {
            await pan('mouseMoved', 650, 720);
            await app.waitFor('Math.abs(panelEdges().bottom - panelEdges().limit) < 2');
            await app.evaluate("window.warning = showPanelAlert('warning'); window.failure = showPanelAlert('error')");
            const clear = await edges();
            assert.ok(clear.right < clear.toastLeft && Math.abs(clear.bottom - clear.limit) < 2, JSON.stringify(clear));
            // Move in the same frame as the removal, after it queues a panel remeasurement.
            await app.evaluate(`(() => {
                const observer = new MutationObserver(() => {
                    if (failure.element.isConnected) return;
                    observer.disconnect();
                    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 870, clientY: 720, buttons: 4 }));
                });
                observer.observe(document.getElementById('toast-container'), { childList: true });
                failure.dismiss();
            })()`);
            await app.waitFor('!failure.element.isConnected');
            const navigation = await edges();
            assert.ok(navigation.right > navigation.navLeft && navigation.right < navigation.toastLeft
                && Math.abs(navigation.bottom - navigation.navTop + 8) < 2, JSON.stringify(navigation));
            await pan('mouseMoved', 1080, 720);
            const covered = await edges();
            assert.ok(covered.right > covered.toastLeft && Math.abs(covered.bottom - covered.toastTop + 8) < 2,
                JSON.stringify(covered));
            await app.evaluate('warning.dismiss()');
            await app.waitFor('!warning.element.isConnected');
            const restored = await edges();
            assert.ok(Math.abs(restored.bottom - restored.navTop + 8) < 2, JSON.stringify(restored));
        } finally {
            await pan('mouseReleased', 1080, 720);
        }
    });
});

test('wheel zoom follows the card until settle and respects reduced motion when changing sides', { timeout: 30000 }, async () => {
    await withAppBrowser(tallCardSession, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        await app.evaluate(`(() => {
            const node=document.getElementById('gesture-image'), panel=document.getElementById('image-parameter-panel');
            node.click();
            window.zoomFrames=[];
            window.zoomMoves=0;
            const animate=panel.animate.bind(panel);
            panel.animate=(...args)=>{zoomMoves++;return animate(...args)};
            document.addEventListener('cainflow:canvas-zoom-frame', () => {
                const card=node.getBoundingClientRect(), box=panel.getBoundingClientRect();
                const nav=document.getElementById('canvas-navigation').getBoundingClientRect();
                zoomFrames.push({left:box.left, expected:Math.max(12,card.left+(card.width-box.width)/2), bottom:box.bottom, gap:box.top-card.bottom,
                    limit:box.right > nav.left ? nav.top-8 : innerHeight-12});
            });
        })()`);
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        for (let i = 0; i < 5; i++) {
            await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 900, y: 100, deltaX: 0, deltaY: -100 });
        }
        await app.waitFor("zoomFrames.length >= 2 && !document.getElementById('canvas-container').classList.contains('is-zooming')");
        const frames = await app.evaluate('zoomFrames');
        assert.ok(Math.abs(frames[0].gap - 12) < 2, JSON.stringify(frames[0]));
        assert.ok(frames.at(-1).left < frames[0].left - 20);
        for (const frame of frames) {
            assert.ok(Math.abs(frame.left - frame.expected) < 2 && frame.bottom <= frame.limit + 1, JSON.stringify(frame));
        }
        await app.waitFor(`(() => {
            const card=document.getElementById('gesture-image').getBoundingClientRect();
            const box=document.getElementById('image-parameter-panel').getBoundingClientRect();
            return box.left >= card.right || box.right <= card.left || box.bottom <= card.top;
        })()`);
        assert.equal(await app.evaluate('zoomMoves'), 0);
    });
});

test('image card supports drag to move, single click parameters and double click original preview', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        const { evaluate, send, waitFor } = app;
        await send('Page.addScriptToEvaluateOnNewDocument', { source: `const nativeFetch=window.fetch;window.fetch=async(url,options={})=>{
            if(String(url)==='/proxy' && typeof JSON.parse(options.body).prompt==='string') return new Response(JSON.stringify({data:[{b64_json:'${png}'}]}),{headers:{'Content-Type':'application/json'}});
            return nativeFetch(url,options);
        };` });
        await reloadAppBrowser(app);
        await evaluate(runWorkflowShortcut);
        await waitFor("Boolean(document.querySelector('#gesture-image .image-node-result-preview')) && !document.getElementById('gesture-image-prompt').disabled");
        assert.equal(await evaluate("document.querySelector('#gesture-image [data-result-action=preview]').checkVisibility()"), false);
        const initial = await evaluate(`(()=>{const node=document.getElementById('gesture-image'),rect=node.querySelector('.image-node-result-preview').getBoundingClientRect();return {left:parseFloat(node.style.left),top:parseFloat(node.style.top),x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
        await pointer(app, 'mousePressed', initial);
        await pointer(app, 'mouseMoved', { x: initial.x + 80, y: initial.y + 50 });
        assert.deepEqual(await evaluate(`(()=>{const node=document.getElementById('gesture-image');return {
            global:document.body.classList.contains('is-interacting'),local:node.classList.contains('is-interacting'),
            childTransform:getComputedStyle(node.querySelector('.node-header')).transform,
            transform:getComputedStyle(node).transform};})()`), {
            global:false,local:true,childTransform:'none',transform:'matrix(1, 0, 0, 1, 80, 50)'
        }, 'drag transforms stay on the node without invalidating the whole canvas or inheriting into controls');
        await pointer(app, 'mouseReleased', { x: initial.x + 80, y: initial.y + 50 });
        const moved = await evaluate(`(()=>{const node=document.getElementById('gesture-image');return {left:parseFloat(node.style.left),top:parseFloat(node.style.top),fullscreen:Boolean(document.querySelector('.fullscreen-overlay'))}})()`);
        assert.ok(moved.left > initial.left + 40 && moved.top > initial.top + 20, 'dragging the picture moves the node');
        assert.equal(moved.fullscreen, false, 'dragging does not open the original preview');
        await evaluate("document.querySelector('[data-parameter-action=close]').click()");
        await delay(150);
        const returnPoint = await evaluate(`(()=>{const rect=document.querySelector('#gesture-image .image-node-result-preview').getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
        await pointer(app, 'mousePressed', returnPoint, 2);
        await pointer(app, 'mouseMoved', { x: returnPoint.x + 40, y: returnPoint.y + 25 });
        await pointer(app, 'mouseMoved', returnPoint);
        await pointer(app, 'mouseReleased', returnPoint, 2);
        await delay(100);
        assert.equal(await evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false, 'a drag returning to its starting point is not a double click');
        await clickPreview(app);
        await waitFor("!document.getElementById('image-parameter-panel').hidden");
        assert.equal(await evaluate("document.querySelector('#gesture-image [data-result-action=preview]').checkVisibility()"), false);
        assert.equal(await evaluate("document.querySelector('#gesture-image [data-result-action=reference]').checkVisibility()"), true);
        assert.equal(await evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false, 'single click opens parameters only');
        await clickPreview(app, 2);
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"), `data:image/png;base64,${png}`, 'double click opens the original result');
    });
});
