import { resolveImageGenerationInputContract } from '../../nodes/universal-input-policy.js';
import { getModelsForTask, getModelProviders, resolveProviderUrl } from './provider-request-utils.js';
import { canUseBoundModel, canUseProviderModel } from './model-runtime.js';
import { getOpenAiImageCapabilities } from './openai-image-capabilities.js';
import { getProtocol } from './protocols/index.js';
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

// Keep legacy editing constraints here. Provider-first models belong to one
// authorized protocol and may use an edit path with a different name.
export function hasCreativeImageAccess(model, provider) {
    return model.providerModelId ? canUseProviderModel(model, provider)
        : provider.modelAccess !== undefined || Boolean(provider.apikey?.trim());
}

function canUseCreativeImage(state, model, provider, retouch) {
    // Older commerce workflows expose incompatible models so the existing
    // preflight can explain which part of the saved shot plan needs repair.
    if (!retouch && !model.providerModelId && !state.models.some(m => m.providerModelId)) return true;
    if (!model.modelId?.trim() || (!model.providerModelId && model.capabilities?.imageInput === false)) return false;
    const contract = resolveImageGenerationInputContract(state, { apiConfigId: model.id, providerId: provider.id });
    if (!contract.supportsReferences || contract.maxReferences < 1) return false;
    if (!hasCreativeImageAccess(model, provider)) return false;
    if (model.providerModelId) return true;
    if (!provider.endpoint?.trim()) return false;
    if (model.protocol === 'google') return true;
    // TTAPI Gemini forces a square crop when retouching without a ratio.
    if (model.protocol === 'ttapi') return !retouch;
    if (!['openai', 'ttapi-openai'].includes(model.protocol)) return false;
    if (model.protocol === 'ttapi-openai' && (getOpenAiImageCapabilities(model.modelId)?.maxReferences === 0
        || !getProtocol('ttapi-openai')?.parameters?.referenceImages?.requestField)) return false;
    const url = resolveProviderUrl(provider, model, 'image', { inputs: { referenceImages: ['reference'] } });
    return /\/images\/edits\/?(?:$|[?#])/i.test(url);
}

export function creativeModelOptions(state, task, originalId, originalProvider, { retouch = false } = {}) {
    const { modelId, providerId, model } = creativeSelection(state.models, task, originalId, originalProvider);
    const entries = getModelsForTask(state.models || [], task).map(model => ({
        model,
        providers: getModelProviders(model, state.providers).filter(provider =>
            task === 'chat' ? canUseBoundModel(model, provider, 'image') : canUseCreativeImage(state, model, provider, retouch))
    })).filter(entry => entry.providers.length > 0);
    const providers = entries.find(entry => entry.model.id === modelId)?.providers || [];
    return {
        modelId, providerId, model, models: entries.map(entry => entry.model), providers,
        candidates: site => entries.filter(entry => entry.providers.includes(site)).map(entry => entry.model),
        ready: providers.some(provider => provider.id === providerId)
    };
}
