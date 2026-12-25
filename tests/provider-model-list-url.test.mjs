import assert from 'node:assert/strict';
import test from 'node:test';

import { createModelSettings } from '../js/features/settings/model-settings.js';
import { createProviderSettings } from '../js/features/settings/provider-settings.js';
import { getArkModelProtocol, getArkCatalogProtocol } from '../js/features/execution/model-compatibility-format.js';

test('Ark discovery uses v3 and maps opaque IDs from the advertised model domains', async () => {
    const provider = { id: 'ark', type: 'google', endpoint: 'https://ark.cn-beijing.volces.com/api/v3/responses', apikey: 'test-key' };
    const data = [
        { id: 'a', domain: 'VLM' }, { id: 'b', domain: 'ImageGeneration' }, { id: 'c', domain: 'VideoGeneration' },
        { id: 'd', domain: '3DGeneration' }, { id: 'e', domain: 'Audio' }, { id: 'f', domain: 'Embedding' },
        { id: 'models/g', domain: 'Embedding', modalities: { input_modalities: ['text', 'image'] } }
    ];
    const { requests, dialog } = await fetchCatalog(provider, () => ({ data }));
    assert.deepEqual(requests.map(request => request.url), ['https://ark.cn-beijing.volces.com/api/v3/models']);
    assert.deepEqual(dialog.models.map(({ id, taskType, raw }) => {
        return [id, taskType, taskType === 'chat' ? getArkModelProtocol(provider, taskType) : getArkCatalogProtocol(raw)];
    }), [
        ['a', 'chat', 'ark-responses'], ['b', 'image', 'seedream'], ['c', 'video', 'ark-video'],
        ['d', 'inference', 'ark-3d'], ['e', 'inference', 'ark-audio'],
        ['f', 'inference', 'ark-text-embedding'], ['models/g', 'inference', 'ark-multimodal-embedding']
    ]);
});

function catalogFixture(providers, routes) {
    const state = { providers, models: [], proxy: { enabled: false } };
    const dialog = { query: 'gemini' };
    const requests = [], chunks = new Map();
    const providerSettings = createProviderSettings({ ctx: { state }, store: {}, dialogs: {}, getDeps: () => ({}) });
    const settings = createModelSettings({
        ctx: {
            state,
            fetchImpl: async (url, options) => {
                assert.equal(url, '/api/model/bridge');
                assert.doesNotMatch(options.body, /apikey|test-key|fake-|https?:/);
                const { action, data } = JSON.parse(options.body);
                if (action === 'open') {
                    const grant = state.providers.find(p => p.id === data.providerId).modelAccess.targets
                        .find(t => t.endpointId === data.endpointId);
                    const target = new URL(grant.url);
                    assert.equal(data.body.operation, 'models');
                    assert.equal(data.method, 'GET');
                    assert.equal(data.protocolId, grant.protocolId);
                    if (data.body.pageToken) target.searchParams.set('pageToken', data.body.pageToken);
                    const request = { url: target.href, protocol: data.protocolId };
                    requests.push(request);
                    const payload = await routes(request);
                    chunks.set(data.attemptId, Buffer.from(JSON.stringify(payload || {})).toString('base64'));
                    return Response.json({ result: { status: payload ? 200 : 404, headers: {} } });
                }
                const chunk = chunks.get(data.attemptId);
                chunks.delete(data.attemptId);
                return Response.json({ result: chunk ? { chunk } : { done: true } });
            },
            windowRef: { AbortController, setTimeout, clearTimeout },
            showToast() {}
        },
        store: { modelFetchDialogState: dialog, constants: { MODEL_FETCH_CLIENT_TIMEOUT_SECONDS: 1 }, activeModelFetchRequestId: 0 },
        dialogs: { renderProviderModelsDialog() {} },
        providerSettings,
        getDeps: () => ({})
    });
    for (const provider of providers) {
        const protocols = providerSettings.getModelFetchProtocol(provider) === 'google' ? ['google', 'openai'] : ['openai'];
        if (provider.endpoint.includes('ark.cn-')) protocols.splice(0, 1);
        provider.modelAccess = { targets: protocols.map(protocolId => ({
            deploymentId: 'catalog', endpointId: protocolId, operation: 'models', protocolId,
            version: 1, url: settings.getProviderModelListUrl(provider, protocolId)
        })) };
    }
    return { requests, dialog, settings };
}

async function fetchCatalog(provider, routes) {
    const { requests, dialog, settings } = catalogFixture([provider], routes);
    await settings.fetchProviderModels(provider.id);
    return { requests, dialog };
}

test('a late catalog cannot replace results after switching providers', async () => {
    const providers = ['a', 'b'].map(id => ({ id, type: 'openai', endpoint: 'https://' + id + '.test', apikey: 'fake-' + id }));
    const late = Promise.withResolvers();
    const { settings, requests, dialog } = catalogFixture(providers, request =>
        new URL(request.url).hostname === 'a.test' ? late.promise : { data: [{ id: 'current' }] });
    const first = settings.fetchProviderModels('a');
    await settings.fetchProviderModels('b');
    assert.equal(dialog.providerId, 'b');
    assert.deepEqual(dialog.models.map(row => row.id), ['current']);
    late.resolve({ data: [{ id: 'other-site' }] });
    await first;
    assert.equal(dialog.providerId, 'b');
    assert.deepEqual(dialog.models.map(row => row.id), ['current']);
    assert.deepEqual(requests.map(request => new URL(request.url).hostname), ['a.test', 'b.test']);
});

