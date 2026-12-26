import assert from 'node:assert/strict';
import test from 'node:test';

import {
    collectWorkflowMediaOwnerLists,
    createMediaOwnershipCoordinator,
    createWorkflowMediaOwnershipCommitter,
    prepareWorkflowMediaOwnershipCommit
} from '../js/features/media/workflow-media-ownership-commit.js';
import { getSnapshotMediaKeys } from '../js/features/persistence/snapshot-media-keys.js';

test('interrupted replacements keep ownership through snapshots without becoming output slots', () => {
    const fields = { mediaAssetKeys: ['media:formal'], interruptedMediaResult: { items: [
        { index: 0, status: 'success', assetId: 'media:staged' }, { index: 1, status: 'unknown' }
    ] } };
    for (const shape of [fields, { data: fields }]) {
        const node = { id: 'draw', type: 'ImageGenerate', ...shape };
        const keys = ['media:formal', 'media:staged'];
        assert.deepEqual(collectWorkflowMediaOwnerLists({ nodes: [node] })[0].assetKeys, keys);
        assert.deepEqual(getSnapshotMediaKeys(node), keys);
        assert.deepEqual(getSnapshotMediaKeys(node, { includeInterrupted: false }), ['media:formal']);
    }
});

test('batch experiments retain every result and the original reference independently of selection', () => {
    const node = { id: 'matrix', type: 'BatchSweep', mediaAssetKeys: ['media:one', 'media:two'], batchSweepRound: {
        id: 'round', referenceIdentities: [{ assetKey: 'media:reference' }], selectedResultIds: ['second']
    } };
    assert.deepEqual(collectWorkflowMediaOwnerLists({ nodes: [node] }), [{ ownerType: 'workflow-node', ownerId: 'matrix', assetKeys: ['media:one', 'media:two', 'media:reference'] }]);
    assert.deepEqual(getSnapshotMediaKeys(node), ['media:one', 'media:two', 'media:reference']);
    assert.deepEqual(collectWorkflowMediaOwnerLists({ nodes: [{ ...node, mediaAssetKeys: [], batchSweepRound: undefined }] }), [{ ownerType: 'workflow-node', ownerId: 'matrix', assetKeys: [] }]);
});

test('mixed Save owners retain ordered image and video assets without duplicating the compatibility video', () => {
    const videos = [{ assetKey: 'media:v1' }, { assetKey: 'media:v2' }, { assetKey: 'media:v2' }];
    assert.deepEqual(collectWorkflowMediaOwnerLists({ nodes: [
        { id: 'save', type: 'ImageSave', mediaAssetKeys: ['media:i1', 'media:i2'], videos, video: videos[2] },
        { id: 'source', type: 'VideoGenerate', data: { mediaAssetKeys: ['media:v1', 'media:v2', 'media:v2'], videos, video: videos[2] } },
        { id: 'legacy', type: 'ImageSave', video: { assetKey: 'media:legacy' } },
        { id: 'empty', type: 'VideoGenerate', data: {} }
    ] }), [
        { ownerType: 'workflow-node', ownerId: 'save', assetKeys: ['media:i1', 'media:i2', 'media:v1', 'media:v2', 'media:v2'] },
        { ownerType: 'workflow-node', ownerId: 'source', assetKeys: ['media:v1', 'media:v2', 'media:v2'] },
        { ownerType: 'workflow-node', ownerId: 'legacy', assetKeys: ['media:legacy'] },
        { ownerType: 'workflow-node', ownerId: 'empty', assetKeys: [] }
    ]);
});

