/**
 * 节点四态互斥执行控制（active / disabled / bypass / freeze）单一真源（ADR-0028）。
 * 供节点生命周期、执行计划、运行器、内置 Agent、Canvas MCP 与运行态可视化共用。
 */

import { selectedBatchSweepAssets } from '../features/batch-sweep/batch-sweep-selection.js';

export const NODE_EXECUTION_MODES = Object.freeze({
    ACTIVE: 'active',
    DISABLED: 'disabled',
    BYPASS: 'bypass',
    FREEZE: 'freeze'
});

const VALID_EXECUTION_MODES = new Set(Object.values(NODE_EXECUTION_MODES));

export const NODE_BYPASS_PASSTHROUGH_SPEC = Object.freeze({
    // 单输入同类型处理节点
    ColorReset: Object.freeze({ outputPort: 'image', inputPorts: Object.freeze(['image']), dataType: 'image' }),
    ImageResize: Object.freeze({ outputPort: 'image', inputPorts: Object.freeze(['image']), dataType: 'image' }),
    ImagePreview: Object.freeze({ outputPort: 'image', inputPorts: Object.freeze(['image']), dataType: 'image' }),
    ImageSave: Object.freeze({
        outputPort: 'image',
        inputPorts: Object.freeze(['image']),
        dataType: 'image',
        skipSave: true,
        outputPorts: Object.freeze({
            image: Object.freeze({ outputPort: 'image', inputPorts: Object.freeze(['image']), dataType: 'image', skipSave: true }),
            video: Object.freeze({ outputPort: 'video', inputPorts: Object.freeze(['video']), dataType: 'video', skipSave: true })
        })
    }),
    ProductRetouch: Object.freeze({ outputPort: 'image', inputPorts: Object.freeze(['image']), dataType: 'image' }),
    Text: Object.freeze({ outputPort: 'text', inputPorts: Object.freeze(['text']), dataType: 'text' }),
    // 同类型主通道多输入/生成/合并/对比/套图/推理节点
    ImageGenerate: Object.freeze({
        outputPort: 'image',
        inputPorts: Object.freeze(['referenceImages', 'image_1', 'image_2', 'image_3', 'image_4', 'image_5']),
        dataType: 'image'
    }),
    TextChat: Object.freeze({ outputPort: 'text', inputPorts: Object.freeze(['prompt']), dataType: 'text' }),
    ImageCompare: Object.freeze({ outputPort: 'image', inputPorts: Object.freeze(['imageA', 'imageB']), dataType: 'image' }),
    ImageMerge: Object.freeze({ outputPort: 'image', inputPortPrefix: 'image_', dataType: 'image' }),
    TextMerge: Object.freeze({ outputPort: 'text', inputPortPrefix: 'text_', dataType: 'text' }),
    ECommerceImageSet: Object.freeze({
        outputPort: 'image',
        inputPorts: Object.freeze(['referenceImages', 'styleReferenceImages']),
        dataType: 'image'
    }),
    ArkInference: Object.freeze({ outputPort: 'text', inputPorts: Object.freeze(['prompt']), dataType: 'text' })
});

export const FREEZE_UNSUPPORTED_NODE_TYPES = Object.freeze(new Set(['ImageImport', 'CustomParams']));

export function isValidExecutionMode(mode) {
    return typeof mode === 'string' && VALID_EXECUTION_MODES.has(mode);
}

export function normalizeNodeExecutionMode(nodeOrData) {
    if (!nodeOrData || typeof nodeOrData !== 'object') return NODE_EXECUTION_MODES.ACTIVE;
    if (isValidExecutionMode(nodeOrData.executionMode)) {
        return nodeOrData.executionMode;
    }
    if (nodeOrData.enabled === false) {
        return NODE_EXECUTION_MODES.DISABLED;
    }
    if (nodeOrData.type === 'TextChat' && (nodeOrData.fixed === true || nodeOrData.data?.fixed === true)) {
        return NODE_EXECUTION_MODES.FREEZE;
    }
    return NODE_EXECUTION_MODES.ACTIVE;
}

export function getNodeExecutionMode(node) {
    return normalizeNodeExecutionMode(node);
}

