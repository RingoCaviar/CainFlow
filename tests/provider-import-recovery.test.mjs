import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createHttpBridge, protocolCatalog } from '../js/features/model-api/index.js';
import { commitCutover, previewCutover } from '../js/features/settings/model-cutover.js';
import { importProviderSession } from '../js/features/settings/provider-import.js';
import { resolveWorkflowModelReferences } from '../js/features/persistence/workflow-model-resolver.js';
import { expandSubflowBlueprintGraph } from '../js/features/subflow-blueprints/subflow-blueprint-model.js';
import { getNodeModelConfigurationIssue } from '../js/features/execution/model-configuration-readiness.js';
import { startRelay, alias } from './fixtures/model-api/relay.mjs';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';

const list = p => p.endpoint + '/v1/models';
const provider = (id, endpoint) => ({ id, name: id, type: 'openai', endpoint, apikey: 'fixture-' + id });
const model = (id, ...providerIds) => ({ id, name: id, modelId: alias, taskType: 'chat', protocol: 'openai', providerIds });

test('startup imports only explicit, equivalent bindings and keeps repairs without a working credential', async () => {
    const site = provider('p', 'https://example.invalid');
    delete site.apikey;
    const source = { providers: [site], models: [
        model('old', 'gone', 'p'), { ...model('image', 'p'), taskType: 'image' },
        { ...model('custom', 'p'), modelId: 'custom', protocolVariant: 'different-wire' },
        { ...model('other', 'p'), modelId: 'conflict' },
        { ...model('another', 'p'), modelId: 'conflict', protocol: 'responses' }
    ] };
    let raw = JSON.stringify(source);
    await importProviderSession({ getItem: () => raw, setItem: (_, value) => { raw = value; }, waitForKey() {} }, 'session', list, assert.fail);
    const { models, modelMigration } = JSON.parse(raw);
    const chat = models.find(row => row.providerId === 'p' && row.protocolId === 'openai-chat');
    assert.ok(chat?.providerModelId);
    assert.equal(chat.providerModelId, models.find(row => row.taskType === 'image').providerModelId);
    assert.equal(chat.imports[0].single, false);
    assert.equal(models.find(row => row.modelId === 'custom').protocolId, '');
    assert.equal(models.find(row => row.modelId === 'conflict').protocolId, '');
    const graph = { nodes: ['custom', 'another'].map(id => ({ id, type: 'TextChat', providerId: 'p', apiConfigId: id })) };
    const pending = resolveWorkflowModelReferences(graph, { models, providers: [site] });
    assert.deepEqual(pending.configurationIssues.map(issue => issue.nodeId), ['custom', 'another']);
    assert.ok(pending.configurationIssues.every(issue => issue.message.includes('协议')));
    assert.equal(pending.nodes[1].apiConfigId, 'other');
    assert.deepEqual(modelMigration.providerImport.mapping.filter(item => ['other', 'another'].includes(item.from))
        .map(item => item.protocol), ['openai', 'responses']);
    assert.ok(models.every(row => row.providerId === 'p' && row.providerIds.length === 1));
    assert.ok(!modelMigration.repairs.some(r => r.code === 'missing_provider'));
    assert.ok(modelMigration.repairs.some(r => r.code === 'credential_required' && r.providerId === 'p'));
    assert.ok(modelMigration.repairs.some(r => r.code === 'conflicting_protocol'));
    await importProviderSession({ getItem: () => raw, setItem: assert.fail }, 'session', list, assert.fail);
});

