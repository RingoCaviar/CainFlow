import test from 'node:test';
import assert from 'node:assert/strict';
import { publicCanvasLabel } from '../js/features/canvas-mcp/public-canvas-label.js';
import { mayUseCandidate, requestsReferenceRemoval } from '../js/features/prompt-agent/prompt-agent-reference-policy.js';
import { createInteractionPerformanceGuard } from '../js/canvas/interaction-performance-guard.js';
import { createNodeAutoLayoutApi } from '../js/canvas/node-auto-layout.js';
import { auditUiBoundaries } from '../js/features/ui/ui-boundary-audit.js';

test('public labels suppress paths and secrets while preserving ordinary titles', () => {
    assert.equal(publicCanvasLabel('产品主图'), '产品主图');
    for (const label of ['/private/image.png', 'Bearer sample', 'api_key', '密码', null]) {
        assert.equal(publicCanvasLabel(label), '');
    }
});

test('an explicit exclusion overrides edit intent and partial removal cannot clear all references', () => {
    assert.equal(mayUseCandidate({}, { intent: 'edit', selection: { mode: 'none' } }), false);
    assert.equal(requestsReferenceRemoval('不要参考图'), true);
    assert.equal(requestsReferenceRemoval('删除第一张参考图，保留其他参考图'), false);
});

test('slow frames protect active interactions and stopping restores normal rendering', () => {
    const state = { dragging: true };
    let frame;
    const guard = createInteractionPerformanceGuard({
        state, windowRef: {}, requestAnimationFrameRef: fn => { frame = fn; return 1; }
    });
    guard.init();
    frame(1);
    frame(80);
    assert.ok(!state.performanceProtection?.active);
    frame(160);
    assert.equal(state.performanceProtection.active, true);
    state.dragging = false;
    frame(176);
    assert.equal(state.performanceProtection.active, false);
    guard.destroy();
});

test('automatic layout orders connected nodes without moving a running node', () => {
    const nodes = new Map(['a', 'b', 'c'].map(id => [id, {
        id, x: 0, y: 0, el: { style: {}, classList: { contains: () => false } }
    }]));
    const state = { nodes, selectedNodes: new Set(), runningNodeIds: new Set(['c']),
        connections: [{ from: { nodeId: 'a' }, to: { nodeId: 'b' } }] };
    let saves = 0;
    const layout = createNodeAutoLayoutApi({ state, pushHistory() {}, showToast() {},
        updateAllConnections() {}, scheduleSave() { saves++; } });
    assert.equal(layout.autoArrangeNodes(), true);
    assert.ok(nodes.get('a').x < nodes.get('b').x);
    assert.equal(nodes.get('c').x, 0);
    assert.equal(nodes.get('c').y, 0);
    assert.equal(saves, 1);
});

test('boundary audit flags visible overflow and ignores hidden controls', () => {
    const elements = ['toolbar', 'hidden'].map(id => ({ id, getBoundingClientRect: () =>
        ({ left: 95, right: 105, width: 10, height: 10, top: 0, bottom: 10 }) }));
    const result = auditUiBoundaries({ documentRef: { querySelectorAll: () => elements },
        windowRef: { innerWidth: 100, innerHeight: 100, getComputedStyle: el =>
            ({ display: el.id === 'hidden' ? 'none' : 'block' }) } });
    assert.deepEqual(result.outsideViewport.map(item => item.name), ['#toolbar']);
});
