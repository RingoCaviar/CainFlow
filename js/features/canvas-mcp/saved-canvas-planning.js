import { resolveWorkflowExecutionPlan } from '../execution/workflow-execution-plan.js';
import { resolveBatchSweepRetry } from '../batch-sweep/batch-sweep-runner.js';
import { isNodeDisabled, isNodeFrozen } from '../../nodes/execution-mode.js';
import { migrateLegacyWorkflowData } from '../persistence/legacy-node-migration.js';

export function savedExecutionError(failureCategory) {
    return Object.assign(new Error(failureCategory), { failureCategory });
}

export function fixedChat(node) {
    return node?.type === 'TextChat' && node.data.fixed === true && node.data.isSucceeded === true
        && typeof node.data.lastText === 'string' && node.data.lastText.trim().length > 0;
}

function collectRunOptions(nodes, groups, nodeIds, targetNodeId, groupId, imageBatch) {
    const provided = [nodeIds !== undefined, targetNodeId !== undefined, groupId !== undefined].filter(Boolean).length;
    if (provided > 1) throw savedExecutionError('input');
    if (groupId !== undefined) {
        if (typeof groupId !== 'string' || !groupId.trim() || !groups.some(group => group?.id === groupId)) throw savedExecutionError('input');
        return { mode: 'selected-only', groupId, imageBatch };
    }
    if (nodeIds !== undefined) {
        if (!Array.isArray(nodeIds) || !nodeIds.length || nodeIds.some(id => !nodes.has(id))) throw savedExecutionError('input');
        return { mode: 'selected-only', selectedNodeIds: [...new Set(nodeIds)], imageBatch };
    }
    if (targetNodeId !== undefined) {
        if (!nodes.has(targetNodeId)) throw savedExecutionError('input');
        return { mode: 'target-node', targetNodeId, imageBatch };
    }
    return { mode: 'all', imageBatch };
}

export function planSavedWorkflowExecution({ document, nodeIds, targetNodeId, groupId, imageBatch = false, batchSweepRetry }) {
    const saved = migrateLegacyWorkflowData(structuredClone(document));
    if (!Array.isArray(saved?.nodes) || !Array.isArray(saved.connections)) throw savedExecutionError('input');
    const nodes = new Map(saved.nodes.map(node => {
        const fields = { ...node.data, ...node };
        return [node.id, { ...fields, data: fields, saved: node }];
    }));
    const groups = Array.isArray(saved.groups) ? saved.groups : [];
    const options = collectRunOptions(nodes, groups, nodeIds, targetNodeId, groupId, imageBatch);
    if (batchSweepRetry) {
        const node = nodes.get(targetNodeId);
        if (options.mode !== 'target-node' || node?.type !== 'BatchSweep' || node.isClone || isNodeDisabled(node) || isNodeFrozen(node)) throw savedExecutionError('input');
        resolveBatchSweepRetry(node.data.batchSweepRound, batchSweepRetry);
        options.batchSweepRetry = batchSweepRetry;
    }
    const plan = resolveWorkflowExecutionPlan({ nodes, connections: saved.connections, groups }, options, { isFixedTextChatWithCachedResult: fixedChat });
    const enabledNodeIds = plan?.executionOrder.filter(id => nodes.get(id).enabled !== false) ?? [];
    return { document: saved, nodes, plan, enabledNodeIds };
}
