import { restoreTextDraft } from '../model-api/index.js';
import { getModelConfigurationIssue } from '../execution/model-configuration-readiness.js';
import { getModelProviderIds, normalizeModelTaskType } from '../execution/provider-request-utils.js';

const MODEL_NODE_TASK_TYPES = {
    ImageGenerate: 'image',
    VideoGenerate: 'video',
    TextChat: 'chat',
    ArkInference: 'inference'
};

function getModelNodeTaskType(node = {}) {
    return MODEL_NODE_TASK_TYPES[node.type] || '';
}

function getLegacyModel(workflowData, modelId) {
    if (!Array.isArray(workflowData?.models)) return null;
    return workflowData.models.find((model) => model?.id === modelId) || null;
}

function getModelDisplayName(modelId, legacyModel = null) {
    const name = String(legacyModel?.name || '').trim();
    const modelValue = String(legacyModel?.modelId || '').trim();
    if (name && modelValue && name !== modelValue) return `${name} (${modelValue})`;
    return name || modelValue || modelId;
}

export function resolveWorkflowModelReferences(workflowData, currentState) {
    const models = Array.isArray(currentState?.models) ? currentState.models : [];
    const providers = Array.isArray(currentState?.providers) ? currentState.providers : [];
    const providerIds = new Set(providers.map(provider => provider.id));
    const modelById = new Map(models.map(model => [model.id, model]));
    const remappedModels = [];
    const missingModels = [];
    const missingProviders = [];
    const configurationIssues = [];

    const nodes = (Array.isArray(workflowData?.nodes) ? workflowData.nodes : []).map(original => {
        const taskType = getModelNodeTaskType(original);
        if (!taskType || !original.apiConfigId) return original;
        let node = restoreTextDraft(original, models);
        let model = modelById.get(node.apiConfigId);
        // Early Ark exports stored the endpoint ID in place of a local configuration ID.
        // Only that format has a stable, exact site + endpoint identity without an import map.
        if (!model && taskType === 'inference' && node.providerId && !currentState?.modelMigration) {
            const matches = models.filter(m => !m.providerModelId && m.modelApi === undefined &&
                normalizeModelTaskType(m.taskType, m) === taskType && m.modelId === node.apiConfigId &&
                getModelProviderIds(m).includes(node.providerId));
            if (matches.length === 1) {
                model = matches[0];
                node = { ...node, apiConfigId: model.id };
            }
        }
        const modelId = node.apiConfigId;
        const label = getModelDisplayName(original.apiConfigId, getLegacyModel(workflowData, original.apiConfigId));
        if (!model || (model.providerModelId ? model.taskType : normalizeModelTaskType(model.taskType, model)) !== taskType) {
            missingModels.push({ id: modelId, nodeId: node.id, taskType, label });
            return node;
        }
        if (modelId !== original.apiConfigId) {
            remappedModels.push({ from: original.apiConfigId, to: modelId, label });
        }
        const ids = getModelProviderIds(model);
        const providerId = node.providerId || (ids.length === 1 ? ids[0] : '');
        if (!providerId || !ids.includes(providerId) || !providerIds.has(providerId)) {
            missingProviders.push({ nodeId: node.id, providerId, modelId, modelName: model.name || modelId });
            return node;
        }
        const issue = getModelConfigurationIssue({ model, providers, taskType, providerId });
        if (issue) configurationIssues.push({ nodeId: node.id, modelId, message: issue.message });
        return node.providerId === providerId ? node : { ...node, providerId };
    });
    return { nodes, remappedModels, missingModels, missingProviders, configurationIssues };
}

export function buildWorkflowModelWarningMessage(result) {
    const lines = [];
    if (result.missingModels.length > 0) {
        lines.push('以下节点的模型缺失、用途不符或归属不明确：');
        result.missingModels.slice(0, 6).forEach((item) => {
            lines.push(`- ${item.nodeId} · ${item.label} (${item.id})`);
        });
        if (result.missingModels.length > 6) lines.push(`- 另外 ${result.missingModels.length - 6} 个模型`);
    }

    if (result.missingProviders.length > 0) {
        if (lines.length > 0) lines.push('');
        lines.push('以下节点的供应商缺失或归属不明确：');
        result.missingProviders.slice(0, 6).forEach((item) => {
            lines.push(`- ${item.nodeId} · ${item.modelName} → ${item.providerId || '未选择供应商'}`);
        });
        if (result.missingProviders.length > 6) lines.push(`- 另外 ${result.missingProviders.length - 6} 个供应商引用`);
    }

    if (lines.length === 0) return '';
    lines.push('');
    lines.push('请在设置中补齐模型/供应商，或继续加载后手动重新选择节点模型。');
    return lines.join('\n');
}
