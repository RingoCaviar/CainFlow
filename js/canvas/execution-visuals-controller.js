/**
 * 拓扑数据流运行态与连线可视化渲染控制器（Variant B）。
 * 负责节点外挂顶部状态缎带、连线视觉态与中点徽章、Bypass 端口直通线以及鸟瞰 LOD 同步。
 */
import {
    deriveExecutionVisualGraph,
    EDGE_VISUAL_STATES,
    NODE_VISUAL_STATES
} from './execution-visual-state.js';
import { createBezierLengthSampler } from './geometry.js';
import { findMatchingBypassIncomingEdge, getNodeBypassPassthrough } from '../nodes/execution-mode.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// All glyphs use the same 16px grid, including the compact bird's-eye view.
function glyph(path) {
    return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

const RIBBON_META = Object.freeze({
    [NODE_VISUAL_STATES.QUEUED]: { icon: glyph('M8 1.75a6.25 6.25 0 1 0 .01 0 M8 4.5V8l2.6 1.5'), label: '排队中' },
    [NODE_VISUAL_STATES.RUNNING]: { icon: glyph('M8 1.75a6.25 6.25 0 1 1-6.25 6.25 M2.7 4.7l.25-.36'), label: '运行中' },
    [NODE_VISUAL_STATES.COMPLETED]: { icon: glyph('M2.5 8l3.6 3.6L13.5 4'), label: '已完成' },
    [NODE_VISUAL_STATES.ERROR]: { icon: glyph('M4 4l8 8M12 4l-8 8'), label: '失败' },
    [NODE_VISUAL_STATES.DISABLED]: { icon: glyph('M8 1.75a6.25 6.25 0 1 0 .01 0M3.7 3.7l8.6 8.6'), label: '已停用' },
    [NODE_VISUAL_STATES.BYPASS]: { icon: glyph('M2 12V8a4 4 0 0 1 4-4h2a4 4 0 0 1 4 4v4m-3-3 3 3 3-3'), label: '跳过直通' },
    [NODE_VISUAL_STATES.PRUNED]: { icon: glyph('M2 3v4a4 4 0 0 0 4 4h8M7 10l4-6M9 3l4 2'), label: '上游已剪枝' },
    [NODE_VISUAL_STATES.BLOCKED]: { icon: glyph('M8 1.75a6.25 6.25 0 1 0 .01 0 M5 8h6'), label: '上游阻塞' }
});
const heartbeat = glyph('M1 8h3.5L7 2l3 12 2-6h3');

const EDGE_BADGE_META = Object.freeze({
    [EDGE_VISUAL_STATES.BLOCKED]: { text: '✕ 阻塞', className: 'edge-badge--blocked' }
});

function createSvgElement(documentRef, tag, attrs = {}) {
    const el = documentRef.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
    }
    return el;
}

function syncNodeRibbon(node, visualState, meta, documentRef) {
    let ribbon = node.el.querySelector(':scope > .node-execution-ribbon');
    const running = visualState === NODE_VISUAL_STATES.RUNNING;
    // Media cards already own a clickable status. Keep its action, add the live
    // readout there and leave the title area free, even under the toolbar.
    const card = (running || visualState === NODE_VISUAL_STATES.QUEUED)
        && node.el.querySelector(':scope > .node-card-run-status:not([hidden])');
    if (ribbon?.classList.contains('node-card-run-status') && ribbon !== card) {
        ribbon.classList.remove('node-execution-ribbon');
        delete ribbon.dataset.renderSig;
        delete ribbon.dataset.state;
        ribbon.textContent = ribbon.dataset.label || '';
        ribbon = null;
    }
    if (card && card !== ribbon) {
        ribbon?.remove();
        ribbon = card;
        ribbon.classList.add('node-execution-ribbon');
    }
    if (!meta) {
        ribbon?.remove();
        return;
    }
    const duration = visualState === NODE_VISUAL_STATES.COMPLETED && node.lastDuration;
    const signature = `${visualState}|${duration || ''}`;
    if (ribbon?.dataset.renderSig === signature) return ribbon;
    if (!ribbon) {
        ribbon = documentRef.createElement('div');
        ribbon.className = 'node-execution-ribbon';
        ribbon.setAttribute('aria-live', 'off');
        node.el.prepend(ribbon);
    }
    ribbon.dataset.renderSig = signature;
    ribbon.dataset.state = visualState;
    ribbon.innerHTML = `<span class="node-execution-ribbon__icon" aria-hidden="true">${meta.icon}</span>`
        + `<span class="node-execution-ribbon__label">${meta.label}</span>`
        + (running || duration ? '<span class="node-execution-ribbon__detail"></span>' : '')
        + (running ? `<span class="node-poll" hidden>${heartbeat}<span></span></span>` : '');
    if (card && card.dataset.label) ribbon.querySelector('.node-execution-ribbon__label').textContent = card.dataset.label;
    if (running || duration) {
        const time = ribbon.querySelector('.node-execution-ribbon__detail');
        time.id = node.id + '-time';
        time.textContent = running ? '0.0s' : duration + 's';
    }
    return ribbon;
}