test('a relay saved with the default Google type merges both catalogs and follows Gemini pages', async () => {
    const provider = {
        id: 'relay', type: 'google', name: '云雾海外',
        endpoint: 'https://relay.test/gateway/v1beta/models/gemini:generateContent?key=stale',
        apikey: 'test-key'
    };
    const { requests, dialog } = await fetchCatalog(provider, ({ url, protocol }) => {
        const target = new URL(url);
        if (target.pathname === '/gateway/v1/models' && protocol === 'openai') {
            assert.equal(target.searchParams.has('key'), false);
            return { data: [{ id: 'gpt-4o' }, { id: 'claude-sonnet-4' }, { id: 'gemini-2.5-flash' }] };
        }
        if (target.pathname !== '/gateway/v1beta/models' || protocol !== 'google') return null;
        assert.equal(target.searchParams.has('key'), false);
        if (target.searchParams.has('pageToken')) {
            assert.equal(target.searchParams.get('pageToken'), 'next + /');
            return { models: [{ name: 'models/imagen-4' }] };
        }
        return { models: [{ name: 'models/gemini-2.5-flash' }], nextPageToken: 'next + /' };
    });

    assert.equal(requests.length, 3);
    assert.ok(requests.every(({ url }) => !url.includes('test-key')));
    assert.deepEqual(dialog.models.map(({ id }) => id), ['claude-sonnet-4', 'gemini-2.5-flash', 'gpt-4o', 'imagen-4']);
    assert.equal(dialog.error, '');
    assert.equal(dialog.query, '');
});

test('Google official discovery uses its own catalog and preserves earlier pages on failure', async () => {
    const { requests, dialog } = await fetchCatalog({
        id: 'google', type: 'openai', endpoint: 'https://generativelanguage.googleapis.com/v1beta', apikey: 'test-key'
    }, ({ url, protocol }) => {
        if (protocol !== 'google' || new URL(url).searchParams.has('pageToken')) return null;
        return { models: [{ name: 'models/gemini-2.5-flash' }], nextPageToken: 'unavailable' };
    });

    assert.equal(requests.length, 2);
    assert.ok(requests.every(({ protocol, url }) => protocol === 'google' && new URL(url).pathname === '/v1beta/models'));
    assert.deepEqual(dialog.models.map(({ id }) => id), ['gemini-2.5-flash']);
    assert.equal(dialog.error, '');
    assert.match(dialog.warning, /部分/);
});

test('a relay can list models when its Gemini catalog is unavailable', async () => {
    const { dialog } = await fetchCatalog({
        id: 'relay', type: 'google', endpoint: 'https://relay.test/v1', apikey: 'test-key'
    }, ({ protocol }) => protocol === 'openai' ? { data: [{ id: 'gpt-image-1' }] } : null);
    assert.deepEqual(dialog.models.map(({ id, taskType }) => [id, taskType]), [['gpt-image-1', 'image']]);
    assert.equal(dialog.error, '');
});

function modelListUrl(endpoint) {
    const settings = createModelSettings({
        ctx: { state: { providers: [], models: [] } },
        store: { modelFetchDialogState: {}, constants: {} },
        dialogs: {},
        providerSettings: {},
        getDeps: () => ({})
    });
    return settings.getProviderModelListUrl({ endpoint }, 'openai');
}

test('OpenAI official base and model-list URLs resolve to the same models endpoint', () => {
    for (const endpoint of [
        'https://api.openai.com',
        'https://api.openai.com/v1',
        'https://api.openai.com/v1/models',
        'https://api.openai.com/v1/models/'
    ]) {
        assert.equal(modelListUrl(endpoint), 'https://api.openai.com/v1/models', endpoint);
    }
});

test('a provider changed from the default Google URL to the official OpenAI URL fetches OpenAI models', async () => {
    const provider = {
        id: 'custom', name: 'OpenAI', type: 'google',
        endpoint: 'https://api.openai.com/v1', apikey: 'test-key'
    };
    const { requests, dialog } = await fetchCatalog(provider, () => ({ data: [{ id: 'gpt-4o' }] }));
    assert.deepEqual(requests, [{ url: 'https://api.openai.com/v1/models', protocol: 'openai' }]);
    assert.deepEqual(dialog.models.map(m => m.id), ['gpt-4o']);
    assert.equal(dialog.error, '');
});

test('a saved key without a catalog grant cannot be used for discovery', async () => {
    const provider = { id: 'p', endpoint: 'https://relay.test/v1/models', apikey: 'test-key' };
    const { requests, settings, dialog } = catalogFixture([provider], assert.fail);
    delete provider.modelAccess;
    await settings.fetchProviderModels('p');
    assert.deepEqual(requests, []);
    assert.match(dialog.error, /获取失败/);
});
