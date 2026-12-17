import test from 'node:test';
import assert from 'node:assert/strict';
import {
    deriveExecutionVisualGraph,
    NODE_VISUAL_STATES,
    EDGE_VISUAL_STATES
} from '../js/canvas/execution-visual-state.js';

test('derives all Variant B node and edge visual states including freeze pruning, bypass bridge, and error cascade blocking', () => {
    const nodes = new Map([
        ['srcPruned', { id: 'srcPruned', type: 'ImageImport', executionMode: 'active', enabled: true, isSucceeded: true }],
        ['frozenNode', { id: 'frozenNode', type: 'ImageGenerate', executionMode: 'freeze', enabled: true, isSucceeded: true }],
        ['runningNode', { id: 'runningNode', type: 'ImageResize', executionMode: 'active', enabled: true }],
        ['bypassNode', { id: 'bypassNode', type: 'ColorReset', executionMode: 'bypass', enabled: true }],
        ['queuedNode', { id: 'queuedNode', type: 'ImagePreview', executionMode: 'active', enabled: true }],
        ['errorNode', { id: 'errorNode', type: 'TextChat', executionMode: 'active', enabled: true, isFailed: true }],
        ['blockedNode', { id: 'blockedNode', type: 'Text', executionMode: 'active', enabled: true }],
        ['disabledNode', { id: 'disabledNode', type: 'Text', executionMode: 'disabled', enabled: false }]
    ]);
    const connections = [
        { id: 'e_pruned', from: { nodeId: 'srcPruned', port: 'image' }, to: { nodeId: 'frozenNode', port: 'referenceImages' } },
        { id: 'e_freeze_reuse', from: { nodeId: 'frozenNode', port: 'image' }, to: { nodeId: 'runningNode', port: 'image' } },
        { id: 'e_bypass_in', from: { nodeId: 'runningNode', port: 'image' }, to: { nodeId: 'bypassNode', port: 'image' } },
        { id: 'e_bypass_out', from: { nodeId: 'bypassNode', port: 'image' }, to: { nodeId: 'queuedNode', port: 'image' } },
        { id: 'e_err_block', from: { nodeId: 'errorNode', port: 'text' }, to: { nodeId: 'blockedNode', port: 'text' } },
        { id: 'e_err_disabled', from: { nodeId: 'errorNode', port: 'text' }, to: { nodeId: 'disabledNode', port: 'text' } }
    ];

    const result = deriveExecutionVisualGraph(nodes, connections, {
        runningNodeIds: new Set(['runningNode']),
        queuedNodeIds: new Set(['queuedNode']),
        failedNodeIds: new Set(['errorNode'])
    });

    assert.equal(result.nodeVisualStates.get('srcPruned'), NODE_VISUAL_STATES.PRUNED);
    assert.equal(result.nodeVisualStates.get('frozenNode'), NODE_VISUAL_STATES.FREEZE);
    assert.equal(result.nodeVisualStates.get('runningNode'), NODE_VISUAL_STATES.RUNNING);
    assert.equal(result.nodeVisualStates.get('bypassNode'), NODE_VISUAL_STATES.BYPASS);
    assert.equal(result.nodeVisualStates.get('queuedNode'), NODE_VISUAL_STATES.QUEUED);
    assert.equal(result.nodeVisualStates.get('errorNode'), NODE_VISUAL_STATES.ERROR);
    assert.equal(result.nodeVisualStates.get('blockedNode'), NODE_VISUAL_STATES.BLOCKED);
    assert.equal(result.nodeVisualStates.get('disabledNode'), NODE_VISUAL_STATES.DISABLED);

    assert.equal(result.edgeVisualStates.get('e_pruned'), EDGE_VISUAL_STATES.PRUNED);
    assert.equal(result.edgeVisualStates.get('e_freeze_reuse'), EDGE_VISUAL_STATES.FREEZE_REUSE);
    assert.equal(result.edgeVisualStates.get('e_bypass_in'), EDGE_VISUAL_STATES.BYPASS);
    assert.equal(result.edgeVisualStates.get('e_bypass_out'), EDGE_VISUAL_STATES.BYPASS);
    assert.equal(result.edgeVisualStates.get('e_err_block'), EDGE_VISUAL_STATES.BLOCKED);
    assert.equal(result.edgeVisualStates.get('e_err_disabled'), EDGE_VISUAL_STATES.DISABLED);

    assert.deepEqual(result.bypassBridges, [{ nodeId: 'bypassNode', active: false }]);
});

test('chained bypass propagates active running state upstream and runStatus waiting resolves to queued', () => {
    const nodes = new Map([
        ['a', { id: 'a', type: 'ImageImport', executionMode: 'active', enabled: true }],
        ['b', { id: 'b', type: 'ColorReset', executionMode: 'bypass', enabled: true }],
        ['c', { id: 'c', type: 'ImageResize', executionMode: 'bypass', enabled: true }],
        ['d', { id: 'd', type: 'ImagePreview', executionMode: 'active', enabled: true }],
        ['w', { id: 'w', type: 'ImageResize', executionMode: 'active', enabled: true, runStatus: 'waiting' }]
    ]);
    const connections = [
        { id: 'c1', from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'b', port: 'image' } },
        { id: 'c2', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'c', port: 'image' } },
        { id: 'c3', from: { nodeId: 'c', port: 'image' }, to: { nodeId: 'd', port: 'image' } }
    ];
    const result = deriveExecutionVisualGraph(nodes, connections, { runningNodeIds: new Set(['d', 'w']) });
    assert.equal(result.nodeVisualStates.get('w'), NODE_VISUAL_STATES.QUEUED, 'waiting node resolves to queued even when in runningNodeIds');
    assert.deepEqual(result.bypassBridges, [
        { nodeId: 'b', active: true },
        { nodeId: 'c', active: true }
    ]);
});