test('retouch promotes both matching assets while output snapshots retain one image', async () => {
    for (const originalAssetKey of ['media:original', 'media:result']) {
        const resultAssetKey = 'media:result', assetKeys = [resultAssetKey, originalAssetKey];
        const node = { id: 'retouch', type: 'ProductRetouch', mediaAssetKeys: [resultAssetKey],
            productRetouchComparison: { originalAssetKey, resultAssetKey },
            data: { mediaOwnershipTemporaryOwners: [{ ownerId: 'operation', assetKeys }] } };
        const workflow = { workflowId: 'workflow', mediaOwnershipRevision: 1, nodes: [node] };
        const calls = [];
        const committer = createWorkflowMediaOwnershipCommitter({
            getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch' }),
            recordMediaWorkflowRevision: async (_id, _revision, _epoch, owners) => {
                assert.deepEqual(owners, [{ ownerType: 'workflow-node', ownerId: 'retouch', assetKeys }]);
                return true;
            },
            getMediaOwnerReferenceList: async () => null,
            replaceMediaOwnerReferenceList: async (request) => (calls.push(['promote', request.assetKeys]), { status: 'committed' }),
            removeMediaReference: async (_type, _owner, key) => (calls.push(['release', key]), true)
        });
        assert.equal(await committer.commitPersistedWorkflow(workflow), true);
        assert.deepEqual(calls, [['promote', assetKeys], ...[...new Set(assetKeys)].map(key => ['release', key])]);
        assert.deepEqual(node.mediaAssetKeys, [resultAssetKey]);
        node.productRetouchComparison.resultAssetKey = 'media:previous';
        assert.deepEqual(collectWorkflowMediaOwnerLists(workflow)[0].assetKeys, [resultAssetKey]);
    }
});

test('commerce candidate and export history are protected by the node owner and undo outside ordered output', () => {
    const node = { id: 'commerce', type: 'ECommerceImageSet', mediaAssetKeys: ['media:current', 'media:current'],
        commerceImageSet: { platformId: 'jd', selectedShotIds: ['angle', 'main', 'feature'], candidates: [
            { shotId: 'angle', assetKey: 'media:current', aspect: '1:1', draft: { prompt: '当前角度' } },
            { shotId: 'angle', assetKey: 'media:old-angle', aspect: '1:1', draft: { prompt: '原有角度' } },
            { shotId: 'main', assetKey: 'media:old-main', aspect: '1:1', draft: { prompt: '原有主图' } },
            { shotId: 'feature', assetKey: 'media:old-angle', aspect: '1:1', draft: { prompt: '共用素材' } }
        ], previousExportResults: [
            { platformId: 'jd', shotId: 'angle', label: '多角度', group: 'gallery', order: 0, outputKey: 'media:old-angle', retained: true },
            { platformId: 'jd', shotId: 'main', label: '商品主图', group: 'gallery', order: 1, outputKey: 'media:prior-export', retained: true },
            { platformId: 'jd', shotId: 'feature', label: '卖点图', group: 'gallery', order: 2, outputKey: 'media:unowned-legacy' },
            { platformId: 'jd', shotId: 'feature', label: '卖点图', group: 'gallery', order: 3, outputKey: 'media:later-duplicate', retained: true }
        ] } };
    assert.deepEqual(collectWorkflowMediaOwnerLists({ nodes: [node] }), [{
        ownerType: 'workflow-node', ownerId: 'commerce',
        assetKeys: ['media:current', 'media:current', 'media:old-angle', 'media:old-main', 'media:prior-export']
    }]);
    assert.deepEqual(getSnapshotMediaKeys(node), ['media:current', 'media:old-angle', 'media:old-main', 'media:prior-export']);
    assert.deepEqual(getSnapshotMediaKeys(node, { includeCommerceHistory: false }), ['media:current']);
    assert.deepEqual(node.mediaAssetKeys, ['media:current', 'media:current']);
});

test('Agent archived and current results retain ordered independent owners after source deletion', async () => {
    const calls = [];
    const old = { runId: 'old', mediaAssetKeys: ['media:a', 'media:a'] };
    const latest = { runId: 'new', mediaAssetKeys: ['media:b'], mediaOwnershipTemporaryOwners: [{ ownerId: 'temp', assetKeys: ['media:b'] }] };
    const workflow = { workflowId: 'wf', mediaOwnershipRevision: 1, nodes: [], promptAgent: {
        archivedMessages: [{ runs: [old] }], messages: [{ runs: [latest] }]
    } };
    assert.deepEqual(collectWorkflowMediaOwnerLists(workflow), [
        { ownerType: 'prompt-agent-result', ownerId: 'old', assetKeys: ['media:a', 'media:a'] },
        { ownerType: 'prompt-agent-result', ownerId: 'new', assetKeys: ['media:b'] }
    ]);
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => null,
        replaceMediaOwnerReferenceList: async (request) => (calls.push(['commit', request.ownerId]), { status: 'committed' }),
        removeMediaReference: async (...args) => (calls.push(['release', ...args]), true)
    });
    assert.equal(await committer.commitPersistedWorkflow(workflow), true);
    assert.deepEqual(calls, [['commit', 'old'], ['commit', 'new'], ['release', 'workflow-operation', 'temp', 'media:b',
        { workflowId: 'wf', documentRevision: 1, storageEpoch: 'epoch' }]]);
    assert.equal(latest.mediaOwnershipTemporaryOwners, undefined);
});
import {
    createMediaOwnershipTransition,
    validateMediaOwnershipTransitionIntent
} from '../js/features/media/media-ownership-transition.js';

