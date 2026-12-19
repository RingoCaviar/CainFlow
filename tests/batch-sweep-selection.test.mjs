import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmBatchSweepSelection, selectedBatchSweepImages, selectedBatchSweepAssets, updateBatchSweepReview } from '../js/features/batch-sweep/batch-sweep-selection.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { hasNodeReusableResult } from '../js/nodes/execution-mode.js';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { normalizeCanvasPlan } from '../js/features/prompt-agent/prompt-agent-canvas-plan.js';

const round = { id: 'round', combinations: [{ results: [{ id: 'a', assetKey: 'media:a' }, { id: 'b', assetKey: 'media:b' }, { id: 'c', assetKey: null }] }], selectedResultIds: [] };

test('agent selection requires an explicit target, a current round and confirmation', () => {
    const node = { id: 'matrix', type: 'BatchSweep', batchSweepRound: round, mediaAssetKeys: ['media:a', 'media:b'] };
    const context = createCanvasContext({ workflowId: 'w', nodes: [node], connections: [] });
    const plan = selection => ({ version: 1, steps: [{ id: 'select', nodeId: 'matrix', type: 'BatchSweep', execute: false,
        parameters: { batchSweepSelection: selection } }] });
    const selection = { roundId: 'round', resultIds: ['b'], confirmed: true };
    assert.throws(() => normalizeCanvasPlan(plan(selection), context), /明确指定目标/);
    const options = { mentionedIds: ['matrix'], message: '确认选择第二张实验图' };
    assert.throws(() => normalizeCanvasPlan(plan({ ...selection, confirmed: false }), context, options), /确认/);
    assert.throws(() => normalizeCanvasPlan(plan({ ...selection, roundId: 'stale' }), context, options), /轮次/);
    assert.deepEqual(normalizeCanvasPlan(plan(selection), context, options).steps[0].parameters.batchSweepSelection, selection);
});

test('confirmed ordered selection is separate from complete results and reversible review marks', () => {
    const reviewed = updateBatchSweepReview(round, 'a', 'rejected');
    assert.deepEqual(reviewed.rejectedResultIds, ['a']);
    const restored = updateBatchSweepReview(reviewed, 'a', 'rejected');
    const confirmed = confirmBatchSweepSelection(restored, { roundId: 'round', resultIds: ['b', 'a'], confirmed: true });
    assert.equal(confirmed.combinations[0].results.length, 3);
    const node = { type: 'BatchSweep', data: { batchSweepRound: confirmed, mediaAssetKeys: ['media:a', 'media:b'] } };
    assert.deepEqual(selectedBatchSweepAssets(node), ['media:b', 'media:a']);
    assert.deepEqual(selectedBatchSweepImages(node, ['image-a', 'image-b']), ['image-b', 'image-a']);
    assert.throws(() => confirmBatchSweepSelection(round, { roundId: 'other', resultIds: ['a'], confirmed: true }), /轮次/);
    assert.throws(() => confirmBatchSweepSelection(round, { roundId: 'round', resultIds: ['c'], confirmed: true }), /结果/);
    assert.throws(() => selectedBatchSweepImages(node, ['image-b']), /缺失/);
    assert.equal(hasNodeReusableResult(node), true);
    assert.equal(hasNodeReusableResult({ ...node, data: { ...node.data, batchSweepRound: round } }), false);
});

test('saved workflow blocks an unconfirmed downstream and passes only the confirmed order through a normal preview', async () => {
    const workflowId = 'selected-round';
    const document = { workflowId, nodes: [{ id: 'matrix', type: 'BatchSweep', batchSweepRound: round, mediaAssetKeys: ['media:a', 'media:b'] },
        { id: 'preview', type: 'ImagePreview' }], connections: [{ id: 'wire', type: 'image', from: { nodeId: 'matrix', port: 'image' }, to: { nodeId: 'preview', port: 'image' } }] };
    const blocked = await executeSavedWorkflow({ document, nodeIds: ['preview'] });
    assert.equal(blocked.outcome, 'paused');
    assert.equal(blocked.nodeResults[0].failureCategory, 'batch_sweep_selection_required');
    const saved = createSavedCanvasDocument({ document, revision: 'r1' });
    const plan = { version: 1, steps: [{ id: 'select', nodeId: 'matrix', type: 'BatchSweep', execute: false,
        parameters: { batchSweepSelection: { roundId: 'round', resultIds: ['b', 'a'], confirmed: true } } }] };
    const rejected = structuredClone(plan);
    rejected.steps[0].parameters.batchSweepSelection.confirmed = false;
    await assert.rejects(() => saved.dispatch('edit_canvas', { workflowId, revision: 'r1', plan: rejected }), /确认/);
    const edit = await saved.dispatch('edit_canvas', { workflowId, revision: 'r1', plan });
    const a = 'data:image/png;base64,AAAA', b = 'data:image/png;base64,BBBB';
    let count = 0;
    const result = await executeSavedWorkflow({ document: edit.document, nodeIds: ['preview'], loadMedia: async key => key === 'media:a' ? a : b,
        saveMedia: async () => `media:preview-${++count}` });
    assert.equal(result.outcome, 'completed', JSON.stringify(result.nodeResults));
    assert.deepEqual(result.nodeResults[0].images, [b, a]);
});
