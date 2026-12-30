import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowManagerApi } from '../js/features/workflow/workflow-manager.js';

async function harness(t, { restoredDirty = false, restoredDocument, storage = {}, results = [], protection } = {}) {
    const disk = new Map(), requests = [], notices = [];
    let text = 'first', fail = false, release = null, hold = false, renameStarted = false;
    const previous = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
        if (url === '/api/workflows') return { ok: true, json: async () => ({ workflows: ['A', 'B'], folders: [] }) };
        if (url === '/api/workflows/A?protection=1') {
            const source = disk.get('A');
            return Response.json({
                workflowId: source.workflowId, documentRevision: source.mediaOwnershipRevision,
                storageEpoch: source.mediaOwnershipStorageEpoch, protected: false, ...await protection?.()
            });
        }
        if (options.headers?.['x-rename-to']) {
            renameStarted = true;
            await new Promise(resolve => { release = resolve; });
            const previousName = decodeURIComponent(url.split('/').at(-1));
            disk.set(decodeURIComponent(options.headers['x-rename-to']), disk.get(previousName));
            disk.delete(previousName);
            return { ok: true, json: async () => ({}) };
        }
        if (url.startsWith('/api/workflows/') && options.method === 'POST') {
            const data = JSON.parse(options.body);
            requests.push(data);
            if (hold) { hold = false; await new Promise(resolve => { release = resolve; }); }
            if (fail === 'conflict') return Response.json({ detail: 'changed by another editor' }, { status: 409 });
            if (fail === true) return { ok: false, status: 500, json: async () => ({ error: 'disk unavailable' }) };
            if (fail === 'unpublished') throw new Error('lost request');
            disk.set(decodeURIComponent(url.split('/').at(-1)), data);
            if (fail === 'lost-response') throw new Error('response lost');
            return { ok: true, json: async () => ({}) };
        }
        if (url.startsWith('/api/workflows/')) {
            if (fail === 'lost-response' || fail === 'unpublished') throw new Error('verification unavailable');
            return Response.json(disk.get(decodeURIComponent(url.split('/').at(-1))) || {});
        }
        throw new Error(`Unexpected request: ${url}`);
    };
    t.after(() => { globalThis.fetch = previous; });
    const state = { workflowTabs: [], workflowOrder: [], workflowFolders: [], nodes: new Map(), connections: [],
        selectedNodes: new Set(), canvas: { x: 0, y: 0, zoom: 1 } };
    const manager = createWorkflowManagerApi({ state,
        nodeSerializer: { serializeNodes: () => [{ id: 'text', type: 'Text', text }, ...structuredClone(results)], buildStatePayload: () => ({}) },
        viewportApi: { updateCanvasTransform() {} }, addNode() {}, updateAllConnections() {}, updatePortStyles() {},
        scheduleSave() {}, showToast: message => notices.push(message), panelManager: {},
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch' }), recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => null, replaceMediaOwnerReferenceList: async () => ({ status: 'committed' }),
        ...storage,
        prepareDetachedEditorView: async () => ({ async commit() { return true; } }),
        documentRef: { getElementById: () => null }, windowRef: { setTimeout: () => 0 },
        localStorageRef: { getItem: () => null, setItem() {} }
    });
    if (restoredDocument) disk.set('A', structuredClone(restoredDocument));
    const data = id => id === 'A' && restoredDocument ? structuredClone(restoredDocument)
        : { workflowId: id, nodes: [], connections: [], mediaOwnershipRevision: 0 };
    await manager.activateRestoredWorkflowState({ workflowTabs: ['A', 'B'].map(name => ({ name, workflowId: name, data: data(name), dirty: restoredDirty && name === 'A' })),
        activeWorkflowId: 'A', activeWorkflowName: 'A', workflowData: data('A') });
    return { manager, state, disk, requests, notices, edit(value) { text = value; manager.syncActiveWorkflowBeforeSessionSave({ dirty: true }); },
        fail(value) { fail = value; }, hold() { hold = true; }, release: () => release?.(), renameStarted: () => renameStarted };
}

