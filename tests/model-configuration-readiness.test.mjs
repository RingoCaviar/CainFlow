import test from 'node:test';
import assert from 'node:assert/strict';
import { getModelConfigurationIssue, getNodeModelConfigurationIssue } from '../js/features/execution/model-configuration-readiness.js';
import { resolveWorkflowExecutionPlan } from '../js/features/execution/workflow-execution-plan.js';
import { createWorkflowRunnerApi } from '../js/features/execution/workflow-runner.js';
import { resolveWorkflowModelReferences } from '../js/features/persistence/workflow-model-resolver.js';
import '../js/features/execution/protocols/seedream.js';

const provider = { id: 'p', endpoint: 'http://127.0.0.1:8000/v1', apikey: '' };
const model = { id: 'image', modelId: 'local-image', protocol: 'openai', taskType: 'image', providerIds: ['p'] };

test('Seedream preflight accepts model IDs, aliases and inference endpoints without a known preset', () => {
    for (const modelId of ['doubao-seedream-5-0-260128', 'ep-20261211-custom', 'custom-image-alias']) {
        assert.equal(getModelConfigurationIssue({
            model: { ...model, taskType: undefined, protocol: 'seedream', modelId }, providers: [provider], taskType: 'image'
        }), null, modelId);
    }
});

test('imported Ark inference nodes remap opaque IDs to their configured inference model', () => {
    const node = { id: 'n', type: 'ArkInference', apiConfigId: 'ep-reused', providerId: 'p' };
    const inference = { ...model, id: 'embedding', modelId: 'ep-reused', protocol: 'ark-text-embedding', taskType: 'inference' };
    const state = { models: [{ ...model, modelId: 'ep-reused' }, inference], providers: [provider] };
    const resolved = resolveWorkflowModelReferences({ nodes: [node] }, state);
    assert.equal(resolved.nodes[0].apiConfigId, 'embedding');
    assert.equal(getNodeModelConfigurationIssue({ state, node: resolved.nodes[0] }), null);
});

test('configuration checks identify a repairable field without requiring credentials for local providers', () => {
    assert.equal(getModelConfigurationIssue({ model, providers: [provider], taskType: 'image' }), null);
    assert.equal(getModelConfigurationIssue({ model: { ...model, modelId: '' }, providers: [provider], taskType: 'image' }).target.field, 'modelId');
    assert.equal(getModelConfigurationIssue({ model: { ...model, protocol: 'removed-format' }, providers: [provider], taskType: 'image' }).target.field, 'protocol');
    assert.equal(getModelConfigurationIssue({ model, providers: [], taskType: 'image' }).target.field, 'providerIds');
    assert.deepEqual(getModelConfigurationIssue({ model, providers: [{ ...provider, endpoint: '' }], taskType: 'image' }).target, { providerId: 'p', field: 'endpoint' });
});

test('node configuration follows the visible model choice and ignores disabled nodes', () => {
    const node = { id: 'n', type: 'ImageGenerate', apiConfigId: 'image' };
    const state = { models: [model], providers: [provider] };
    assert.ok(getNodeModelConfigurationIssue({ state, node, documentRef: { getElementById: () => ({ value: '' }) } }));
    assert.equal(getNodeModelConfigurationIssue({ state, node: { ...node, enabled: false } }), null);
});

test('preflight preserves image results and skips reused fixed text while validating an explicit rerun', async () => {
    const fixed = { id: 'fixed', type: 'TextChat', enabled: true, isSucceeded: true, data: { text: 'cached prompt' } };
    const target = { id: 'target', type: 'ImageGenerate', enabled: true, data: { prompt: 'draft', imageList: ['retained-result'] } };
    const state = { nodes: new Map([[fixed.id, fixed], [target.id, target]]), models: [], providers: [],
        connections: [{ from: { nodeId: fixed.id, port: 'text' }, to: { nodeId: target.id, port: 'prompt' } }] };
    const documentRef = { getElementById: id => id === 'fixed-fixed' ? { checked: true } : null,
        defaultView: { requestAnimationFrame: callback => callback() } };
    const runner = createWorkflowRunnerApi({ state, nodeConfigs: {}, documentRef, confirmRef: () => true,
        normalizeRunOptions: input => input || {},
        resolveExecutionPlan: input => resolveWorkflowExecutionPlan(state, input, { isFixedTextChatWithCachedResult: node => node === fixed }),
        showToast: () => {} });
    const downstream = await runner.runWorkflow({ mode: 'target-node', targetNodeId: 'target' });
    assert.equal(downstream.nodeId, 'target', 'cached upstream does not require a model request');
    assert.equal(downstream.reason, 'incomplete-model-configuration');
    assert.deepEqual(target.data.imageList, ['retained-result']);
    const rerun = await runner.runWorkflow({ mode: 'target-node', targetNodeId: 'fixed' });
    assert.equal(rerun.nodeId, 'fixed', 'explicitly rerunning a cached node still requires configuration');
    assert.equal(rerun.reason, 'incomplete-model-configuration');
});
