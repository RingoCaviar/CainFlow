import { resolveImageGenerationInputContract } from '../../nodes/universal-input-policy.js';
import { getModelsForTask, getModelProviders } from './provider-request-utils.js';
import { canUseBoundModel, canUseProviderModel } from './model-runtime.js';
import { restoreProviderSelection } from '../model-api/index.js';

// Resolve on read. Old commerce plans fingerprint the original planner IDs,
// so writing the imported IDs into the plan would invalidate an approved set.
export function creativeSelection(models, task, modelId, providerId) {
    const selection = restoreProviderSelection({
        type: task === 'chat' ? 'TextChat' : 'ImageGenerate', apiConfigId: modelId, providerId
    }, models);
    const model = getModelsForTask(models, task).find(item => item.id === selection.apiConfigId);
    return { modelId: selection.apiConfigId, providerId: selection.providerId, model };
}

export function hasCreativeImageAccess(model, provider) {
    return canUseProviderModel(model, provider);
}

function canUseCreativeImage(state, model, provider) {
    if (!model.modelId?.trim() || !hasCreativeImageAccess(model, provider)) return false;
    const contract = resolveImageGenerationInputContract(state, { apiConfigId: model.id, providerId: provider.id });
    return contract.supportsReferences && contract.maxReferences >= 1;
}

export function creativeModelOptions(state, task, originalId, originalProvider) {
    const { modelId, providerId, model } = creativeSelection(state.models, task, originalId, originalProvider);
    const entries = getModelsForTask(state.models || [], task).map(model => ({
        model,
        providers: getModelProviders(model, state.providers).filter(provider =>
            task === 'chat' ? canUseBoundModel(model, provider, 'image') : canUseCreativeImage(state, model, provider))
    })).filter(entry => entry.providers.length > 0);
    const providers = entries.find(entry => entry.model.id === modelId)?.providers || [];
    return {
        taskType: task, modelId, providerId, model, models: entries.map(entry => entry.model), providers,
        candidates: site => entries.filter(entry => entry.providers.includes(site)).map(entry => entry.model),
        ready: providers.some(provider => provider.id === providerId)
    };
}