test('a storage epoch change during blank publication keeps the source active and identifies the saved target', async t => {
    const h = await harness(t, { protection: () => ({
        protected: true, storageEpoch: h.disk.has('Target') ? 'replaced' : 'epoch'
    }) });
    h.edit('keep on screen');
    await assert.rejects(h.manager.createEmptyWorkflow({ name: 'Target' }), /存储版本.*Target.*已保存/);
    assert.equal(h.manager.getActiveWorkflowId(), 'A');
    assert.equal(h.disk.get('A').nodes[0].text, 'keep on screen');
    assert.deepEqual(h.disk.get('Target').nodes, []);
});

test('new workflow leaves source recovery pending when only temporary release is interrupted', async t => {
    const keys = ['media:kept'];
    const image = { id: 'image', type: 'ImageImport', data: {
        mediaAssetKeys: keys, mediaOwnershipTemporaryOwners: [{ ownerId: 'operation', assetKeys: keys }]
    } };
    const h = await harness(t, { results: [image], protection: () => ({ protected: true }), storage: {
        removeMediaReference: async () => false
    } });
    h.edit('release later');
    const created = await h.manager.createEmptyWorkflow({ name: 'New blank' });
    assert.equal(h.manager.getActiveWorkflowId(), created.workflowId);
    assert.equal(h.manager.getWorkflowSaveState('A').mediaStatus, 'pending-release');
    assert.deepEqual(h.requests.map(request => request.workflowId), ['A', created.workflowId]);
    assert.deepEqual(h.disk.get('New blank').nodes, []);
});

test('removing an unavailable image can save the new graph while its previous handoff is pending', async t => {
    const results = [{ id: 'lost', type: 'ImageGenerate', mediaAssetKeys: ['media:missing'] }];
    const h = await harness(t, { results, storage: {
        replaceMediaOwnerReferenceList: async ({ assetKeys }) => ({
            status: assetKeys.includes('media:missing') ? 'needs-reconciliation' : 'committed'
        })
    } });
    h.edit('keep this first edit');
    assert.equal((await h.manager.flushAutosave(['A'])).results[0].mediaStatus, 'pending-references');
    results.length = 0;
    h.edit('edited after deleting the missing image');
    const saved = (await h.manager.flushAutosave(['A'])).results[0];
    assert.equal(saved.status, 'committed');
    assert.deepEqual(h.requests.map(request => request.mediaOwnershipRevision), [1, 2]);
    assert.deepEqual(h.disk.get('A').nodes.map(node => node.id), ['text']);
    assert.equal(h.disk.get('A').nodes[0].text, 'edited after deleting the missing image');
});

test('new workflow fences disk conflicts, unknown publication, replaced documents, storage changes and late edits', async t => {
    let proof = {};
    const h = await harness(t, { protection: () => ({ protected: true, ...proof }) });
    const start = () => h.manager.createEmptyWorkflow({ name: 'Target' });
    h.edit('original draft');
    h.fail('conflict');
    await assert.rejects(start(), /版本冲突/);
    h.fail('lost-response');
    await assert.rejects(start(), /写入结果待确认/);
    h.fail(false);
    await h.manager.flushAutosave(['A']);
    for (const override of [{ workflowId: 'replacement' }, { documentRevision: 99 }, { storageEpoch: 'stale' }]) {
        proof = override;
        await assert.rejects(start(), /版本/);
    }
    const interrupted = Promise.withResolvers();
    const resume = Promise.withResolvers();
    proof = { protected: true };
    const read = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        if (url === '/api/workflows/A?protection=1') {
            interrupted.resolve();
            await resume.promise;
        }
        return read(url, options);
    };
    const pending = start();
    await interrupted.promise;
    h.edit('newer draft');
    resume.resolve();
    await assert.rejects(pending, /修改|变化/);
    assert.equal(h.manager.getActiveWorkflowId(), 'A');
    assert.equal(h.disk.has('Target'), false);
    assert.equal(h.manager.getWorkflowSaveState('A').pendingEdits, true);
    await h.manager.flushAutosave(['A']);
    assert.equal(h.disk.get('A').nodes[0].text, 'newer draft');
});