test('the ownership transition contract validates immutable intent and finite results', async () => {
    assert.equal(validateMediaOwnershipTransitionIntent({}).status, 'rejected');
    const calls = [];
    const transition = createMediaOwnershipTransition({
        replaceOwnerReferenceList: async (intent) => (calls.push(intent), { status: 'committed' }),
        releaseTemporaryOwner: async () => ({ status: 'already-committed' })
    });
    const intent = {
        operationId: 'op-1', workflowId: 'workflow-1', owner: { ownerType: 'workflow-node', ownerId: 'node-1' },
        expectedOwnerRevision: 0, documentRevision: 1, storageEpoch: 'epoch-1',
        nextAssetKeys: ['media:a'], reason: 'save'
    };
    assert.deepEqual(await transition.replaceOwnerReferenceList(intent), { status: 'committed' });
    assert.notEqual(calls[0], intent);
    assert.equal(Object.isFrozen(calls[0].owner), true);
    assert.equal(Object.isFrozen(calls[0].nextAssetKeys), true);
    assert.deepEqual(calls[0].nextAssetKeys, ['media:a']);
    assert.equal(await transition.replaceOwnerReferenceList({ ...intent, nextAssetKeys: ['bad'] }).then((r) => r.status), 'rejected');
    assert.equal((await transition.releaseTemporaryOwner({ operationId: 'op-1', workflowId: 'workflow-1', owner: { ownerType: 'workflow-operation', ownerId: 'temp' }, storageEpoch: 'epoch-1', reason: 'release' })).status, 'already-committed');
});

test('persistent transition rejects runtime owners and caller supplied previous lists', async () => {
    let calls = 0;
    const transition = createMediaOwnershipTransition({
        replaceOwnerReferenceList: async () => (calls++, { status: 'committed' }),
        releaseTemporaryOwner: async () => ({ status: 'committed' })
    });
    const base = { operationId: 'op', workflowId: 'workflow', owner: { ownerType: 'workflow-node', ownerId: 'n' },
        expectedOwnerRevision: 0, documentRevision: 1, storageEpoch: 'epoch', nextAssetKeys: [], reason: 'save' };
    for (const intent of [
        { ...base, previousAssetKeys: ['media:old'] },
        { ...base, owner: { ownerType: 'workflow-operation', ownerId: 'runtime' } },
        { ...base, expectedOwnerRevision: null }
    ]) assert.equal((await transition.replaceOwnerReferenceList(intent)).status, 'rejected');
    assert.equal(calls, 0);
});

test('the Media ownership coordinator exposes intent operations without storage coordination fields', async () => {
    const coordinator = createMediaOwnershipCoordinator({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => null,
        listMediaOwnerReferenceLists: async () => [],
        replaceMediaOwnerReferenceList: async () => ({ status: 'committed' })
    });
    assert.equal(typeof coordinator.commitPersistentWorkflow, 'function');
    assert.equal(typeof coordinator.expectTemporaryOwnerGeneration, 'function');
    assert.equal(await coordinator.commitPersistentWorkflow({ workflowId: 'workflow-a', mediaOwnershipRevision: 1, nodes: [] }), true);
});

test('failing to release a still-published asset keeps the handoff recoverable', async () => {
    const reconciliations = [];
    const attempted = [];
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 0 }),
        listMediaOwnerReferenceLists: async () => [],
        replaceMediaOwnerReferenceList: async () => ({ status: 'committed' }),
        removeMediaReference: async (_type, _owner, assetKey) => {
            attempted.push(assetKey);
            return assetKey !== 'media:current';
        },
        recordMediaOwnershipReconciliation: async (record) => (reconciliations.push(record), true)
    });
    const workflow = {
        workflowId: 'workflow-a', mediaOwnershipRevision: 1,
        nodes: [{ id: 'node', type: 'ImageGenerate', data: {
            mediaAssetKeys: ['media:current'],
            mediaOwnershipTemporaryOwners: [{ ownerId: 'op-1', assetKeys: ['media:temporary', 'media:current'] }]
        } }]
    };
    assert.equal(await committer.commitPersistedWorkflow(workflow), false);
    assert.deepEqual(attempted, ['media:current']);
    assert.deepEqual(workflow.nodes[0].data.mediaOwnershipTemporaryOwners,
        [{ ownerId: 'op-1', assetKeys: ['media:temporary', 'media:current'] }]);
    assert.deepEqual(reconciliations, [{
        workflowId: 'workflow-a', ownerType: 'workflow-node', ownerId: 'node',
        documentRevision: 1, reason: 'temporary-owner-release-failed', status: 'needs_reconciliation'
    }]);
});

