import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrdinaryPanelPlacement, solvePlacement } from '../js/features/ui/ordinary-panel-placement.js';

function frameAt(x, y) {
    const rect = { left: x, top: y, right: x + 300, bottom: y + 140, width: 300, height: 140 };
    const bounds = { left: 10, top: 10, right: 890, bottom: 590, width: 880, maxPanelLeft: 890 };
    return { rect, footprint: rect, bounds, preferredWidth: 360 };
}

const content = () => ({ height: 200, minHeight: 100, fallbackHeight: 160, ports: [] });

test('preflight chooses a side only if the forthcoming controls no longer fit below', () => {
    const frame = frameAt(510, 195);
    const card = {};
    const place = (extent, row) => createOrdinaryPanelPlacement().position(card, frame, 0, () => ({
        ...content(), nextRun: { bottom: frame.rect.bottom + extent, row }
    }));
    const halfZoom = place(25, 41);
    assert.equal(halfZoom.side, 'below');
    assert.equal(halfZoom.top, frame.rect.bottom + 12, 'no empty row before generation');
    assert.equal(place(50, 0).side, 'below', 'a visible status row is not counted twice');
    assert.equal(place(50, 41).side, 'below', 'scroll long content even with a status row');
    assert.equal(place(103, 41).side, 'left');
});

test('starting an image run keeps a scrollable editor below until the controls no longer fit', () => {
    const editor = createOrdinaryPanelPlacement();
    const card = {};
    const before = frameAt(510, 180);
    const opened = editor.position(card, before, 0, content);
    editor.holdForRun(card);
    const live = { ...before, footprint: { ...before.footprint, bottom: before.rect.bottom + 50 } };
    const typing = () => ({ ...content(), height: 236 });
    const running = editor.position(card, live, 0, typing);
    assert.equal(running.left, opened.left);
    assert.equal(running.top, opened.top + 50);
    assert.ok(running.top + running.maxHeight <= live.bounds.bottom);
    assert.equal(running.maxHeight, 208);
    const full = editor.position(card, live, 0, () => ({ ...typing(), minHeight: 209 }));
    assert.ok(full.left + full.width <= live.rect.left, 'the panel must still move if the editor cannot shrink');
});

test('editing retains the placement until disclosure, geometry change or editor replacement', () => {
    const layout = createOrdinaryPanelPlacement();
    const node = {}, frame = frameAt(280, 260);
    const initial = layout.position(node, frame, 0, content);
    layout.interactionChanged(true);
    assert.deepEqual(layout.position(node, frame, 0, () => assert.fail('edit remeasured content')), initial);
    layout.disclosureChanged();
    const tall = () => ({ ...content(), height: 390, minHeight: 190, fallbackHeight: 230 });
    assert.notDeepEqual(layout.position(node, frame, 0, tall), initial);
    layout.interactionChanged(true);
    const moved = frameAt(270, 255);
    assert.deepEqual(layout.position(node, moved, 0, content), createOrdinaryPanelPlacement().position(node, moved, 0, content));
    layout.interactionChanged(true);
    layout.editorChanged();
    assert.deepEqual(layout.position(node, moved, 0, tall), createOrdinaryPanelPlacement().position(node, moved, 0, tall));
});

