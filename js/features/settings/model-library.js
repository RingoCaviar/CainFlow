import { createModelRegistry, emptyLibrary } from '../model-api/index.js';

const pretty = value => JSON.stringify(value, null, 2);
const resourcesOf = state => state.modelLibrary?.resources ?? emptyLibrary();

function deployments(models) {
    return models.filter(model => !model.providerModelId).flatMap(model => (model.modelApi?.catalog?.deployments ?? [])
        .filter(d => model.modelApi.bindings?.[d.providerId]?.deploymentId === d.id)
        .map(d => ({ model, d })));
}

function capture(state) {
    return { resources: resourcesOf(state), settings: deployments(state.models).map(({ model, d }) =>
        ({ modelId: model.id, id: d.id, profileId: d.profileId, overrides: d.overrides })) };
}

export function projectLibrary(models, resources, settings) {
    const affected = [];
    const projected = models.map(model => {
        if (model.providerModelId || !model.modelApi?.catalog) return model;
        const catalog = structuredClone(model.modelApi.catalog);
        const profiles = new Map((catalog.profiles ?? []).filter(p => !model.modelApi.libraryIds?.includes(p.id)).map(p => [p.id, p]));
        for (const p of resources.profiles) profiles.set(p.id, p);
        for (const d of catalog.deployments) {
            const saved = settings.find(s => s.modelId === model.id && s.id === d.id);
            if (!saved) continue;
            d.profileId = saved.profileId;
            d.overrides = saved.overrides;
            const chain = [];
            let profile = profiles.get(d.profileId);
            while (profile && !chain.includes(profile)) {
                chain.push(profile);
                profile = profiles.get(profile.parent);
            }
            const prior = model.modelApi.catalog;
            if (chain.some(p => !prior.profiles?.some(old => pretty(old) === pretty(p))) ||
                pretty(d) !== pretty(prior.deployments.find(old => old.id === d.id))) affected.push(d.id);
        }
        catalog.profiles = [...profiles.values()];
        const registry = createModelRegistry(catalog);
        for (const d of catalog.deployments) if (affected.includes(d.id)) registry.getCapabilities(d.id);
        return { ...model, modelApi: { ...model.modelApi, catalog, libraryIds: resources.profiles.map(p => p.id) } };
    });
    return { models: projected, affected };
}

export async function applyLibrary(state, next, save, undo = false) {
    const previous = { models: state.models, modelLibrary: state.modelLibrary };
    const projected = projectLibrary(state.models, next.resources, next.settings);
    state.modelLibrary = { resources: next.resources, previous: undo ? undefined : capture(state) };
    state.models = projected.models;
    try {
        if (!await save()) throw new Error('无法保存能力库');
    } catch (error) {
        Object.assign(state, previous);
        throw error;
    }
}