test('a document commit failure never starts owner promotion', async () => {
    let promotions = 0;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => { throw new Error('injected document commit failure'); },
        getMediaOwnerReferenceList: async () => ({ generation: 0 }),
        replaceMediaOwnerReferenceList: async () => (promotions += 1, { status: 'committed' })
    });
    await assert.rejects(
        committer.commitPersistedWorkflow({ workflowId: 'workflow-a', mediaOwnershipRevision: 1, nodes: [] }),
        /injected document commit failure/
    );
    assert.equal(promotions, 0);
});

test('a persisted Workflow commits complete ordered Media asset owner lists before promotion', async () => {
    const workflow = {
        workflowId: 'workflow-a',
        nodes: [
            { id: 'generate', type: 'ImageGenerate', data: { mediaAssetKeys: ['media:first', 'media:first', 'media:second'] } },
            { id: 'import', type: 'ImageImport', data: { mediaAssetKeys: ['media:imported'] } }
        ]
    };
    const prepared = prepareWorkflowMediaOwnershipCommit(workflow);
    const calls = [];
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async (...args) => { calls.push(['record', ...args]); return true; },
        getMediaOwnerReferenceList: async (_workflowId, ownerType) => ({ generation: ownerType === 'workflow-node' ? 4 : 2 }),
        replaceMediaOwnerReferenceList: async (request) => { calls.push(['replace', request]); return { status: 'committed' }; }
    });

    assert.equal(await committer.commitPersistedWorkflow(prepared), true);
    assert.deepEqual(calls[0], ['record', 'workflow-a', 1, 'epoch-1', [
        { ownerType: 'workflow-node', ownerId: 'generate', assetKeys: ['media:first', 'media:first', 'media:second'] },
        { ownerType: 'workflow-import', ownerId: 'import', assetKeys: ['media:imported'] }
    ]]);
    assert.deepEqual(calls.slice(1).map((call) => ({
        ownerType: call[1].ownerType,
        ownerId: call[1].ownerId,
        expectedGeneration: call[1].expectedGeneration,
        documentRevision: call[1].documentRevision,
        storageEpoch: call[1].storageEpoch,
        assetKeys: call[1].assetKeys
    })), [
        { ownerType: 'workflow-node', ownerId: 'generate', expectedGeneration: 4, documentRevision: 1, storageEpoch: 'epoch-1', assetKeys: ['media:first', 'media:first', 'media:second'] },
        { ownerType: 'workflow-import', ownerId: 'import', expectedGeneration: 2, documentRevision: 1, storageEpoch: 'epoch-1', assetKeys: ['media:imported'] }
    ]);
});

test('a confirmed missing-media operation keeps its captured owner generation for CAS', async () => {
    let request;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 9 }),
        replaceMediaOwnerReferenceList: async (value) => (request = value, { status: 'conflict' })
    });
    committer.expectNextOwnerGeneration({
        workflowId: 'workflow-a', ownerType: 'workflow-node', ownerId: 'node-a',
        generation: 3, documentRevision: 4
    });
    const committed = await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 5,
        nodes: [{ id: 'node-a', type: 'ImageGenerate', data: { mediaAssetKeys: ['media:new'] } }]
    });
    assert.equal(committed, false);
    assert.equal(request.expectedGeneration, 3);
});

test('a changed storage epoch is rejected before a confirmed document save', async () => {
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-new' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 1 }),
        replaceMediaOwnerReferenceList: async () => ({ status: 'committed' })
    });
    committer.expectNextOwnerGeneration({
        workflowId: 'workflow-a', ownerType: 'workflow-node', ownerId: 'node-a',
        generation: 1, documentRevision: 4, storageEpoch: 'epoch-old'
    });
    assert.equal(await committer.validateExpectedStorageEpoch('workflow-a'), false);
});

