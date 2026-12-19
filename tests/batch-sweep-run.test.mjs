import test from 'node:test';
import assert from 'node:assert/strict';
import { runBatchSweepRound } from '../js/features/batch-sweep/batch-sweep-runner.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import { estimateSavedWorkflowCost } from '../js/features/execution/workflow-cost-estimate.js';
import { resolveCanvasRunInput } from '../js/features/canvas-mcp/cainflow-app-actions.js';
import { parseAgentAppRequest, runAgentAppRequest } from '../js/features/prompt-agent/prompt-agent-app-actions.js';
import '../js/features/execution/protocols/openai.js';

const config = { models: [{ modelId: 'm', providerId: 'p', axes: {} }], prompts: ['one', 'bad', 'three'], axes: {}, excluded: [] };
const models = [{ id: 'm', taskType: 'image', modelId: 'gpt-image-1', protocol: 'openai', providerIds: ['p'] }];
const providers = [{ id: 'p' }];

test('the Agent command and MCP run scope share round and combination identity validation', async () => {
    const node = { id: 'matrix', name: '矩阵', type: 'BatchSweep', executionMode: 'active', batchSweepRound: { id: 'round', combinations: [{ id: 'failed', status: 'failed' }, { id: 'successful', status: 'completed' }] } };
    const context = { workflowId: 'batch', nodes: [node], summary: { selectedIds: [] } };
    const scope = { targetNodeId: 'matrix', batchSweepRetry: { roundId: 'round', combinationIds: ['failed'] } };
    const request = parseAgentAppRequest('重试实验 「矩阵」 组合 failed');
    const dispatched = [];
    await runAgentAppRequest(request, { dispatch: async (method, args) => { dispatched.push({ method, input: resolveCanvasRunInput(context, args) }); return { started: true }; } }, { context });
    assert.deepEqual(dispatched, [{ method: 'run_canvas', input: { mode: 'target-node', ...scope } }]);
    assert.throws(() => resolveCanvasRunInput(context, { ...scope, batchSweepRetry: { roundId: 'old' } }), /轮次/);
    assert.throws(() => resolveCanvasRunInput(context, { ...scope, batchSweepRetry: { roundId: 'round', combinationIds: ['successful'] } }), /尚未完成/);
    assert.throws(() => resolveCanvasRunInput({ ...context, nodes: [{ ...node, executionMode: 'freeze' }] }, scope), /锁定/);
});

test('batch round keeps independent failure positions and publishes each successful combination', async () => {
    const updates = [];
    const result = await runBatchSweepRound(config, { models, providers, references: ['ref'],
        execute: async (combination, publish) => {
            if (combination.prompt === 'bad') throw new Error('provider failure');
            await publish({ assetKey: `media:${combination.prompt}` });
        }, onUpdate: round => updates.push(structuredClone(round)) });
    assert.deepEqual(result.combinations.map(item => [item.status, item.results.map(image => image.assetKey)]), [
        ['completed', ['media:one']], ['failed', [null]], ['completed', ['media:three']]
    ]);
    assert.equal(updates.some(round => round.combinations.some(combination => combination.results.length)), true);
    assert.deepEqual(result.config, config);
    assert.deepEqual(result.selectedResultIds, []);
});

test('cancelled combinations can continue the same round without rerunning successful positions', async () => {
    const controller = new AbortController();
    const expanded = { ...config, prompts: Array.from({ length: 9 }, (_, index) => `prompt ${index}`) };
    const dispatched = [];
    const first = await runBatchSweepRound(expanded, { models, providers, signal: controller.signal,
        execute: async (combination, publish) => {
            dispatched.push(combination.id);
            await publish({ assetKey: `media:${combination.prompt}`, requestIndex: 0 });
            controller.abort();
        } });
    assert.ok(dispatched.length < first.combinations.length);
    assert.ok(first.combinations.some(item => item.status === 'cancelled'));
    assert.ok(first.combinations.every(item => item.results.length));
    const pending = first.combinations.filter(item => item.status === 'cancelled').map(item => item.id);
    const continuedIds = [];
    const next = await runBatchSweepRound({ ...expanded, prompts: ['changed'] }, { models, providers, existingRound: first, retry: { roundId: first.id },
        execute: async (combination, publish) => { continuedIds.push(combination.id); await publish({ assetKey: `media:${combination.prompt}`, requestIndex: 0 }); } });
    assert.deepEqual(continuedIds, pending);
    assert.equal(next.id, first.id);
    assert.ok(next.combinations.every(item => item.status === 'completed'));
});