test('new workflow keeps the published draft active when temporary protection cannot be verified', async t => {
    const results = Array.from({ length: 4 }, (_, i) => ({
        id: 'source-' + i, type: 'ImageImport', mediaAssetKeys: ['media:' + i]
    }));
    const h = await harness(t, { results, storage: {
        replaceMediaOwnerReferenceList: async () => ({ status: 'retryable' })
    } });
    h.edit('protected draft');
    const { results: [first] } = await h.manager.flushAutosave(['A']);
    assert.equal(first.mediaStatus, 'pending-references');
    assert.equal(first.pendingEdits, false);
    assert.equal(h.state.workflowTabs[0].dirty, false);
    await assert.rejects(h.manager.createEmptyWorkflow({ name: 'New' }), /媒体保护/);
    assert.equal(h.manager.getActiveWorkflowId(), 'A');
    assert.equal(h.disk.has('New'), false);
    assert.equal(h.requests.length, 1);
});

test('manual and automatic recovery finish the published revision without writing a second document', async t => {
    let phase = 'references', epoch = 'initial';
    const batch = {
        id: 'batch', type: 'ImageGenerate', data: {
            mediaAssetKeys: ['media:one', 'media:two'],
            mediaOwnershipTemporaryOwners: [{ ownerId: 'protect', assetKeys: ['media:one', 'media:two'] }]
        }
    };
    const protectedKeys = new Set(batch.data.mediaAssetKeys);
    const h = await harness(t, { results: [batch], storage: {
        getStorageSafetyStatus: async () => ({ storageEpoch: epoch }),
        replaceMediaOwnerReferenceList: async () => ({ status: phase === 'references' ? 'retryable' : 'committed' }),
        removeMediaReference: async (_type, _id, key) => {
            if (phase === 'release') return false;
            protectedKeys.delete(key);
            return true;
        }
    } });
    h.edit('batch');
    const flush = async () => (await h.manager.flushAutosave(['A'])).results[0];
    const interrupted = await flush();
    assert.equal(interrupted.documentPersisted, true);
    assert.equal(interrupted.mediaStatus, 'pending-references');
    assert.equal(interrupted.documentRevision, 1);
    assert.equal(h.manager.hasPendingAutosave(), true);
    assert.equal(protectedKeys.size, 2);
    phase = 'release';
    assert.equal(await h.manager.saveActiveWorkflow(), false);
    assert.equal((await flush()).mediaStatus, 'pending-release');
    phase = '';
    epoch = 'changed';
    assert.equal((await flush()).mediaStatus, 'unverified');
    assert.equal(protectedKeys.size, 2);
    epoch = 'initial';
    assert.equal((await flush()).status, 'committed');
    assert.equal(h.requests.length, 1);
    assert.equal(protectedKeys.size, 0);
    assert.deepEqual(h.disk.get('A').nodes[1].data.mediaAssetKeys, ['media:one', 'media:two']);
    assert.equal(h.manager.hasPendingAutosave(), false);
});

test('a restored session from another storage epoch keeps the retry and never overwrites its saved file', async t => {
    const restoredDocument = { workflowId: 'A', nodes: [], connections: [], mediaOwnershipRevision: 8,
        mediaOwnershipStorageEpoch: 'other' };
    const h = await harness(t, { restoredDocument });
    assert.equal(h.manager.hasPendingAutosave(), true);
    h.edit('changed while disconnected');
    assert.equal(await h.manager.saveActiveWorkflow(), false);
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.disk.get('A'), restoredDocument);
});

