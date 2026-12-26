import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { previewCutover, commitCutover, mediaNeedsApproval } from '../js/features/settings/model-cutover.js';
import { protocolCatalog, restoreTextDraft } from '../js/features/model-api/index.js';
import { resolveWorkflowModelReferences } from '../js/features/persistence/workflow-model-resolver.js';
import { createChatRequestPlan } from '../js/features/execution/chat-request-plan.js';
import { importProviderSession } from '../js/features/settings/provider-import.js';
import { getModelConfigurationIssue } from '../js/features/execution/model-configuration-readiness.js';
import { getAvailablePromptAgentImageModels } from '../js/features/prompt-agent/prompt-agent-node-adapter.js';
import { creativeModelOptions } from '../js/features/execution/creative-model-options.js';
import { resolveCommerceImageGenerationSettings } from '../js/features/execution/commerce-run-preflight.js';
import { getProductRetouchModelOptions, getProductRetouchAnalysisModelOptions } from '../js/features/product-retouch/product-retouch-settings.js';
import '../js/features/execution/protocols/openai.js';

const fixture = () => ({
    providers: [{ id: 'p', type: 'openai', endpoint: 'https://relay.invalid', apikey: 'secret-1' }],
    models: [{ id: 'm', providerIds: ['p'], taskType: 'chat', protocol: 'openai', modelId: 'Alias' },
        { id: 'img', providerIds: ['p'], taskType: 'image', protocol: 'openai', modelId: 'Image' },
        { id: 'bad', providerIds: ['p'], taskType: 'chat', protocol: 'unknown', modelId: 'Unknown' }],
    history: [{ answer: 'unchanged' }]
});
const list = p => p.endpoint + '/v1/models';
const bridge = async ({ data }) => ({ result: data.targets.map((target, i) => ({ version: i + 1 })) });
test('legacy choices split by exact provider and preserve ambiguous protocol conflicts for repair', async () => {
    const state = fixture();
    state.providers.push({ ...state.providers[0], id: 'q', endpoint: 'https://other.invalid', apikey: 'other-key' });
    state.models[0].providerIds.push('q');
    state.models.push({ ...state.models[0], id: 'conflict', providerIds: ['q'], protocol: 'responses' });
    let disk = JSON.stringify(state);
    const storage = { getItem: () => disk, setItem: (_, value) => { disk = value; }, waitForKey: async () => {} };
    await importProviderSession(storage, 'session', list, bridge);
    const data = JSON.parse(disk);
    const rows = data.models.filter(row => row.modelId === 'Alias');
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.providerId === 'q').protocolId, '');
    const original = { id: 'n', type: 'TextChat', apiConfigId: 'm', providerId: 'p', lastText: 'old' };
    const lookup = node => resolveWorkflowModelReferences({ nodes: [node] }, data).nodes[0];
    assert.equal(lookup(original).apiConfigId, rows.find(row => row.providerId === 'p').id);
    assert.equal(lookup(original).lastText, 'old');
    assert.equal(lookup({ ...original, providerId: '' }).apiConfigId, 'm');
    const once = disk;
    await importProviderSession(storage, 'session', list, assert.fail);
    assert.equal(disk, once);
    assert.doesNotMatch(disk, /secret-1|other-key/);
});

test('import resumes deferred sites without reauthorizing completed sites or duplicating mappings', async () => {
    const data = fixture();
    data.providers.push({ ...data.providers[0], id: 'busy' });
    data.models[1].providerIds = ['busy'];
    data.nodes = [{ mediaTaskBinding: { providerId: 'busy' } }];
    let disk = JSON.stringify(data);
    const storage = { getItem: () => disk, setItem: (_, next) => { disk = next; }, waitForKey: async () => {} };
    await importProviderSession(storage, 'session', list, bridge);
    const saved = JSON.parse(disk);
    assert.ok(saved.models[1].providerModelId);
    assert.deepEqual(saved.nodes, data.nodes);
    assert.ok(saved.modelMigration.repairs.some(r => r.providerId === 'busy' && r.code === 'pending_authorization'));
    saved.nodes[0].mediaTaskBinding.publication = 'completed';
    disk = JSON.stringify(saved);
    await importProviderSession(storage, 'session', list, bridge);
    const next = JSON.parse(disk);
    assert.ok(next.models[1].providerModelId);
    assert.deepEqual(next.providers[0], saved.providers[0]);
    assert.equal(next.modelMigration.providerImport.mapping.length, 3);
    assert.ok(!next.modelMigration.repairs.some(r => r.code === 'pending_authorization'));
    await importProviderSession({ getItem: () => disk, setItem: assert.fail }, 'session', list, assert.fail);
});