test('a side editor holds through preview resizing and toolbar feedback, then follows deliberate canvas changes', () => {
    const layout = createOrdinaryPanelPlacement();
    const node = {};
    const frame = { ...frameAt(510, 350), zoom: 1 };
    const opened = layout.position(node, frame, 0, content);
    assert.equal(opened.side, 'left');
    const grown = { ...frame, rect: { ...frame.rect, height: 240, bottom: 590 },
        footprint: { ...frame.footprint, bottom: 640 }, bounds: { ...frame.bounds, top: 60 } };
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

const viewport = (x = 0, y = 0, zoom = 1) => ({ x, y, zoom });

test('opening uses all available scrolling below down to the minimum editor height', () => {
    const open = (y, minHeight = 100) => createOrdinaryPanelPlacement().position({}, frameAt(510, y), 0,
        () => ({ ...content(), minHeight }));
    const below = open(262);
    assert.equal(below.top, 414);
    assert.equal(below.maxHeight, 176);
    assert.equal(open(262, 180).side, 'left');
    assert.equal(open(338).side, 'below');
    assert.equal(open(339).side, 'left');
});

test('a narrow viewport pins ordinary and expanded editors to the bottom even with ample space above', () => {
    const frame = frameAt(300, 420);
    for (const fixedSize of [false, true]) {
        const box = solvePlacement({ ...frame, ...content(), fixedSize, fallbackHeight: fixedSize ? 200 : 160 });
        assert.equal(box.side, 'corner');
        assert.equal(box.top + box.maxHeight, frame.bounds.bottom);
        assert.ok(box.top + box.maxHeight > frame.rect.top);
    }
});

test('side editors return below on release with 12 pixels beyond the minimum', () => {
    for (const [x, side] of [[510, 'left'], [50, 'right']]) {
        const layout = createOrdinaryPanelPlacement(), node = {};
        const place = (y, moving = false) => layout.position(node, frameAt(x, y), 0, content, viewport(0, y), moving);
        assert.equal(place(350).side, side);
        assert.equal(place(327).side, side, '11 spare pixels stay inside the dead band');
        assert.equal(place(326, true).side, side);
        assert.equal(place(326).side, 'below');
        assert.equal(place(327).side, 'below');
        assert.equal(place(338).side, 'below');
    }
});

test('a narrow side editor remains beside a low card instead of jumping to the top edge', () => {
    const frame = frameAt(265, 410);
    const box = solvePlacement({ ...frame, ...content() });
    assert.equal(box.side, 'right');
    assert.ok(box.width < frame.preferredWidth);
    assert.equal(box.top + content().height, frame.bounds.bottom);
    assert.ok(box.top + content().height > frame.rect.top);
});

test('only an editor over the navigation needs to leave room for it', () => {
    const layout = createOrdinaryPanelPlacement(), node = {};
    const place = (x, moving = false) => {
        const frame = frameAt(x, 238);
        frame.bounds.bottomObstacles = [{ left: 580, right: 880, top: 530 }];
        return layout.position(node, frame, 0, content, viewport(x), moving);
    };
    const clear = place(80);
    assert.equal(clear.side, 'below');
    assert.equal(clear.top + clear.maxHeight, 590);
    place(81, true);
    let last = clear;
    for (let x = 82; x <= 400; x++) {
        const box = layout.panTo(node, viewport(x));
        assert.ok(Math.abs(box.top - last.top) <= 1, 'crossing the run button edge must not jump a toolbar height');
        assert.ok(box.left + box.width <= 580 || box.top + box.maxHeight <= 530);
        last = box;
    }
    const crossing = layout.panTo(node, viewport(510));
    assert.equal(crossing.side, 'below');
    assert.equal(crossing.top + crossing.maxHeight, 530);
    const settled = place(510);
    assert.equal(settled.side, 'below');
    assert.equal(settled.maxHeight, 140);
});

test('a move from below to the right of the card rechecks the narrower alert above navigation', () => {
    const frame = frameAt(80, 290);
    frame.bounds.bottomObstacles = [
        { left: 400, right: 880, top: 530 },
        { left: 650, right: 880, top: 405 }
    ];
    const box = createOrdinaryPanelPlacement().position({}, frame, 0, content);
    assert.equal(box.side, 'right');
    assert.ok(box.top + box.maxHeight <= 405);
});

test('an editor already above the run controls slides off their top edge without jumping', () => {
    const layout = createOrdinaryPanelPlacement(), node = {};
    const place = (dx, moving) => {
        const frame = frameAt(20 + dx, 495);
        frame.bounds.bottomObstacles = [{ left: 580, right: 880, top: 530 }];
        frame.preferredWidth = 290;
        return layout.position(node, frame, 0, content, viewport(dx), moving);
    };
    let last = place(0, false);
    for (let x = -1; x >= -115; x--) {
        const box = x === -1 ? place(x, true) : layout.panTo(node, viewport(x));
        assert.ok(Math.abs(box.top - last.top) <= 1 && Math.abs(box.left - last.left) <= 1);
        last = box;
    }
    assert.equal(last.top + last.maxHeight, 590);
});

test('one pixel of overflow scrolls in place, large overflow changes sides only on release', () => {
    const layout = createOrdinaryPanelPlacement(), node = {};
    const place = (dy, moving = false) => layout.position(node, frameAt(510, 238 + dy), 0, content, viewport(0, dy), moving);
    const opened = place(0);
    assert.equal(opened.top, 390);
    assert.equal(place(1, true).left, opened.left);
    const settled = place(1);
    assert.equal(settled.left, opened.left);
    assert.equal(settled.maxHeight, 199);
    assert.deepEqual(place(1), settled, 'a resize observer must not undo the decision');
    const edge = place(101, true);
    assert.equal(edge.left, opened.left);
    assert.ok(edge.top + edge.maxHeight <= 590);
    const switched = place(101);
    assert.equal(switched.left, 138);
    assert.equal(place(0, true).left, switched.left);
    assert.equal(place(0).left, opened.left, 'restoring the full height returns below');
    layout.editorChanged();
    assert.deepEqual(place(0), opened);
});

test('a tie between left and right does not cause a flip, including on the first frame', () => {
    const layout = createOrdinaryPanelPlacement(), node = {};
    function place(dx, moving) {
        const frame = frameAt(300 + dx, 350);
        frame.bounds = { ...frame.bounds, left: 0, right: 900, width: 900 };
        frame.preferredWidth = 280;
        return layout.position(node, frame, 0, content, viewport(dx), moving);
    }
    assert.equal(place(0).left, 612);
    assert.equal(place(1, true).left, 613);
    assert.equal(place(1).left, 613);
    assert.equal(place(-1).left, 611);
});

test('starting a gesture preserves a compact side editor and a height-limited lower editor', () => {
    for (const [x, y, height] of [[265, 350, 400], [300, 161, 350]]) {
        const layout = createOrdinaryPanelPlacement(), node = {};
        const place = (dx, moving) => layout.position(node, frameAt(x + dx, y), 0,
            () => ({ ...content(), height }), viewport(dx), moving);
        const opened = place(0, false);
        for (const next of [place(1, true), place(1, false)]) {
            assert.equal(next.top, opened.top);
            assert.ok(Math.abs(next.left - opened.left) <= 1);
            assert.ok(Math.abs(next.width - opened.width) <= 1);
        }
    }
});

test('small changes in relative space do not swap two clipped positions or two fallback corners', () => {
    for (const minHeight of [100, 245]) {
        const layout = createOrdinaryPanelPlacement(), node = {};
        const place = (dy, moving) => layout.position(node, frameAt(300, 230 + dy), 0,
            () => ({ ...content(), height: 350, minHeight }), viewport(0, dy), moving);
        const opened = place(0, false);
        for (const dy of [1, -1, 1]) {
            place(dy, true);
            const settled = place(dy, false);
            assert.ok(Math.abs(settled.top - opened.top) <= 1, JSON.stringify({ opened, settled }));
        }
    }
});

test('a row of ports cannot push the editor away from its card, even with distant free space', () => {
    const frame = frameAt(800, 250);
    frame.bounds = { ...frame.bounds, right: 1910, width: 1900, maxPanelLeft: 1910 };
    const port = (left, top) => ({ left, right: left + 12, top, bottom: top + 12 });
    const open = (xs, sides = []) => createOrdinaryPanelPlacement().position({}, frame, 0, () => ({
        ...content(), ports: [...xs.map(x => port(x, 460)), ...sides.map(x => port(x, 300))]
    }));
    const centered = open([]);
    assert.equal(open([800]).left, 816, 'a small shift still clears a nearby port');
    const beside = open([800, 1100], [600]);
    assert.equal(beside.side, 'right', 'use a free adjacent side before covering the row below');
    assert.equal(beside.left, frame.rect.right + 12);
    for (const xs of [[800, 1100], [500, 650, 800, 950, 1100, 1250, 1400]]) {
        const crowded = open(xs, [600, 1200]);
        assert.equal(crowded.left, centered.left);
        assert.equal(crowded.top, centered.top);
        assert.equal(crowded.shift, 0);
    }
});

test('cached movement follows the card across pan and zoom, including a port avoidance offset', () => {
    const layout = createOrdinaryPanelPlacement();
    const node = {};
    const at = (dx, dy) => ({ ...content(), ports: [{ left: 340 + dx, right: 350 + dx, top: 315 + dy, bottom: 325 + dy }] });
    const opened = layout.position(node, frameAt(300, 150), 0, () => at(0, 0), viewport(), true);
    assert.equal(opened.left, 354);
    const shifted = layout.panTo(node, viewport(28.5, 13.75));
    assert.equal(shifted.left, opened.left + 28.5);
    assert.equal(shifted.top, opened.top + 13.75);
    const edge = layout.panTo(node, viewport(600, 300));
    assert.equal(edge.left, 530);
    assert.equal(edge.top, 390);
    const zoomed = layout.panTo(node, viewport(0, 0, 1.2));
    assert.equal(zoomed.top, 360);
    assert.equal(zoomed.width, opened.width);
    assert.deepEqual(layout.panTo(node, viewport()), opened);
    layout.measurementsChanged();
    assert.equal(layout.panTo(node, { x: 0, y: 0, zoom: 1 }), null);
});
