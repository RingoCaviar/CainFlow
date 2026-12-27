import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeClick } from './helpers/image-first-integrated-fixture.mjs';
import { expectToastDuring, withAppBrowser, waitForAutosave } from './helpers/model-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';

const session = {
    autoCheckUpdatesOnLoad: false,
    models: [{ id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] }],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'source', type: 'ImageImport', x: 30, y: 80 },
        { id: 'target', type: 'ImageGenerate', x: 480, y: 80, apiConfigId: 'image', providerId: 'p' }
    ],
    connections: [{ id: 'reference', from: { nodeId: 'source', port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' }, type: 'image', order: 0 }]
};

async function importOriginal(app) {
    const original = await app.evaluate(`(() => {
        const c = document.createElement('canvas');
        c.width = 320; c.height = 180;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#103050';
        ctx.fillRect(0, 0, c.width, c.height);
        return c.toDataURL();
    })()`);
    await uploadImageOriginal(app, 'source', original);
}

async function openEditor(app) {
    await app.waitFor("document.querySelector('#source-drop img')?.naturalWidth");
    await app.evaluate("document.querySelector('#source-drop img').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:2}))");
    await app.waitFor("document.querySelector('.fullscreen-overlay.active .fullscreen-paint-btn')");
    await app.evaluate("document.querySelector('.fullscreen-paint-btn').click()");
    await app.waitFor("document.querySelector('#painter-canvas')?.style.transform");
}

// Exercise the editor in image coordinates, independent of browser size and zoom.
function controls() {
    const byId = name => document.getElementById('painter-' + name);
    const click = element => {
        if (!element.checkVisibility() || element.disabled) throw new Error('Unavailable control: ' + (element.id || element.title));
        element.click();
    };
    const set = (name, value) => {
        const field = byId(name);
        if (!field) throw new Error('Missing control: ' + name);
        field.value = value;
        for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }));
    };
    const canvas = byId('canvas');
    function draw(x, y, endX = x, endY = y, handle = canvas) {
        const box = canvas.getBoundingClientRect();
        const start = handle.getBoundingClientRect();
        const send = (target, type, dx, dy) => target.dispatchEvent(new MouseEvent(type, {
            bubbles: true, clientX: start.left + dx * box.width / canvas.width,
            clientY: start.top + dy * box.height / canvas.height
        }));
        send(handle, 'mousedown', x, y);
        send(window, 'mousemove', endX, endY);
        send(window, 'mouseup', endX, endY);
    }
    const tool = name => click(document.querySelector('.painter-overlay [data-tool=' + name + ']'));
    return { byId, click: name => click(byId(name)), set, draw, tool };
}

function edit({ byId, click, set, draw, tool }) {
    tool('pen');
    set('size-slider', 16);
    set('opacity', 100);
    set('hardness', 100);
    set('color', '#ffff00');
    draw(20, 40, 130, 40);
    tool('eraser');
    set('size-slider', 16);
    set('erase-mode', 'ink');
    draw(55, 25, 55, 55);
    tool('picker');
    draw(55, 40);
    const sampled = byId('color').value;
    tool('eraser');
    set('erase-mode', 'alpha');
    draw(100, 25, 100, 55);
    click('undo');
    click('redo');
    tool('rect');
    set('shape-style', 'fill');
    set('fill-color', '#ff0000');
    set('fill-opacity', 100);
    draw(160, 20, 280, 60);
    tool('text');
    set('font-size', 28);
    set('color', '#ffffff');
    draw(20, 90);
    set('text', 'ABC');
    draw(0, 0, 120, 0, byId('text-move'));
    click('text-apply');
    click('save-more');
    click('save-copy');
    return sampled;
}

function paintMask({ click, set, draw, tool }) {
    tool('mask');
    set('size-slider', 32);
    draw(20, 40, 125, 40);
    click('mask-erase');
    draw(55, 20, 55, 60);
    click('save-mask');
}

