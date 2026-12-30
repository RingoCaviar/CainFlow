import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';
import { startRelay, alias, answer, prompt, route, videoBytes } from './fixtures/model-api/relay.mjs';

function useFixtureCatalog(t) {
    // Load the published catalog in this test process with only its copies file changed.
    const copies = JSON.parse(readFileSync(new URL('./fixtures/model-api/relay-copies.json', import.meta.url), 'utf8'));
    copies.find(def => def.id === 'aurora-paint').request.output_format = 'fmt';
    const hook = registerHooks({ load(url, context, next) {
        const original = next(url, context);
        if (!url.endsWith('/openai/copies.json')) return original;
        const published = JSON.parse(Buffer.from(original.source).toString('utf8'));
        return { ...original, source: JSON.stringify([...published, ...copies]) };
    } });
    t.after(() => hook.deregister());
}

test('a protocol JSON copy routes a same-name model to its own site and survives restart', {
    skip: process.platform !== 'win32', timeout: 45000
}, async t => {
    useFixtureCatalog(t);
    const { createHttpBridge } = await import('../js/features/model-api/index.js');
    const { previewCutover, commitCutover } = await import('../js/features/settings/model-cutover.js');
    const { createChatRequestPlan, requestChatCompletion } = await import('../js/features/execution/chat-request-plan.js');
    const { origin, originalOrigin, calls } = await startRelay(t);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const session = app.baseUrl + '/api/storage/documents/session';
    const fetchRef = (path, init) => fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
    const bridge = createHttpBridge(fetchRef);
    let state = { providers: [], models: [] };
    const save = async () => (await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: state }) })).ok;
    for (const [id, endpoint, protocolId] of [['prior', originalOrigin, 'openai-chat'], ['relay', origin, 'blue-chat']]) {
        state.providers.push({ id, endpoint, name: id, type: 'openai', connectionVersion: 1 });
        state.models.push({ id: 'chat-' + id, modelId: alias, name: alias, taskType: 'chat', protocol: 'openai',
            protocolId, providerId: id, providerIds: [id], providerModelId: 'local-' + id });
        await commitCutover(state, previewCutover(state, p => p.endpoint + '/v1/models', id), bridge, save,
            'fixture-' + id, { guided: true, atomic: true });
    }
    await app.restart();
    state = (await (await fetch(session)).json()).value;
    assert.doesNotMatch(JSON.stringify(state), /fixture-prior|fixture-relay/);
    const plan = providerId => createChatRequestPlan({ ...state,
        selection: { providerId, providerModelId: 'local-' + providerId, taskType: 'chat' },
        delivery: 'complete', messages: [{ role: 'user', content: prompt }] });
    const [original, copy] = ['prior', 'relay'].map(plan);
    assert.equal(original.url, originalOrigin + '/v1/chat/completions');
    assert.equal(copy.url, origin + route);
    assert.equal(copy.requestBody.engine, alias);
    assert.equal(copy.requestBody.model, undefined);
    assert.equal(original.requestBody.model, alias);
    assert.equal(calls.length, 0);
    for (const request of [original, copy]) {
        const result = await requestChatCompletion(request, { fetchRef });
        assert.equal(result.text, answer);
        assert.equal(result.usage.totalTokens, 7);
    }
    assert.deepEqual(calls.map(c => [c.path, c.authorized, c.body]), [
        ['/v1/chat/completions', true, original.requestBody], [route, true, copy.requestBody]
    ]);
    state.models[1].protocolId = 'missing-protocol';
    assert.throws(() => plan('relay'), /协议/);
    assert.equal(calls.length, 2);
});

