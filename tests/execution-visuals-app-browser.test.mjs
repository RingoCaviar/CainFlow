import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { NODE_CONFIGS } from '../js/nodes/registry.js';
import { openNodeFailure } from './helpers/node-failure.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const visualSession = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'n_pruned_src', type: 'Text', x: 40, y: 120, text: 'upstream' },
        { id: 'n_frozen', type: 'TextChat', x: 380, y: 120, executionMode: 'freeze', isSucceeded: true, lastText: 'locked', apiConfigId: 'chat', providerId: 'p' },
        { id: 'n_bypass', type: 'Text', x: 720, y: 120, executionMode: 'bypass', customTitle: '直通文本', text: 'skip' },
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

test('only new polling replies trigger a heartbeat and stale replies remain visible without motion', async () => {
    const nodes = [{ id: 'watch', type: 'VideoGenerate', x: 100, y: 200 }];
    await withAppBrowser({ ...visualSession, nodes, connections: [] }, async app => {
        const motion = value => app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
        await motion('no-preference');
        await app.evaluate(`(async () => {
            const { registry, workflowManagerApi } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            window.activity = { active: 1, since: Date.now(), intervalMs: 5000, replies: 0 };
            registry.workflowRuntimeManagerApi.applyVisibleNodeRunState(workflowManagerApi.getActiveWorkflow(), {
                nodeId: 'watch', status: 'running', startedAt: Date.now() - 12000, pollActivity: window.activity
            });
            window.reply = () => { activity.lastReply = Date.now(); activity.replies++; };
        })()`);
        const poll = "document.querySelector('#watch .node-poll:not([hidden])')";
        const beat = "getComputedStyle(document.querySelector('#watch .node-poll path')).animationName";
        await app.waitFor(poll + "?.dataset.replies === '0'");
        assert.equal(await app.evaluate(beat), 'none');
        for (const name of ['node-beat-b', 'node-beat-a']) {
            await app.evaluate('reply()');
            await app.waitFor(beat + " === '" + name + "'");
        }
        assert.match(await app.evaluate(poll + '.title'), /2 次轮询回复，最近回复/);
        await app.evaluate('activity.lastReply -= 30000');
        await app.waitFor(poll + "?.classList.contains('is-delayed')");
        assert.equal(await app.evaluate(beat), 'none');
        assert.equal(await app.evaluate("document.querySelector('#watch .node-execution-ribbon__label').textContent"), '等待回复');
        await motion('reduce');
        await app.evaluate('reply()');
        await app.waitFor(poll + "?.dataset.replies === '3'");
        assert.equal(await app.evaluate(beat), 'none');
        assert.equal(await app.evaluate("getComputedStyle(document.querySelector('#watch .node-execution-ribbon__icon')).animationName"), 'none');
    });
});

test('every node type exposes one reachable failure action while deselected', async () => {
    const nodes = Object.keys(NODE_CONFIGS).map((type, index) => ({
        type, id: 'item' + index, x: 90 + 400 * (index % 3), y: 90 + 300 * Math.floor(index / 3)
    }));
    await withAppBrowser({ ...visualSession, nodes, connections: [] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', {
            width: 1500, height: 400 * Math.ceil(nodes.length / 3), mobile: false, deviceScaleFactor: 1
        });
        await app.waitFor("document.querySelectorAll('#nodes-layer > .node.is-virtualized').length === 0");
        const markers = await app.evaluate(`(async () => {
            const { state } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const { showNodeExecutionFailure } = await import('/js/features/execution/workflow-runner.js');
            for (const node of state.nodes.values()) showNodeExecutionFailure(node, new Error('测试原因'));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return Object.fromEntries([...state.nodes.values()].map(({ type, el }) => {
                const visible = [...el.querySelectorAll('.node-failure-indicator, .node-failure-summary, .node-card-run-status, .node-execution-ribbon, .node-lod-status-card')]
                    .filter(control => control.checkVisibility());
                return [type, visible.map(control => {
                    const rect = control.getBoundingClientRect();
                    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                    return { label: control.innerText.trim(), reachable: control.contains(hit) && !control.disabled };
                })];
            }));
        })()`);
        for (const { type } of nodes) assert.deepEqual(markers[type], [{ label: '失败', reachable: true }], type);
    });
});

