import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';

const visualSession = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'n_pruned_src', type: 'Text', x: 40, y: 120, text: 'upstream' },
        { id: 'n_frozen', type: 'TextChat', x: 380, y: 120, executionMode: 'freeze', isSucceeded: true, lastText: 'locked', apiConfigId: 'chat', providerId: 'p' },
        { id: 'n_bypass', type: 'Text', x: 720, y: 120, executionMode: 'bypass', text: 'skip' },
        { id: 'n_idle', type: 'Text', x: 1060, y: 120, text: 'idle' },
        { id: 'n_disabled', type: 'Text', x: 40, y: 420, executionMode: 'disabled', text: 'off' },
        { id: 'n_unconnected', type: 'Text', x: 380, y: 420, executionMode: 'bypass', text: 'unconnected' }
    ],
    connections: [
        { id: 'e_pruned', from: { nodeId: 'n_pruned_src', port: 'text' }, to: { nodeId: 'n_frozen', port: 'prompt' }, type: 'text' },
        { id: 'e_freeze_out', from: { nodeId: 'n_frozen', port: 'text' }, to: { nodeId: 'n_bypass', port: 'text' }, type: 'text' },
        { id: 'e_bypass_out', from: { nodeId: 'n_bypass', port: 'text' }, to: { nodeId: 'n_idle', port: 'text' }, type: 'text' }
    ]
};

test('execution ribbon clears external titles on hover and selection', { timeout: 30000 }, async () => {
    await withAppBrowser({
        ...visualSession,
        nodes: [
            { id: 'image', type: 'ImageGenerate', x: 160, y: 240, executionMode: 'disabled', customTitle: '海报插画' },
            { id: 'n_bypass', type: 'Text', x: 680, y: 240, executionMode: 'bypass', text: '海报文案' }
        ],
        connections: []
    }, async app => {
        const mouse = (type, x, y) => app.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
        const bounds = (id, selector) => app.evaluate(`(() => {
            const node = document.getElementById('${id}');
            const title = node.querySelector('${selector}').getBoundingClientRect();
            const ribbon = node.querySelector('.node-execution-ribbon').getBoundingClientRect();
            return [title.height, ribbon.height, title.top - ribbon.bottom, node.getBoundingClientRect().right - ribbon.right];
        })()`);
        await mouse('mousePressed', 712, 256);
        await mouse('mouseReleased', 712, 256);
        await mouse('mouseMoved', 200, 270);
        await app.waitFor("document.querySelector('#n_bypass.selected .node-header')?.offsetHeight");
        for (const [id, selector] of [['n_bypass', '.node-header'], ['image', '.image-first-card-name']]) {
            const [title, ribbon, gap, right] = await bounds(id, selector);
            assert.ok(Math.abs(right) <= 2, 'status aligns to the right edge, away from the name');
            assert.ok(title && ribbon && gap >= 2, JSON.stringify({ id, title, ribbon, gap }));
        }
    });
});

test('multi-input bypass connects the chosen input instead of the other connected port', { timeout: 30000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        nodes: [
            { id: 'a', type: 'ImageImport', x: 40, y: 60 },
            { id: 'b', type: 'ImageImport', x: 40, y: 420 },
            { id: 'compare', type: 'ImageCompare', x: 390, y: 170, executionMode: 'bypass' },
            { id: 'preview', type: 'ImagePreview', x: 740, y: 170 }
        ],
        connections: [
            { id: 'b_edge', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'compare', port: 'imageB' }, type: 'image' },
            { id: 'a_edge', from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'compare', port: 'imageA' }, type: 'image' },
            { id: 'out_edge', from: { nodeId: 'compare', port: 'image' }, to: { nodeId: 'preview', port: 'image' }, type: 'image' }
        ]
    }, async app => {
        await app.waitFor("Boolean(document.querySelector('#compare > .bypass-bridge-overlay path'))");
        assert.ok(await app.evaluate(`(() => {
            const bridge = document.querySelector('#compare > .bypass-bridge-overlay path');
            const screenPoint = (path, end) => path.getPointAtLength(end ? path.getTotalLength() : 0).matrixTransform(path.getScreenCTM());
            const endpoint = (id, end) => screenPoint(document.querySelector('path[data-conn-id=' + id + ']'), end);
            const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 2;
            return near(screenPoint(bridge, false), endpoint('a_edge', true))
                && near(screenPoint(bridge, true), endpoint('out_edge', false));
        })()`));
    });
});

