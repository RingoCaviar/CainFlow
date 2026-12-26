import { getProtocolVariantDraftKey } from './protocol-variant-drafts.js';
import { imageVariantId } from '../features/execution/seedream.js';

function imageBinding(model, providerId, protocol = model.protocol) {
    const binding = [providerId, model.providerModelId || model.id, 'image'];
    return { binding: JSON.stringify(binding), key: JSON.stringify([...binding, model.protocolId || protocol]) };
}

function draftValues({ resolution = '', aspect = '', customWidth = '', customHeight = '', quality = '',
    moderation = '', background = '', search = false, protocolParams } = {}) {
    return { resolution, aspect, customWidth, customHeight, quality, moderation, background, search,
        protocolParams: { ...protocolParams } };
}

// Saved canvas edits and the live editor both keep active values in the ordinary
// node fields. Only inactive drafts need a second copy in the workflow.
export function activateImageGenerationDraft(data, settings, { model, providerId, protocol, previousModel }) {
    if (!model || !providerId) return settings;
    const active = imageBinding(model, providerId, protocol);
    const drafts = data.imageSizeDrafts ||= {};
    const previous = drafts.active || (previousModel && imageBinding(previousModel, settings.providerId));
    drafts.active = active;
    if (model.providerModelId && model.providerId === providerId) {
        drafts.lastModelByProvider = { ...drafts.lastModelByProvider, [providerId]: model.id };
    }
    if (!previous || previous.key === active.key) return settings;

    const previousValues = draftValues(settings);
    drafts[previous.key] = previousValues;
    const legacy = getProtocolVariantDraftKey(protocol, imageVariantId(model, protocol));
    let restored = drafts[active.key];
    if (!restored && previous.binding === active.binding) {
        // A protocol revision may preserve common choices. Keep explicit
        // conflicts for validation, leave adapter-only fields on the old draft.
        restored = { ...previousValues, protocolParams: {}, search: false };
    }
    if (!restored) {
        restored = { ...drafts[legacy], protocolParams: data.protocolVariantDrafts?.[legacy] };
    }
    delete drafts[active.key];
    data.protocolVariantKey = '';
    return draftValues(restored);
}

// A provider-only selection is intermediate. It cannot commit a model switch.
export function switchImageGenerationDraft(node, documentRef, binding) {
    const current = readImageGenerationSettings(node, documentRef);
    const select = documentRef?.getElementById?.(`${node.id}-resolution`);
    if (select?.dataset && !select.dataset.boundDraft) {
        for (const field of ['resolution', 'aspect', 'quality', 'moderation', 'background']) {
            current[field] = node.data?.[field] ?? current[field];
        }
        select.dataset.boundDraft = '1';
    }
    const draft = activateImageGenerationDraft(node.data, current, binding);
    node.data.protocolParams = draft.protocolParams;
    return draft;
}

/**
 * Read the effective image-generation settings from the current editor, or the
 * node's existing state when its parameter controls are not mounted.
 */
export function readImageGenerationSettings(node, documentRef) {
    const id = node?.id || '';
    const data = node?.data || {};
    const control = suffix => documentRef?.getElementById?.(`${id}-${suffix}`);
    const value = (suffix, fallback) => control(suffix)?.value ?? fallback;
    const search = control('search');
    const advanced = control('advanced-parameters');
    const protocolParams = { ...(data.protocolParams || {}) };

    const protocolControls = documentRef?.querySelectorAll?.(
        `#${id}-protocol-params [id^="${id}-param-"]`
    ) || [];
    for (const element of protocolControls) {
        const paramId = element.id.slice(`${id}-param-`.length);
        if (!paramId || paramId.endsWith('-custom')) continue;
        if (element.type === 'checkbox') {
            protocolParams[paramId] = element.checked === true;
        } else if (element.tagName === 'SELECT' && element.value === 'custom') {
            protocolParams[paramId] = control(`param-${paramId}-custom`)?.value ?? '';
        } else {
            protocolParams[paramId] = element.value;
        }
    }

    return {
        apiConfigId: value('apiconfig', node?.apiConfigId ?? data.apiConfigId ?? 'default'),
        providerId: value('provider', node?.providerId ?? data.providerId ?? ''),
        prompt: value('prompt', data.prompt ?? ''),
        aspect: value('aspect', data.aspect ?? ''),
        resolution: value('resolution', data.resolution ?? ''),
        customWidth: value('custom-resolution-width', data.customWidth ?? ''),
        customHeight: value('custom-resolution-height', data.customHeight ?? ''),
        quality: value('quality', data.quality ?? 'auto'),
        moderation: value('moderation', data.moderation ?? 'auto'),
        background: value('background', data.background ?? 'auto'),
        search: search ? search.checked === true : data.search === true,
        generationCount: Math.max(1, parseInt(value('generation-count', data.generationCount ?? '1'), 10) || 1),
        advancedExpanded: advanced ? advanced.open === true : data.advancedExpanded === true,
        protocolParams
    };
}
