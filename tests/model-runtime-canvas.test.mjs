import assert from 'node:assert/strict';
import test from 'node:test';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { createRpcBridge, createModelTransport, protocolCatalog } from '../js/features/model-api/index.js';

function fixture() {
    const provider = { id: 'p', endpoint: 'https://relay.invalid' };
    const model = { id: 'm', modelId: 'example', providerId: 'p', providerIds: ['p'], providerModelId: 'local-m',
        taskType: 'chat', protocol: 'openai', protocolId: 'openai-chat' };
    model.modelApi = protocolCatalog.chatConfig(model, provider);
    const binding = model.modelApi.bindings.p;
    binding.authorization = { deploymentId: binding.deploymentId, providerId: 'p',
        targets: [{ ...model.modelApi.catalog.endpoints[0], version: 1 }] };
    return { model, provider, messages: [{ role: 'user', content: '说明' }] };
}

function scene() {
    const { provider, model, messages } = fixture();
    const node = { id: 'chat', type: 'TextChat', apiConfigId: 'm', providerId: 'p', prompt: messages[0].content };
    const document = { workflowId: 'test', nodes: [node], connections: [] };
    return { document, models: [model], providers: [provider], requestProvider() { assert.fail('legacy provider'); } };
}
function bridge(captured, stop) {
    let sent = false;
    return ({ action, data }) => {
        if (action === 'open') {
            captured.push(data.body);
            return { result: { status: 200, headers: { 'content-type': 'application/json' } } };
        }
        if (action !== 'read' || sent) return { result: { done: true } };
        sent = true;
        stop?.();
        return { result: { chunk: btoa(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { total_tokens: 7 } })) } };
    };
}
test('saved RPC and desktop HTTP execute identical plans, publish the same text and token usage', async () => {
    const bodies = [];
    const http = bridge(bodies), rpc = bridge(bodies);
    const reply = await requestChatCompletion(createChatRequestPlan(fixture()), {
        fetchRef: async (_, init) => Response.json(http(JSON.parse(init.body)))
    });
    const transport = createModelTransport(createRpcBridge((name, frame) => {
        assert.equal(name, 'modelBridge');
        return rpc(frame);
    }));
    const run = await executeSavedWorkflow({ ...scene(), transport });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(bodies[1], bodies[0]);
    assert.deepEqual(run.nodeResults[0].texts, [reply.text]);
    assert.deepEqual(run.nodeResults[0].modelUsage, [reply.usage]);
});

test('saved cancellation discards late RPC results', async () => {
    const stop = new AbortController();
    const run = await executeSavedWorkflow({ ...scene(), signal: stop.signal,
        transport: createModelTransport(bridge([], () => stop.abort())) });
    assert.equal(run.outcome, 'stopped');
    assert.equal(run.document.nodes[0].lastText, undefined);
});
