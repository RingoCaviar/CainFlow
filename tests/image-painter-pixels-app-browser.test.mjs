import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';

async function exercisePainterPixels() {
    const { createPainterLayers } = await import('/js/features/media/image-painter-layers.js');
    const makeCanvas = () => document.createElement('canvas');
    const fixture = makeCanvas();
    fixture.width = 96;
    fixture.height = 72;
    const background = fixture.getContext('2d');
    background.fillStyle = '#204080';
    background.fillRect(0, 0, 96, 36);
    const image = new Image();
    image.src = fixture.toDataURL();
    await image.decode();
    const board = document.createElement('div');
    const ink = makeCanvas(), draft = makeCanvas();
    board.append(image, ink, draft);
    ink.style.transform = 'scale(1.5)';
    const layers = createPainterLayers(image, ink, draft);
    layers.initialize();
    const dot = (type, x, y, extra) => ({
        type, strokeWidth: 12, points: [{ x, y }], color: '#ff0000', ...extra
    });
    const pixel = (ctx, x, y) => [...ctx.getImageData(x, y, 1, 1).data];
    async function read(url) {
        const png = new Image();
        png.src = url;
        await png.decode();
        const output = makeCanvas();
        output.width = png.naturalWidth;
        output.height = png.naturalHeight;
        const ctx = output.getContext('2d');
        ctx.drawImage(png, 0, 0);
        return ctx;
    }
    const result = {};
    layers.commit(dot('pen', 8, 8));
    result.initial = [layers.sample(8, 8), layers.sample(40, 60), layers.sample(-1, 1), board.children.length];
    layers.commit(dot('eraser', 8, 8, { erase: 'ink' }));
    result.revealed = layers.sample(8, 8);
    layers.undo();
    const cut = dot('eraser', 8, 8, { erase: 'alpha' });
    layers.preview(cut);
    result.preview = [layers.sample(8, 8), board.querySelector('.painter-alpha').style.transform, image.hidden];
    layers.commit(cut);
    result.cut = [layers.sample(8, 8), layers.canRedo()];
    layers.undo();
    result.undo = [layers.sample(8, 8), layers.canRedo()];
    layers.redo();
    const soft = dot('eraser', 32, 16, { erase: 'alpha', hardness: 0.25, opacity: 0.5, strokeWidth: 24 });
    soft.points.push({ x: 48, y: 16 });
    layers.preview(soft);
    soft.points.push({ x: 56, y: 16 });
    layers.commit(soft);
    layers.commit({ type: 'rect', start: { x: 4, y: 44 }, end: { x: 28, y: 66 }, color: '#ff0000',
        fillColor: '#00ff00', fillOpacity: 0.25, strokeWidth: 4, opacity: 0.5 });
    layers.commit({ type: 'circle', start: { x: 52, y: 56 }, end: { x: 63, y: 56 }, stroke: false,
        color: '#ff0000', fillColor: '#0000ff', strokeWidth: 6 });
    const png = await read(await layers.exportPng());
    result.png = [png.canvas.width, png.canvas.height, pixel(png, 8, 8), pixel(png, 8, 30)];
    result.soft = [16, 23, 30].map(y => pixel(png, 44, y)[3]);
    result.shapes = [[12, 56], [3, 56], [52, 56], [65, 56]].map(([x, y]) => pixel(png, x, y));

    layers.showMask(true);
    result.empty = [layers.canUndo(), await layers.exportMask()];
    const mark = dot('mask', 72, 18);
    mark.points.push({ ...mark.points[0] });
    layers.commit(mark);
    result.maskStates = [layers.hasUnsavedMask()];
    const mask = await read(await layers.exportMask());
    layers.markMaskSaved();
    result.maskStates.push(layers.hasUnsavedMask());
    const plain = await read(await layers.exportPng());
    result.selected = [mask.canvas.width, mask.canvas.height, pixel(mask, 72, 18), pixel(mask, 8, 8),
        pixel(plain, 72, 18), layers.sample(72, 18)];
    layers.commit(dot('mask', 72, 18, { erase: true, strokeWidth: 20 }));
    result.maskStates.push(layers.hasUnsavedMask());
    result.erased = await layers.exportMask();
    layers.undo();
    result.maskStates.push(layers.hasUnsavedMask());
    layers.showMask(false);
    result.independent = [board.querySelector('.painter-mask').hidden, layers.canRedo(), layers.hasEdits()];

    const label = { type: 'text', start: { x: 66, y: 42 }, fontSize: 16, text: 'Hi', color: '#ffffff' };
    layers.commit(label);
    const old = { x: 69, y: 45 }, moved = { x: 77, y: 47 };
    const boxHasInk = () => ink.getContext('2d').getImageData(66, 42, 10, 24).data.some(x => x);
    result.beforeMove = [layers.textAt(old) === label, boxHasInk()];
    layers.previewMove(label, moved);
    result.previewMove = [boxHasInk(), label.start.x];
    layers.moveText(label, moved);
    for (let i = 0; i < 19; i++) layers.commit(dot('pen', 8, 60));
    for (let i = 0; i < 20; i++) layers.undo();
    result.restore = [boxHasInk(), layers.canUndo(), layers.hasEdits(), layers.sample(8, 8)];
    layers.redo();
    result.reapply = boxHasInk();
    const faint = dot('pen', 34, 58, { opacity: 0.01, hardness: 0.4, strokeWidth: 120 });
    layers.preview(faint);
    layers.commit(faint);
    result.faint = pixel(ink.getContext('2d'), 34, 58)[3];
    layers.dispose();
    result.released = [...board.querySelectorAll('canvas')].every(c => c.width === 0);
    return result;
}