export function isNodeDisabled(node) {
    return getNodeExecutionMode(node) === NODE_EXECUTION_MODES.DISABLED;
}

export function isNodeBypassed(node) {
    return getNodeExecutionMode(node) === NODE_EXECUTION_MODES.BYPASS;
}

export function isNodeFrozen(node) {
    return getNodeExecutionMode(node) === NODE_EXECUTION_MODES.FREEZE;
}

export function applyNodeExecutionModeToObject(node, mode) {
    if (!node || !isValidExecutionMode(mode)) return NODE_EXECUTION_MODES.ACTIVE;
    node.executionMode = mode;
    node.enabled = mode !== NODE_EXECUTION_MODES.DISABLED;
    if (node.type === 'TextChat') {
        node.data = node.data || {};
        node.data.fixed = mode === NODE_EXECUTION_MODES.FREEZE;
    }
    return mode;
}

export function getExecutionModeForCopy(nodeOrData) {
    const mode = normalizeNodeExecutionMode(nodeOrData);
    if (mode === NODE_EXECUTION_MODES.FREEZE) return NODE_EXECUTION_MODES.ACTIVE;
    return mode;
}

export function supportsNodeBypass(type) {
    return Boolean(type && Object.prototype.hasOwnProperty.call(NODE_BYPASS_PASSTHROUGH_SPEC, type));
}

export function getNodeBypassPassthrough(type, outputPort = null) {
    const spec = type ? NODE_BYPASS_PASSTHROUGH_SPEC[type] : null;
    if (!spec) return null;
    if (outputPort && spec.outputPorts?.[outputPort]) {
        return spec.outputPorts[outputPort];
    }
    if (outputPort && spec.outputPort !== outputPort) return null;
    return spec;
}

export function canEnableNodeBypass(node) {
    if (!node || !supportsNodeBypass(node.type)) {
        return { ok: false, reason: '该节点不支持跳过，请改用「停用」' };
    }
    return { ok: true };
}

export function supportsNodeFreeze(type) {
    return Boolean(type) && !FREEZE_UNSUPPORTED_NODE_TYPES.has(type);
}

export function hasNodeMissingFrozenAsset(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'BatchSweep') {
        try { selectedBatchSweepAssets(node); return false; }
        catch { return true; }
    }
    if (node.data?.mediaAssetMissing === true) return true;
    if (Array.isArray(node.data?.mediaIntegrity?.missingItems) && node.data.mediaIntegrity.missingItems.length > 0) {
        return true;
    }
    return false;
}

function hasNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function hasNonEmptyImageResult(node) {
    if (hasNonEmptyString(node.imageData)) return true;
    if (hasNonEmptyString(node.resizePreviewData) || hasNonEmptyString(node.colorResetPreviewData)) return true;
    const data = node.data || {};
    if (hasNonEmptyString(data.image) || hasNonEmptyString(data.imageData)) return true;
    if (Array.isArray(data.images) && data.images.some(hasNonEmptyString)) return true;
    if (Array.isArray(data.imageList) && data.imageList.some(hasNonEmptyString)) return true;
    if (data.imageAssetReady === true || hasNonEmptyString(data.imageAssetKey)) return true;
    if (Array.isArray(data.mediaAssetKeys) && data.mediaAssetKeys.some(hasNonEmptyString)) return true;
    if (node.type === 'ECommerceImageSet') {
        const results = data.commerceImageSet?.results || node.commerceImageSet?.results;
        if (Array.isArray(results) && results.some(item => item?.status === 'succeeded' || hasNonEmptyString(item?.image) || hasNonEmptyString(item?.assetKey))) {
            return true;
        }
    }
    return false;
}

function hasNonEmptyVideoResult(node) {
    const data = node.data || {};
    if (hasNonEmptyString(data.video)) return true;
    if (Array.isArray(data.videos) && data.videos.some(hasNonEmptyString)) return true;
    if (hasNonEmptyString(data.videoAssetKey)) return true;
    if (Array.isArray(data.mediaAssetKeys) && data.mediaAssetKeys.some(hasNonEmptyString)) return true;
    return false;
}

