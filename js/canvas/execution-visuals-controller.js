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

const RIBBON_META = Object.freeze({
    [NODE_VISUAL_STATES.QUEUED]: { icon: '◷', label: '排队中' },
    [NODE_VISUAL_STATES.RUNNING]: { icon: '●', label: '运行中' },
    [NODE_VISUAL_STATES.COMPLETED]: { icon: '✓', label: '已完成' },
    [NODE_VISUAL_STATES.ERROR]: { icon: '✕', label: '失败' },
    [NODE_VISUAL_STATES.DISABLED]: { icon: '⊘', label: '已停用' },
    [NODE_VISUAL_STATES.BYPASS]: { icon: '↷', label: '跳过直通' },
    [NODE_VISUAL_STATES.PRUNED]: { icon: '✂', label: '上游已剪枝' },
    [NODE_VISUAL_STATES.BLOCKED]: { icon: '✕', label: '上游阻塞' }
});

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

function getRibbonDetailText(node, visualState, documentRef) {
    if (visualState === NODE_VISUAL_STATES.RUNNING) {
        if (Number.isFinite(node.runProgress)) return `${Math.round(node.runProgress)}%`;
        const liveTime = documentRef?.getElementById?.(`${node.id}-time`)?.textContent?.trim();
        return liveTime || '';
    }
    if (visualState === NODE_VISUAL_STATES.COMPLETED && node.lastDuration) {
        return `${node.lastDuration}s`;
    }
    if (visualState === NODE_VISUAL_STATES.ERROR) {
        const raw = node.lastErrorMessage || node.el?.querySelector('.node-failure-summary')?.textContent || '';
        const clean = String(raw).trim();
        return clean.length > 20 ? `${clean.slice(0, 20)}…` : clean;
    }
    return '';
}

function syncNodeRibbon(node, visualState, meta, documentRef) {
    let ribbon = node.el.querySelector(':scope > .node-execution-ribbon');
    if (!meta) {
        ribbon?.remove();
        return;
    }
    const detail = getRibbonDetailText(node, visualState, documentRef);
    const signature = `${visualState}|${detail}`;
    if (ribbon?.dataset.renderSig === signature) return;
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
        + (detail ? '<span class="node-execution-ribbon__detail"></span>' : '');
    if (detail) ribbon.querySelector('.node-execution-ribbon__detail').textContent = detail;
}

function syncNodeLodCard(node, visualState, meta, documentRef) {
    let lodCard = node.el.querySelector(':scope > .node-lod-status-card');
    if (!lodCard) {
        lodCard = documentRef.createElement('div');
        lodCard.className = 'node-lod-status-card';
        lodCard.setAttribute('aria-hidden', 'true');
        node.el.append(lodCard);
    }
    const title = node.customTitle || node.defaultTitle || node.type;
    const signature = `${visualState}|${title}`;
    if (lodCard.dataset.renderSig === signature) return;
    lodCard.dataset.renderSig = signature;
    lodCard.dataset.state = visualState;
    lodCard.innerHTML = `<span class="node-lod-status-card__icon">${meta ? meta.icon : '○'}</span>`
        + '<span class="node-lod-status-card__title"></span>';
    lodCard.querySelector('.node-lod-status-card__title').textContent = title;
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

        // 1. Update node external ribbons + birdseye LOD summary cards (skip DOM writes if unchanged)
        for (const [id, node] of state.nodes.entries()) {
            if (!node?.el) continue;
            const visualState = nodeVisualStates.get(id) || NODE_VISUAL_STATES.IDLE;
            if (node.el.dataset.visualState !== visualState) {
                node.el.dataset.visualState = visualState;
            }
            const meta = RIBBON_META[visualState];
            syncNodeRibbon(node, visualState, meta, documentRef);
            syncNodeLodCard(node, visualState, meta, documentRef);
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