for (const platform of ['Local', 'Web']) {
    test(platform + ' delivers a fictional supplier upgrade through the settings and media transports', {
        skip: platform === 'Local' && process.platform !== 'win32', timeout: 45000
    }, async t => {
        useFixtureCatalog(t);
        const api = await import('../js/features/model-api/index.js');
        assert.equal(api.protocolCatalog.get('openlux-seedream-pro')?.path, '/api/v3/images/generations');
        assert.equal(api.protocolCatalog.get('veo-openai').path, '/v1/videos');
        const { previewCutover, commitCutover } = await import('../js/features/settings/model-cutover.js');
        const { createImageRequestPlan } = await import('../js/features/execution/image-request-plan.js');
        const { origin, calls } = await startRelay(t);
        const provider = { id: 'aurora', name: 'Aurora', type: 'openai', endpoint: origin };
        const state = { providers: [provider], models: ['image', 'video'].map(taskType => ({
            id: taskType, taskType, name: alias, modelId: alias, providerId: provider.id, providerIds: [provider.id],
            providerModelId: taskType, protocol: taskType === 'image' ? 'openai' : 'veo-openai',
            protocolId: taskType === 'image' ? 'aurora-paint' : 'aurora-film'
        })) };
        const preview = previewCutover(state, p => p.endpoint + '/v1/models', provider.id);
        const key = 'fixture-relay';
        const flags = { guided: true, atomic: true };
        let transport, revoke;
        if (platform === 'Local') {
            const app = await startCainflowServer();
            t.after(() => app.stop());
            const bridge = api.createHttpBridge((path, init) => fetch(app.baseUrl + path,
                { ...init, headers: { ...init.headers, Origin: app.baseUrl } }));
            const session = app.baseUrl + '/api/storage/documents/session';
            const save = async () => (await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ value: state }) })).ok;
            await commitCutover(state, preview, bridge, save, key, flags);
            transport = api.createModelTransport(bridge);
            revoke = async target => {
                const { deploymentId, endpointId, version } = target;
                const revoked = await bridge({ action: 'revoke', data: { deploymentId, endpointId, expected: version } });
                assert.equal(revoked.result.authorized, false);
            };
        } else {
            const authorization = api.webProviderSession.prepare(provider, key);
            t.after(() => api.webProviderSession.revoke(provider.id));
            await commitCutover(state, preview, authorization.bridge, async () => true, '', flags);
            await authorization.commit();
            transport = api.webMediaTransport;
            revoke = () => api.webProviderSession.revoke(provider.id);
        }
        assert.equal(JSON.stringify(state).includes(key), false);
        const site = state.providers[0];
        const readImage = async () => new Blob(['ref'], { type: 'image/png' });
        const engine = api.createMediaClient({ transport, readImage });
        const settings = { protocolParams: { output_format: 'jpeg' } };
        const image = { provider: site, model: state.models[0], settings, inputs: { image: 'data:image/png;base64,cmVm' }, prompt };
        const previewImage = createImageRequestPlan(image);
        assert.equal(previewImage.preview().contentType, 'multipart/form-data');
        assert.equal(previewImage.url, origin + '/v2/retouch');
        const edit = engine.planImage(image);
        assert.deepEqual(edit.body, previewImage.buildBody());
        assert.equal(calls.length, 0);
        const expectedImage = 'data:image/jpeg;base64,ZmFrZQ==';
        assert.equal((await engine.submit(edit)).dataUrl, expectedImage);
        assert.equal(previewImage.decodeResult({ data: [{ b64_json: 'ZmFrZQ==' }] }, edit.body).dataUrl, expectedImage);
        const video = { provider: site, model: state.models[1] };
        const { id } = await engine.submit(engine.planVideo({ ...video, prompt }));
        assert.equal(id, 'relay-task');
        assert.equal((await engine.query(video, id)).status, 'completed');
        assert.deepEqual(Buffer.from(await (await engine.download(video, id)).arrayBuffer()), videoBytes);
        assert.deepEqual(calls.map(c => c.path), ['/v2/retouch', '/cinema/create', '/cinema/relay-task/status', '/cinema/relay-task/file']);
        assert.ok(calls.every(c => c.authorized && c.site === 'relay'));
        assert.deepEqual(calls[0].body.engine, [alias]);
        assert.deepEqual(calls[0].body.description, [prompt]);
        assert.deepEqual(calls[0].body.fmt, ['jpeg']);
        assert.deepEqual(calls[0].body.image, [{ type: 'image/png', bytes: 'cmVm' }]);
        assert.equal(calls[1].body.engine, alias);
        assert.equal(calls[1].body.description, prompt);

        if (platform === 'Local') {
            const { generateSavedImages } = await import('../js/features/canvas-mcp/saved-canvas-provider-execution.js');
            const node = { id: 'image', type: 'ImageGenerate', data: { apiConfigId: image.model.id, providerId: site.id, prompt, ...settings } };
            const published = [];
            await generateSavedImages(node, {}, { state: { ...state, nodes: new Map([[node.id, node]]), connections: [] },
                transport, resolveMentions: (_, inputs, prompts) => ({ inputs, prompts }), publishImage: value => published.push(value) });
            assert.deepEqual(published, [expectedImage]);
            assert.equal(calls[4].path, '/v2/paint');
            assert.equal(calls[4].body.fmt, 'jpeg');
        }

        // Keep the already prepared plan intact. Only the transport's actual grant is revoked.
        const pending = engine.planVideo({ ...video, prompt });
        const target = site.modelAccess.targets.find(t => t.operation === 'create' && t.protocolId === 'aurora-film');
        assert.ok(target);
        await revoke(target);
        await assert.rejects(engine.submit(pending), {
            code: platform === 'Local' ? 'revoked' : 'web_authorization', delivery: 'not_sent'
        });
        assert.equal(calls.length, platform === 'Local' ? 5 : 4);
    });
}
