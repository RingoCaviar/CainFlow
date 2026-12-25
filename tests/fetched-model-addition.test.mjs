import assert from 'node:assert/strict';
import test from 'node:test';
import { addProviderModels, providerModels } from '../js/features/settings/provider-models.js';
import { createModelSettings } from '../js/features/settings/model-settings.js';

test('unknown IDs stay pending at their own site, preserving bindings, order and existing selections', () => {
    const legacy = { id: 'old', modelId: 'unknown-image-model', providerIds: ['b', 'a'], protocol: '', taskType: 'image' };
    const before = structuredClone(legacy);
    const selected = [{ id: legacy.modelId }, { id: legacy.modelId }, { id: 'gpt-4o' }];
    const models = addProviderModels([legacy], 'c', selected);
    assert.deepEqual(legacy, before);
    assert.equal(models[0], legacy);
    assert.equal(models.length, 3);
    assert.deepEqual(models[1].providerIds, ['c']);
    assert.equal(models[1].protocolId, '');
    assert.equal(models[1].taskType, 'pending');
    assert.equal(models[2].protocolId, 'openai-chat');
    const repeated = addProviderModels(models, 'c', selected);
    assert.deepEqual(repeated, models);
    assert.deepEqual(providerModels(repeated, 'c').map(row => row.modelId), [legacy.modelId, 'gpt-4o']);
    assert.equal(providerModels(repeated, 'missing').length, 0);
});

test('catalog classification is only a filter; unsupported media IDs never acquire a guessed protocol', () => {
    const api = createModelSettings({ ctx: {}, store: {} });
    assert.equal(api.inferFetchedModelTaskType('minimax-h3', { name: 'MiniMax H3' }), 'video');
    for (const id of ['minimax-h3', 'kling-o3', 'kling-2.6', 'nano-banana-fast', 'grok-4.5', 'GROK4',
        'grok-imagine-image-2.0', 'other-custom', 'my-grok-proxy', 'xai-chat',
        'veo-grok', 'ttapi-grok', 'newapi-grok', 'gemini-2.5-flash', 'gpt-3', 'o3-mini',
        'seedance-1.0', 'doubao-video', 'seedance2.0', 'seedance2.0fast', 'seedance2.0mini', 'seedance2.5']) {
        const [row] = addProviderModels([], 'p', [{ id, name: 'gpt-4o', raw: { supported_endpoint_types: ['openai'] } }]);
        assert.equal(row.protocolId, '', id);
        assert.equal(row.modelId, id);
    }
});
