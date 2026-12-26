import test from 'node:test';
import assert from 'node:assert/strict';
import { getModelConfigurationIssue, getNodeModelConfigurationIssue } from '../js/features/execution/model-configuration-readiness.js';
import { resolveWorkflowExecutionPlan } from '../js/features/execution/workflow-execution-plan.js';
import { createWorkflowRunnerApi } from '../js/features/execution/workflow-runner.js';
import { resolveWorkflowModelReferences } from '../js/features/persistence/workflow-model-resolver.js';
import '../js/features/execution/protocols/seedream.js';

const provider = { id: 'p', endpoint: 'http://127.0.0.1:8000/v1', modelAccess: {
    targets: ['generations', 'edits'].map(path => ({ url: 'http://127.0.0.1:8000/v1/images/' + path,
        operation: 'create', protocolId: 'openai', version: 1, authMethod: 'bearer' }))
} };
const model = { id: 'image', modelId: 'local-image', protocol: 'openai', taskType: 'image', providerIds: ['p'],
    providerId: 'p', providerModelId: 'local-image', protocolId: 'openai' };

test('preflight rejects an unpublished protocol for model IDs, aliases and inference endpoints', () => {
    for (const modelId of ['doubao-seedream-5-0-260128', 'ep-20261211-custom', 'custom-image-alias']) {
        const issue = getModelConfigurationIssue({
            model: { ...model, protocolId: 'seedream', protocol: 'seedream', modelId }, providers: [provider], taskType: 'image'
        });
        assert.equal(issue.target.field, 'protocol', modelId);
    }
});

test('imported Ark inference nodes preserve their opaque ID mapping but require a published binding to run', () => {
    const node = { id: 'n', type: 'ArkInference', apiConfigId: 'ep-reused', providerId: 'p' };
    const inference = { id: 'embedding', providerIds: ['p'], modelId: 'ep-reused', protocol: 'ark-text-embedding', taskType: 'inference' };
    const state = { models: [{ ...model, modelId: 'ep-reused' }, inference], providers: [provider] };
    const resolved = resolveWorkflowModelReferences({ nodes: [node] }, state);
    assert.equal(resolved.nodes[0].apiConfigId, 'embedding');
    assert.equal(getNodeModelConfigurationIssue({ state, node: resolved.nodes[0] }).target.field, 'providerIds');
});

test('configuration checks identify a repairable field and require a grant for local providers', () => {
    assert.equal(getModelConfigurationIssue({ model, providers: [provider], taskType: 'image' }), null);
    assert.equal(getModelConfigurationIssue({ model: { ...model, modelId: '' }, providers: [provider], taskType: 'image' }).target.field, 'modelId');
    assert.equal(getModelConfigurationIssue({ model: { ...model, protocol: 'removed-format', protocolId: 'removed-format' }, providers: [provider], taskType: 'image' }).target.field, 'protocol');
    assert.equal(getModelConfigurationIssue({ model, providers: [], taskType: 'image' }).target.field, 'providerIds');
    const unapproved = { ...provider, modelAccess: undefined, apikey: 'obsolete' };
    assert.ok(getModelConfigurationIssue({ model, providers: [unapproved], taskType: 'image' }));
    assert.deepEqual(getModelConfigurationIssue({ model, providers: [{ ...provider, endpoint: '' }], taskType: 'image' }).target, { providerId: 'p', field: 'endpoint' });
});

test('browsing a provider requires an explicit, usable image selection or offers the relevant repair', () => {
    const node = { id: 'n', type: 'ImageGenerate', providerId: provider.id, apiConfigId: '' };
    const issue = (models, site = provider, selection = node) => getNodeModelConfigurationIssue({
        state: { models, providers: [site] }, node: selection
    });
    assert.equal(issue([model]).message, '请选择这家供应商的模型');
    assert.ok(issue([model], provider, { ...node, providerId: '' }).selectModel);
    assert.match(issue([]).message, /添加生图模型/);
    assert.match(issue([{ ...model, protocolId: '' }]).message, /生图协议/);
    assert.match(issue([model], { ...provider, modelAccess: undefined }).message, /授权/);
    const selected = { ...node, apiConfigId: 'image' };
    assert.equal(issue([model], provider, selected), null);
    assert.match(issue([], provider, selected).message, /失效/);
    assert.ok(issue([{ ...model, providerIds: ['p', 'other'] }], provider, selected).selectModel);
    assert.ok(issue([model], provider, { ...selected, providerId: 'other' }).selectModel);
    assert.ok(issue([model], provider, { ...node, providerId: 'other' }).selectModel);
    assert.ok(issue([model, { ...model, id: 'duplicate' }], provider, selected).selectModel);
    assert.ok(issue([model, { ...model, id: 'duplicate' }]).selectModel);
    assert.ok(issue([model, { ...model, id: 'duplicate' }]).message.includes('归属'));
    assert.ok(issue([{ ...model, protocolId: '' }], provider, selected));
    assert.ok(issue([model], { ...provider, modelAccess: undefined }, selected));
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
