/**
 * 拓扑数据流运行态与连线可视化渲染控制器（Variant B）。
 * 负责节点外挂顶部状态缎带、连线视觉态与中点徽章、Bypass 端口直通线以及鸟瞰 LOD 同步。
 */
import {
    deriveExecutionVisualGraph,
    EDGE_VISUAL_STATES,
    NODE_VISUAL_STATES
} from './execution-visual-state.js';
import { findMatchingBypassIncomingEdge, getNodeBypassPassthrough } from '../nodes/execution-mode.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const RIBBON_META = Object.freeze({
    [NODE_VISUAL_STATES.QUEUED]: { icon: '◷', label: '排队中' },
    [NODE_VISUAL_STATES.RUNNING]: { icon: '●', label: '运行中' },
    [NODE_VISUAL_STATES.COMPLETED]: { icon: '✓', label: '已完成' },
    [NODE_VISUAL_STATES.ERROR]: { icon: '✕', label: '失败' },
    [NODE_VISUAL_STATES.DISABLED]: { icon: '⊘', label: '已停用' },
    [NODE_VISUAL_STATES.BYPASS]: { icon: '↷', label: '跳过直通' },
    [NODE_VISUAL_STATES.FREEZE]: { icon: '🔒', label: '已锁定' },
    [NODE_VISUAL_STATES.PRUNED]: { icon: '✂', label: '上游已剪枝' },
    [NODE_VISUAL_STATES.BLOCKED]: { icon: '✕', label: '上游阻塞' }
});

const EDGE_BADGE_META = Object.freeze({
    [EDGE_VISUAL_STATES.RUNNING]: { text: '▶', className: 'edge-badge--running' },
    [EDGE_VISUAL_STATES.FREEZE_REUSE]: { text: '🔒 复用', className: 'edge-badge--freeze-reuse' },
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

function ensureNodeRibbonAndLod(node, documentRef) {
    if (!node?.el) return { ribbon: null, lodCard: null, progressBar: null };
    let ribbon = node.el.querySelector(':scope > .node-execution-ribbon');
    if (!ribbon) {
        ribbon = documentRef.createElement('div');
        ribbon.className = 'node-execution-ribbon hidden';
        ribbon.setAttribute('aria-live', 'off');
        node.el.prepend(ribbon);
    }
    let lodCard = node.el.querySelector(':scope > .node-lod-status-card');
    if (!lodCard) {
        lodCard = documentRef.createElement('div');
        lodCard.className = 'node-lod-status-card';
        lodCard.setAttribute('aria-hidden', 'true');
        node.el.append(lodCard);
    }
    let progressBar = node.el.querySelector(':scope > .node-execution-progress-bar');
    if (!progressBar) {
        progressBar = documentRef.createElement('div');
        progressBar.className = 'node-execution-progress-bar functional-animation hidden';
        progressBar.setAttribute('aria-hidden', 'true');
        node.el.append(progressBar);
    }
    return { ribbon, lodCard, progressBar };
}

function renderBadgeGroup(documentRef, x, y, text, className) {
    const g = createSvgElement(documentRef, 'g', {
        class: `edge-status-badge ${className}`,
        transform: `translate(${Math.round(x)}, ${Math.round(y)})`
    });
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

export function createExecutionVisualsController({
    state,
    canvasContainer,
    connectionsGroup,
    onRefresh = null,
    documentRef = document
}) {
    let scheduled = false;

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
            const { ribbon, lodCard, progressBar } = ensureNodeRibbonAndLod(node, documentRef);
            const meta = RIBBON_META[visualState];
            const showProgress = visualState === NODE_VISUAL_STATES.RUNNING;
            if (progressBar && progressBar.classList.contains('hidden') === showProgress) {
                progressBar.classList.toggle('hidden', !showProgress);
            }
            const detail = meta ? getRibbonDetailText(node, visualState, documentRef) : '';
            const ribbonSig = meta ? `${visualState}|${detail}` : 'hidden';
            if (ribbon.dataset.renderSig !== ribbonSig) {
                ribbon.dataset.renderSig = ribbonSig;
                if (!meta) {
                    ribbon.classList.add('hidden');
                    ribbon.textContent = '';
                } else {
                    ribbon.classList.remove('hidden');
                    ribbon.dataset.state = visualState;
                    ribbon.innerHTML = `<span class="node-execution-ribbon__icon" aria-hidden="true">${meta.icon}</span>`
                        + `<span class="node-execution-ribbon__label">${meta.label}</span>`
                        + (detail ? `<span class="node-execution-ribbon__detail"></span>` : '');
                    if (detail) {
                        const detailEl = ribbon.querySelector('.node-execution-ribbon__detail');
                        if (detailEl) detailEl.textContent = detail;
                    }
                }
            }
            if (lodCard) {
                const title = node.customTitle || node.defaultTitle || node.type;
                const lodSig = `${visualState}|${title}`;
                if (lodCard.dataset.renderSig !== lodSig) {
                    lodCard.dataset.renderSig = lodSig;
                    lodCard.dataset.state = visualState;
                    lodCard.innerHTML = `<span class="node-lod-status-card__icon">${meta ? meta.icon : '○'}</span>`
                        + `<span class="node-lod-status-card__title"></span>`;
                    const titleEl = lodCard.querySelector('.node-lod-status-card__title');
                    if (titleEl) titleEl.textContent = title;
                }
            }
        }

        // 2. Update connection SVG path states + midpoint badges + pulse overlays + Bypass bridges
        const overlay = ensureOverlayGroup();
        if (!overlay) return;
        overlay.replaceChildren();

        const paths = connectionsGroup.querySelectorAll('path[data-conn-id]');
        for (const path of paths) {
            const connId = path.getAttribute('data-conn-id');
            const edgeState = edgeVisualStates.get(connId) || EDGE_VISUAL_STATES.IDLE;
            path.dataset.edgeVisualState = edgeState;
            const d = path.getAttribute('d');
            if (!d) continue;

            if (edgeState === EDGE_VISUAL_STATES.RUNNING) {
                const pulse = createSvgElement(documentRef, 'path', {
                    d,
                    class: 'edge-pulse-overlay',
                    'data-pulse-for': connId
                });
                overlay.appendChild(pulse);
            }

            const badgeMeta = EDGE_BADGE_META[edgeState];
            if (badgeMeta && typeof path.getTotalLength === 'function') {
                try {
                    const len = path.getTotalLength();
                    if (len > 40) {
                        const mid = path.getPointAtLength(len / 2);
                        overlay.appendChild(renderBadgeGroup(documentRef, mid.x, mid.y, badgeMeta.text, badgeMeta.className));
                    }
                } catch {
                    // Ignore unmounted/zero-length SVG paths.
                }
            }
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