test('saved batch execution confirms costs, dispatches each combination, and retains successful media', async () => {
    const document = { workflowId: 'batch', nodes: [{ id: 'matrix', type: 'BatchSweep', batchSweep: config }], connections: [] };
    const configured = [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'fixture', protocol: 'openai' }];
    const estimate = estimateSavedWorkflowCost(document, models, configured, { mode: 'all' });
    const prompts = [], approvals = [];
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5E8AAAAASUVORK5CYII=';
    let images = 0;
    const run = await executeSavedWorkflow({ document, models, providers: configured, authorizeCost: async estimate => { approvals.push(estimate.calls); return true; },
        requestProvider: async ({ body }) => {
            const prompt = JSON.parse(body).prompt; prompts.push(prompt);
            return prompt === 'bad' ? Response.json({ error: 'failed' }, { status: 500 }) : Response.json({ data: [{ b64_json: pixel }] });
        }, saveMedia: async () => `media:image-${++images}` });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(approvals, [3]);
    assert.equal(prompts.length, estimate.calls);
    const round = run.document.nodes[0].batchSweepRound;
    assert.deepEqual(round.combinations.map(item => item.status), ['completed', 'failed', 'completed']);
    assert.equal(run.document.nodes[0].mediaAssetKeys.length, 2);
    assert.deepEqual(round.selectedResultIds, []);
    round.selectedResultIds = [round.combinations[0].results[0].id];
    round.starredResultIds = [...round.selectedResultIds];
    run.document.nodes[0].batchSweep = { ...config, prompts: ['new prompt'] };
    const retry = { roundId: round.id, combinationIds: [round.combinations[1].id] };
    const retryCalls = [], retryApprovals = [];
    const continued = await executeSavedWorkflow({ document: run.document, models, providers: configured, targetNodeId: 'matrix', batchSweepRetry: retry,
        loadMedia: async () => `data:image/png;base64,${pixel}`, authorizeCost: async value => { retryApprovals.push(value.calls); return true; },
        requestProvider: async ({ body }) => { retryCalls.push(JSON.parse(body).prompt); return Response.json({ data: [{ b64_json: pixel }] }); },
        saveMedia: async () => `media:image-${++images}` });
    assert.equal(continued.outcome, 'completed');
    assert.deepEqual(retryCalls, ['bad']);
    assert.deepEqual(retryApprovals, [1]);
    const recovered = continued.document.nodes[0].batchSweepRound;
    assert.equal(recovered.id, round.id);
    assert.deepEqual(recovered.selectedResultIds, round.selectedResultIds);
    assert.deepEqual(recovered.starredResultIds, round.starredResultIds);
    assert.deepEqual(recovered.combinations.map(item => item.status), ['completed', 'completed', 'completed']);
    assert.equal(recovered.combinations[1].results[0].id, round.combinations[1].results[0].id);
    assert.equal(recovered.combinations[0].results[0].assetKey, round.combinations[0].results[0].assetKey);
    await assert.rejects(() => executeSavedWorkflow({ document: continued.document, models, providers: configured, targetNodeId: 'matrix', batchSweepRetry: retry }), /尚未完成/);
});

test('connected prompt batches are not subject to the reference image count limit', async () => {
    const prompts = Array.from({ length: 65 }, (_, index) => `prompt ${index}`);
    const document = { workflowId: 'batch-text', nodes: [
        { id: 'split', type: 'TextSplit', text: prompts.join('\n'), delimiter: '\n', mergeOutputEnabled: true },
        { id: 'matrix', type: 'BatchSweep', batchSweep: { ...config, prompts: [] } }
    ], connections: [{ id: 'text-axis', type: 'text', from: { nodeId: 'split', port: 'text' }, to: { nodeId: 'matrix', port: 'prompt' } }] };
    const configured = [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'fixture', protocol: 'openai' }];
    const calls = [];
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5E8AAAAASUVORK5CYII=';
    const run = await executeSavedWorkflow({ document, models, providers: configured,
        requestProvider: async ({ body }) => { calls.push(JSON.parse(body).prompt); return Response.json({ data: [{ b64_json: pixel }] }); },
        saveMedia: async () => 'media:result' });
    assert.equal(run.outcome, 'completed', JSON.stringify(run.nodeResults));
    assert.deepEqual(calls, prompts);
});
