import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/model-api/runtime.mjs';
import { emptyLibrary, libraryPackage, previewLibrary } from '../js/features/model-api/index.js';
import { applyLibrary } from '../js/features/settings/model-library.js';
import { createChatRequestPlan } from '../js/features/execution/chat-request-plan.js';

test('settings commit, persistence rollback and undo retain grants outside the snapshot', async () => {
    const options = fixture();
    const managed = { ...structuredClone(options.model), id: 'managed', providerModelId: 'group' };
    const snapshot = structuredClone(managed);
    const state = { models: [options.model, managed] };
    const pkg = libraryPackage({ ...emptyLibrary(), profiles: [{ id: 'user/demo', revision: 1, parent: 'builtin/generic-chat' }] });
    const plan = previewLibrary(emptyLibrary(), pkg);
    const next = { resources: plan.resources, settings: [{ id: 'd', modelId: 'm', profileId: 'user/demo',
        overrides: { temperature: { default: 0.25 } } }] };
    await assert.rejects(applyLibrary(state, next, () => false));
    assert.equal(state.models[0], options.model);
    await applyLibrary(state, next, () => true);
    assert.equal(createChatRequestPlan({ ...options, model: state.models[0] }).requestBody.temperature, 0.25);
    assert.deepEqual(state.models[1], snapshot);
    assert.doesNotMatch(JSON.stringify(state.modelLibrary.previous), /authorization|https:|managed/);
    await applyLibrary(state, state.modelLibrary.previous, () => true, true);
    assert.equal(state.models[0].modelApi.catalog.deployments[0].profileId, options.model.modelApi.catalog.deployments[0].profileId);
});