function hasNonEmptyTextResult(node) {
    const data = node.data || {};
    if (hasNonEmptyString(data.text) || hasNonEmptyString(data.cameraPrompt)) return true;
    if (hasNonEmptyString(node.lastResponse)) return true;
    if (Array.isArray(data.texts) && data.texts.some(hasNonEmptyString)) return true;
    if (Array.isArray(data.parts) && data.parts.some(hasNonEmptyString)) return true;
    return false;
}

function hasNonEmptyStyleResult(node) {
    const style = node.data?.visualStyle;
    if (!style || typeof style !== 'object') return false;
    return Object.values(style).some(v => (typeof v === 'string' ? v.trim().length > 0 : Boolean(v)));
}

export function hasNodeReusableResult(node) {
    if (!node || !supportsNodeFreeze(node.type)) return false;
    if (node.type === 'BatchSweep') {
        try { return selectedBatchSweepAssets(node).length > 0; }
        catch { return false; }
    }
    if (hasNodeMissingFrozenAsset(node)) return false;
    if (node.isFailed === true) return false;
    const succeededOrFrozen = node.isSucceeded === true || isNodeFrozen(node);

    switch (node.type) {
        case 'ImageGenerate':
        case 'ECommerceImageSet':
        case 'ProductRetouch':
        case 'ImageResize':
        case 'ColorReset':
        case 'ImageCompare':
        case 'ImageMerge':
        case 'ImagePreview':
        case 'ImageSave':
            return succeededOrFrozen && hasNonEmptyImageResult(node);
        case 'VideoGenerate':
            return succeededOrFrozen && hasNonEmptyVideoResult(node);
        case 'TextChat':
        case 'ArkInference':
        case 'TextMerge':
        case 'TextSplit':
        case 'CameraControl':
            return succeededOrFrozen && hasNonEmptyTextResult(node);
        case 'Text':
            return hasNonEmptyTextResult(node);
        case 'VisualStyle':
            return succeededOrFrozen && hasNonEmptyStyleResult(node);
        default:
            return node.isSucceeded === true;
    }
}

export function canEnableNodeFreeze(node) {
    if (!node || !supportsNodeFreeze(node.type)) {
        return { ok: false, reason: '该节点类型不支持结果锁定' };
    }
    if (!hasNodeReusableResult(node)) {
        return { ok: false, reason: '需先运行产出结果' };
    }
    return { ok: true };
}

export function isFrozenNodeWithReusableResult(node) {
    return isNodeFrozen(node) && supportsNodeFreeze(node?.type) && hasNodeReusableResult(node);
}

function getNodeByIdFromMap(nodes, nodeId) {
    if (!nodes) return null;
    if (typeof nodes.get === 'function') return nodes.get(nodeId) || null;
    return nodes[nodeId] || null;
}

export function findMatchingBypassIncomingEdge(connections, nodeId, spec) {
    const incoming = (connections || []).filter(edge => edge?.to?.nodeId === nodeId);
    if (!incoming.length) return null;

    if (Array.isArray(spec.inputPorts) && spec.inputPorts.length > 0) {
        for (const portName of spec.inputPorts) {
            const matched = incoming
                .filter(edge => edge.to.port === portName)
                .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
            if (matched.length > 0) return matched[0];
        }
        return null;
    }

    if (spec.inputPortPrefix) {
        const prefix = spec.inputPortPrefix;
        const matched = incoming
            .filter(edge => typeof edge.to.port === 'string' && edge.to.port.startsWith(prefix))
            .sort((a, b) => {
                const numA = Number(a.to.port.slice(prefix.length)) || 0;
                const numB = Number(b.to.port.slice(prefix.length)) || 0;
                if (numA !== numB) return numA - numB;
                return (Number(a.order) || 0) - (Number(b.order) || 0);
            });
        return matched[0] || null;
    }

    return null;
}