test('opening a file copied from another library preserves its references and allows a new revision', async t => {
    const publications = [];
    const result = { id: 'image', type: 'ImageGenerate', data: { mediaAssetKeys: ['media:old'] } };
    const h = await harness(t, { results: [result], storage: {
        recordMediaWorkflowRevision: async (...args) => (publications.push(args.slice(0, 3)), true)
    } });
    h.disk.set('C', { workflowId: 'C', nodes: [result], connections: [], mediaOwnershipRevision: 8,
        mediaOwnershipStorageEpoch: 'other' });
    assert.equal(await h.manager.openWorkflow('C'), true);
    assert.deepEqual(publications, []);
    assert.equal(h.manager.hasPendingAutosave(), false);
    h.edit('moved');
    assert.equal(await h.manager.saveActiveWorkflow(), true);
    assert.deepEqual(publications, [['C', 9, 'epoch']]);
    assert.deepEqual(h.disk.get('C').nodes[1].data.mediaAssetKeys, ['media:old']);
});

test('reading a duplicate and opening its repaired identity cannot publish the original media revision', async t => {
    const publications = [];
    const h = await harness(t, { storage: {
        recordMediaWorkflowRevision: async (id, revision) => (publications.push([id, revision]), true)
    } });
    const copy = { workflowId: 'A', nodes: [], connections: [], mediaOwnershipRevision: 8,
        mediaOwnershipStorageEpoch: 'epoch' };
    h.disk.set('Copy', copy);
    assert.equal((await h.manager.loadWorkflowFromFile('Copy')).workflowId, 'A');
    assert.deepEqual(publications, [], 'read-only actions leave the original media protected');
    assert.equal(await h.manager.openWorkflow('Copy'), true);
    assert.notEqual(h.manager.getActiveWorkflowId(), 'A');
    assert.deepEqual(publications, [], 'the repaired identity needs a publication of its own');
    h.disk.set('B', copy);
    assert.equal(await h.manager.openWorkflow('B', { reloadFromFile: true }), false);
    assert.deepEqual(publications, [], 'an existing tab cannot take over another identity');
    h.disk.set('C', { ...copy, workflowId: 'C' });
    assert.equal(await h.manager.openWorkflow('C'), true);
    assert.deepEqual(publications, [['C', 8]], 'accepted files resume their published revision');
});

test('session restart restores an interrupted ownership transfer while another workflow is visible', async t => {
    let phase = 'failed';
    const batch = { id: 'saved', type: 'ImageGenerate', data: { mediaAssetKeys: ['media:before'] } };
    const h = await harness(t, { results: [batch], storage: {
        recordMediaWorkflowRevision: async () => phase !== 'failed'
    } });
    h.edit('protected result');
    assert.equal(await h.manager.saveActiveWorkflow(), false);
    const pending = structuredClone(h.state.workflowTabs.find(tab => tab.workflowId === 'A'));
    assert.equal(pending.dirty, false);
    assert.equal(pending.data.mediaOwnershipStorageEpoch, 'epoch');
    const restored = await harness(t, { storage: {
        recordMediaWorkflowRevision: async () => phase !== 'failed'
    } });
    restored.disk.set('A', h.disk.get('A'));
    const canvas = { workflowId: 'B', nodes: [], connections: [], mediaOwnershipRevision: 0 };
    await restored.manager.activateRestoredWorkflowState({
        workflowTabs: [pending, { name: 'B', workflowId: 'B', data: canvas }],
        activeWorkflowId: 'B', activeWorkflowName: 'B', workflowData: canvas
    });
    const recover = () => restored.manager.flushAutosave(['A']);
    assert.equal(restored.manager.getWorkflowSaveState('A').mediaStatus, 'pending-references');
    assert.equal((await recover()).results[0].status, 'failed');
    assert.equal(restored.requests.length, 0);
    phase = 'recovered';
    assert.equal((await recover()).results[0].status, 'committed');
    assert.equal(restored.requests.length, 0);
    assert.equal(restored.manager.getActiveWorkflowId(), 'B');
    await h.manager.flushAutosave(['A']);
});