test('an interrupted batch keeps all temporary owners until every formal list is confirmed and reports the recovery phase', async () => {
    const saved = {
        workflowId: 'batch', mediaOwnershipRevision: 7,
        nodes: ['first', 'second'].map(id => ({
            id, type: 'ImageGenerate', data: {
                mediaAssetKeys: ['media:' + id],
                mediaOwnershipTemporaryOwners: [{ ownerId: id, assetKeys: ['media:' + id] }]
            }
        }))
    };
    let interrupt = 'promotion', epoch = 'initial';
    const protectedKeys = new Set(['media:first', 'media:second']);
    const formal = new Map();
    const storage = createMediaOwnershipCoordinator({
        getStorageSafetyStatus: async () => ({ storageEpoch: epoch }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async (_workflow, _type, id) => formal.get(id),
        replaceMediaOwnerReferenceList: async request => {
            if (request.ownerId === 'second' && interrupt === 'promotion') return { status: 'retryable' };
            if (formal.has(request.ownerId)) return { status: 'already-committed' };
            formal.set(request.ownerId, { documentRevision: request.documentRevision, generation: 1 });
            return { status: 'committed' };
        },
        removeMediaReference: async (_type, _id, key) => {
            if (interrupt === 'release') return false;
            protectedKeys.delete(key);
            return true;
        }
    });
    const attempt = () => storage.reconcilePersistentWorkflow(saved, { expectedStorageEpoch: 'initial' });
    const pending = await attempt();
    assert.deepEqual([...protectedKeys], ['media:first', 'media:second']);
    assert.equal(pending.mediaStatus, 'pending-references');
    interrupt = 'release';
    assert.equal((await attempt()).mediaStatus, 'pending-release');
    assert.equal(formal.size, 2);
    interrupt = '';
    epoch = 'other';
    assert.equal((await attempt()).mediaStatus, 'unverified');
    assert.equal(protectedKeys.size, 2);
    epoch = 'initial';
    assert.equal((await attempt()).mediaStatus, 'committed');
    assert.equal(protectedKeys.size, 0);
});

test('a workflow operation temporary owner is released only after formal promotion', async () => {
    const calls = [];
    const workflow = prepareWorkflowMediaOwnershipCommit({
        workflowId: 'workflow-a',
        nodes: [{ id: 'node', type: 'ImagePreview', data: {
            mediaAssetKeys: ['media:first', 'media:second'],
            mediaOwnershipTemporaryOwners: [{
                ownerId: 'workflow-a:node:operation-a', assetKeys: ['media:first', 'media:second']
            }]
        } }]
    });
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => (calls.push('document'), true),
        getMediaOwnerReferenceList: async () => ({ generation: 0 }),
        replaceMediaOwnerReferenceList: async () => (calls.push('promote'), { status: 'committed' }),
        removeMediaReference: async (_type, _owner, key) => (calls.push(`release:${key}`), true)
    });

    assert.equal(await committer.commitPersistedWorkflow(workflow), true);
    assert.deepEqual(calls, ['document', 'promote', 'release:media:first', 'release:media:second']);
    assert.equal(workflow.nodes[0].data.mediaOwnershipTemporaryOwners, undefined);
});

test('overlapping operation owners release only assets still in the newest formal list', async () => {
    const released = [];
    const workflow = prepareWorkflowMediaOwnershipCommit({
        workflowId: 'workflow-a', nodes: [{ id: 'node', type: 'ImagePreview', data: {
            mediaAssetKeys: ['media:new'], mediaOwnershipTemporaryOwners: [
                { ownerId: 'workflow-a:node:old', assetKeys: ['media:old'] },
                { ownerId: 'workflow-a:node:new', assetKeys: ['media:old', 'media:new'] }
            ]
        } }]
    });
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 2 }),
        replaceMediaOwnerReferenceList: async () => ({ status: 'committed' }),
        removeMediaReference: async (_type, ownerId, assetKey) => (released.push([ownerId, assetKey]), true)
    });

    assert.equal(await committer.commitPersistedWorkflow(workflow), true);
    assert.deepEqual(released, [['workflow-a:node:new', 'media:new']]);
    assert.equal(workflow.nodes[0].data.mediaOwnershipTemporaryOwners, undefined);
});

