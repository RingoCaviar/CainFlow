import { getResolvedProviderForModel, normalizeModelTaskType } from './provider-request-utils.js';
import { getArkModelProtocol } from './model-compatibility-format.js';
import { getModelProtocolConfig } from './model-protocol-registry.js';
import { canUseBoundModel, canUseProviderModel } from './model-runtime.js';

/** Configuration checks only; this never sends a provider request. */
export function getModelConfigurationIssue({ model, providers = [], taskType, providerId = '' }) {
    const target = { modelId: model?.id || '' };
    if (!model) return { message: '请先配置并选择模型', target };
    if (!String(model.modelId || '').trim()) return { message: '请填写模型代码（Model ID）', target: { ...target, field: 'modelId' } };
    if (taskType && normalizeModelTaskType(model.taskType, model) !== taskType) {
        if (model.providerModelId && model.taskType === taskType) {
            return { message: '请在供应商与模型设置中补充当前用途的协议', target: { ...target, field: 'protocol' } };
        }
        return { message: '所选模型用途与当前节点不匹配', target: { ...target, field: 'taskType' } };
    }
    const provider = getResolvedProviderForModel(model, providers, providerId);
    if (model.providerModelId && !canUseProviderModel(model, provider)) {
        return { message: '请在设置中检查供应商连接、密钥和用途协议', target: { ...target, field: 'providerIds' } };
    }
    if ((taskType || model.taskType) === 'chat' && provider && model.protocol) {
        if (provider && canUseBoundModel(model, provider)) return null;
        return { message: '请检查模型的部署绑定与本机授权', target: { ...target, field: 'providerIds' } };
    }
    const protocol = getModelProtocolConfig(getArkModelProtocol(provider, taskType || model.taskType, model.protocol) || model.protocol);
    if (!protocol || (taskType && !protocol.defaultTaskTypes.includes(taskType))) {
        return { message: '请选择适用于当前用途的兼容格式', target: { ...target, field: 'protocol' } };
    }
    if (!provider) return { message: '请先为模型绑定供应商', target: { ...target, field: 'providerIds' } };
    if (!String(provider.endpoint || '').trim()) return { message: '请填写供应商接口地址', target: { providerId: provider.id, field: 'endpoint' } };
    return null;
}

export function getNodeModelConfigurationIssue({ state, node, documentRef }) {
    const taskType = { ImageGenerate: 'image', VideoGenerate: 'video', TextChat: 'chat', ArkInference: 'inference' }[node?.type];
    if (!taskType || node.enabled === false) return null;
    const field = suffix => documentRef?.getElementById?.(`${node.id}-${suffix}`)?.value;
    const modelId = field('apiconfig') ?? node.apiConfigId ?? node.data?.apiConfigId;
    return getModelConfigurationIssue({
        model: state.models?.find(model => model.id === modelId), providers: state.providers,
        providerId: field('provider') ?? node.providerId ?? node.data?.providerId ?? '', taskType
    });
}
