import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';

const ready = "document.querySelector('#painter-canvas')?.style.transform";
const cyan = [34, 211, 238, 255];
const clear = [0, 0, 0, 0];

async function exerciseLayers() {
    const source = document.querySelector('.painter-source');
    const ink = document.querySelector('#painter-canvas');
    const draft = document.querySelector('.painter-draft');
    const board = ink.parentNode;
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const sample = (layer, x, y) => [...layer.getContext('2d').getImageData(x, y, 1, 1).data];
    const count = (layer, names) => {
        const context = layer.getContext('2d');
        const calls = {};
        for (const name of names) {
            const original = context[name];
            calls[name] = 0;
            context[name] = (...args) => { calls[name]++; return original.apply(context, args); };
        }
        return calls;
    };
    const historyCalls = count(ink, ['drawImage', 'clearRect', 'stroke']);
    const draftCalls = count(draft, ['drawImage', 'clearRect', 'stroke', 'lineTo']);
    const fire = (name, x, y, button = 0) => {
        const box = ink.getBoundingClientRect();
        (name === 'mousedown' ? draft : window).dispatchEvent(new MouseEvent(name, {
            bubbles: true, button, clientX: box.left + x * box.width / ink.width,
            clientY: box.top + y * box.height / ink.height
        }));
    };
    const tool = name => document.querySelector('[data-tool=' + name + ']').click();
    const result = { promotion: getComputedStyle(draft).willChange };
    fire('mousedown', 4, 10);
    for (let x = 5; x <= 20; x++) fire('mousemove', x, 10);
    await nextFrame();
    result.initial = [sample(draft, 12, 10), sample(ink, 12, 10), draftCalls.stroke, draftCalls.lineTo];
    fire('mousemove', 30, 10);
    await nextFrame();
    result.incremental = [draftCalls.stroke, draftCalls.lineTo];
    fire('mousemove', 48, 10);
    fire('mouseup', 48, 10);
    await nextFrame();
    result.committed = [sample(draft, 12, 10), sample(ink, 43, 10)];
    const before = JSON.stringify([historyCalls, draftCalls]);
    const oldTransform = ink.style.transform;
    board.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, clientX: 200, clientY: 200, cancelable: true }));
    fire('mousedown', 5, 5, 1);
    fire('mousemove', 8, 8, 1);
    fire('mouseup', 8, 8, 1);
    await nextFrame();
    result.viewOnly = before === JSON.stringify([historyCalls, draftCalls]) && ink.style.transform !== oldTransform;
    result.aligned = [source, draft].every(layer =>
        ['left', 'top', 'width', 'height'].every(key =>
            Math.abs(layer.getBoundingClientRect()[key] - ink.getBoundingClientRect()[key]) < 0.01));
    tool('circle');
    fire('mousedown', 32, 32);
    fire('mousemove', 46, 32);
    await nextFrame();
    result.outer = sample(draft, 18, 32);
    fire('mousemove', 39, 32);
    await nextFrame();
    result.inner = [sample(draft, 18, 32), sample(draft, 25, 32), { ...historyCalls }];
    fire('mouseup', 39, 32);
    document.querySelector('#painter-undo').click();
    result.undone = [sample(ink, 25, 32), sample(ink, 12, 10)];
    for (const [name, x, y] of [['line', 50, 20], ['rect', 22, 36], ['arrow', 52, 48]]) {
        tool(name);
        fire('mousedown', 6, 20);
        fire('mousemove', x, y);
        fire('mouseup', x, y);
    }
    document.querySelector('#painter-save').click();
    return result;
}

