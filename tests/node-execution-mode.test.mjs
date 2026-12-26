import test from 'node:test';
import assert from 'node:assert/strict';
import {
    NODE_EXECUTION_MODES,
    normalizeNodeExecutionMode,
    getExecutionModeForCopy,
    supportsNodeBypass,
    supportsNodeFreeze,
    canEnableNodeBypass,
    canEnableNodeFreeze,
    resolveBypassUpstreamEdge,
    computeFreezePrunedNodeIds
} from '../js/nodes/execution-mode.js';
import { resolveWorkflowExecutionPlan } from '../js/features/execution/workflow-execution-plan.js';
import { getIncludedAutoSaveNodeIds } from '../js/features/execution/generation-save-targets.js';

test('legacy workflow migration and copy semantics for executionMode', () => {
    assert.equal(normalizeNodeExecutionMode({ type: 'ImageGenerate' }), NODE_EXECUTION_MODES.ACTIVE);
    assert.equal(normalizeNodeExecutionMode({ type: 'ImageGenerate', enabled: false }), NODE_EXECUTION_MODES.DISABLED);
    assert.equal(normalizeNodeExecutionMode({ type: 'TextChat', fixed: true }), NODE_EXECUTION_MODES.FREEZE);
    assert.equal(normalizeNodeExecutionMode({ type: 'TextChat', data: { fixed: true } }), NODE_EXECUTION_MODES.FREEZE);
    assert.equal(normalizeNodeExecutionMode({ type: 'ImageResize', executionMode: 'bypass', enabled: true }), NODE_EXECUTION_MODES.BYPASS);
    assert.equal(normalizeNodeExecutionMode({ type: 'ImageResize', executionMode: 'freeze', enabled: true }), NODE_EXECUTION_MODES.FREEZE);

    assert.equal(getExecutionModeForCopy({ executionMode: 'bypass' }), 'bypass');
    assert.equal(getExecutionModeForCopy({ executionMode: 'freeze' }), 'active');
    assert.equal(getExecutionModeForCopy({ executionMode: 'disabled' }), 'disabled');
    assert.equal(getExecutionModeForCopy({ executionMode: 'active' }), 'active');
});

test('bypass registry matches ADR-0028 supported and unsupported node types', () => {
    const supported = [
        'ColorReset', 'ImageResize', 'ImagePreview', 'ImageSave', 'ProductRetouch', 'Text',
        'ImageGenerate', 'TextChat', 'ImageCompare', 'ImageMerge', 'TextMerge', 'ECommerceImageSet', 'ArkInference'
    ];
    const unsupported = [
        'ImageImport', 'CustomParams', 'VisualStyle', 'CameraControl', 'VideoGenerate', 'TextSplit'
    ];
    for (const type of supported) {
        assert.equal(supportsNodeBypass(type), true, `${type} should support bypass`);
        assert.equal(canEnableNodeBypass({ type }).ok, true);
    }
    for (const type of unsupported) {
        assert.equal(supportsNodeBypass(type), false, `${type} should not support bypass`);
        const check = canEnableNodeBypass({ type });
        assert.equal(check.ok, false);
        assert.match(check.reason, /停用/);
    }
});

test('chained bypass resolution traverses multiple bypassed nodes and stops on disabled or empty', () => {
    const nodes = new Map([
        ['src', { id: 'src', type: 'ImageImport', executionMode: 'active', enabled: true }],
        ['b1', { id: 'b1', type: 'ColorReset', executionMode: 'bypass', enabled: true }],
        ['b2', { id: 'b2', type: 'ImageResize', executionMode: 'bypass', enabled: true }],
        ['b3', { id: 'b3', type: 'ImageGenerate', executionMode: 'bypass', enabled: true }],
        ['off', { id: 'off', type: 'ImageImport', executionMode: 'disabled', enabled: false }],
        ['bOff', { id: 'bOff', type: 'ImageResize', executionMode: 'bypass', enabled: true }],
        ['bEmpty', { id: 'bEmpty', type: 'ImageResize', executionMode: 'bypass', enabled: true }]
    ]);
    const connections = [
        { id: 'c1', from: { nodeId: 'src', port: 'image' }, to: { nodeId: 'b1', port: 'image' } },
        { id: 'c2', from: { nodeId: 'b1', port: 'image' }, to: { nodeId: 'b2', port: 'image' } },
        { id: 'c3', from: { nodeId: 'b2', port: 'image' }, to: { nodeId: 'b3', port: 'referenceImages' } },
        { id: 'c4', from: { nodeId: 'off', port: 'image' }, to: { nodeId: 'bOff', port: 'image' } }
    ];
    const state = { nodes, connections };

    const resolved = resolveBypassUpstreamEdge(state, nodes.get('b3'), 'image');
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.node.id, 'src');
    assert.equal(resolved.port, 'image');
    assert.deepEqual(resolved.chain, ['b3', 'b2', 'b1']);

    const disabledRes = resolveBypassUpstreamEdge(state, nodes.get('bOff'), 'image');
    assert.equal(disabledRes.status, 'disabled');
    assert.equal(disabledRes.node.id, 'off');

    const emptyRes = resolveBypassUpstreamEdge(state, nodes.get('bEmpty'), 'image');
    assert.equal(emptyRes.status, 'empty');
});

