import { getResolvedProviderForModel, normalizeModelTaskType } from './provider-request-utils.js';
import { canUseProviderModel, resolveProviderSelection } from './model-runtime.js';

const taskNames = { image: '生图', chat: '对话', video: '视频生成', inference: '推理' };
const ambiguous = { message: '原模型归属不明，请重新选择供应商和模型', selectModel: true };

/** Configuration checks only; this never sends a provider request. */
export function getModelConfigurationIssue({ model, models, providers = [], taskType, providerId = '' }) {
    const target = { modelId: model?.id || '' };
    if (!model) return { message: '请先配置并选择模型', target };
    if (!String(model.modelId || '').trim()) return { message: '请填写模型代码（Model ID）', target: { ...target, field: 'modelId' } };
    if (taskType && normalizeModelTaskType(model.taskType, model) !== taskType) {
        if (model.providerModelId && model.taskType === taskType) {
            return { message: `请为该模型补充${taskNames[taskType]}协议`, target: { ...target, field: 'protocol', taskType } };
        }
        return { message: '所选模型用途与当前节点不匹配', target: { ...target, field: 'taskType' } };
    }
    const provider = getResolvedProviderForModel(model, providers, providerId);
    if (!provider) return { ...ambiguous, target: { ...target, field: 'providerIds' } };
    if (model.providerModelId && models && taskType) {
        try {
            resolveProviderSelection({ selection: model, models, providers }, taskType);
        } catch {
            return ambiguous;
        }
    }
    if (!provider.endpoint?.trim()) {
        return { message: '请填写供应商的服务地址', target: { providerId: provider.id, field: 'endpoint' } };
    }
    if (!canUseProviderModel(model, provider)) {
        return { message: '请检查供应商连接与密钥，重新授权后再试', target: { providerId: provider.id, field: 'apikey' } };
    }
    return null;
}

export function providerTaskOptions({ models = [], providers = [] }, taskType, provider) {
    const owned = models.filter(model => model.providerModelId && model.providerId === provider.id);
    const choices = [];
    let repair;
    for (const model of owned) {
        if (model.taskType !== taskType) continue;
        const issue = getModelConfigurationIssue({ model, models, providers, taskType, providerId: provider.id });
        if (issue) repair ??= issue;
        else choices.push(model);
    }
    const task = taskNames[taskType];
    const issue = choices.length
        ? { message: '请选择这家供应商的模型', selectModel: true }
        : repair || (owned.length
            ? { message: `请为这家供应商的模型设置${task}协议`, target: { modelId: owned[0].id, field: 'protocol', taskType } }
            : { message: `请为这家供应商添加${task}模型`, target: { providerId: provider.id, field: 'addModel' } });
    return { choices, issue };
}

export function getNodeModelConfigurationIssue({ state, node, documentRef }) {
    const taskType = { ImageGenerate: 'image', VideoGenerate: 'video', TextChat: 'chat', ArkInference: 'inference' }[node?.type];
    if (!taskType || node.enabled === false) return null;
    const field = suffix => documentRef?.getElementById?.(`${node.id}-${suffix}`)?.value;
    const modelId = field('apiconfig') ?? node.apiConfigId ?? node.data?.apiConfigId;
    const providerId = field('provider') ?? node.providerId ?? node.data?.providerId ?? '';
    const model = state.models?.find(model => model.id === modelId);
    if (modelId && !model) return { message: '原模型选择失效，请重新选择', selectModel: true };
    if (!model && providerId) {
        const provider = state.providers?.find(site => site.id === providerId);
        if (!provider) return { message: '原供应商选择失效，请重新选择', selectModel: true };
        return providerTaskOptions(state, taskType, provider).issue;
    }
    if (!model && state.providers?.some(site => providerTaskOptions(state, taskType, site).choices.length)) {
        return { message: '请选择供应商和模型', selectModel: true };
    }
    return getModelConfigurationIssue({ model, models: state.models, providers: state.providers, providerId, taskType });
}
