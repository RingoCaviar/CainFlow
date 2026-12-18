import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBatchSweep, listBatchSweepModels } from '../js/features/batch-sweep/batch-sweep.js';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { normalizeCanvasPlan } from '../js/features/prompt-agent/prompt-agent-canvas-plan.js';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { createPromptAgentCanvasAdapter } from '../js/features/prompt-agent/prompt-agent-canvas-adapter.js';
import { readBatchSweepInputs, projectBatchSweepSource } from '../js/features/batch-sweep/batch-sweep-inputs.js';

const models = [{ id: 'model', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['provider'] }];
const providers = [{ id: 'provider', protocol: 'openai' }];
const config = {
    models: [{ modelId: 'model', providerId: 'provider', axes: { count: [1, 2] } }],
    prompts: ['first', 'second'], axes: {}, excluded: []
};

test('matrix combinations are ordered, share references and can be excluded by stable identity', () => {
    const input = { models, providers, prompts: ['third'], references: ['asset-b', 'asset-a'] };
    const preview = buildBatchSweep(config, input);
    assert.deepEqual(preview.errors, []);
    assert.equal(preview.count, 6);
    assert.deepEqual(preview.combinations.map(item => [item.prompt, item.parameters.count]), [
        ['first', 1], ['first', 2], ['second', 1], ['second', 2], ['third', 1], ['third', 2]
    ]);
    assert.deepEqual(preview.combinations[0].references, ['asset-b', 'asset-a']);
    const excluded = buildBatchSweep({ ...config, excluded: [preview.combinations[0].id] }, input);
    assert.equal(excluded.count, 5);
    assert.deepEqual(excluded.combinations.map(item => item.id), preview.combinations.slice(1).map(item => item.id));
});

test('invalid model and parameter combinations can be excluded, and overlarge matrices are rejected', () => {
    const input = { models, providers };
    const invalid = { ...config, models: [{ ...config.models[0], axes: { count: [1, 999] } }] };
    const preview = buildBatchSweep(invalid, input);
    assert.equal(preview.count, 4);
    assert.equal(preview.combinations.filter(combination => combination.error).length, 2);
    const reduced = buildBatchSweep({ ...invalid, excluded: preview.combinations.filter(item => item.error).map(item => item.id) }, input);
    assert.equal(reduced.count, 2);
    assert.deepEqual(reduced.errors, []);
    const huge = buildBatchSweep({ ...config, prompts: Array.from({ length: 51 }, (_, index) => String(index)) }, input);
    assert.equal(huge.count, 102);
    assert.match(huge.errors[0], /100/);
    const boundary = { ...config, models: [{ ...config.models[0], axes: { count: [1] } }], prompts: Array.from({ length: 100 }, (_, i) => `prompt ${i}`) };
    assert.deepEqual(buildBatchSweep(boundary, input).errors, []);
    const tooMany = buildBatchSweep({ ...boundary, prompts: [...boundary.prompts, 'extra'] }, input);
    assert.equal(tooMany.count, 101);
    assert.match(tooMany.errors[0], /100/);
    assert.equal(buildBatchSweep({ ...boundary, models: [{ ...config.models[0], axes: { count: [1, '1'] } }] }, input).count, 100);
    const missing = buildBatchSweep(config, { models, providers: [] });
    assert.match(missing.errors[0], /未配置/);
});

test('TextSplit uses the ordered merged output, not its original text, and preserves shared image sources', () => {
    const nodes = [
        { id: 'split', type: 'TextSplit', data: { text: 'not the output', mergeOutputEnabled: true, texts: ['A', 'B'] } },
        { id: 'reference', type: 'ImageImport', data: { mediaAssetKeys: ['b', 'a'] } }
    ];
    const links = [{ from: { nodeId: 'split', port: 'text' }, to: { nodeId: 'matrix', port: 'prompt' } },
        { from: { nodeId: 'reference', port: 'image' }, to: { nodeId: 'matrix', port: 'referenceImages' } }];
    const inputs = readBatchSweepInputs(new Map(nodes.map(node => [node.id, projectBatchSweepSource(node)])), links, 'matrix');
    assert.deepEqual(inputs.prompts, ['A', 'B']);
    assert.deepEqual(inputs.references, [{ nodeId: 'reference', port: 'image', index: 0, assetKey: 'b' }, { nodeId: 'reference', port: 'image', index: 1, assetKey: 'a' }]);
});

test('shared canvas plan and projection expose validated matrix configuration', () => {
    const context = createCanvasContext({ workflowId: 'wf', nodes: [], connections: [], batchSweepModels: listBatchSweepModels(models, providers) });
    const step = { id: 'matrix', type: 'BatchSweep', execute: false, parameters: { batchSweep: config } };
    const plan = normalizeCanvasPlan({ version: 1, steps: [step], connections: [] }, context);
    assert.deepEqual(plan.steps[0].parameters.batchSweep, config);
    const projected = createCanvasContext({ workflowId: 'wf', nodes: [{ id: 'matrix', type: 'BatchSweep', batchSweep: config }], connections: [] });
    assert.deepEqual(projected.nodes[0].parameters.batchSweep, config);
    assert.throws(() => normalizeCanvasPlan({ version: 1, steps: [{ ...step, parameters: { batchSweep: { ...config, models: [{ modelId: 'secret', providerId: 'provider' }] } } }], connections: [] }, context), /未配置/);
});

test('Agent and saved Canvas MCP expose the same matrix and MCP can persist a configured node', async () => {
    const workflowId = 'matrix-workflow';
    const nodes = [{ id: 'matrix', type: 'BatchSweep', batchSweep: config }];
    const state = { nodes: new Map(nodes.map(node => [node.id, node])), connections: [], selectedNodes: new Set(['matrix']), models, providers };
    const agent = createPromptAgentCanvasAdapter({ state, getWorkflowId: () => workflowId, serializeNodes: () => nodes });
    const saved = createSavedCanvasDocument({ document: { workflowId, nodes, connections: [] }, revision: 'r1', models, providers });
    const scope = { workflowId, revision: 'r1' };
    const { result } = await saved.dispatch('read_canvas', scope);
    assert.deepEqual(result.nodes[0].parameters, agent.context().nodes[0].parameters);
    assert.deepEqual(result.batchSweepModels, agent.context().batchSweepModels);
    const changed = { ...config, prompts: ['new prompt'] };
    const plan = { version: 1, steps: [{ id: 'edit', nodeId: 'matrix', type: 'BatchSweep', execute: false, parameters: { batchSweep: changed } }] };
    assert.doesNotThrow(() => normalizeCanvasPlan(plan, agent.context(), { mentionedIds: ['matrix'] }));
    const edited = await saved.dispatch('edit_canvas', { ...scope, plan });
    assert.deepEqual(edited.document.nodes[0].batchSweep, changed);
});