test('startup discards unowned models before authorization and never guesses a supplier', async () => {
    const owned = { ...model('kept', 'p'), providerId: 'p', providerModelId: 'local', protocolId: 'openai-chat',
        protocolVersion: protocolCatalog.get('openai-chat').version };
    for (const providers of [[], [provider('p', 'https://example.invalid')]]) {
        const models = [model('empty'), model('lost', 'deleted'), { ...owned, id: 'missing', providerId: '' },
            { ...owned, id: 'wrong', providerId: 'deleted' }, owned];
        let raw = JSON.stringify({ models, providers, nodes: [{ id: 'n', apiConfigId: 'lost' }] });
        const storage = { getItem: () => raw, setItem: (_, next) => { raw = next; }, waitForKey() {} };
        await importProviderSession(storage, 'session', list, assert.fail);
        assert.deepEqual(JSON.parse(raw).models, providers.length ? [owned] : []);
        assert.equal(JSON.parse(raw).nodes[0].apiConfigId, 'lost');
        storage.setItem = assert.fail;
        await importProviderSession(storage, 'session', list, assert.fail);
    }
});

test('a storage failure or damaged backup aborts the whole import before writing any new selection', async () => {
    const source = { providers: ['a', 'b'].map(id => provider(id, 'https://example.invalid')), models: [model('old', 'a', 'b')] };
    const storage = { getItem: () => JSON.stringify(source), setItem: assert.fail };
    for (const code of ['storage_failed', 'bridge_failed', 'protection_unavailable']) {
        await assert.rejects(importProviderSession(storage, 'session', list, async ({ data }) =>
            data.providerId === 'a' ? { result: data.targets.map(() => ({ version: 1 })) } : { error: { code } }),
        new RegExp(code));
    }
    source.modelMigration = { schemaVersion: 1, backup: { schemaVersion: 99 } };
    await assert.rejects(importProviderSession(storage, 'session', list, assert.fail), /停止导入/);
});

test('damaged configuration collections cannot be mistaken for a session without providers', async () => {
    const read = data => importProviderSession({ getItem: () => JSON.stringify(data), setItem: assert.fail },
        'session', list, assert.fail);
    for (const data of [{ providers: {}, models: [] }, { providers: [], models: 'corrupt' },
        { providers: [], models: [], modelMigration: { schemaVersion: 99 } }]) {
        await assert.rejects(read(data), /停止导入/);
    }
    await read({ nodes: [], apiConfigs: [] });
    await read({ providers: [], models: [] });
});

test('resuming another site neither restores deleted targets nor overwrites newer protocols', async () => {
    const providers = ['a', 'b', 'pending'].map(id => provider(id, 'https://example.invalid'));
    const pending = { providerId: 'pending', remoteTaskId: 'in-flight', generation: 'running' };
    const nodes = [{ mediaTaskBinding: { providerId: 'a', publication: 'completed', earlier: [pending] } }];
    let raw = JSON.stringify({ providers, nodes: [], workflowTabs: [{ data: { nodes } }],
        models: [model('shared', 'a', 'b'), model('later', 'pending')] });
    const storage = { getItem: () => raw, setItem: (_, value) => { raw = value; }, waitForKey() {} };
    const staged = [];
    const bridge = async ({ data }) => {
        staged.push(data.providerId);
        return { result: data.targets.map(() => ({ version: 1 })) };
    };
    await importProviderSession(storage, 'session', list, bridge);
    const state = JSON.parse(raw);
    const deleted = state.models.shift();
    state.modelMigration.removed = [JSON.stringify(['a', deleted.providerModelId])];
    const changed = state.models[0];
    Object.assign(changed, { protocol: 'responses', protocolId: 'openai-responses' });
    await commitCutover(state, previewCutover(state, list, 'b'), bridge, () => true, '', { guided: true, atomic: true });
    assert.deepEqual(state.workflowTabs[0].data.nodes, nodes);
    assert.deepEqual(staged, ['a', 'b', 'b']);
    state.workflowTabs[0].data.nodes[0].mediaTaskBinding.earlier[0].publication = 'completed';
    raw = JSON.stringify(state);
    staged.length = 0;
    await importProviderSession(storage, 'session', list, bridge);
    const saved = JSON.parse(raw);
    assert.deepEqual(staged, ['pending']);
    assert.deepEqual(saved.models[0], state.models[0]);
    assert.ok(!saved.models.some(m => m.id === deleted.id));
    assert.deepEqual(saved.modelMigration.removed, state.modelMigration.removed);
    assert.equal(saved.modelMigration.providerImport.mapping.length, 2);
    assert.ok(!saved.modelMigration.providerImport.mapping.some(entry => entry.to === deleted.id));
    await importProviderSession({ getItem: () => raw, setItem: assert.fail }, 'session', list, assert.fail);
});

