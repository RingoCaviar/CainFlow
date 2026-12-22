import test from 'node:test';
import assert from 'node:assert/strict';
import { previewCutover, commitCutover } from '../js/features/settings/model-cutover.js';
import { restoreTextDraft } from '../js/features/model-api/index.js';
import { resolveWorkflowModelReferences } from '../js/features/persistence/workflow-model-resolver.js';
import { createChatRequestPlan } from '../js/features/execution/chat-request-plan.js';

const fixture = () => ({
    providers: [{ id: 'p', type: 'openai', endpoint: 'https://relay.invalid', apikey: 'secret-1' }],
    models: [{ id: 'm', providerIds: ['p'], taskType: 'chat', protocol: 'openai', modelId: 'Alias' },
        { id: 'img', providerIds: ['p'], taskType: 'image', protocol: 'openai', modelId: 'Image' },
        { id: 'bad', providerIds: ['p'], taskType: 'chat', protocol: 'unknown', modelId: 'Unknown' }],
    history: [{ answer: 'unchanged' }]
});
const list = p => p.endpoint + '/v1/models';
const bridge = async ({ data }) => ({ result: data.targets.map((target, i) => ({ version: i + 1 })) });
test('legacy thinking hints are read once during migration, never from a new upstream alias', () => {
    const state = fixture();
    state.providers[0].endpoint = 'https://api.openai.com';
    state.models[0].modelId = 'o3-2025-04-16';
    const plan = previewCutover(state, list);
    const deployment = plan.models[0].modelApi.catalog.deployments[0];
    assert.deepEqual(deployment.capabilities['reasoning.effort'], { status: 'supported', enum: ['low', 'medium', 'high'] });
    assert.equal(deployment.upstreamModelId, 'o3-2025-04-16');
    state.models[0].modelId = 'gpt-4o';
    assert.deepEqual(deployment.capabilities['reasoning.effort'].enum, ['low', 'medium', 'high']);
    assert.equal(previewCutover(state, list).models[0].modelApi.catalog.deployments[0].capabilities['reasoning.effort'], undefined);
});

test('cutover isolates repairs, keeps a keyless backup and survives interrupted session commit', async () => {
    const state = fixture(), plan = previewCutover(state, list);
    assert.doesNotMatch(JSON.stringify(plan), /secret-1/);
    assert.ok(plan.batches[0].targets.some(t => t.operation === 'create' && t.url.endsWith('/images/edits')));
    await assert.rejects(commitCutover(state, plan, bridge, () => false));
    assert.deepEqual(JSON.parse(JSON.stringify(state)), fixture());
    const repairs = await commitCutover(state, plan, bridge, () => true);
    assert.ok(repairs.some(r => r.modelId === 'bad'));
    assert.doesNotMatch(JSON.stringify(state), /secret-1/);
    assert.deepEqual(state.history, fixture().history);
    const before = JSON.stringify(state);
    await commitCutover(state, previewCutover(state, list), bridge, () => true);
    assert.equal(JSON.stringify(state), before);
    const request = () => createChatRequestPlan({ model: state.models[0], provider: state.providers[0],
        messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(request().requestBody.model, 'Alias');
    state.providers[0].endpoint = 'https://changed.invalid';
    assert.throws(request, /重新授权/);
});
test('an unavailable credential store or modified plan leaves the old session intact', async () => {
    const state = fixture();
    const plan = previewCutover(state, list);
    await assert.rejects(commitCutover(state, plan, async () => ({ error: { code: 'storage_failed' } }), assert.fail),
        /storage_failed/);
    assert.deepEqual(state, fixture());
    plan.batches[0].targets[0].url = 'https://other.invalid';
    await assert.rejects(commitCutover(state, plan, assert.fail, assert.fail), /重新预检/);
    assert.deepEqual(state, fixture());
});

test('recovery rechecks the source, restores deleted bindings, and stops on damaged backups or stale previews', async () => {
    const state = fixture();
    await commitCutover(state, previewCutover(state, list), bridge, () => true);
    state.models.shift();
    const recovery = previewCutover(state, list, '', true);
    assert.equal(state.models.length, 2);
    assert.equal(recovery.models.at(-1).modelApi.bindings.p.deploymentId, 'legacy/m/p');
    state.providers[0].endpoint = 'https://different.invalid';
    await assert.rejects(commitCutover(state, recovery, assert.fail, assert.fail), /重新预检/);
    state.modelMigration.backup = { schemaVersion: 99 };
    assert.throws(() => previewCutover(state, list, '', true), /备份无效/);
});

test('lazy workflow read keeps stale provider and unchanged source, converts zero and false', async () => {
    const state = fixture();
    await commitCutover(state, previewCutover(state, list), bridge, () => true);
    const node = { type: 'TextChat', apiConfigId: 'm', providerId: 'gone', temperature: 0, enable_thinking: false };
    const resolved = resolveWorkflowModelReferences({ nodes: [node] }, state);
    assert.equal(resolved.nodes[0].providerId, 'gone');
    assert.equal(resolved.missingProviders.length, 1);
    const restored = restoreTextDraft({ ...node, providerId: 'p' }, state.models);
    assert.deepEqual(Object.values(restored.modelDrafts)[0], { temperature: 0, 'reasoning.enabled': false });
    assert.equal(restoreTextDraft(restored, state.models), restored);
    assert.equal(node.modelDrafts, undefined);
});