test('painter isolates alpha, edits and binary masks through export, replay and history checkpoints', async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const r = await app.evaluate('(' + exercisePainterPixels + ')()');
        const transparent = [0, 0, 0, 0], source = [32, 64, 128, 255];
        assert.deepEqual(r.initial, ['#ff0000', null, null, 3]);
        assert.equal(r.revealed, '#204080');
        assert.deepEqual(r.preview, [null, 'scale(1.5)', true]);
        assert.deepEqual(r.cut, [null, false]);
        assert.deepEqual(r.undo, ['#ff0000', true]);
        assert.deepEqual(r.png, [96, 72, transparent, source]);
        assert.ok(Math.abs(r.soft[0] - 127) <= 4 && r.soft[1] > r.soft[0] && r.soft[1] < 255 && r.soft[2] === 255, String(r.soft));
        assert.deepEqual(r.shapes, [[0, 255, 0, 64], [255, 0, 0, 128], [0, 0, 255, 255], transparent]);
        assert.deepEqual(r.empty, [false, null]);
        assert.deepEqual(r.maskStates, [true, false, false, false]);
        assert.deepEqual(r.selected, [96, 72, transparent, [0, 0, 0, 255], source, '#204080']);
        assert.equal(r.erased, null);
        assert.deepEqual(r.independent, [true, false, true]);
        assert.deepEqual(r.beforeMove, [true, true]);
        assert.deepEqual(r.previewMove, [false, 66]);
        assert.deepEqual(r.restore, [true, false, true, null]);
        assert.equal(r.reapply, false);
        assert.ok(r.faint > 0 && r.faint <= 4, String(r.faint));
        assert.equal(r.released, true);
    });
});

async function exerciseStrokeReplay() {
    const { createPainterLayers } = await import('/js/features/media/image-painter-layers.js');
    const canvas = () => document.createElement('canvas');
    const fixture = canvas();
    fixture.width = fixture.height = 96;
    fixture.getContext('2d').fillRect(0, 0, 96, 96);
    const image = new Image();
    image.src = fixture.toDataURL();
    await image.decode();
    const layers = createPainterLayers(image, canvas(), canvas());
    layers.initialize();
    const dot = (x, y, strokeWidth = 4) => ({ type: 'mask', strokeWidth, points: [{ x, y }] });
    async function replayStroke(type, erase, hardness = 1, opacity = 1) {
        const shape = { ...dot(8, 8, 8), type, erase, hardness, opacity };
        const encode = type === 'mask' ? layers.exportMask : layers.exportPng;
        const original = await encode();
        for (let x = 9; x < 70; x++) {
            shape.points.push({ x, y: 25 + Math.sin(x / 7) * 11 });
            layers.preview(shape);
        }
        layers.commit(shape);
        const committed = await encode();
        layers.undo();
        const restored = await encode();
        layers.redo();
        return committed !== original && restored === original && committed === await encode();
    }

    const hard = await replayStroke('eraser', 'alpha');
    layers.undo();
    const soft = await replayStroke('eraser', 'alpha', 0.4, 0.7);
    layers.showMask(true);
    const add = await replayStroke('mask', false);
    const erase = await replayStroke('mask', true);
    layers.undo();
    layers.undo();

    layers.commit(dot(20, 20, 1));
    const singlePixel = Boolean(await layers.exportMask());
    layers.undo();
    for (const y of [16, 70]) {
        for (let i = 0; i < 21; i++) layers.commit(dot(12 + i, y));
        for (let i = 0; i < 20; i++) layers.undo();
        if (y === 16) layers.markMaskSaved();
    }
    const changedCheckpoint = layers.hasUnsavedMask();
    layers.dispose();
    return { hard, soft, add, erase, singlePixel, changedCheckpoint };
}

test('mask and eraser strokes replay identically despite incremental previews and checkpoint changes', async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        assert.deepEqual(await app.evaluate('(' + exerciseStrokeReplay + ')()'), {
            hard: true, soft: true, add: true, erase: true, singlePixel: true, changedCheckpoint: true
        });
    });
});