test('unavailable scoped media is excluded from Agent and node choices until authorized', async () => {
    let disk = JSON.stringify(fixture());
    const storage = { getItem: () => disk, setItem: (_, next) => { disk = next; }, waitForKey: async () => {} };
    await importProviderSession(storage, 'session', list, bridge);
    const { models, providers } = JSON.parse(disk);
    const model = models[1];
    assert.equal(getModelConfigurationIssue({ model, providers }), null);
    assert.deepEqual(getAvailablePromptAgentImageModels(models, providers), [model]);
    providers[0].modelAccess.targets = [];
    assert.match(getModelConfigurationIssue({ model, providers }).message, /供应商/);
    assert.deepEqual(getAvailablePromptAgentImageModels(models, providers), []);
});

test('creative stages preserve the exact imported site and approved plan, with image access isolated from chat', async () => {
    const original = fixture();
    original.providers.push({ ...original.providers[0], id: 'q', endpoint: 'https://other.invalid', apikey: 'other-key' });
    original.models[0].providerIds.push('q');
    original.models[1].providerIds.push('q');
    let disk = JSON.stringify(original);
    await importProviderSession({ getItem: () => disk, setItem: (_, next) => { disk = next; }, waitForKey: async () => {} },
        'session', list, bridge);
    const state = JSON.parse(disk);
    const settings = { imageModelId: 'img', imageProviderId: 'q', plannerModelId: 'm', plannerProviderId: 'p',
        plan: { sourceKey: 'original', confirmed: true }, results: [{ assetKey: 'media:kept' }] };
    const saved = structuredClone(settings);
    const plan = () => resolveCommerceImageGenerationSettings({ state, settings, generatedShots: [{ aspect: '1:1' }] });
    const edit = () => getProductRetouchModelOptions(state, { modelId: 'img', providerId: 'q' });
    const analysis = getProductRetouchAnalysisModelOptions(state, { analysisModelId: 'm', analysisProviderId: 'p' });
    assert.ok(analysis.ready);
    assert.ok(edit().ready);
    assert.equal(analysis.model.providerId, 'p');
    assert.equal(edit().model.providerId, 'q');
    assert.equal(plan().apiConfigId, edit().model.id);
    assert.notEqual(plan().apiConfigId, 'img');
    for (const missing of ['', 'deleted']) assert.equal(creativeModelOptions(state, 'chat', 'm', missing).ready, false);
    edit().model.capabilities = { imageInput: false };
    assert.ok(edit().ready, 'legacy capability hints do not override the image protocol');
    state.providers.find(p => p.id === 'q').modelAccess.targets = [];
    assert.equal(edit().ready, false);
    assert.throws(plan, /供应商/);
    assert.ok(creativeModelOptions(state, 'chat', 'm', 'q').ready);
    assert.ok(creativeModelOptions(state, 'image', 'img', 'p').ready);
    assert.deepEqual(settings, saved);
});

