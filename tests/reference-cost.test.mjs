import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReferencePrices, estimateReferenceCost } from '../js/features/execution/reference-pricing.js';
import { estimateSavedWorkflowCost } from '../js/features/execution/workflow-cost-estimate.js';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { createPromptAgentCanvasAdapter } from '../js/features/prompt-agent/prompt-agent-canvas-adapter.js';

const model = { id: 'm', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'], referencePrices: [
    { providerId: 'p', currency: 'CNY', unit: 'image', amount: 0.5, conditions: {} }
] };
const provider = { id: 'p', protocol: 'openai' };

test('reference pricing separates currencies and missing quantities from explicit free usage', () => {
    const prices = normalizeReferencePrices([
        { providerId: 'p', currency: 'CNY', unit: 'image', amount: 0.4, conditions: {} },
        { providerId: 'p', currency: 'CNY', unit: 'image', amount: 0.7, conditions: { resolution: 'high' } },
        { providerId: 'p', currency: 'USD', unit: 'outputToken', amount: 4, conditions: {} },
        { providerId: 'q', currency: 'CNY', unit: 'request', amount: 0, conditions: {} }
    ]);
    const result = estimateReferenceCost(prices, 'p', { resolution: 'high' }, { image: 3 });
    assert.deepEqual(result.totals, { CNY: 2.1 });
    assert.deepEqual(result.unknown, [{ currency: 'USD', unit: 'outputToken' }]);
    assert.deepEqual(estimateReferenceCost(prices, 'q', {}, { request: 5 }), { totals: { CNY: 0 }, unknown: [] });
    assert.deepEqual(estimateReferenceCost(prices, 'missing', {}, { request: 1 }), { totals: {}, unknown: [{ currency: null, unit: null }] });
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
