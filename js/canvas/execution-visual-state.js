/**
 * 拓扑数据流运行态与连线可视化（Variant B）纯状态推导模块。
 * 统一推导节点视觉态、连线视觉态（含上游剪枝、错误级联阻塞、Freeze 复用、Bypass 直通）与 Bypass 跨体弧线清单。
 */
import {
    computeFreezePrunedNodeIds,
    getNodeExecutionMode,
    NODE_EXECUTION_MODES
} from '../nodes/execution-mode.js';

export const NODE_VISUAL_STATES = Object.freeze({
    IDLE: 'idle',
    QUEUED: 'queued',
    RUNNING: 'running',
    COMPLETED: 'completed',
    ERROR: 'error',
    DISABLED: 'disabled',
    BYPASS: 'bypass',
    FREEZE: 'freeze',
    PRUNED: 'pruned',
    BLOCKED: 'blocked'
});

export const EDGE_VISUAL_STATES = Object.freeze({
    IDLE: 'idle',
    QUEUED: 'queued',
    RUNNING: 'running',
    COMPLETED: 'completed',
    DISABLED: 'disabled',
    BYPASS: 'bypass',
    BYPASS_ACTIVE: 'bypass-active',
    FREEZE_REUSE: 'freeze-reuse',
    PRUNED: 'pruned',
    BLOCKED: 'blocked'
});

function toNodeMap(nodes) {
    if (nodes instanceof Map) return nodes;
    if (Array.isArray(nodes)) return new Map(nodes.map(node => [node.id, node]));
    return new Map(Object.entries(nodes || {}));
}

function getRuntimeState(node, { runningNodeIds, queuedNodeIds, failedNodeIds }) {
    const id = node.id;
    if (node.runStatus === 'waiting' || node.runStatus === 'queued' || queuedNodeIds?.has(id) || node.el?.classList?.contains('queued')) {
        return NODE_VISUAL_STATES.QUEUED;
    }
    if (runningNodeIds?.has(id) || node.el?.classList?.contains('running')) {
        return NODE_VISUAL_STATES.RUNNING;
    }
    if (failedNodeIds?.has(id) || node.isFailed === true || node.el?.classList?.contains('error')) {
        return NODE_VISUAL_STATES.ERROR;
    }
    if (node.isSucceeded === true || node.el?.classList?.contains('completed')) {
        return NODE_VISUAL_STATES.COMPLETED;
    }
    return NODE_VISUAL_STATES.IDLE;
}