test('a stale owner promotion leaves the persisted Workflow commit unresolved', async () => {
    const prepared = prepareWorkflowMediaOwnershipCommit({
        workflowId: 'workflow-a',
        nodes: [{ id: 'node-a', type: 'ImageGenerate', data: { mediaAssetKeys: ['media:first'] } }]
    });
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 3 }),
        replaceMediaOwnerReferenceList: async () => ({ status: 'stale', generation: 4 })
    });

    assert.equal(await committer.commitPersistedWorkflow(prepared), false);
});

test('Save As prepares an independent Workflow identity and revision', () => {
    const source = { workflowId: 'source', mediaOwnershipRevision: 7, nodes: [] };
    const copy = { ...source, workflowId: 'copy' };

    const prepared = prepareWorkflowMediaOwnershipCommit(copy, { newWorkflowIdentity: true });

    assert.equal(prepared.workflowId, 'copy');
    assert.equal(prepared.mediaOwnershipRevision, 1);
    assert.equal(source.mediaOwnershipRevision, 7);
});

test('an empty Media asset reference list remains in the document manifest to release the previous owner', async () => {
    const prepared = prepareWorkflowMediaOwnershipCommit({
        workflowId: 'workflow-a', nodes: [{ id: 'preview', type: 'ImagePreview', data: {} }]
    });
    const replacements = [];
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async (_workflowId, _revision, _epoch, owners) => {
            assert.deepEqual(owners, [{ ownerType: 'workflow-node', ownerId: 'preview', assetKeys: [] }]);
            return true;
        },
        getMediaOwnerReferenceList: async () => ({ generation: 2, assetKeys: ['media:old'] }),
        replaceMediaOwnerReferenceList: async (request) => (replacements.push(request), { status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow(prepared), true);
    assert.deepEqual(replacements[0].assetKeys, []);
});

test('a legacy ImageImport reference participates in its workflow-import manifest', async () => {
    const prepared = prepareWorkflowMediaOwnershipCommit({
        workflowId: 'workflow-a',
        nodes: [{ id: 'import', type: 'ImageImport', imageImportAssetKey: 'media:imported', data: {} }]
    });
    let manifest = null;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async (_workflowId, _revision, _epoch, owners) => (manifest = owners, true),
        getMediaOwnerReferenceList: async () => null,
        replaceMediaOwnerReferenceList: async () => ({ status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow(prepared), true);
    assert.deepEqual(manifest, [{ ownerType: 'workflow-import', ownerId: 'import', assetKeys: ['media:imported'] }]);
});

test('a persisted Workflow reopened after interruption retries the same ownership revision', async () => {
    const prepared = prepareWorkflowMediaOwnershipCommit({
        workflowId: 'workflow-a', mediaOwnershipRevision: 4,
        nodes: [{ id: 'preview', type: 'ImagePreview', data: { mediaAssetKeys: ['media:first'] } }]
    });
    const requests = [];
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async (_workflowId, revision) => (requests.push(['record', revision]), true),
        getMediaOwnerReferenceList: async () => ({ generation: 3 }),
        replaceMediaOwnerReferenceList: async (request) => (requests.push(['replace', request.documentRevision]), { status: 'already-committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({ ...prepared, mediaOwnershipRevision: 4 }), true);
    assert.deepEqual(requests, [['record', 4], ['replace', 4]]);
});

test('recovery reuses the original generation for an owner already promoted at the document revision', async () => {
    const prepared = { workflowId: 'workflow-a', mediaOwnershipRevision: 5,
        nodes: [{ id: 'first', type: 'ImagePreview', data: { mediaAssetKeys: ['media:first'] } }] };
    let request = null;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 8, documentRevision: 5 }),
        replaceMediaOwnerReferenceList: async (value) => (request = value, { status: 'already-committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow(prepared), true);
    assert.equal(request.expectedGeneration, 7);
});

test('deleting a node commits an empty list for its previous Media asset owner', async () => {
    const manifests = [];
    let transition = null;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => [{ ownerType: 'workflow-node', ownerId: 'deleted', generation: 2 }],
        recordMediaWorkflowRevision: async (_workflowId, _revision, _epoch, owners) => (manifests.push(...owners), true),
        getMediaOwnerReferenceList: async () => ({ generation: 2, documentRevision: 1 }),
        replaceMediaOwnerReferenceList: async (request) => (transition = request, { status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 2, nodes: []
    }), true);
    assert.deepEqual(manifests, [{ ownerType: 'workflow-node', ownerId: 'deleted', assetKeys: [], deleted: true }]);
    assert.equal(transition.operationId, 'workflow-delete:2');
    assert.equal(transition.intent, 'delete');
});

test('restoring a tombstoned node uses an explicit workflow-undo transition', async () => {
    let transition = null;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => [{
            ownerType: 'workflow-node', ownerId: 'node', generation: 2, documentRevision: 2, tombstoned: true
        }],
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 2, documentRevision: 2, tombstoned: true }),
        replaceMediaOwnerReferenceList: async (request) => (transition = request, { status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 3,
        mediaOwnershipRestoreOwnerIds: [{ ownerId: 'workflow-node:node', documentRevision: 3 }],
        nodes: [{ id: 'node', type: 'ImagePreview', data: { mediaAssetKeys: ['media:first'] } }]
    }), true);
    assert.equal(transition.operationId, 'workflow-undo:3');
    assert.equal(transition.intent, 'undo');
});