test('neither unique display names nor surviving provider order can replace a lost reference', () => {
    const choice = { id: 'chat', type: 'TextChat', apiConfigId: 'missing', providerId: 'gone' };
    const state = { providers: [provider('remaining', 'http://127.0.0.1')],
        models: [{ ...model('current', 'remaining', 'gone'), name: 'Same' }] };
    const source = { models: [{ ...model('missing', 'gone'), name: 'Same' }], nodes: [
        choice, { ...choice, id: 'lost', apiConfigId: 'current' },
        { ...choice, id: 'unknown', apiConfigId: 'current', providerId: '' },
        { ...choice, id: 'wrong-task', apiConfigId: 'current', type: 'ImageGenerate', providerId: 'remaining' }
    ] };
    const resolved = resolveWorkflowModelReferences(source, state);
    assert.deepEqual(resolved.nodes, source.nodes);
    assert.deepEqual(resolved.missingModels.map(item => item.nodeId), ['chat', 'wrong-task']);
    assert.deepEqual(resolved.missingProviders.map(item => item.nodeId), ['lost', 'unknown']);
    for (const node of resolved.nodes) assert.ok(getNodeModelConfigurationIssue({ state, node }));
});

test('upgrade retries legacy references and protected catalogs after a temporary read failure', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const url = app.baseUrl + '/api/storage/documents/session';
    const read = async () => (await (await fetch(url)).json()).value;
    const save = async value => assert.ok((await fetch(url, { method: 'PUT',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value }) })).ok);
    const bridge = createHttpBridge((path, init) => fetch(app.baseUrl + path,
        { ...init, headers: { ...init.headers, Origin: app.baseUrl } }));
    const endpoint = 'https://example.invalid';
    const state = { providers: [provider('protected', endpoint), provider('revoked', endpoint)],
        models: [model('old', 'protected', 'revoked')] };
    await commitCutover(state, previewCutover(state, list), bridge, () => true);
    const catalog = state.providers[1].modelAccess.targets.find(t => t.operation === 'models');
    state.providers.push(provider('legacy', endpoint));
    state.models.push(model('other', 'legacy'));
    await save(state);
    async function startup(stage) {
        let raw = JSON.stringify(await read());
        await importProviderSession({ getItem: () => raw, setItem: (_, value) => { raw = value; },
            waitForKey: () => save(JSON.parse(raw)) }, 'session', list, stage);
        return read();
    }
    const failed = await startup(async () => ({ error: { code: 'protection_failed' } }));
    assert.equal(failed.modelMigration.repairs.filter(r => r.code === 'credential_required').length, 3);
    assert.ok(failed.providers.every(p => !p.modelAccess?.targets.length));
    const changed = structuredClone(failed);
    changed.providers = [changed.providers[0]];
    changed.providers[0].endpoint = 'https://other.invalid';
    changed.models = changed.models.filter(m => m.providerId === 'protected');
    await importProviderSession({ getItem: () => JSON.stringify(changed), setItem: assert.fail }, 'session', list, assert.fail);
    const revoked = await bridge({ action: 'revoke', data: { deploymentId: catalog.deploymentId,
        endpointId: catalog.endpointId, expected: catalog.version } });
    assert.equal(revoked.result.authorized, false);
    await app.restart();
    const restored = await startup(bridge);
    assert.deepEqual(restored.modelMigration.repairs.filter(r => r.code === 'credential_required')
        .map(r => r.providerId), ['revoked']);
    assert.deepEqual(restored.providers.find(p => p.id === 'revoked').modelAccess, { targets: [] });
    for (const site of restored.providers.filter(p => p.id !== 'revoked')) {
        assert.ok(site.modelAccess.targets.some(t => t.operation === 'models'));
        assert.ok(restored.models.find(m => m.providerId === site.id).modelApi.bindings[site.id].authorization.targets.length);
    }
    assert.doesNotMatch(JSON.stringify(restored), /fixture-|cf-local-ref-/);
    await startup(assert.fail);
});