test('a published image copy on the same URL selects its own authentication and output fields', () => {
    // Load the fixture in an isolated module graph without editing the installed catalog.
    execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { registerHooks } from 'node:module';
        import assert from 'node:assert/strict';
        import image from './js/features/model-api/protocols/openai/images.json' with { type: 'json' };
        const copy = { ...image, id: 'image-key', auth: 'header', output: { data: 'result.items' } };
        registerHooks({ load(url, context, next) {
            if (url.endsWith('/openai/copies.json')) {
                return { shortCircuit: true, format: 'json', source: JSON.stringify([copy]) };
            }
            return next(url, context);
        } });
        const { previewCutover } = await import('./js/features/settings/model-cutover.js');
        const { protocolCatalog } = await import('./js/features/model-api/index.js');
        const { requestAccess } = await import('./js/features/execution/provider-access.js');
        const provider = { id: 'p', endpoint: 'https://relay.invalid', type: 'openai', authMethod: 'bearer' };
        const models = [image, copy].map(({ id }) => ({ id, providerModelId: id, providerId: 'p',
            providerIds: ['p'], modelId: id, taskType: 'image', protocol: 'openai', protocolId: id }));
        const plan = previewCutover({ providers: [provider], models }, () => '');
        const targets = plan.batches[0].targets.filter(t => t.operation === 'create' && t.url.endsWith('/generations'));
        assert.deepEqual(targets.map(t => t.authMethod), ['bearer', 'header']);
        assert.notEqual(targets[0].endpointId, targets[1].endpointId);
        provider.modelAccess = { targets: targets.map(t => ({ ...t, version: 1 })) };
        let sent;
        await requestAccess(provider, targets[0].url, 'create', { selectedProtocol: copy.id }, null,
            { open: async request => { sent = request; return { status: 204, bytes() {}, close() {} }; } });
        assert.equal(sent.endpointId, targets[1].endpointId);
        assert.equal(sent.protocolId, copy.id);
        assert.deepEqual(protocolCatalog.decodeMedia(models[1], { result: { items: [42] } }).data, [42]);
        assert.deepEqual(protocolCatalog.decodeMedia(models[1], { data: [1] }).data, [1]);
    `], { cwd: new URL('../', import.meta.url) });
});

test('media readiness follows the chosen operation grants and connection', async () => {
    const state = fixture();
    await commitCutover(state, previewCutover(state, list), bridge, () => true);
    const [provider] = state.providers;
    const image = state.models[1];
    assert.equal(mediaNeedsApproval(provider, image), false);
    assert.equal(mediaNeedsApproval({ ...provider, endpoint: 'https://another.invalid' }, image), true);
    provider.modelAccess.targets = provider.modelAccess.targets.filter(t => !t.url.endsWith('/images/edits'));
    assert.equal(mediaNeedsApproval(provider, image), true);
});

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
    assert.throws(request, /供应商模型选择/);
    let raw = JSON.stringify(state);
    await importProviderSession({ getItem: () => raw, setItem: (_, value) => { raw = value; }, waitForKey() {} },
        'session', list, bridge);
    Object.assign(state, JSON.parse(raw));
    assert.equal(request().requestBody.model, 'Alias');
    state.providers[0].endpoint = 'https://changed.invalid';
    assert.throws(request, /连接目标已变化.*重新填写密钥/);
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
test('startup binds supported image formats and marks unknown variants for explicit protocol selection', async () => {
    for (const [properties, expected] of [[{ modelId: 'gpt-image-2' }, 'openai'], [{ protocolVariant: 'custom' }, '']]) {
        const data = fixture();
        Object.assign(data.models[1], properties);
        let disk = JSON.stringify(data);
        const storage = { getItem: () => disk, setItem: (_, next) => { disk = next; }, waitForKey: async () => {} };
        await importProviderSession(storage, 'session', list, bridge);
        const saved = JSON.parse(disk);
        assert.ok(saved.models.every(row => row.providerModelId && row.providerId === 'p'));
        assert.equal(saved.models[1].protocolId, expected);
        assert.deepEqual(saved.models[1].protocolVariant, properties.protocolVariant);
        await importProviderSession({ getItem: () => disk, setItem: assert.fail }, 'session', list, assert.fail);
    }
});
test('an unbound model is discarded while both connected sites import', async () => {
    const data = fixture();
    data.providers.push({ ...data.providers[0], id: 'media' });
    data.models[1] = { ...data.models[1], modelId: 'gpt-image-2', providerIds: ['media'] };
    data.models[2].providerIds = ['deleted'];
    let disk = JSON.stringify(data);
    const storage = { getItem: () => disk, setItem: (_, next) => { disk = next; }, waitForKey: async () => {} };
    await importProviderSession(storage, 'session', list, bridge);
    const result = JSON.parse(disk);
    assert.ok(result.models[0].providerModelId);
    assert.equal(result.models.length, 2);
    assert.equal(result.models[1].protocolId, 'openai');
    assert.equal(result.models[1].providerId, 'media');
    assert.ok(!result.modelMigration.repairs.some(i => i.code === 'missing_provider'));
    assert.ok(result.providers[1].modelAccess.targets.some(t => t.operation === 'create'));
});
test('a changed published definition refreshes only its own grants without changing selection', async () => {
    let disk = JSON.stringify(fixture());
    const storage = { getItem: () => disk, setItem: (_, next) => { disk = next; }, waitForKey: async () => {} };
    await importProviderSession(storage, 'session', list, bridge);
    const next = JSON.parse(disk);
    const model = next.models[0];
    model.protocolVersion = 0;
    model.modelApi.catalog.endpoints[0].url = 'https://relay.invalid/old';
    model.lastSuccess = { version: 0 };
    disk = JSON.stringify(next);
    await importProviderSession(storage, 'session', list, bridge);
    const refreshed = JSON.parse(disk).models[0];
    assert.equal(refreshed.protocolId, model.protocolId);
    assert.equal(refreshed.providerModelId, model.providerModelId);
    assert.equal(refreshed.modelApi.catalog.endpoints[0].url, 'https://relay.invalid/v1/chat/completions');
    assert.equal(refreshed.protocolVersion, protocolCatalog.get(model.protocolId).version);
    assert.equal(refreshed.lastSuccess, undefined);
});