test('Redo restoring a tombstoned node uses an explicit workflow-redo transition', async () => {
    let transition = null;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => [{
            ownerType: 'workflow-node', ownerId: 'node', generation: 2, documentRevision: 2, tombstoned: true
        }],
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 2, documentRevision: 2, tombstoned: true }),
        replaceMediaOwnerReferenceList: async (request) => (transition = request, { status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 3,
        mediaOwnershipRestoreOwnerIds: [{ ownerId: 'workflow-node:node', documentRevision: 3, intent: 'redo' }],
        nodes: [{ id: 'node', type: 'ImagePreview', data: { mediaAssetKeys: ['media:first'] } }]
    }), true);
    assert.equal(transition.operationId, 'workflow-redo:3');
    assert.equal(transition.intent, 'redo');
});

test('a restore marker from an older document revision cannot authorize a recreated node', async () => {
    let promoted = false;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => [{ ownerType: 'workflow-node', ownerId: 'node', tombstoned: true }],
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 4, documentRevision: 4, tombstoned: true }),
        replaceMediaOwnerReferenceList: async () => (promoted = true, { status: 'committed' })
    });

    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 5,
        mediaOwnershipRestoreOwnerIds: [{ ownerId: 'workflow-node:node', documentRevision: 3 }],
        nodes: [{ id: 'node', type: 'ImagePreview', data: { mediaAssetKeys: ['media:first'] } }]
    }), false);
    assert.equal(promoted, false);
});

test('a recreated node id without explicit Undo cannot restore a tombstoned consumer', async () => {
    let promoted = false;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => [{ ownerType: 'workflow-node', ownerId: 'node', tombstoned: true }],
        recordMediaWorkflowRevision: async () => true,
        getMediaOwnerReferenceList: async () => ({ generation: 2, documentRevision: 2, tombstoned: true }),
        replaceMediaOwnerReferenceList: async () => (promoted = true, { status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 3,
        nodes: [{ id: 'node', type: 'ImagePreview', data: { mediaAssetKeys: ['media:first'] } }]
    }), false);
    assert.equal(promoted, false);
});

test('a later save skips a consumer that is already tombstoned and still absent', async () => {
    let transitions = 0;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => [{ ownerType: 'workflow-node', ownerId: 'deleted', tombstoned: true }],
        recordMediaWorkflowRevision: async (_workflowId, _revision, _epoch, owners) => (assert.deepEqual(owners, []), true),
        getMediaOwnerReferenceList: async () => null,
        replaceMediaOwnerReferenceList: async () => (transitions += 1, { status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 3, nodes: []
    }), true);
    assert.equal(transitions, 0);
});

test('an unavailable previous-owner inventory leaves the Workflow ownership commit retryable', async () => {
    let recorded = false;
    const committer = createWorkflowMediaOwnershipCommitter({
        getStorageSafetyStatus: async () => ({ storageEpoch: 'epoch-1' }),
        listMediaOwnerReferenceLists: async () => null,
        recordMediaWorkflowRevision: async () => (recorded = true),
        getMediaOwnerReferenceList: async () => null,
        replaceMediaOwnerReferenceList: async () => ({ status: 'committed' })
    });
    assert.equal(await committer.commitPersistedWorkflow({
        workflowId: 'workflow-a', mediaOwnershipRevision: 2, nodes: []
    }), false);
    assert.equal(recorded, false);
});
