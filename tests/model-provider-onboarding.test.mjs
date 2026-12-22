import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHttpBridge } from '../js/features/model-api/index.js';
import { previewCutover, commitCutover } from '../js/features/settings/model-cutover.js';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { createPromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';
import { startRelay, alias, prompt, answer, route } from './fixtures/model-api/relay.mjs';

async function runSaved(base, token) {
    async function call(method, args) {
        const response = await fetch(base + '/api/canvas-mcp/call', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ method, args })
        });
        const payload = await response.json();
        assert.equal(response.status, 200, method + ' ' + JSON.stringify(payload));
        return payload.result;
    }
    // TextChat bindings belong to the saved desktop document, outside MCP's edit_canvas projection.
    const workflowId = crypto.randomUUID();
    const document = { workflowId, mediaOwnershipRevision: 1, connections: [], nodes: [
        { id: 'chat', type: 'TextChat', apiConfigId: 'text', providerId: 'relay', prompt, x: 0, y: 0 }
    ] };
    const saved = await fetch(base + '/api/workflows/' + workflowId, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(document)
    });
    assert.ok(saved.ok);
    const { revision } = await call('read_canvas', { workflowId });
    const { runId } = await call('run_workflow', { workflowId, revision });
    for (let i = 0; i < 150; i++) {
        const run = await call('get_workflow_run', { workflowId, runId });
        if (run.status !== 'running') return run;
        await delay(40);
    }
    assert.fail('MCP run timed out');
}

test('adding a compatible relay through settings routes desktop, Agent and saved MCP after restart', {
    skip: process.platform !== 'win32' && 'requires Windows credential protection', timeout: 60000
}, async t => {
    const { calls, origin, session } = await startRelay(t);
    const token = crypto.randomUUID();
    const priorToken = process.env.CAINFLOW_MCP_TOKEN;
    process.env.CAINFLOW_MCP_TOKEN = token;
    t.after(() => {
        if (priorToken === undefined) delete process.env.CAINFLOW_MCP_TOKEN;
        else process.env.CAINFLOW_MCP_TOKEN = priorToken;
    });
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const fetchRef = (path, init) => {
        assert.equal(path, '/api/model/bridge');
        return fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
    };
    const bridge = createHttpBridge(fetchRef);
    const sessionUrl = app.baseUrl + '/api/storage/documents/session';
    let state = session;
    async function save() {
        const response = await fetch(sessionUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: state }) });
        return response.ok;
    }
    const listUrl = provider => new URL('/v1/models', provider.endpoint).href;
    assert.deepEqual(await commitCutover(state, previewCutover(state, listUrl), bridge, save), []);
    const original = structuredClone(state.models[0].modelApi.bindings.prior);

    // Add only provider data and a binding to the existing logical model.
    state.providers.push({ id: 'relay', name: 'Blue', type: 'openai', endpoint: origin + route, autoComplete: false });
    state.models[0].providerIds.push('relay');
    const preview = previewCutover(state, listUrl, 'relay');
    assert.deepEqual(preview.batches.map(b => b.providerId), ['relay']);
    assert.deepEqual(await commitCutover(state, preview, bridge, save, 'fixture-relay'), []);
    await app.restart();
    state = (await (await fetch(sessionUrl)).json()).value;
    assert.doesNotMatch(JSON.stringify(state), /fixture-prior|fixture-relay/);
    const model = state.models[0], provider = state.providers[1];
    assert.deepEqual(model.modelApi.bindings.prior, original);
    const binding = model.modelApi.bindings.relay;
    const planFor = selected => createChatRequestPlan({ model, provider: selected, messages: [{ role: 'user', content: prompt }] });
    const agent = () => createPromptAgentModelReply({ model, providers: state.providers, providerId: provider.id,
        message: prompt, searchSettings: { mode: 'off' }, fetchRef });
    for (const delivery of ['complete', 'stream']) {
        binding.delivery = delivery;
        assert.ok(await save());
        const plan = planFor(provider);
        assert.equal(plan.url, origin + route);
        assert.equal(plan.protocol, 'openai-chat');
        assert.equal(plan.requestBody.model, alias);
        assert.equal(plan.requestBody.stream, delivery === 'stream');
        const before = delivery === 'complete' ? 0 : 3;
        assert.equal(calls.length, before, 'preview makes no upstream requests');
        const desktop = await requestChatCompletion(plan, { fetchRef });
        assert.equal(calls.length, before + 1);
        assert.equal(desktop.text, answer);
        assert.equal(desktop.usage.totalTokens, 7);
        assert.equal((await agent()).message, answer);
        assert.equal(calls.length, before + 2);
        const run = await runSaved(app.baseUrl, token);
        assert.equal(calls.length, before + 3);
        assert.equal(run.status, 'completed', JSON.stringify(run.nodeResults));
        assert.deepEqual(run.nodeResults[0].texts, [answer]);
        assert.equal(run.nodeResults[0].modelUsage[0].totalTokens, 7);
        const [textCall, agentCall, savedCall] = calls.slice(-3);
        assert.deepEqual(textCall.body, plan.preview.requestBody);
        assert.deepEqual(savedCall.body, textCall.body);
        assert.equal(agentCall.body.model, alias);
        assert.equal(agentCall.body.stream, plan.requestBody.stream);
    }
    assert.equal(calls.length, 6);
    assert.ok(calls.every(call => call.path === route && call.authorized));

    // Even an already previewed request must respect a later revocation at the gateway.
    const pending = planFor(provider);
    const target = binding.authorization.targets[0];
    const revoked = await bridge({ action: 'revoke', data: { deploymentId: binding.deploymentId,
        endpointId: target.id, expected: target.version } });
    assert.equal(revoked.result.authorized, false);
    await assert.rejects(requestChatCompletion(pending, { fetchRef }), { code: 'revoked' });
    await assert.rejects(agent(), { code: 'revoked' });
    const blocked = await runSaved(app.baseUrl, token);
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.nodeResults[0].succeeded, false);
    assert.equal(blocked.nodeResults[0].texts, undefined);
    assert.equal(calls.length, 6);
    assert.equal((await requestChatCompletion(planFor(state.providers[0]), { fetchRef })).text, answer);
    assert.equal(calls.length, 7);
    assert.equal(calls.at(-1).path, '/v1/chat/completions');
    assert.ok(calls.at(-1).authorized);
});
