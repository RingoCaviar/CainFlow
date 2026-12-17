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
        { id: 'n_disabled', type: 'Text', x: 40, y: 420, executionMode: 'disabled', text: 'off' }
    ],
    connections: [
        { id: 'e_pruned', from: { nodeId: 'n_pruned_src', port: 'text' }, to: { nodeId: 'n_frozen', port: 'prompt' }, type: 'text' },
        { id: 'e_freeze_out', from: { nodeId: 'n_frozen', port: 'text' }, to: { nodeId: 'n_bypass', port: 'text' }, type: 'text' },
        { id: 'e_bypass_out', from: { nodeId: 'n_bypass', port: 'text' }, to: { nodeId: 'n_idle', port: 'text' }, type: 'text' }
    ]
};

test('Variant B renders external top ribbons (hidden when idle), Bypass bridge arc, edge badges, birdseye LOD < 50%, and animations-disabled fallback', { timeout: 45000 }, async () => {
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

        // 2. Bypass cross-body arched dashed bridge (↷ 直通) rendered
        await app.waitFor("Boolean(document.querySelector('#execution-visuals-overlay path[data-bypass-bridge-for=\"n_bypass\"]'))");
        assert.ok(await app.evaluate("document.querySelector('#execution-visuals-overlay').textContent.includes('直通')"));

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
