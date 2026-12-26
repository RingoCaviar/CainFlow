import { isNodeBypassed, isNodeDisabled, isNodeFrozen } from '../../nodes/execution-mode.js';
import { migrateLegacyWorkflowData } from '../persistence/legacy-node-migration.js';
import { resolveWorkflowExecutionPlan } from '../execution/workflow-execution-plan.js';
import { resolveCanvasRunInput } from './cainflow-app-actions.js';

export const SAVED_EXECUTABLE_TYPES = Object.freeze([
    'Text', 'TextMerge', 'TextSplit', 'CustomParams', 'TextChat', 'ImageImport', 'ImagePreview', 'ImageMerge',
    'ImageCompare', 'VisualStyle', 'CameraControl', 'ImageGenerate', 'VideoGenerate'
]);

export function planSavedWorkflowExecution({ document, nodeIds, targetNodeId, targetNodeIds, groupId, imageBatch = false }) {
    const saved = migrateLegacyWorkflowData(structuredClone(document));
    if (!Array.isArray(saved?.nodes) || !Array.isArray(saved.connections)) {
        throw Object.assign(new Error('工作流缺少节点或连线列表。'), { code: 'invalid_arguments', failureCategory: 'input' });
    }
    const nodes = new Map(saved.nodes.map(node => {
        const fields = { ...node.data, ...node };
        return [node.id, { ...fields, data: fields, saved: node }];
    }));
    const groups = Array.isArray(saved.groups) ? saved.groups : [];
    let input;
    try {
        input = resolveCanvasRunInput(saved, { nodeIds, targetNodeId, targetNodeIds, groupId });
    } catch (error) {
        throw Object.assign(error, { code: 'invalid_arguments', failureCategory: 'input' });
    }
    const options = { mode: 'all', ...input, imageBatch };
    let reason = '';
    const plan = resolveWorkflowExecutionPlan({ nodes, connections: saved.connections, groups }, options,
        { notify: message => { reason = message; } });
    const enabledNodeIds = plan?.executionOrder.filter(id => !isNodeDisabled(nodes.get(id))) ?? [];
    if (options.mode === 'selected-only' && enabledNodeIds.length && enabledNodeIds.every(id => isNodeFrozen(nodes.get(id)))) {
        return { document: saved, nodes, input, plan: null, enabledNodeIds: [], reason: '所选节点均已锁定结果，请先解除锁定后再运行。' };
    }
    return { document: saved, nodes, input, plan, enabledNodeIds, reason };
}

export function previewSavedWorkflowRun(options) {
    const { input, nodes, plan, enabledNodeIds, reason } = planSavedWorkflowExecution(options);
    if (!enabledNodeIds.length) {
        throw Object.assign(new Error(reason || '当前运行范围内没有启用的节点。'), { code: 'no_enabled_nodes' });
    }
    return { input, nodeIds: enabledNodeIds, prunedNodeIds: [...plan.prunedNodeIds],
        frozenNodeIds: enabledNodeIds.filter(id => isNodeFrozen(nodes.get(id))),
        bypassedNodeIds: enabledNodeIds.filter(id => isNodeBypassed(nodes.get(id))),
        unsupportedNodeIds: enabledNodeIds.filter(id => {
            const node = nodes.get(id);
            return !isNodeFrozen(node) && !isNodeBypassed(node) && !SAVED_EXECUTABLE_TYPES.includes(node.type);
        }) };
}
