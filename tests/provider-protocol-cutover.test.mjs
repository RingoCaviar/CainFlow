import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';
import { startRelay, alias, answer, prompt, route } from './fixtures/model-api/relay.mjs';

test('a protocol JSON copy routes a same-name model to its own site and survives restart', {
    skip: process.platform !== 'win32', timeout: 45000
}, async t => {
    // Load the published catalog in this test process with only its copies file changed.
    const copies = readFileSync(new URL('./fixtures/model-api/relay-copies.json', import.meta.url));
    const hook = registerHooks({ load(url, context, next) {
        return url.endsWith('/openai/copies.json')
            ? { shortCircuit: true, format: 'json', source: copies } : next(url, context);
    } });
    t.after(() => hook.deregister());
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
