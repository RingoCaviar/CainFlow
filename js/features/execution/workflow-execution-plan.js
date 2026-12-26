import { getIncludedAutoSaveNodeIds } from './generation-save-targets.js';
import { FILE_ATTACHMENTS_PORT } from './model-file-attachments.js';
import { computeFreezePrunedNodeIds, isNodeDisabled, isNodeFrozen } from '../../nodes/execution-mode.js';

export function resolveWorkflowExecutionPlan(state, runOptions, {
    isFixedTextChatWithCachedResult = () => false,
    isFrozenNode = (node) => isNodeFrozen(node),
    notify = () => {}
} = {}) {
    const { nodes, connections, groups } = state;
    const { mode, targetNodeId, selectedNodeIds, groupId } = runOptions;
    const forceRunNodeId = mode === 'target-node' ? targetNodeId : runOptions.refreshTextChatNodeId;
    const forceRunNodeIds = new Set(mode === 'target-node' && Array.isArray(runOptions.targetNodeIds)
        ? runOptions.targetNodeIds : (forceRunNodeId ? [forceRunNodeId] : []));
    const isNodeSkippedByFreeze = (node) => Boolean(node) && (isFrozenNode(node) || isFixedTextChatWithCachedResult(node));
    const prunedNodeIds = new Set();
    let scopeNodeSet;
    if (mode === 'target-node') {
        if (!forceRunNodeIds.size || [...forceRunNodeIds].some(id => !nodes.has(id))) {
            notify('未找到目标节点', 'error');
            return null;
        }
        for (const id of forceRunNodeIds) {
            const node = nodes.get(id);
            if (isFrozenNode(node)) {
                notify(`「${node.customTitle || node.title || id}」已锁定结果，请先解除锁定后再运行到该节点`, 'warning');
                return null;
            }
        }
        scopeNodeSet = new Set();
        function visitUpstream(nodeId) {
            if (scopeNodeSet.has(nodeId) || !nodes.has(nodeId)) return;
            scopeNodeSet.add(nodeId);
            if (!forceRunNodeIds.has(nodeId) && isNodeSkippedByFreeze(nodes.get(nodeId))) return;
            for (const connection of connections) {
                if (connection.to.nodeId === nodeId) visitUpstream(connection.from.nodeId);
            }
        }
        for (const id of forceRunNodeIds) visitUpstream(id);
    } else if (mode === 'selected-only') {
        let initialSelectedIds = selectedNodeIds;
        if (groupId) {
            const group = groups instanceof Map
                ? groups.get(groupId)
                : (Array.isArray(groups) ? groups.find(item => item?.id === groupId) : null);
            if (!group) {
                notify('未找到指定节点分组', 'warning');
                return null;
            }
            initialSelectedIds = (Array.isArray(group.nodeIds) ? group.nodeIds : []).filter(id => nodes.has(id));
            if (!initialSelectedIds.length) {
                notify('该分组内没有可运行的节点', 'warning');
                return null;
            }
        }
        scopeNodeSet = new Set((initialSelectedIds || []).filter(id => nodes.has(id)));
        if (!scopeNodeSet.size) {
            notify('请先选择要运行的节点', 'warning');
            return null;
        }
        const scopedNodes = new Map();
        for (const id of scopeNodeSet) scopedNodes.set(id, nodes.get(id));
        const scopedConnections = connections.filter(edge => scopeNodeSet.has(edge.from.nodeId) && scopeNodeSet.has(edge.to.nodeId));
        const freezePruned = computeFreezePrunedNodeIds(scopedNodes, scopedConnections, { forceRunNodeId });
        for (const prunedId of freezePruned) {
            scopeNodeSet.delete(prunedId);
            prunedNodeIds.add(prunedId);
        }
    } else {
        scopeNodeSet = new Set(nodes.keys());
        const freezePruned = computeFreezePrunedNodeIds(nodes, connections, { forceRunNodeId });
        for (const prunedId of freezePruned) {
            scopeNodeSet.delete(prunedId);
            prunedNodeIds.add(prunedId);
        }
    }

    if (!scopeNodeSet.size) {
        notify('当前没有可运行的节点', 'warning');
        return null;
    }

    // Automatic saves are the only downstream work added to a bounded run.
    if (!runOptions.imageRetryNodeId && runOptions.commerceAction !== 'revise-detail-page') {
        for (const id of getIncludedAutoSaveNodeIds(state, scopeNodeSet, runOptions.includedAutoSaveNodeIds)) scopeNodeSet.add(id);
    }

    const incomingConnectionsByNode = Object.create(null);
    const inputConnectionsByNode = Object.create(null);
    const fileAttachmentSourceIds = new Set();
    for (const nodeId of scopeNodeSet) {
        const useFixedCache = !forceRunNodeIds.has(nodeId) && isNodeSkippedByFreeze(nodes.get(nodeId));
        const incoming = useFixedCache ? [] : connections.filter(connection => (
            connection.to.nodeId === nodeId && nodes.has(connection.from.nodeId)
        ));
        inputConnectionsByNode[nodeId] = incoming;
        incomingConnectionsByNode[nodeId] = incoming.filter(connection => scopeNodeSet.has(connection.from.nodeId));
        if (!isNodeDisabled(nodes.get(nodeId))) {
            for (const edge of incoming) {
                if (edge.from.port === 'file' && edge.to.port === FILE_ATTACHMENTS_PORT) fileAttachmentSourceIds.add(edge.from.nodeId);
            }
        }
    }

    const visiting = new Set();
    const visited = new Set();
    const executionOrder = [];
    function visit(nodeId) {
        if (visited.has(nodeId)) return true;
        if (visiting.has(nodeId)) return false;
        visiting.add(nodeId);
        for (const connection of incomingConnectionsByNode[nodeId]) {
            if (!visit(connection.from.nodeId)) return false;
        }
        visiting.delete(nodeId);
        visited.add(nodeId);
        executionOrder.push(nodeId);
        return true;
    }
    const nodeIds = [...scopeNodeSet];
    if (!nodeIds.every(visit)) {
        notify('循环连接', 'error');
        return null;
    }

    return { ...runOptions, forceRunNodeId, forceRunNodeIds, nodeIds, scopeNodeSet, prunedNodeIds, incomingConnectionsByNode, inputConnectionsByNode, executionOrder, fileAttachmentSourceIds };
}