test('freeze eligibility rejects static sources and nodes without succeeded results', () => {
    assert.equal(canEnableNodeFreeze({ type: 'TextChat', isSucceeded: true, data: { lastText: '已保存的对话' } }).ok, true);
    for (const type of ['VideoGenerate', 'ImageSave']) {
        assert.equal(canEnableNodeFreeze({ type, isSucceeded: true, data: { video: { url: 'https://example.test/example.mp4' } } }).ok, true);
        assert.equal(canEnableNodeFreeze({ type, isSucceeded: true, data: { video: { id: 'pending' } } }).ok, false);
    }
    assert.equal(supportsNodeFreeze('ImageImport'), false);
    assert.equal(supportsNodeFreeze('CustomParams'), false);
    assert.equal(supportsNodeFreeze('ImageGenerate'), true);
    assert.equal(supportsNodeFreeze('TextChat'), true);

    assert.equal(canEnableNodeFreeze({ type: 'ImageImport' }).ok, false);
    const noResult = canEnableNodeFreeze({ type: 'ImageGenerate', isSucceeded: false, data: {} });
    assert.equal(noResult.ok, false);
    assert.match(noResult.reason, /需先运行产出结果/);

    const withImage = canEnableNodeFreeze({ type: 'ImageGenerate', isSucceeded: true, data: { image: 'data:image/png;base64,AA==' } });
    assert.equal(withImage.ok, true);

    const withText = canEnableNodeFreeze({ type: 'TextChat', isSucceeded: true, data: { text: 'hello' } });
    assert.equal(withText.ok, true);

    const failedWithStaleMedia = canEnableNodeFreeze({ type: 'ImageGenerate', isSucceeded: false, isFailed: true, data: { image: 'data:image/png;base64,AA==' } });
    assert.equal(failedWithStaleMedia.ok, false, 'failed node with stale media cannot be frozen');
});

test('ImageSave bypass supports both image and video passthrough', () => {
    const nodes = new Map([
        ['vid', { id: 'vid', type: 'VideoGenerate', executionMode: 'active', enabled: true }],
        ['save', { id: 'save', type: 'ImageSave', executionMode: 'bypass', enabled: true }]
    ]);
    const connections = [
        { id: 'v1', from: { nodeId: 'vid', port: 'video' }, to: { nodeId: 'save', port: 'video' } }
    ];
    const resolved = resolveBypassUpstreamEdge({ nodes, connections }, nodes.get('save'), 'video');
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.node.id, 'vid');
    assert.equal(resolved.port, 'video');
});

test('workflow execution plan prunes freeze-only upstream branches and skips bypassed ImageSave auto-save', () => {
    const nodes = new Map([
        ['srcOnlyFrozen', { id: 'srcOnlyFrozen', type: 'ImageImport', executionMode: 'active', enabled: true }],
        ['sharedSrc', { id: 'sharedSrc', type: 'Text', executionMode: 'active', enabled: true }],
        ['frozenGen', { id: 'frozenGen', type: 'ImageGenerate', executionMode: 'freeze', enabled: true, isSucceeded: true, data: { image: 'data:image/png;base64,AA==' } }],
        ['activeDownstream', { id: 'activeDownstream', type: 'ImageResize', executionMode: 'active', enabled: true }],
        ['activeSide', { id: 'activeSide', type: 'TextChat', executionMode: 'active', enabled: true }],
        ['bypassSave', { id: 'bypassSave', type: 'ImageSave', executionMode: 'bypass', enabled: true, autoAddedForGeneration: true }]
    ]);
    const connections = [
        { id: 'e1', from: { nodeId: 'srcOnlyFrozen', port: 'image' }, to: { nodeId: 'frozenGen', port: 'referenceImages' } },
        { id: 'e2', from: { nodeId: 'sharedSrc', port: 'text' }, to: { nodeId: 'frozenGen', port: 'prompt' } },
        { id: 'e3', from: { nodeId: 'sharedSrc', port: 'text' }, to: { nodeId: 'activeSide', port: 'prompt' } },
        { id: 'e4', from: { nodeId: 'frozenGen', port: 'image' }, to: { nodeId: 'activeDownstream', port: 'image' } },
        { id: 'e5', from: { nodeId: 'frozenGen', port: 'image' }, to: { nodeId: 'bypassSave', port: 'image' } }
    ];
    const state = { nodes, connections };

    const pruned = computeFreezePrunedNodeIds(nodes, connections);
    assert.equal(pruned.has('srcOnlyFrozen'), true, 'exclusive upstream of frozen node is pruned');
    assert.equal(pruned.has('sharedSrc'), false, 'shared upstream feeding activeSide is NOT pruned');

    const fullPlan = resolveWorkflowExecutionPlan(state, { mode: 'all' });
    assert.equal(fullPlan.scopeNodeSet.has('srcOnlyFrozen'), false, 'pruned upstream removed from full execution scope');
    assert.equal(fullPlan.scopeNodeSet.has('sharedSrc'), true);
    assert.equal(fullPlan.scopeNodeSet.has('frozenGen'), true);
    assert.equal(fullPlan.scopeNodeSet.has('activeDownstream'), true);

    const targetPlan = resolveWorkflowExecutionPlan(state, { mode: 'target-node', targetNodeId: 'activeDownstream' });
    assert.equal(targetPlan.scopeNodeSet.has('srcOnlyFrozen'), false, 'target-node run stops at frozen node');
    assert.equal(targetPlan.scopeNodeSet.has('sharedSrc'), false, 'target-node run does not pull upstream of frozen node');
    assert.equal(targetPlan.scopeNodeSet.has('frozenGen'), true);

    const autoSaves = getIncludedAutoSaveNodeIds(state, new Set(['frozenGen']), ['bypassSave']);
    assert.deepEqual(autoSaves, [], 'bypassed ImageSave is excluded from auto-save');
});