test('a lost request can resume writing after the original revision is confirmed untouched', async t => {
    const h = await harness(t);
    h.edit('before');
    await h.manager.flushAutosave(['A']);
    h.fail('unpublished');
    h.edit('request lost');
    assert.equal((await h.manager.flushAutosave(['A'])).results[0].documentStatus, 'unknown');
    h.fail(false);
    assert.equal((await h.manager.flushAutosave(['A'])).results[0].status, 'committed');
    assert.deepEqual(h.disk.get('A').nodes[0].text, 'request lost');
    assert.equal(h.disk.get('A').mediaOwnershipRevision, 2);
});

test('a published canvas history transition joins the existing autosave handoff on a media interruption', async t => {
    let offline = true;
    const h = await harness(t, { storage: { recordMediaWorkflowRevision: async () => !offline } });
    const restored = await h.manager.persistActiveHistoryTransition({ strictRevision: true });
    assert.deepEqual(restored, { committed: true, ownershipPending: true });
    assert.equal(h.manager.getWorkflowSaveState('A').mediaStatus, 'pending-references');
    assert.equal(h.manager.hasPendingAutosave(), true);
    offline = false;
    await h.manager.flushAutosave(['A']);
    assert.equal(h.requests.length, 1);
    assert.equal(h.manager.hasPendingAutosave(), false);
});

test('a lost response retains the session and verifies the existing document before publishing a concurrent edit', async t => {
    const h = await harness(t);
    h.fail('lost-response');
    h.edit('response lost');
    const flush = async () => (await h.manager.flushAutosave(['A'])).results[0];
    assert.equal((await flush()).documentStatus, 'unknown');
    assert.equal(h.manager.hasPendingAutosave(), true);
    assert.equal((await flush()).publicationUnknown, true);
    h.fail(false);
    h.edit('newer');
    assert.equal((await flush()).status, 'committed');
    assert.deepEqual(h.requests.map(request => [request.mediaOwnershipRevision, request.nodes[0].text]),
        [[1, 'response lost'], [2, 'newer']]);
});

test('when a later document supersedes an interrupted handoff, retry cannot promote or release its owners', async t => {
    const assets = ['media:old'];
    const nodes = [{ id: 'image', type: 'ImageGenerate', data: { mediaAssetKeys: assets,
        mediaOwnershipTemporaryOwners: [{ ownerId: 'old', assetKeys: assets }] } }];
    let online = false;
    const releases = [];
    const h = await harness(t, { results: nodes, storage: {
        recordMediaWorkflowRevision: async () => online,
        removeMediaReference: async (_type, id) => (releases.push(id), true)
    } });
    h.edit('before');
    assert.equal(await h.manager.saveActiveWorkflow(), false);
    const original = h.disk.get('A');
    h.disk.set('A', { ...original, mediaOwnershipRevision: 3, nodes: [] });
    online = true;
    assert.equal(await h.manager.saveActiveWorkflow(), false);
    assert.deepEqual(releases, []);
    assert.equal(h.requests.length, 1);
    h.disk.set('A', original);
    assert.equal(await h.manager.saveActiveWorkflow(), true);
});