test('Variant B renders external top ribbons, port-aligned Bypass bridges, edge badges, birdseye LOD and animations-disabled fallback', { timeout: 45000 }, async () => {
    await withAppBrowser(visualSession, async app => {
        await app.waitFor("document.getElementById('n_frozen')?.dataset.visualState === 'freeze'");

        // 1. External top ribbons: non-idle visible above card (zero occlusion), idle hidden
        assert.equal(await app.evaluate("document.querySelector('#n_idle > .node-execution-ribbon').classList.contains('hidden')"), true, 'idle node hides top ribbon');
        assert.equal(await app.evaluate("document.querySelector('#n_frozen > .node-execution-ribbon').classList.contains('hidden')"), false, 'frozen node shows top ribbon');
        assert.equal(await app.evaluate("document.getElementById('n_pruned_src').dataset.visualState"), 'pruned');
        assert.equal(await app.evaluate("document.getElementById('n_bypass').dataset.visualState"), 'bypass');
        assert.equal(await app.evaluate("document.getElementById('n_disabled').dataset.visualState"), 'disabled');

        // Top ribbon sits completely above card top (zero occlusion of card body)
        const aboveCard = await app.evaluate(`(() => {
            const card = document.getElementById('n_frozen').getBoundingClientRect();
            const ribbon = document.querySelector('#n_frozen > .node-execution-ribbon').getBoundingClientRect();
            return ribbon.bottom <= card.top + 1;
        })()`);
        assert.equal(aboveCard, true, 'external top ribbon must sit above the node card with zero occlusion');

        // 2. A bypass bridge joins the actual incoming and outgoing connection endpoints.
        await app.waitFor("Boolean(document.querySelector('#n_bypass > .bypass-bridge-overlay path'))");
        const endpointsMatch = `(() => {
            const bridge = document.querySelector('#n_bypass > .bypass-bridge-overlay path');
            const incoming = document.querySelector('path[data-conn-id="e_freeze_out"]');
            const outgoing = document.querySelector('path[data-conn-id="e_bypass_out"]');
            const screenPoint = (path, end) => path.getPointAtLength(end ? path.getTotalLength() : 0).matrixTransform(path.getScreenCTM());
            const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 2;
            return near(screenPoint(bridge, false), screenPoint(incoming, true))
                && near(screenPoint(bridge, true), screenPoint(outgoing, false));
        })()`;
        assert.equal(await app.evaluate(endpointsMatch), true, 'bridge joins the real connection endpoints');
        assert.ok(await app.evaluate("document.querySelector('#n_bypass > .node-execution-ribbon').textContent.includes('直通')"));
        assert.equal(await app.evaluate("Boolean(document.querySelector('#n_unconnected > .bypass-bridge-overlay'))"), false, 'unconnected bypass has no artificial bridge');

        // 3. Edge visual states applied to SVG paths
        assert.equal(await app.evaluate("document.querySelector('#connections-svg path[data-conn-id=\"e_pruned\"]')?.dataset.edgeVisualState"), 'pruned');
        assert.equal(await app.evaluate("document.querySelector('#connections-svg path[data-conn-id=\"e_bypass_out\"]')?.dataset.edgeVisualState"), 'bypass');

        // 4. Birdseye LOD (< 50% zoom) activates non-scaling-stroke and hides tiny ribbons
        await app.evaluate(`(() => {
            const canvas = document.getElementById('canvas-container');
            for (let i = 0; i < 12; i++) {
                canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, clientX: 400, clientY: 300, bubbles: true, cancelable: true }));
            }
        })()`);
        await app.waitFor("document.getElementById('canvas-container').classList.contains('canvas-lod-birdseye')");
        assert.equal(await app.evaluate(endpointsMatch), true, 'bridge stays attached at birdseye zoom');
        const lodMetrics = await app.evaluate(`(() => {
            const ribbonDisplay = getComputedStyle(document.querySelector('#n_frozen > .node-execution-ribbon')).display;
            const lodDisplay = getComputedStyle(document.querySelector('#n_frozen > .node-lod-status-card')).display;
            const vectorEffect = getComputedStyle(document.querySelector('#connections-svg path[data-conn-id="e_pruned"]')).vectorEffect;
            return { ribbonDisplay, lodDisplay, vectorEffect };
        })()`);
        assert.equal(lodMetrics.ribbonDisplay, 'none', 'tiny ribbon hidden at birdseye zoom');
        assert.equal(lodMetrics.lodDisplay, 'flex', 'LOD icon summary card shown at birdseye zoom');
        assert.equal(lodMetrics.vectorEffect, 'non-scaling-stroke', 'wires keep readable stroke width at birdseye zoom');

        // 5. Disabling decorative animations stops pulse overlays without hiding ribbons/badges
        await app.evaluate("document.documentElement.classList.add('animations-disabled')");
        const pulseHidden = await app.evaluate(`(() => {
            const probe = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            probe.setAttribute('class', 'edge-pulse-overlay');
            document.getElementById('execution-visuals-overlay').appendChild(probe);
            const display = getComputedStyle(probe).display;
            probe.remove();
            return display === 'none';
        })()`);
        assert.equal(pulseHidden, true, 'animations-disabled hides decorative pulse overlay');
    });
});