export function resolveBypassUpstreamEdge(state, node, outputPort = null, visited = new Set()) {
    const chain = [];
    let current = node;
    let currentPort = outputPort;

    while (current && isNodeBypassed(current)) {
        if (visited.has(current.id)) {
            return { status: 'cycle', chain };
        }
        visited.add(current.id);
        chain.push(current.id);

        const spec = getNodeBypassPassthrough(current.type, currentPort);
        if (!spec) {
            return { status: 'unsupported', chain };
        }

        const edge = findMatchingBypassIncomingEdge(state?.connections, current.id, spec);
        if (!edge) {
            return { status: 'empty', chain };
        }

        const fromNode = getNodeByIdFromMap(state?.nodes, edge.from?.nodeId);
        if (!fromNode) {
            return { status: 'empty', chain };
        }

        if (isNodeDisabled(fromNode)) {
            return { status: 'disabled', node: fromNode, edge, chain };
        }

        if (!isNodeBypassed(fromNode)) {
            return { status: 'resolved', node: fromNode, port: edge.from.port, edge, chain };
        }

        current = fromNode;
        currentPort = edge.from.port;
    }

    return { status: 'empty', chain };
}

/**
 * 计算仅服务于 Freeze 节点、因此在整图运行与视觉态中可被剪枝的上游节点集合。
 * 规则：节点本身非 freeze/disabled，存在至少一条出边，且所有出边下游路径均终止于 freeze（或 disabled，且至少触达一个 freeze）。
 */
export function computeFreezePrunedNodeIds(nodes, connections, { forceRunNodeId = null } = {}) {
    const nodeMap = nodes instanceof Map
        ? nodes
        : new Map(Array.isArray(nodes) ? nodes.map(n => [n.id, n]) : Object.entries(nodes || {}));
    const outgoing = new Map();
    for (const edge of connections || []) {
        const fromId = edge?.from?.nodeId;
        const toId = edge?.to?.nodeId;
        if (!fromId || !toId || !nodeMap.has(fromId) || !nodeMap.has(toId)) continue;
        if (!outgoing.has(fromId)) outgoing.set(fromId, []);
        outgoing.get(fromId).push(toId);
    }

    const memo = new Map();
    const visiting = new Set();

    // Returns { allBlockedByFreeze: boolean, reachedFreeze: boolean }
    function evaluateTarget(nodeId) {
        if (memo.has(nodeId)) return memo.get(nodeId);
        const node = nodeMap.get(nodeId);
        if (!node) return { allBlockedByFreeze: false, reachedFreeze: false };
        const mode = getNodeExecutionMode(node);
        if (mode === NODE_EXECUTION_MODES.FREEZE && nodeId !== forceRunNodeId) {
            const res = { allBlockedByFreeze: true, reachedFreeze: true };
            memo.set(nodeId, res);
            return res;
        }
        if (mode === NODE_EXECUTION_MODES.DISABLED) {
            const res = { allBlockedByFreeze: true, reachedFreeze: false };
            memo.set(nodeId, res);
            return res;
        }
        const targets = outgoing.get(nodeId) || [];
        if (targets.length === 0) {
            const res = { allBlockedByFreeze: false, reachedFreeze: false };
            memo.set(nodeId, res);
            return res;
        }
        if (visiting.has(nodeId)) {
            return { allBlockedByFreeze: false, reachedFreeze: false };
        }
        visiting.add(nodeId);
        let allBlocked = true;
        let reachedFreeze = false;
        for (const nextId of targets) {
            const child = evaluateTarget(nextId);
            if (!child.allBlockedByFreeze) {
                allBlocked = false;
                break;
            }
            if (child.reachedFreeze) reachedFreeze = true;
        }
        visiting.delete(nodeId);
        const res = { allBlockedByFreeze: allBlocked && reachedFreeze, reachedFreeze };
        memo.set(nodeId, res);
        return res;
    }

    const pruned = new Set();
    for (const [nodeId, node] of nodeMap.entries()) {
        const mode = getNodeExecutionMode(node);
        if (mode === NODE_EXECUTION_MODES.FREEZE || mode === NODE_EXECUTION_MODES.DISABLED) continue;
        if (nodeId === forceRunNodeId) continue;
        const targets = outgoing.get(nodeId) || [];
        if (!targets.length) continue;
        const result = evaluateTarget(nodeId);
        if (result.allBlockedByFreeze && result.reachedFreeze) {
            pruned.add(nodeId);
        }
    }
    return pruned;
}