function tickRibbon({ node, time, poll, label }, now) {
    if (!time.isConnected || node.el.classList.contains('is-virtualized')) return;
    const elapsed = Math.max(0, now - node.runStartedAt);
    const detail = Number.isFinite(node.runProgress) ? Math.round(node.runProgress) + '%'
        : (elapsed / 1000).toFixed(1) + 's';
    if (time.firstChild.data !== detail) time.firstChild.data = detail;
    const activity = node.pollActivity;
    if (!activity) {
        if (!poll.hidden) {
            poll.hidden = true;
            delete poll.dataset.beat;
            delete poll.dataset.replies;
            label.textContent = label.parentElement.dataset.label || '运行中';
        }
        return;
    }
    const { replies, since, lastReply, intervalMs } = activity;
    const delayed = now - (lastReply || since) > intervalMs * 2;
    // Preserve the completed/total suffix while an image batch is polling.
    const progress = label.parentElement.dataset.label?.match(/ · .+$/)?.[0] || '';
    const status = (delayed ? '等待回复' : '轮询中') + progress;
    if (label.textContent !== status) label.textContent = status;
    const newReply = poll.dataset.replies !== String(replies);
    const recent = lastReply && now - lastReply < 600;
    if (!recent && poll.dataset.beat) delete poll.dataset.beat;
    if (poll.hidden || newReply || poll.classList.contains('is-delayed') !== delayed) {
        poll.hidden = false;
        poll.dataset.replies = replies;
        poll.classList.toggle('is-delayed', delayed);
        poll.lastElementChild.textContent = String(replies);
        const last = lastReply ? '，最近回复 ' + new Date(lastReply).toLocaleTimeString() : '';
        poll.title = (delayed ? '暂未收到新回复。' : '') + '已收到 ' + replies + ' 次轮询回复' + last;
        poll.setAttribute('aria-label', poll.title);
        // A new trace is drawn only for a real response, never for a timer tick.
        if (newReply && recent) poll.dataset.beat = replies % 2 ? 'b' : 'a';
    }
}

function syncNodeLodCard(node, visualState, meta, documentRef) {
    let lodCard = node.el.querySelector(':scope > .node-lod-status-card');
    if (visualState === NODE_VISUAL_STATES.IDLE) {
        lodCard?.remove();
        return;
    }
    if (lodCard?.dataset.state === visualState) return;
    if (!lodCard) {
        lodCard = documentRef.createElement('div');
        lodCard.className = 'node-lod-status-card';
        lodCard.setAttribute('aria-hidden', 'true');
        node.el.append(lodCard);
    }
    lodCard.dataset.state = visualState;
    lodCard.innerHTML = meta?.icon ?? glyph('M4 7V5a4 4 0 0 1 8 0v2M3 7h10v7H3z');
}

function renderBadgeGroup(documentRef, { text, className }) {
    const g = createSvgElement(documentRef, 'g', { class: `edge-status-badge ${className}` });
    const width = Math.max(22, text.length * 10 + 12);
    const rect = createSvgElement(documentRef, 'rect', {
        x: -width / 2,
        y: -10,
        width,
        height: 20,
        rx: 10
    });
    const label = createSvgElement(documentRef, 'text', {
        x: 0,
        y: 4,
        'text-anchor': 'middle'
    });
    label.textContent = text;
    g.append(rect, label);
    return g;
}

function getBadgeMidpoint(path, d) {
    if (!d) return null;
    const sampler = createBezierLengthSampler(d);
    if (sampler) return sampler.length > 40 ? sampler.pointAtLength(sampler.length / 2) : null;
    try {
        const length = path.getTotalLength();
        return length > 40 ? path.getPointAtLength(length / 2) : null;
    } catch {
        return null;
    }
}