test('missing input stays on the node until its failure action is opened', async () => {
    const nodes = [{ id: 'source', type: 'ImageImport', x: 110, y: 140 }];
    await withAppBrowser({ ...visualSession, nodes, connections: [] }, async app => {
        await app.evaluate(runWorkflowShortcut);
        await openNodeFailure(app, 'source');
        assert.match(await app.evaluate('document.querySelector("#error-modal-msg").textContent'), /未载入素材图片/);
        assert.doesNotMatch(await app.evaluate('document.querySelector("#toast-container").innerText'), /未载入素材图片|未加载图片/);
    });
});

async function checkExecutionBadgesDuringDrag(connectionLineType) {
    await withAppBrowser({
        ...visualSession,
        connectionLineType,
        nodes: [
            { ...visualSession.nodes[1], id: 'source', x: 80, y: 120 },
            { ...visualSession.nodes[3], x: 670, y: 270 }
        ],
        connections: [{ id: 'wire', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'n_idle', port: 'text' }, type: 'text' }]
    }, async app => {
        const frozenWire = "document.querySelector('path[data-conn-id=wire]')?.dataset.edgeVisualState === 'freeze-reuse'";
        const decorationCount = "document.querySelectorAll('#source > .node-execution-ribbon, #execution-visuals-overlay > *').length";
        const toggleLock = "document.querySelector('#source .node-mode-freeze-btn').click()";
        await app.waitFor(frozenWire);
        assert.equal(await app.evaluate(decorationCount), 0, 'a restored lock creates neither a ribbon nor an edge decoration');
        await app.evaluate(toggleLock);
        await app.waitFor("Boolean(document.querySelector('#source > .node-execution-ribbon[data-state=completed]'))");
        await app.evaluate(toggleLock);
        await app.waitFor(frozenWire);
        assert.equal(await app.evaluate(decorationCount), 0, 'locking removes the previous completion ribbon');
        await app.evaluate(toggleLock);
        await app.waitFor("document.getElementById('source').dataset.executionMode === 'active'");
        await app.evaluate(`(async () => {
            const { registry, workflowManagerApi } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const workflow = workflowManagerApi.getActiveWorkflow();
            window.setRunState = (nodeId, status) =>
                registry.workflowRuntimeManagerApi.applyVisibleNodeRunState(workflow, { nodeId, status });
            window.refreshRunView = () => registry.workflowRuntimeManagerApi.refreshVisibleWorkflowRunState(workflow);
        })()`);
        for (const finish of ["setRunState('n_idle', 'aborted')", 'refreshRunView()', "setRunState('n_idle', 'error')"]) {
            await app.evaluate("setRunState('n_idle', 'running')");
            await app.waitFor("document.querySelector('path[data-conn-id=wire]').dataset.edgeVisualState === 'running'");
            assert.equal(await app.evaluate(`document.querySelector('.edge-pulse-overlay[data-pulse-for=wire]')?.getAttribute('d')
                === document.querySelector('path[data-conn-id=wire]').getAttribute('d')`), true);
            assert.equal(await app.evaluate("document.querySelectorAll('#execution-visuals-overlay .edge-status-badge').length"), 0);
            await app.evaluate(finish);
            await app.waitFor(`document.querySelector('path[data-conn-id=wire]').dataset.edgeVisualState === 'idle'
                && !document.querySelector('[data-pulse-for=wire], [data-conn-flow-id=wire]')`);
        }
        await app.evaluate("setRunState('source', 'error')");
        await app.waitFor("Boolean(document.querySelector('.edge-badge--blocked'))");
        const pathData = await app.evaluate("document.querySelector('path[data-conn-id=wire]').getAttribute('d')");
        assert.match(pathData, connectionLineType === 'bezier' ? / C / : / L /);
        const drags = await app.evaluate(`(async () => {
            const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const sample = () => {
                const wire = document.querySelector('path[data-conn-id=wire]');
                const badge = document.querySelector('.edge-badge--blocked');
                const mid = wire.getPointAtLength(wire.getTotalLength() / 2).matrixTransform(wire.getScreenCTM());
                const center = new DOMPoint().matrixTransform(badge.getScreenCTM());
                return { x: mid.x, y: mid.y, error: Math.hypot(mid.x - center.x, mid.y - center.y) };
            };
            const drag = async id => {
                const header = document.querySelector('#' + id + ' .node-header');
                const start = header.getBoundingClientRect();
                const mouse = (type, dx, dy) => (type === 'mousedown' ? header : document).dispatchEvent(
                    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'mouseup' ? 0 : 1,
                        clientX: start.left + 25 + dx, clientY: start.top + start.height / 2 + dy }));
                const points = [sample()];
                mouse('mousedown', 0, 0);
                for (const dx of [12, 70, 140]) {
                    mouse('mousemove', dx, dx / 2);
                    await frames();
                    points.push(sample());
                }
                mouse('mouseup', 140, 70);
                await frames();
                points.push(sample());
                return points;
            };
            const single = await drag('source');
            const canvas = document.getElementById('canvas-container');
            canvas.focus();
            canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
            await frames();
            return [single, await drag('n_idle')];
        })()`);
        for (const [index, samples] of drags.entries()) {
            const [start, , , held, released] = samples;
            if (index === 0) {
                assert.ok(Math.hypot(held.x - start.x, held.y - start.y) > 40, 'dragging one endpoint changes the curve');
            } else {
                assert.ok(Math.hypot(held.x - start.x - 140, held.y - start.y - 70) < 2, 'dragging both endpoints translates the whole wire');
            }
            assert.ok(Math.hypot(released.x - held.x, released.y - held.y) < 2, 'wire stays in place after release');
            assert.ok(samples.every(sample => sample.error < 2), 'badge errors in pixels (start, dragging, release): ' +
                samples.map(sample => sample.error.toFixed(1)).join(', '));
        }
    });
}