test('mixed upgraded database survives interruption, isolated credential damage and repeated startup', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, origin, originalOrigin } = await startRelay(t);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const url = app.baseUrl + '/api/storage/documents/session';
    const read = async () => (await (await fetch(url)).json()).value;
    const save = async value => (await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }) })).ok;
    const bridge = createHttpBridge((path, init) => fetch(app.baseUrl + path,
        { ...init, headers: { ...init.headers, Origin: app.baseUrl } }));
    const legacy = ['prior', 'stale', 'unreadable', 'damaged'];
    const state = { providers: legacy.map(id => provider(id, originalOrigin)), models: [model('shared', ...legacy)] };
    // The old deployment format used one logical model and locally protected grants.
    await commitCutover(state, previewCutover(state, list), bridge, () => true);
    const catalog = site => site.modelAccess.targets.find(t => t.operation === 'models');
    catalog(state.providers[1]).version += 100;
    const target = catalog(state.providers[2]);
    const db = new DatabaseSync(join(app.dataDir, 'model-grants.sqlite3'));
    try {
        assert.equal(db.prepare("UPDATE grants SET payload=x'00' WHERE deployment=? AND endpoint=?")
            .run(target.deploymentId, target.endpointId).changes, 1);
        assert.equal(db.prepare("UPDATE migration_backup SET payload=x'00' WHERE provider='damaged'").run().changes, 1);
    } finally {
        db.close();
    }
    const video = { ...model('video', 'media'), taskType: 'video', protocolVariant: 'special' };
    const independent = { ...model('independent', 'separate'), modelApi: { bindings: { separate: { deploymentId: 'external' } } } };
    state.providers.push(provider('relay', origin), provider('media', origin), { id: 'separate', endpoint: origin });
    state.models.push(model('fresh', 'relay'), video, independent);
    const old = state.models[0].modelApi.bindings.prior.deploymentId;
    const original = { id: 'n', type: 'TextChat', providerId: 'prior', apiConfigId: 'shared', lastText: 'before',
        modelDrafts: { [old]: { temperature: 0, 'reasoning.enabled': false } } };
    const graph = { nodes: [{ id: 's', type: 'Text', text: 'source' }, original,
        { ...original, id: 'ambiguous', providerId: '' }], connections: [
        { id: 'wire', from: { nodeId: 's', port: 'text' }, to: { nodeId: 'n', port: 'prompt' }, type: 'text' }
    ] };
    const historical = { modelId: 'shared', providerId: 'prior', mediaAssetKeys: ['delivered-key'], text: 'before' };
    const sources = { workflowTabs: [{ name: 'old', data: graph }], history: [historical], archives: [{ messages: [historical] }] };
    Object.assign(state, structuredClone(sources));
    assert.ok(await save(state));
    async function startup(interrupt = false) {
        let raw = JSON.stringify(await read());
        let writes = 0;
        await importProviderSession({
            getItem: () => raw,
            setItem: (_, next) => { raw = next; writes++; },
            async waitForKey() {
                if (interrupt) throw new Error('interrupted before session write');
                assert.ok(await save(JSON.parse(raw)));
            }
        }, 'session', list, bridge);
        return writes;
    }
    await assert.rejects(startup(true), /interrupted before session write/);
    await app.restart();
    assert.equal((await read()).modelMigration.providerImport, undefined);
    assert.equal(await startup(), 1);
    const first = await read();
    const assertRestored = data => {
        for (const [key, value] of Object.entries(sources)) assert.deepEqual(data[key], value);
        const row = data.models.find(m => m.providerId === 'prior');
        const deployment = row.modelApi.bindings.prior.deploymentId;
        const resolved = resolveWorkflowModelReferences(data.workflowTabs[0].data, data);
        const restored = resolved.nodes[1];
        assert.equal(restored.apiConfigId, row.id);
        assert.equal(row.modelId, alias);
        assert.equal(restored.lastText, original.lastText);
        assert.deepEqual(restored.modelDrafts[deployment], original.modelDrafts[old]);
        assert.equal(getNodeModelConfigurationIssue({ state: data, node: restored }), null);
        assert.deepEqual(resolved.nodes[2], graph.nodes[2]);
        const expanded = expandSubflowBlueprintGraph({ graph, models: data.models, providers: data.providers });
        assert.equal(expanded.nodes[1].apiConfigId, row.id);
        assert.equal(expanded.nodes[1].providerId, 'prior');
        assert.deepEqual(expanded.nodes[1].modelDrafts[deployment], original.modelDrafts[old]);
        assert.deepEqual(expanded.degradedNodes.map(item => item.nodeId), [expanded.nodes[2].id]);
        assert.equal(expanded.connections[0].from.nodeId, expanded.nodes[0].id);
        assert.equal(expanded.connections[0].to.nodeId, expanded.nodes[1].id);
        assert.deepEqual(data.workflowTabs[0].data, graph);
    };
    assertRestored(first);
    for (const source of [video, independent]) {
        const row = first.models.find(m => m.id === source.id);
        assert.ok(row.providerModelId);
        assert.equal(row.providerId, source.providerIds[0]);
        assert.equal(row.modelId, source.modelId);
        assert.equal(row.protocolId, '');
        assert.equal(row.modelApi, undefined);
    }
    assert.deepEqual(first.modelMigration.backup, state.modelMigration.backup);
    assert.equal(first.modelMigration.providerImport.mapping.length, 7);
    for (const id of ['prior', 'relay']) {
        const row = first.models.find(m => m.providerId === id);
        assert.ok(row.modelApi.bindings[id].authorization.targets.length);
    }
    for (const id of ['stale', 'unreadable', 'damaged']) {
        assert.ok(first.modelMigration.repairs.some(r => r.providerId === id && r.code === 'credential_required'));
        assert.deepEqual(first.providers.find(p => p.id === id).modelAccess.targets, []);
    }
    assert.doesNotMatch(JSON.stringify(first), /fixture-/);
    await app.restart();
    assert.equal(await startup(), 0);
    const after = await read();
    assertRestored(after);
    assert.deepEqual(after.modelMigration, first.modelMigration);
    const plan = previewCutover(after, list, 'unreadable');
    await commitCutover(after, plan, bridge, () => save(after), 'fixture-repaired', { guided: true, atomic: true });
    await app.restart();
    assert.equal(await startup(), 0);
    const repaired = await read();
    assertRestored(repaired);
    assert.ok(catalog(repaired.providers[2]));
    assert.ok(!repaired.modelMigration.repairs.some(r => r.providerId === 'unreadable' && r.code === 'credential_required'));
    assert.ok(repaired.modelMigration.repairs.some(r => r.providerId === 'stale' && r.code === 'credential_required'));
    const previous = state.models[0].modelApi.bindings.damaged;
    const status = async () => (await bridge({ action: 'status', data: { deploymentId: previous.deploymentId,
        endpointId: previous.authorization.targets[0].id } })).result.authorized;
    assert.equal(await status(), true);
    await commitCutover(repaired, previewCutover(repaired, list, 'damaged'), bridge, () => save(repaired),
        'fixture-repaired-again', { guided: true, atomic: true });
    assert.equal(await status(), false);
    assert.ok(catalog((await read()).providers[3]));
    assert.deepEqual(calls, []);
});