function syncEdgeGeometry(path, decoration) {
    const { group, badge, pulse } = decoration;
    // Group dragging can translate an unchanged path. Inherit that transform exactly once.
    const transform = path.getAttribute('transform') || '';
    if (transform !== decoration.transform) {
        group.setAttribute('transform', transform);
        decoration.transform = transform;
    }
    const d = path.getAttribute('d') || '';
    if (d === decoration.d) return;
    decoration.d = d;
    pulse?.setAttribute('d', d);
    if (!badge) return;
    const mid = getBadgeMidpoint(path, d);
    if (mid) {
        badge.setAttribute('transform', `translate(${mid.x}, ${mid.y})`);
        if (!badge.parentNode) group.appendChild(badge);
    } else {
        badge.remove();
    }
}

export function createExecutionVisualsController({
    state,
    canvasContainer,
    connectionsGroup,
    onRefresh = null,
    documentRef = document
}) {
    let scheduled = false;
    // A single clock updates only the visible elapsed text, independently of graph redraws.
    const clocks = [];
    let clockTimer;
    function tick() {
        if (documentRef.hidden || canvasContainer?.classList.contains('canvas-lod-birdseye')) return;
        const now = Date.now();
        for (const clock of clocks) tickRibbon(clock, now);
    }
    const edgeDecorations = new Map();
    const geometryObserver = new documentRef.defaultView.MutationObserver(records => {
        for (const path of new Set(records.map(record => record.target))) {
            syncEdgeGeometry(path, edgeDecorations.get(path));
        }
    });

    function ensureOverlayGroup() {
        if (!connectionsGroup) return null;
        let overlay = connectionsGroup.querySelector('#execution-visuals-overlay');
        if (!overlay) {
            overlay = createSvgElement(documentRef, 'g', {
                id: 'execution-visuals-overlay',
                class: 'execution-visuals-overlay'
            });
            connectionsGroup.appendChild(overlay);
        } else if (overlay !== connectionsGroup.lastElementChild) {
            connectionsGroup.appendChild(overlay);
        }
        return overlay;
    }

    function syncBirdseyeLod() {
        const zoom = Number(state.canvas?.zoom) || 1;
        const isBirdseye = zoom < 0.5;
        canvasContainer?.classList?.toggle('canvas-lod-birdseye', isBirdseye);
    }

    function refreshNow() {
        scheduled = false;
        syncBirdseyeLod();

        const { nodeVisualStates, edgeVisualStates, bypassBridges } = deriveExecutionVisualGraph(
            state.nodes,
            state.connections,
            {
                runningNodeIds: state.runningNodeIds,
                queuedNodeIds: state.queuedNodeIds,
                failedNodeIds: state.failedNodeIds
            }
        );

        clocks.length = 0;
        // 1. Update node external ribbons and birdseye status icons.
        for (const [id, node] of state.nodes.entries()) {
            if (!node?.el) continue;
            const visualState = nodeVisualStates.get(id) || NODE_VISUAL_STATES.IDLE;
            if (node.el.dataset.visualState !== visualState) {
                node.el.dataset.visualState = visualState;
            }
            // A failed node owns its interactive marker at every zoom level.
            const hasFailureAction = visualState === NODE_VISUAL_STATES.ERROR
                && node.el.querySelector('.node-failure-indicator:not(.hidden)');
            const displayState = hasFailureAction ? NODE_VISUAL_STATES.IDLE : visualState;
            const meta = RIBBON_META[displayState];
            const ribbon = syncNodeRibbon(node, displayState, meta, documentRef);
            if (displayState === NODE_VISUAL_STATES.RUNNING && node.runStartedAt) {
                clocks.push({ node, time: ribbon.querySelector('.node-execution-ribbon__detail'),
                    label: ribbon.querySelector('.node-execution-ribbon__label'), poll: ribbon.querySelector('.node-poll') });
            }
            syncNodeLodCard(node, displayState, meta, documentRef);
        }

        if (clocks.length) {
            tick();
            clockTimer ??= documentRef.defaultView.setInterval(tick, 100);
        } else if (clockTimer != null) {
            documentRef.defaultView.clearInterval(clockTimer);
            clockTimer = null;
        }

        // 2. Update connection SVG path states + midpoint badges + pulse overlays + Bypass bridges
        const overlay = ensureOverlayGroup();
        if (!overlay) return;
        geometryObserver.disconnect();
        edgeDecorations.clear();
        overlay.replaceChildren();

        const paths = connectionsGroup.querySelectorAll('path[data-conn-id]');
        for (const path of paths) {
            const connId = path.getAttribute('data-conn-id');
            const edgeState = edgeVisualStates.get(connId) || EDGE_VISUAL_STATES.IDLE;
            if (path.dataset.edgeVisualState !== edgeState) path.dataset.edgeVisualState = edgeState;
            const badgeMeta = EDGE_BADGE_META[edgeState];
            const isRunning = edgeState === EDGE_VISUAL_STATES.RUNNING;
            if (!badgeMeta && !isRunning) continue;
            const group = createSvgElement(documentRef, 'g', { 'data-edge-decoration-for': connId });
            const badge = badgeMeta ? renderBadgeGroup(documentRef, badgeMeta) : null;
            const pulse = isRunning
                ? createSvgElement(documentRef, 'path', { class: 'edge-pulse-overlay', 'data-pulse-for': connId })
                : null;
            if (pulse) group.appendChild(pulse);
            overlay.appendChild(group);
            const decoration = { group, badge, pulse, transform: '', d: null };
            edgeDecorations.set(path, decoration);
            syncEdgeGeometry(path, decoration);
            geometryObserver.observe(path, { attributes: true, attributeFilter: ['d', 'transform'] });
        }

        // 3. Join the real incoming and outgoing wire endpoints inside the bypassed node.
        const pathById = new Map([...paths].map(path => [path.getAttribute('data-conn-id'), path]));
        const bridgedNodeIds = new Set();
        for (const bridge of bypassBridges) {
            const node = state.nodes.get(bridge.nodeId);
            if (!node?.el || node.el.classList.contains('group-member-hidden')) continue;
            const outgoing = new Map();
            for (const edge of state.connections) {
                if (edge.from?.nodeId === node.id && !outgoing.has(edge.from.port)) outgoing.set(edge.from.port, edge);
            }
            const bridgePaths = [];
            for (const [outputPort, outgoingEdge] of outgoing) {
                const spec = getNodeBypassPassthrough(node.type, outputPort);
                if (!spec) continue;
                const incomingEdge = findMatchingBypassIncomingEdge(state.connections, node.id, spec);
                const inputWire = pathById.get(incomingEdge?.id);
                const outputWire = pathById.get(outgoingEdge.id);
                if (!inputWire?.getAttribute('d') || !outputWire?.getAttribute('d')) continue;
                const input = inputWire.getPointAtLength(inputWire.getTotalLength());
                const output = outputWire.getPointAtLength(0);
                const originX = node.x + node.el.clientLeft;
                const originY = node.y + node.el.clientTop;
                const x1 = input.x - originX, y1 = input.y - originY;
                const x2 = output.x - originX, y2 = output.y - originY;
                const midX = (x1 + x2) / 2;
                bridgePaths.push(createSvgElement(documentRef, 'path', {
                    d: `M ${x1} ${y1} C ${midX} ${y1} ${midX} ${y2} ${x2} ${y2}`,
                    class: bridge.active ? 'bypass-bridge-arc is-active' : 'bypass-bridge-arc',
                    'data-bypass-bridge-for': bridge.nodeId
                }));
            }
            if (!bridgePaths.length) continue;
            let nodeOverlay = node.el.querySelector(':scope > .bypass-bridge-overlay');
            if (!nodeOverlay) {
                nodeOverlay = createSvgElement(documentRef, 'svg', { class: 'bypass-bridge-overlay', 'aria-hidden': 'true' });
                node.el.appendChild(nodeOverlay);
            }
            nodeOverlay.replaceChildren(...bridgePaths);
            bridgedNodeIds.add(node.id);
        }
        for (const [id, node] of state.nodes) {
            if (!bridgedNodeIds.has(id)) node.el?.querySelector(':scope > .bypass-bridge-overlay')?.remove();
        }
        onRefresh?.();
    }

    function scheduleRefresh() {
        if (scheduled) return;
        scheduled = true;
        const raf = documentRef.defaultView?.requestAnimationFrame || ((cb) => setTimeout(cb, 0));
        raf(() => refreshNow());
    }

    documentRef?.addEventListener?.('cainflow:canvas-geometry-settled', scheduleRefresh);

    return {
        refreshNow,
        scheduleRefresh,
        syncBirdseyeLod
    };
}