export function deriveExecutionVisualGraph(nodesInput, connections = [], runtimeSets = {}) {
    const nodeMap = toNodeMap(nodesInput);
    const nodeVisualStates = new Map();
    const outgoing = new Map();
    const errorSeeds = [];

    for (const edge of connections || []) {
        const fromId = edge?.from?.nodeId;
        const toId = edge?.to?.nodeId;
        if (!fromId || !toId || !nodeMap.has(fromId) || !nodeMap.has(toId)) continue;
        if (!outgoing.has(fromId)) outgoing.set(fromId, []);
        outgoing.get(fromId).push(toId);
    }

    // 1. Base node visual state from executionMode + runtime state
    for (const [id, node] of nodeMap.entries()) {
        const mode = getNodeExecutionMode(node);
        if (mode === NODE_EXECUTION_MODES.DISABLED) {
            nodeVisualStates.set(id, NODE_VISUAL_STATES.DISABLED);
        } else if (mode === NODE_EXECUTION_MODES.BYPASS) {
            nodeVisualStates.set(id, NODE_VISUAL_STATES.BYPASS);
        } else if (mode === NODE_EXECUTION_MODES.FREEZE) {
            nodeVisualStates.set(id, NODE_VISUAL_STATES.FREEZE);
        } else {
            const rt = getRuntimeState(node, runtimeSets);
            nodeVisualStates.set(id, rt);
            if (rt === NODE_VISUAL_STATES.ERROR) errorSeeds.push(id);
        }
    }

    // 2. Freeze upstream pruning: completed/idle active nodes whose ALL outgoing paths terminate in freeze
    const prunedIds = computeFreezePrunedNodeIds(nodeMap, connections);
    for (const id of prunedIds) {
        const current = nodeVisualStates.get(id);
        if (current === NODE_VISUAL_STATES.IDLE || current === NODE_VISUAL_STATES.COMPLETED) {
            nodeVisualStates.set(id, NODE_VISUAL_STATES.PRUNED);
        }
    }

    // 3. Downstream error cascade: active idle/queued nodes reachable from any error node become blocked
    const visitedBlocked = new Set(errorSeeds);
    const queue = [...errorSeeds];
    while (queue.length > 0) {
        const currentId = queue.shift();
        for (const nextId of outgoing.get(currentId) || []) {
            if (visitedBlocked.has(nextId)) continue;
            const nextState = nodeVisualStates.get(nextId);
            if (nextState === NODE_VISUAL_STATES.DISABLED || nextState === NODE_VISUAL_STATES.FREEZE) continue;
            visitedBlocked.add(nextId);
            if (nextState === NODE_VISUAL_STATES.IDLE || nextState === NODE_VISUAL_STATES.QUEUED) {
                nodeVisualStates.set(nextId, NODE_VISUAL_STATES.BLOCKED);
            }
            queue.push(nextId);
        }
    }

    // 4. Edge visual states (Variant B specification)
    const edgeVisualStates = new Map();
    for (const edge of connections || []) {
        if (!edge?.id) continue;
        const fromState = nodeVisualStates.get(edge.from?.nodeId) || NODE_VISUAL_STATES.IDLE;
        const toState = nodeVisualStates.get(edge.to?.nodeId) || NODE_VISUAL_STATES.IDLE;

        let edgeState = EDGE_VISUAL_STATES.IDLE;
        if (fromState === NODE_VISUAL_STATES.ERROR || fromState === NODE_VISUAL_STATES.BLOCKED) {
            edgeState = toState === NODE_VISUAL_STATES.DISABLED
                ? EDGE_VISUAL_STATES.DISABLED
                : EDGE_VISUAL_STATES.BLOCKED;
        } else if (fromState === NODE_VISUAL_STATES.DISABLED || toState === NODE_VISUAL_STATES.DISABLED) {
            edgeState = EDGE_VISUAL_STATES.DISABLED;
        } else if (toState === NODE_VISUAL_STATES.FREEZE) {
            edgeState = EDGE_VISUAL_STATES.PRUNED;
        } else if (fromState === NODE_VISUAL_STATES.BYPASS || toState === NODE_VISUAL_STATES.BYPASS) {
            edgeState = toState === NODE_VISUAL_STATES.RUNNING
                ? EDGE_VISUAL_STATES.BYPASS_ACTIVE
                : EDGE_VISUAL_STATES.BYPASS;
        } else if (toState === NODE_VISUAL_STATES.RUNNING) {
            edgeState = fromState === NODE_VISUAL_STATES.FREEZE
                ? EDGE_VISUAL_STATES.FREEZE_REUSE
                : EDGE_VISUAL_STATES.RUNNING;
        } else if (toState === NODE_VISUAL_STATES.QUEUED) {
            edgeState = EDGE_VISUAL_STATES.QUEUED;
        } else if (fromState === NODE_VISUAL_STATES.FREEZE) {
            edgeState = EDGE_VISUAL_STATES.FREEZE_REUSE;
        } else if (fromState === NODE_VISUAL_STATES.COMPLETED && toState === NODE_VISUAL_STATES.COMPLETED) {
            edgeState = EDGE_VISUAL_STATES.COMPLETED;
        }
        edgeVisualStates.set(edge.id, edgeState);
    }

    // 5. Bypass bridges for bypassed nodes (chained bypass propagates active downstream running state)
    const bypassActiveMemo = new Map();
    const isBypassBranchActive = (nodeId, visiting = new Set()) => {
        if (bypassActiveMemo.has(nodeId)) return bypassActiveMemo.get(nodeId);
        if (visiting.has(nodeId)) return false;
        visiting.add(nodeId);
        let active = false;
        for (const nextId of outgoing.get(nodeId) || []) {
            const nextState = nodeVisualStates.get(nextId);
            if (nextState === NODE_VISUAL_STATES.RUNNING) {
                active = true;
                break;
            }
            if (nextState === NODE_VISUAL_STATES.BYPASS && isBypassBranchActive(nextId, visiting)) {
                active = true;
                break;
            }
        }
        visiting.delete(nodeId);
        bypassActiveMemo.set(nodeId, active);
        return active;
    };
    const bypassBridges = [];
    for (const [id, visualState] of nodeVisualStates.entries()) {
        if (visualState !== NODE_VISUAL_STATES.BYPASS) continue;
        bypassBridges.push({ nodeId: id, active: isBypassBranchActive(id) });
    }

    return { nodeVisualStates, edgeVisualStates, bypassBridges };
}