test('painter isolates live strokes, composites pan/zoom and saves edits at original resolution', async () => {
    const original = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/seedream-alpha.png', import.meta.url))).toString('base64');
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [{ id: 'source', type: 'ImageImport', x: 30, y: 80 }], connections: [] }, async app => {
        await uploadImageOriginal(app, 'source', original);
        await app.evaluate("document.querySelector('#source-drop img').dispatchEvent(new MouseEvent('click',{bubbles:true,button:0,detail:2}))");
        await app.waitFor("document.querySelector('.fullscreen-overlay.active .fullscreen-paint-btn')");
        await app.evaluate("document.querySelector('.fullscreen-paint-btn').click()");
        await app.waitFor(ready);
        const result = await app.evaluate('(' + exerciseLayers + ')()');
        assert.equal(result.promotion, 'transform');
        assert.deepEqual(result.initial, [cyan, clear, 1, 16]);
        assert.deepEqual(result.incremental, [2, 17]);
        assert.deepEqual(result.committed, [clear, cyan]);
        assert.ok(result.viewOnly && result.aligned);
        assert.deepEqual(result.outer, cyan);
        assert.deepEqual(result.inner, [clear, cyan, { drawImage: 0, clearRect: 0, stroke: 1 }]);
        assert.deepEqual(result.undone, [clear, cyan]);
        await app.waitFor("!document.querySelector('.painter-overlay')");
        const output = await app.evaluate(`(async () => {
            const img = document.querySelector('#source-drop img');
            await img.decode();
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.drawImage(img, 0, 0);
            return [img.naturalWidth, img.naturalHeight, ...[[2,2],[43,10],[40,20],[12,36],[51,47]].map(([x,y]) =>
                [...ctx.getImageData(x,y,1,1).data])];
        })()`);
        assert.deepEqual(output, [64, 64, [255, 0, 0, 128], cyan, cyan, cyan, cyan]);
    });
});

test('painter keeps older ink beyond 20 undos and releases layers after saving a copy without promotion', async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        await app.evaluate(`(async () => {
            const { createImagePainterApi } = await import('/js/features/media/image-painter.js');
            const { createMediaControllerApi } = await import('/js/features/media/media-controller.js');
            const source = document.createElement('canvas');
            source.width = source.height = 128;
            const state = {canvasGpuAccelerationEnabled: false, nodes: new Map()};
            const api = createImagePainterApi({state});
            const media = createMediaControllerApi({
                state, getNodeById: id => state.nodes.get(id), getImageResolution: async () => ({width:128, height:128}),
                estimateDataUrlSize: () => 100, showToast() {}, addLog() {}
            });
            const src = source.toDataURL();
            await media.openFullscreenPreview(src, null, {
                images: [src], async onAnnotate(image) {
                    api.openImagePainter(image, null, {saveLabel: '保存副本', saveCopy: url => window.savedCopy = url});
                }
            });
            document.querySelector('[aria-label=标记参考图副本]').click();
        })()`);
        await app.waitFor(ready);
        const result = await app.evaluate(`(() => {
            const c = window.inkLayer = document.querySelector('#painter-canvas');
            const r = c.getBoundingClientRect();
            document.querySelector('[data-tool=line]').click();
            for (let i = 0; i < 21; i++) {
                for (const [type,x] of [['mousedown',10],['mousemove',110],['mouseup',110]]) {
                    c.dispatchEvent(new MouseEvent(type,{bubbles:true,clientX:r.left+x*r.width/128,clientY:r.top+(4+i*6)*r.height/128}));
                }
            }
            const undo = document.querySelector('#painter-undo');
            for (let i = 0; i < 20; i++) undo.click();
            document.querySelector('#painter-save').click();
            return [undo.disabled, getComputedStyle(c).willChange];
        })()`);
        assert.deepEqual(result, [true, 'auto']);
        await app.waitFor("window.savedCopy && !document.querySelector('.painter-overlay')");
        assert.deepEqual(await app.evaluate(`(async () => {
            const image = new Image();
            image.src = window.savedCopy;
            await image.decode();
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.drawImage(image, 0, 0);
            return [window.inkLayer.width, ...[4,10,124].map(y => [...ctx.getImageData(50,y,1,1).data])];
        })()`), [0, cyan, clear, clear]);
    });
});
