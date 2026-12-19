import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReferencePrices, estimateReferenceCost } from '../js/features/execution/reference-pricing.js';
import { estimateSavedWorkflowCost, prepareCostEstimateTokenCounter } from '../js/features/execution/workflow-cost-estimate.js';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { createPromptAgentCanvasAdapter } from '../js/features/prompt-agent/prompt-agent-canvas-adapter.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import '../js/features/execution/protocols/openai.js';

const model = { id: 'm', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'], referencePrices: [
    { providerId: 'p', currency: 'CNY', unit: 'image', amount: 0.5, conditions: {} }
] };
const provider = { id: 'p', protocol: 'openai' };

test('explicit token-priced estimates load the exact tokenizer only on demand', async () => {
    const chat = { id: 'chat', taskType: 'chat', modelId: 'gpt-4o', protocol: 'openai', providerIds: ['p'], referencePrices: [
        { providerId: 'p', currency: 'USD', unit: 'inputToken', amount: 1 },
        { providerId: 'p', currency: 'USD', unit: 'outputToken', amount: 2 }
    ] };
    const document = { workflowId: 'token-estimate', connections: [], nodes: [{ id: 'text', type: 'TextChat', apiConfigId: 'chat', providerId: 'p', prompt: 'Hello world' }] };
    await prepareCostEstimateTokenCounter([chat]);
    const estimate = estimateSavedWorkflowCost(document, [chat], [provider], { mode: 'all' });
    assert.ok(estimate.rows[0].usage.inputToken > 0);
    assert.ok(estimate.totals.USD > 0);
    assert.ok(estimate.rows[0].unknown.some(row => row.unit === 'outputToken'));
});

test('reference pricing separates currencies and missing quantities from explicit free usage', () => {
    const prices = normalizeReferencePrices([
        { providerId: 'p', currency: 'CNY', unit: 'image', amount: 0.4, conditions: {} },
        { providerId: 'p', currency: 'CNY', unit: 'image', amount: 0.7, conditions: { resolution: 'high' } },
        { providerId: 'p', currency: 'USD', unit: 'outputToken', amount: 4, conditions: {} },
        { providerId: 'q', currency: 'CNY', unit: 'request', amount: 0, conditions: {} }
    ]);
    const result = estimateReferenceCost(prices, 'p', { resolution: 'high' }, { image: 3 });
    assert.deepEqual(result.totals, { CNY: 2.1 });
    assert.deepEqual(result.unknown, [{ currency: 'USD', unit: 'outputToken', reason: 'unknown-quantity' }]);
    assert.deepEqual(estimateReferenceCost(prices, 'q', {}, { request: 5 }), { totals: { CNY: 0 }, unknown: [] });
    assert.deepEqual(estimateReferenceCost(prices, 'missing', {}, { request: 1 }), { totals: {}, unknown: [{ currency: null, unit: null, reason: 'missing-price' }] });
});

test('Agent read and saved Canvas MCP return the same read-only scoped run estimate', async () => {
    const nodes = [{ id: 'image', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', generationCount: 2 }];
    const workflowId = 'estimate';
    const adapter = createPromptAgentCanvasAdapter({ state: { nodes: new Map(nodes.map(node => [node.id, node])), connections: [], selectedNodes: new Set(), models: [model], providers: [provider] },
        serializeNodes: () => nodes, getWorkflowId: () => workflowId });
    const scope = { nodeIds: ['image'] };
    const estimate = adapter.context().read({ runEstimate: scope }).runEstimate;
    const saved = createSavedCanvasDocument({ document: { nodes, connections: [], workflowId }, revision: 'r1', models: [model], providers: [provider] });
    const response = await saved.dispatch('estimate_run', { workflowId, revision: 'r1', ...scope });
    assert.deepEqual(response.result.estimate, estimate);
    assert.equal(estimate.calls, 2);
    assert.deepEqual(estimate.totals, { CNY: 1 });
    assert.equal(adapter.context().read({ runEstimate: {} }).runEstimate.calls, 2);
    assert.equal((await saved.dispatch('estimate_run', { workflowId, revision: 'r1' })).result.estimate.calls, 2);
});

test('execution estimate uses actual scoped fan-out, generation count and frozen pruning', () => {
    const doc = { nodes: [
        { id: 'split', type: 'TextSplit', text: 'a\nb', mergeOutputEnabled: true, texts: ['a', 'b'] },
        { id: 'image', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', generationCount: 2 },
        { id: 'disabled', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', generationCount: 9, executionMode: 'disabled' },
        { id: 'frozen', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', generationCount: 9, executionMode: 'freeze' }
    ], connections: [{ id: 'prompt', type: 'text', from: { nodeId: 'split', port: 'text' }, to: { nodeId: 'image', port: 'prompt' } }] };
    const result = estimateSavedWorkflowCost(doc, [model], [provider], { mode: 'all' });
    assert.equal(result.calls, 4);
    assert.equal(result.unknownCalls, 0);
    assert.deepEqual(result.totals, { CNY: 2 });
    const only = estimateSavedWorkflowCost(doc, [model], [provider], { mode: 'selected-only', selectedNodeIds: ['frozen'] });
    assert.equal(only.calls, 0);
});

test('a reused fixed chat and dynamic text split distinguish skipped and uncertain calls', () => {
    const chat = { id: 'chat-model', modelId: 'gpt-4', taskType: 'chat', protocol: 'openai', providerIds: ['p'] };
    const doc = { nodes: [
        { id: 'fixed', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'p', fixed: true, isSucceeded: true, lastText: 'cached' },
        { id: 'dynamic', type: 'TextChat', apiConfigId: 'chat-model', providerId: 'p', prompt: 'dynamic' },
        { id: 'split', type: 'TextSplit', text: 'old', texts: ['old'], mergeOutputEnabled: true },
        { id: 'image', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', generationCount: 2 }
    ], connections: [
        { id: 'a', type: 'text', from: { nodeId: 'dynamic', port: 'text' }, to: { nodeId: 'split', port: 'text' } },
        { id: 'b', type: 'text', from: { nodeId: 'split', port: 'text' }, to: { nodeId: 'image', port: 'prompt' } }
    ] };
    const estimate = estimateSavedWorkflowCost(doc, [model, chat], [provider], { mode: 'all' });
    assert.equal(estimate.rows.find(row => row.nodeId === 'fixed'), undefined);
    assert.equal(estimate.rows.find(row => row.nodeId === 'dynamic').calls, 1);
    assert.equal(estimate.rows.find(row => row.nodeId === 'image').calls, null);
    assert.equal(estimate.unknownCalls, 1);
});

test('the estimated image submission count equals the simulated provider submissions in the selected scope', async () => {
    const doc = { workflowId: 'actual-estimate', nodes: [{ id: 'image', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', generationCount: 2, prompt: 'photo' }], connections: [] };
    const configured = { ...provider, endpoint: 'https://controlled.test/v1', apikey: 'test-key', autoComplete: true };
    const estimate = estimateSavedWorkflowCost(doc, [model], [configured], { mode: 'selected-only', selectedNodeIds: ['image'] });
    let submissions = 0;
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5E8AAAAASUVORK5CYII=';
    const run = await executeSavedWorkflow({ document: doc, nodeIds: ['image'], models: [model], providers: [configured],
        requestProvider: async () => { submissions++; return Response.json({ data: [{ b64_json: pixel }] }); },
        saveMedia: async () => `media:result-${submissions}` });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.equal(estimate.calls, submissions);
    assert.equal(submissions, 2);
});