async function readAsset(key) {
    const image = new Image();
    image.src = '/api/storage/assets/' + encodeURIComponent(key);
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const pixels = [28, 55, 100, 200].map(x => [...ctx.getImageData(x, 40, 1, 1).data]);
    const hasText = x => ctx.getImageData(x, 80, 100, 80).data.some((v, i) => i % 4 === 0 && v > 180);
    return { size: [canvas.width, canvas.height], pixels, text: [hasText(10), hasText(130)] };
}

const snapshot = app => app.evaluate("fetch('/api/storage/documents/session').then(r => r.json()).then(d => d.value)");
const readImage = (app, node) => app.evaluate(`(${readAsset})(${JSON.stringify(node.mediaAssetKeys[0])})`);

test('editor tools create an independent image and a usable single-image mask without changing the reference', async () => {
    await withAppBrowser(session, async app => {
        await importOriginal(app);
        let previous = await snapshot(app);
        async function saveNewImage(action, title) {
            await openEditor(app);
            const result = await app.evaluate(`(${action})((${controls})())`);
            await app.waitFor("!document.querySelector('.painter-overlay')");
            await waitForAutosave(app);
            const saved = await snapshot(app);
            assert.deepEqual(saved.connections, previous.connections);
            for (const node of previous.nodes) {
                assert.deepEqual(saved.nodes.find(n => n.id === node.id)?.mediaAssetKeys, node.mediaAssetKeys);
            }
            const added = saved.nodes.filter(node => !previous.nodes.some(n => n.id === node.id));
            assert.deepEqual(added.map(n => n.type), ['ImageImport']);
            assert.equal(added[0].customTitle, title);
            assert.equal(added[0].mediaAssetKeys.length, 1);
            const asset = await readImage(app, added[0]);
            assert.deepEqual(asset.size, [320, 180]);
            previous = saved;
            return { id: added[0].id, result, ...asset };
        }
        const copy = await saveNewImage(edit, '编辑副本');
        assert.equal(copy.result, '#103050');
        assert.deepEqual(copy.pixels, [[255, 255, 0, 255], [16, 48, 80, 255], [0, 0, 0, 0], [255, 0, 0, 255]]);
        assert.deepEqual(copy.text, [false, true], 'only the moved text is committed');

        const mask = await saveNewImage(paintMask, '重绘遮罩');
        assert.deepEqual(mask.pixels.map(pixel => pixel[3]), [0, 255, 0, 255]);
        const role = await app.evaluate(`(async () => {
            const { state } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const { resolveUniversalInput } = await import('/js/nodes/universal-input-policy.js');
            return resolveUniversalInput({ state, sourceNode: state.nodes.get(${JSON.stringify(mask.id)}),
                sourcePort: 'image', targetNode: state.nodes.get('target'), role: 'mask' });
        })()`);
        assert.equal(role.error, '');
        assert.equal(role.maskConsumption, 'single');
    });
});

test('an empty mask stays in the editor and exporting a painted mask preserves the drawing for in-place save', async () => {
    await withAppBrowser(session, async app => {
        await importOriginal(app);
        const before = await snapshot(app);
        await openEditor(app);
        await expectToastDuring(app, '请先涂抹需要重绘的区域', () => app.evaluate(`(() => {
            const { tool, set, draw, click } = (${controls})();
            set('size-slider', 16);
            set('color', '#00ff00');
            draw(160, 40, 240, 40);
            tool('mask');
            click('save-mask');
        })()`));
        await app.evaluate(`(${paintMask})((${controls})())`);
        await app.waitFor("document.querySelector('#painter-save')?.checkVisibility()");
        await app.evaluate("document.querySelector('#painter-save').click()");
        await app.waitFor("!document.querySelector('.painter-overlay')");
        await waitForAutosave(app);

        const saved = await snapshot(app);
        assert.deepEqual(saved.connections, before.connections);
        assert.equal(saved.nodes.length, before.nodes.length + 1, 'only one mask was saved');
        const mask = await readImage(app, saved.nodes.find(n => n.customTitle === '重绘遮罩'));
        assert.deepEqual(mask.pixels.map(p => p[3]), [0, 255, 0, 255]);
        const image = await readImage(app, saved.nodes.find(n => n.id === 'source'));
        assert.deepEqual(image.pixels[0], [16, 48, 80, 255], 'mask overlay stays out of image');
        assert.deepEqual(image.pixels[3], [0, 255, 0, 255], 'original brush stroke survives mask export');
    });
});