test('edits and inactive Agent results arriving while a retry settles stay dirty until close flushes both', async t => {
    let status = 'failed';
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    const h = await harness(t, { storage: {
        recordMediaWorkflowRevision: async id => {
            if (id === 'A' && status === 'retrying') {
                started.resolve();
                await release.promise;
            }
            return status !== 'failed';
        }
    } });
    h.edit('previous');
    assert.equal(await h.manager.saveActiveWorkflow(), false);
    status = 'retrying';
    const recovery = h.manager.flushAutosave(['A']);
    await started.promise;
    h.edit('latest');
    h.manager.mutatePromptAgentByWorkflowId('B', () => ({ messages: [{ role: 'user', content: 'new result' }] }));
    assert.equal(h.manager.getWorkflowSaveState('A').pendingEdits, true);
    status = 'failed';
    release.resolve();
    assert.equal((await recovery).results[0].pendingEdits, true);
    assert.equal(h.manager.hasPendingAutosave(), true);
    assert.equal(h.disk.get('A').nodes[0].text, 'previous');
    status = 'recovered';
    const close = await h.manager.flushAutosave();
    assert.ok(close.results.every(item => item.status === 'committed'));
    assert.equal(h.manager.hasPendingAutosave(), false);
    assert.equal(h.disk.get('A').nodes[0].text, 'latest');
    assert.equal(h.disk.get('B').promptAgent.messages[0].content, 'new result');
    assert.deepEqual(h.requests.filter(item => item.workflowId === 'A').map(item => item.mediaOwnershipRevision), [1, 2]);
});

test('a recovered unsaved workflow retries automatically without another edit', async t => {
    const h = await harness(t, { restoredDirty: true });
    await new Promise(resolve => setTimeout(resolve, 3150));
    assert.equal(h.disk.get('A').nodes[0].text, 'first');
    assert.equal(h.manager.hasPendingAutosave(), false);
});

test('editing the active canvas and an inactive Agent conversation persists both without a save command', async t => {
    const h = await harness(t);
    h.edit('automatic');
    h.manager.mutatePromptAgentByWorkflowId('B', () => ({ messages: [{ role: 'user', content: 'background conversation' }] }));
    await new Promise(resolve => setTimeout(resolve, 3150));
    assert.equal(h.disk.get('A').nodes[0].text, 'automatic');
    assert.equal(h.disk.get('B').promptAgent.messages[0].content, 'background conversation');
    assert.equal(h.manager.hasPendingAutosave(), false);
    assert.deepEqual(h.notices, []);
});

test('a slow write cannot clear a newer edit, and a failed flush remains retryable', async t => {
    const h = await harness(t);
    h.hold(); h.edit('old');
    const flushing = h.manager.flushAutosave();
    while (!h.requests.length) await new Promise(resolve => setImmediate(resolve));
    h.edit('new'); h.release();
    await flushing;
    assert.equal(h.disk.get('A').nodes[0].text, 'new');
    assert.equal(h.manager.hasPendingAutosave(), false);
    h.fail(true); h.edit('retained');
    assert.equal((await h.manager.flushAutosave()).results[0].status, 'failed');
    assert.equal(h.manager.hasPendingAutosave(), true);
    assert.equal(h.disk.get('A').nodes[0].text, 'new');
    h.fail(false); await h.manager.flushAutosave();
    assert.equal(h.disk.get('A').nodes[0].text, 'retained');
});

test('an atomic Agent canvas commit persists while the ordinary timer is suspended', async t => {
    const h = await harness(t);
    h.state.canvasPlanApplying = true;
    h.edit('atomic');
    assert.equal(await h.manager.saveActiveWorkflow(), true);
    assert.equal(h.disk.get('A').nodes[0].text, 'atomic');
    h.state.canvasPlanApplying = false;
});

test('edits made during a slow rename save only to the new path', async t => {
    const h = await harness(t);
    h.edit('before rename'); await h.manager.flushAutosave();
    const renamed = h.manager.workflowDesk.workflow('A').rename('Renamed');
    while (!h.renameStarted()) await new Promise(resolve => setImmediate(resolve));
    h.edit('during rename');
    await new Promise(resolve => setTimeout(resolve, 3100));
    assert.equal(h.requests.length, 1);
    h.release(); await renamed;
    await h.manager.flushAutosave();
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.get('Renamed').nodes[0].text, 'during rename');
});