for (const lineType of ['bezier', 'orthogonal']) {
    test(`${lineType} wires clear running pulses on abort or failure and keep only blocked badges during drags`,
        { timeout: 30000 }, () => checkExecutionBadgesDuringDrag(lineType));
}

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

        // 1. Only states with a visible label allocate an external ribbon.
        assert.equal(await app.evaluate("document.querySelectorAll('#n_idle > .node-execution-ribbon, #n_frozen > .node-execution-ribbon').length"), 0);
        assert.equal(await app.evaluate("document.getElementById('n_pruned_src').dataset.visualState"), 'pruned');
        assert.equal(await app.evaluate("document.getElementById('n_bypass').dataset.visualState"), 'bypass');
        assert.equal(await app.evaluate("document.getElementById('n_disabled').dataset.visualState"), 'disabled');

        // Top ribbon sits completely above card top (zero occlusion of card body)
        const aboveCard = await app.evaluate(`(() => {
            const card = document.getElementById('n_bypass').getBoundingClientRect();
            const ribbon = document.querySelector('#n_bypass > .node-execution-ribbon').getBoundingClientRect();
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
            const ribbonDisplay = getComputedStyle(document.querySelector('#n_bypass > .node-execution-ribbon')).display;
            const frozen = document.querySelector('#n_frozen > .node-lod-status-card');
            const bypass = document.querySelector('#n_bypass > .node-lod-status-card');
            const idle = document.querySelector('#n_idle > .node-lod-status-card');
            const vectorEffect = getComputedStyle(document.querySelector('#connections-svg path[data-conn-id="e_pruned"]')).vectorEffect;
            return {
                ribbonDisplay, vectorEffect,
                lodDisplay: getComputedStyle(frozen).display,
                frozenIcon: frozen.querySelector('svg path')?.getAttribute('d'),
                bypassIcon: bypass.querySelector('svg path')?.getAttribute('d'),
                hasIdleBadge: Boolean(idle),
                title: document.querySelector('#n_bypass .node-title').textContent
            };
        })()`);
        assert.equal(lodMetrics.ribbonDisplay, 'none', 'tiny ribbon hidden at birdseye zoom');
        assert.equal(lodMetrics.lodDisplay, 'flex', 'status icon shown at birdseye zoom');
        assert.ok(lodMetrics.frozenIcon && lodMetrics.bypassIcon, 'compact badges use drawn icons');
        assert.notEqual(lodMetrics.frozenIcon, lodMetrics.bypassIcon, 'lock and bypass stay distinct');
        assert.equal(lodMetrics.hasIdleBadge, false, 'idle nodes need no placeholder');
        assert.equal(lodMetrics.title, '直通文本', 'keep the original node title');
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