test('tool settings, brush cursor and save decisions follow the active editor', async () => {
    await withAppBrowser(session, async app => {
        await importOriginal(app);
        await openEditor(app);
        const options = await app.evaluate(`(() => {
            const {byId, click, draw, set, tool} = (${controls})();
            const visible = id => byId(id).checkVisibility();
            const shown = [visible('save-options'), visible('save-mask'), visible('hardness')];
            set('size-slider', 24);
            set('opacity', 50);
            set('hardness', 30);
            const canvas = byId('canvas');
            const bounds = canvas.getBoundingClientRect();
            canvas.dispatchEvent(new MouseEvent('mousemove', {bubbles: true, clientX: bounds.left + 15, clientY: bounds.top + 25}));
            const cursor = document.querySelector('.painter-cursor').getBoundingClientRect();
            tool('eraser');
            const eraser = [byId('erase-mode').value, byId('opacity').value, byId('hardness').value];
            tool('pen');
            const pen = ['size-slider', 'opacity', 'hardness'].map(id => byId(id).value);
            tool('circle');
            set('shape-style','both');
            const style = [visible('color'), visible('fill-color'), visible('opacity'), visible('fill-opacity'), visible('hardness')];
            click('save-more');
            const expanded = visible('save-options');
            tool('mask');
            draw(35, 32, 100, 32);
            const mask = [visible('save-options'), visible('save-mask'), visible('save'), visible('color')];
            tool('pen');
            click('save');
            return { shown, eraser, pen, style, expanded, mask, diameter: cursor.width * canvas.width / bounds.width };
        })()`);
        assert.deepEqual(options.shown, [false, false, true]);
        assert.deepEqual(options.eraser, ['alpha', '100', '100']);
        assert.deepEqual(options.pen, ['24', '50', '30']);
        assert.deepEqual(options.style, [true, true, true, true, false]);
        assert.equal(options.expanded, true);
        assert.deepEqual(options.mask, [false, true, false, false]);
        assert.ok(Math.abs(options.diameter - 24) < 0.1);
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=cancel]')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=cancel]').click()");
        await app.waitFor("!document.querySelector('#app-action-dialog:not(.hidden)')");
        const selected = await app.evaluate(`(() => {
            const {byId, tool} = (${controls})();
            tool('mask');
            const enabled = !byId('undo').disabled;
            document.dispatchEvent(new KeyboardEvent('keydown', {key:'z', ctrlKey:true}));
            const undone = !byId('redo').disabled && byId('undo').disabled;
            document.dispatchEvent(new KeyboardEvent('keydown', {key:'z', ctrlKey:true, shiftKey:true}));
            return [enabled, undone, !byId('undo').disabled];
        })()`);
        assert.deepEqual(selected, [true, true, true]);
    });
});

async function drag(app, start, end) {
    const events = [
        { type: 'mouseMoved', ...start },
        { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 },
        { type: 'mouseMoved', x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, button: 'left', buttons: 1 },
        { type: 'mouseMoved', ...end, button: 'left', buttons: 1 },
        { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 }
    ];
    for (const event of events) await app.send('Input.dispatchMouseEvent', event);
}

async function wireImage(app, id, port) {
    const [from, to] = await app.evaluate(`(() => {
        const source = document.getElementById(${JSON.stringify(id)}).querySelector('.node-port.output[data-port=image] .port-dot');
        const target = document.querySelector('#target .node-port.input[data-port=${port}] .port-dot');
        return [source, target].map((el, i) => {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) return null;
            return { x: r.left + r.width * (i ? .25 : .75), y: r.top + r.height / 2 };
        });
    })()`);
    assert.ok(from && to, 'user must be able to drag a wire to ' + port);
    await drag(app, from, to);
}

