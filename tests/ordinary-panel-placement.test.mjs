import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrdinaryPanelPlacement } from '../js/features/ui/ordinary-panel-placement.js';

function frameAt(x, y) {
    const rect = { left: x, top: y, right: x + 300, bottom: y + 140, width: 300, height: 140 };
    const bounds = { left: 10, top: 10, right: 890, bottom: 590, width: 880, maxPanelLeft: 890 };
    return { rect, footprint: rect, bounds, preferredWidth: 360 };
}

const content = () => ({ height: 200, minHeight: 100, fallbackHeight: 160, ports: [] });

test('starting an image run keeps the editor below the result if the prompt can absorb the extra controls', () => {
    const editor = createOrdinaryPanelPlacement();
    const card = {};
    const before = frameAt(510, 180);
    const opened = editor.position(card, before, 0, content);
    const live = { ...before, footprint: { ...before.footprint, bottom: before.rect.bottom + 50 } };
    const typing = () => ({ ...content(), height: 236, promptShrink: 64 });
    const running = editor.position(card, live, 0, typing);
    assert.equal(running.left, opened.left);
    assert.equal(running.top, opened.top + 50);
    assert.ok(running.top + running.maxHeight <= live.bounds.bottom);
    assert.ok(running.maxHeight >= 236 - 64);
    const full = editor.position(card, live, 0, () => ({ ...typing(), promptShrink: 0 }));
    assert.ok(full.left + full.width <= live.rect.left, 'the panel must still move if the editor cannot shrink');
});

test('editing retains the placement until disclosure, geometry change or editor replacement', () => {
    const layout = createOrdinaryPanelPlacement();
    const node = {}, frame = frameAt(280, 260);
    const initial = layout.position(node, frame, 0, content);
    layout.interactionChanged(true);
    assert.deepEqual(layout.position(node, frame, 0, () => assert.fail('edit remeasured content')), initial);
    layout.disclosureChanged();
    const tall = () => ({ ...content(), height: 390 });
    assert.notDeepEqual(layout.position(node, frame, 0, tall), initial);
    layout.interactionChanged(true);
    const moved = frameAt(270, 255);
    assert.deepEqual(layout.position(node, moved, 0, content), createOrdinaryPanelPlacement().position(node, moved, 0, content));
    layout.interactionChanged(true);
    layout.editorChanged();
    assert.deepEqual(layout.position(node, moved, 0, tall), createOrdinaryPanelPlacement().position(node, moved, 0, tall));
});

test('a run holds through preview resizing and toolbar feedback, then follows deliberate canvas changes', () => {
    const layout = createOrdinaryPanelPlacement();
    const node = {};
    const frame = { ...frameAt(280, 140), zoom: 1 };
    const opened = layout.position(node, frame, 0, content);
    const grown = { ...frame, rect: { ...frame.rect, height: 300, bottom: 440 },
        footprint: { ...frame.footprint, bottom: 490 }, bounds: { ...frame.bounds, top: 60 } };
    for (const next of [frameAt(270, 145), { ...grown, zoom: 0.7 }, { ...grown, resizing: true }]) {
        layout.position(node, frame, 0, content);
        layout.holdForRun(node);
        assert.deepEqual(layout.position(node, grown, 0, () => assert.fail('result update remeasured placement')), opened);
        const bounds = { ...grown.bounds, top: opened.top + 2 };
        const clamped = layout.position(node, { ...grown, bounds }, 0, () => assert.fail('toolbar update switched sides'));
        assert.equal(clamped.left, opened.left);
        assert.equal(clamped.top, bounds.top);
        let measured = false;
        layout.position(node, next, 0, () => { measured = true; return content(); });
        assert.equal(measured, true, 'moving, zooming or manually resizing a node releases its run position');
    }
});

test('cached pan and a full measurement agree as the node and neighboring ports translate together', () => {
    const layout = createOrdinaryPanelPlacement();
    const node = {};
    const at = (dx, dy) => ({ ...content(), ports: [{ left: 340 + dx, right: 350 + dx, top: 315 + dy, bottom: 325 + dy }] });
    layout.position(node, frameAt(300, 150), 0, () => at(0, 0), { x: 0, y: 0, zoom: 1 });
    for (const [x, y] of [[0, 0], [28.5, 13.75], [200, 300], [-280, -140]]) {
        const expected = createOrdinaryPanelPlacement().position(node, frameAt(300 + x, 150 + y), 0, () => at(x, y));
        assert.deepEqual(layout.panTo(node, { x, y, zoom: 1 }), expected);
    }
    assert.equal(layout.panTo(node, { x: 0, y: 0, zoom: 2 }), null);
    layout.measurementsChanged();
    assert.equal(layout.panTo(node, { x: 0, y: 0, zoom: 1 }), null);
});