test('a painted area travels through visible ports to a real image edit request as a separate mask', async () => {
    await withAppBrowser({ ...session, connections: [] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1380, height: 950, deviceScaleFactor: 1, mobile: false });
        await importOriginal(app);
        await nativeClick(app, '#source-drop', { count: 2 });
        await app.waitFor("document.querySelector('.fullscreen-overlay.active img')?.naturalWidth");
        await nativeClick(app, '.fullscreen-action-dock .preview-action-reveal');
        await nativeClick(app, '.fullscreen-paint-btn');
        await app.waitFor("document.querySelector('#painter-canvas')?.style.transform");
        await nativeClick(app, '[data-tool=mask]');
        const rect = await app.evaluate("document.querySelector('#painter-canvas').getBoundingClientRect().toJSON()");
        const point = (x, y) => ({ x: rect.left + x * rect.width / 320, y: rect.top + y * rect.height / 180 });
        await drag(app, point(40, 40), point(220, 40));
        await nativeClick(app, '#painter-mask-erase');
        await drag(app, point(100, 15), point(100, 70));
        await nativeClick(app, '#painter-save-mask');
        await app.waitFor("!document.querySelector('.painter-overlay')");
        await waitForAutosave(app);
        const mask = (await snapshot(app)).nodes.find(node => node.customTitle === '重绘遮罩');
        assert.ok(mask);
        await wireImage(app, 'source', 'auto');
        await wireImage(app, mask.id, 'mask');
        await waitForAutosave(app);
        const saved = await snapshot(app);
        assert.deepEqual(saved.connections.map(c => [c.from.nodeId, c.to.port]), [['source', 'referenceImages'], [mask.id, 'mask']]);
        await nativeClick(app, '#target .image-first-placeholder');
        await app.waitFor("document.querySelector('#target-prompt')?.checkVisibility()");
        await nativeClick(app, '#target-prompt');
        await app.send('Input.insertText', { text: '将选中区域改为红色' });
        await nativeClick(app, '#image-parameter-panel [data-parameter-action=generate]');
        await app.waitFor("window.edits?.length && document.querySelector('#target img')?.naturalWidth");
        const requests = await app.evaluate('window.edits');
        assert.equal(requests.length, 1);
        const [request] = requests;
        assert.equal(request.prompt, '将选中区域改为红色');
        assert.deepEqual(request.original, [320, 180, 255, 255, 255, 255]);
        assert.deepEqual(request.mask, [320, 180, 0, 255, 0, 255]);
        await waitForAutosave(app);
        const result = await readImage(app, (await snapshot(app)).nodes.find(n => n.id === 'target'));
        const red = [255, 0, 0, 255];
        assert.deepEqual(result.pixels, [red, red, [16, 48, 80, 255], red]);
    }, { initScript: `
        const originalFetch = window.fetch;
        window.edits = [];
        window.fetch = async (url, options) => {
            if (String(url) !== '/proxy') return originalFetch(url, options);
            const form = options.body;
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            function inspect(img) {
                canvas.width = img.width;
                canvas.height = img.height;
                ctx.drawImage(img, 0, 0);
                return [img.width, img.height, ...[50, 100, 200, 300].map(x => ctx.getImageData(x, 40, 1, 1).data[3])];
            }
            const original = await createImageBitmap(form.get('image'));
            const mask = await createImageBitmap(form.get('mask'));
            window.edits.push({prompt:form.get('prompt'), original:inspect(original), mask:inspect(mask)});
            // Local provider fixture: retain the original under opaque mask pixels,
            // then paint the transparent holes red. No network or model is used.
            ctx.globalCompositeOperation = 'source-in';
            ctx.drawImage(original, 0, 0);
            ctx.globalCompositeOperation = 'destination-over';
            ctx.fillStyle = 'red';
            ctx.fillRect(0, 0, 320, 180);
            return new Response(JSON.stringify({ data: [{ b64_json: canvas.toDataURL().split(',')[1] }] }),
                { headers: { 'Content-Type': 'application/json' } });
        };` });
});
