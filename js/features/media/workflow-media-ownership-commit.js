import { getNodeMediaOperationId } from './workflow-media-operation.js';
import { createMediaOwnershipTransition } from './media-ownership-transition.js';
import { interruptedImageKeys } from '../persistence/snapshot-media-keys.js';
import { readProductRetouchComparison } from '../product-retouch/product-retouch-comparison.js';
import { getCommerceImageSetHistoryAssetKeys } from '../ecommerce-image-set/commerce-image-set-plan.js';

const MEDIA_OWNER_TYPES = Object.freeze({
    ImageImport: 'workflow-import'
});
const MEDIA_OWNER_NODE_TYPES = new Set([
    'ImageGenerate', 'ImagePreview', 'ImageImport', 'ImageResize', 'ImageSave', 'ImageCompare', 'ImageMerge', 'VideoGenerate',
    'ECommerceImageSet', 'ProductRetouch', 'BatchSweep'
]);

function readMediaAssetKeys(node) {
    const keys = Array.isArray(node?.data?.mediaAssetKeys)
        ? node.data.mediaAssetKeys
        : (Array.isArray(node?.mediaAssetKeys) ? node.mediaAssetKeys : []);
    const importKey = node?.imageImportAssetKey || node?.data?.imageImportAssetKey;
    const result = [...keys, ...(keys.length === 0 && importKey ? [importKey] : [])]
        .filter((key) => typeof key === 'string' && key.startsWith('media:'));
    result.push(...interruptedImageKeys(node));
    const comparison = readProductRetouchComparison(node);
    if (comparison) result.push(comparison.originalAssetKey);
    if (node?.type === 'ECommerceImageSet') {
        const live = new Set(result);
        for (const key of getCommerceImageSetHistoryAssetKeys(node.commerceImageSet ?? node.data?.commerceImageSet)) {
            if (!live.has(key)) result.push(key);
        }
    }
    if (node?.type === 'BatchSweep') {
        const round = node.batchSweepRound ?? node.data?.batchSweepRound;
        for (const key of (round?.referenceIdentities || []).map(reference => reference.assetKey)) {
            if (typeof key === 'string' && key.startsWith('media:') && !result.includes(key)) result.push(key);
        }
    }
    const videos = node?.data?.videos ?? node?.videos;
    const single = node?.data?.video ?? node?.video;
    const videoKeys = (Array.isArray(videos) && videos.length ? videos.map(video => video?.assetKey)
        : [node?.data?.audioAssetKey || node?.audioAssetKey || single?.assetKey || node?.data?.videoAssetKey || node?.videoAssetKey])
        .filter(key => typeof key === 'string' && key.startsWith('media:'));
    // Existing video-node manifests may already contain the video list. Merge
    // missing occurrences while keeping repeated batch positions and order.
    const available = new Map(), required = new Map();
    result.forEach(key => available.set(key, (available.get(key) || 0) + 1));
    for (const key of videoKeys) {
        const count = (required.get(key) || 0) + 1; required.set(key, count);
        if (count > (available.get(key) || 0)) result.push(key);
    }
    return result;
}

export function getPromptAgentResultRuns(workflow) {
    const conversation = workflow?.promptAgent;
    const seen = new Set();
    return [...(conversation?.archivedMessages || []), ...(conversation?.messages || [])]
        .flatMap((message) => Array.isArray(message?.runs) ? message.runs : [])
        .filter((run) => {
            if (!run?.runId || seen.has(run.runId)) return false;
            seen.add(run.runId);
            return true;
        });
}

export function collectWorkflowMediaOwnerLists(workflow) {
    const nodes = (workflow?.nodes || []).flatMap((node) => {
        const assetKeys = readMediaAssetKeys(node);
        if (!node?.id || (!MEDIA_OWNER_NODE_TYPES.has(node.type) && assetKeys.length === 0)) return [];
        return [{
            ownerType: getWorkflowMediaOwnerType(node),
            ownerId: node.id,
            assetKeys
        }];
    });
    const conversation = workflow?.promptAgent;
    const groups = new Map([...(conversation?.archivedMessages || []), ...(conversation?.messages || [])]
        .map(message => message.proposalGroup).filter(group => group?.id).map(group => [group.id, group]));
    return [...nodes, ...[...groups.values()].map(group => ({ ownerType: 'prompt-agent-result', ownerId: `proposal:${group.id}`, assetKeys: readMediaAssetKeys(group) })), ...getPromptAgentResultRuns(workflow).map((run) => ({
        ownerType: 'prompt-agent-result', ownerId: run.runId, assetKeys: readMediaAssetKeys(run)
    }))];
}

export function getWorkflowMediaOwnerType(node) {
    return MEDIA_OWNER_TYPES[node?.type] || 'workflow-node';
}

export function prepareWorkflowMediaOwnershipCommit(workflow, { newWorkflowIdentity = false } = {}) {
    if (!workflow?.workflowId) throw new Error('Workflow identity is required for Media asset ownership');
    const previousRevision = newWorkflowIdentity ? 0 : Number(workflow.mediaOwnershipRevision || 0);
    return {
        ...workflow,
        mediaOwnershipRevision: Math.max(0, previousRevision) + 1
    };
}

export function createWorkflowMediaOwnershipCommitter({
    getStorageSafetyStatus,
    getMediaOwnerReferenceList,
    listMediaOwnerReferenceLists = async () => [],
    recordMediaWorkflowRevision,
    replaceMediaOwnerReferenceList,
    removeMediaReference = async () => false,
    cancelWorkflowNodeMediaOperation = null,
    recordMediaOwnershipReconciliation = async () => false
}) {
    const transition = createMediaOwnershipTransition({
        replaceOwnerReferenceList: replaceMediaOwnerReferenceList,
        releaseTemporaryOwner: async ({ owner, nextAssetKeys, workflowId, documentRevision, storageEpoch }) => {
            const results = await Promise.all([...new Set(nextAssetKeys || [])].map((assetKey) => (
                removeMediaReference(owner.ownerType, owner.ownerId, assetKey, { workflowId, documentRevision, storageEpoch })
            )));
            return { status: results.every(Boolean) ? 'committed' : 'needs-reconciliation' };
        }
    });
    const expectedOwnerGenerations = new Map();

    function expectNextOwnerGeneration({ workflowId, ownerType, ownerId, generation, documentRevision, storageEpoch }) {
        expectedOwnerGenerations.set(`${workflowId}\0${ownerType}\0${ownerId}`, {
            generation: Number(generation),
            documentRevision: Number(documentRevision),
            storageEpoch: String(storageEpoch || '')
        });
    }

    function clearExpectedOwnerGeneration({ workflowId, ownerType, ownerId }) {
        expectedOwnerGenerations.delete(`${workflowId}\0${ownerType}\0${ownerId}`);
    }

    async function validateExpectedStorageEpoch(workflowId) {
        const expectations = Array.from(expectedOwnerGenerations.entries())
            .filter(([key]) => key.startsWith(`${workflowId}\0`));
        if (expectations.length === 0) return true;
        const storageEpoch = String((await getStorageSafetyStatus())?.storageEpoch || '');
        const valid = storageEpoch && expectations.every(([, value]) => value.storageEpoch === storageEpoch);
        if (!valid) expectations.forEach(([key]) => expectedOwnerGenerations.delete(key));
        return valid;
    }

    function getExpectedStorageEpoch(workflowId) {
        const expectation = Array.from(expectedOwnerGenerations.entries())
            .find(([key]) => key.startsWith(`${workflowId}\0`));
        return expectation?.[1]?.storageEpoch || '';
    }

    async function commitPersistedWorkflow(workflow, progress = {}) {
        const workflowId = String(workflow?.workflowId || '').trim();
        const documentRevision = Number(workflow?.mediaOwnershipRevision || 0);
        if (!workflowId || !Number.isInteger(documentRevision) || documentRevision < 1) return false;

        const safety = await getStorageSafetyStatus();
        const storageEpoch = String(safety?.storageEpoch || '');
        if (!storageEpoch) return false;
        if (progress.expectedStorageEpoch && storageEpoch !== progress.expectedStorageEpoch) {
            progress.storageEpochMismatch = true;
            return false;
        }
        progress.storageEpoch = storageEpoch;
        const staleExpectationKeys = Array.from(expectedOwnerGenerations.entries())
            .filter(([key, value]) => key.startsWith(`${workflowId}\0`) && value.storageEpoch && value.storageEpoch !== storageEpoch)
            .map(([key]) => key);
        if (staleExpectationKeys.length > 0) {
            staleExpectationKeys.forEach((key) => expectedOwnerGenerations.delete(key));
            return false;
        }
        progress.mediaStatus = 'pending-references';
        const ownerReferenceLists = collectWorkflowMediaOwnerLists(workflow);
        const temporaryOwners = new Map((workflow.nodes || []).map((node) => [
            `${getWorkflowMediaOwnerType(node)}\0${node.id}`,
            { holder: node.data, owners: Array.isArray(node?.data?.mediaOwnershipTemporaryOwners)
                ? node.data.mediaOwnershipTemporaryOwners : [] }
        ]));
        getPromptAgentResultRuns(workflow).forEach((run) => temporaryOwners.set(`prompt-agent-result\0${run.runId}`, {
            holder: run,
            owners: Array.isArray(run.mediaOwnershipTemporaryOwners) ? run.mediaOwnershipTemporaryOwners : []
        }));
        const identities = new Set(ownerReferenceLists.map((owner) => `${owner.ownerType}\0${owner.ownerId}`));
        const restoredOwnerIntents = new Map((Array.isArray(workflow.mediaOwnershipRestoreOwnerIds)
            ? workflow.mediaOwnershipRestoreOwnerIds : [])
            .filter((marker) => Number(marker?.documentRevision) === documentRevision)
            .map((marker) => [marker.ownerId, marker.intent === 'redo' ? 'redo' : 'undo']));
        const previousOwners = await listMediaOwnerReferenceLists(workflowId);
        if (!Array.isArray(previousOwners)) return false;
        for (const previous of previousOwners) {
            if (!identities.has(`${previous.ownerType}\0${previous.ownerId}`)) {
                if (previous.tombstoned && Number(previous.documentRevision) !== documentRevision) continue;
                ownerReferenceLists.push({ ownerType: previous.ownerType, ownerId: previous.ownerId, assetKeys: [], deleted: true });
            } else if ((previous.tombstoned || Number(previous.documentRevision) === documentRevision)
                    && restoredOwnerIntents.has(`${previous.ownerType}:${previous.ownerId}`)) {
                const current = ownerReferenceLists.find((owner) => (
                    owner.ownerType === previous.ownerType && owner.ownerId === previous.ownerId
                ));
                if (current) current.restored = restoredOwnerIntents.get(`${previous.ownerType}:${previous.ownerId}`);
            }
        }
        if (previousOwners.some(owner => Number(owner.documentRevision) > documentRevision)) return false;
        if (!await recordMediaWorkflowRevision(
            workflowId, documentRevision, storageEpoch, ownerReferenceLists
        )) return false;

        for (const owner of ownerReferenceLists) {
            const current = await getMediaOwnerReferenceList(workflowId, owner.ownerType, owner.ownerId);
            if (current?.tombstoned && !owner.restored && !owner.deleted) return false;
            const operationKind = owner.deleted ? 'workflow-delete' : (owner.restored ? `workflow-${owner.restored}` : 'workflow-save');
            const operationId = `${operationKind}:${documentRevision}`;
            const expectationKey = `${workflowId}\0${owner.ownerType}\0${owner.ownerId}`;
            const requestedExpectation = expectedOwnerGenerations.get(expectationKey);
            if (requestedExpectation?.storageEpoch && requestedExpectation.storageEpoch !== storageEpoch) {
                expectedOwnerGenerations.delete(expectationKey);
                return false;
            }
            const expectedGeneration = requestedExpectation
                && requestedExpectation.documentRevision + 1 === documentRevision
                ? requestedExpectation.generation
                : (Number(current?.documentRevision) === documentRevision
                    ? Math.max(0, Number(current?.generation || 0) - 1)
                    : Number(current?.generation || 0));
            const result = await transition.replaceOwnerReferenceList({
                operationId,
                owner: { ownerType: owner.ownerType, ownerId: owner.ownerId },
                workflowId,
                intent: owner.deleted ? 'delete' : (owner.restored || 'save'),
                idempotencyKey: `${workflowId}:${operationId}:${owner.ownerType}:${owner.ownerId}`,
                expectedOwnerRevision: expectedGeneration,
                documentRevision,
                storageEpoch,
                nextAssetKeys: owner.assetKeys,
                reason: owner.deleted ? 'workflow-delete' : 'workflow-save'
            });
            expectedOwnerGenerations.delete(expectationKey);
            if (!['committed', 'already-committed'].includes(result?.status)) {
                progress.missingAsset = result?.reason === 'missing-asset';
                return false;
            }
        }

        // Recovery of an interrupted batch must never discard protection for
        // any member until every persistent owner in this revision is durable.
        progress.mediaStatus = 'pending-release';
        for (const owner of ownerReferenceLists) {
            const temporaryOwner = temporaryOwners.get(`${owner.ownerType}\0${owner.ownerId}`);
            if (temporaryOwner) {
                const publishedAssetKeys = new Set(owner.assetKeys || []);
                const released = await Promise.all(temporaryOwner.owners.map(async (candidate) => {
                    if (!Array.isArray(candidate?.assetKeys)) return { status: 'committed' };
                    const operationId = getNodeMediaOperationId(candidate.ownerId, workflowId, owner.ownerId);
                    if (owner.ownerType === 'workflow-import' && operationId && cancelWorkflowNodeMediaOperation
                        && candidate.assetKeys.some(key => !publishedAssetKeys.has(key))) {
                        // The replacement is durable. Retire the superseded import, including its temporary reference.
                        await cancelWorkflowNodeMediaOperation(workflowId, owner.ownerId, operationId);
                        return { status: 'committed' };
                    }
                    return transition.releaseTemporaryOwner({
                        operationId: candidate.ownerId,
                        workflowId,
                        documentRevision,
                        owner: { ownerType: 'workflow-operation', ownerId: candidate.ownerId },
                        storageEpoch,
                        nextAssetKeys: [...new Set(candidate.assetKeys)]
                            .filter(assetKey => publishedAssetKeys.has(assetKey)),
                        reason: 'temporary-owner-release'
                    });
                }));
                if (!released.every((result) => ['committed', 'already-committed'].includes(result.status))) {
                    await recordMediaOwnershipReconciliation({
                        workflowId,
                        ownerType: owner.ownerType,
                        ownerId: owner.ownerId,
                        documentRevision,
                        reason: 'temporary-owner-release-failed',
                        status: 'needs_reconciliation'
                    });
                    return false;
                }
                if (temporaryOwner.holder) {
                    delete temporaryOwner.holder.mediaOwnershipTemporaryOwners;
                }
            }
        }
        progress.mediaStatus = 'committed';
        return true;
    }

    async function reconcilePersistedWorkflow(workflow, { expectedStorageEpoch } = {}) {
        const progress = { expectedStorageEpoch, mediaStatus: 'unverified' };
        try {
            await commitPersistedWorkflow(workflow, progress);
        } catch (error) {
            progress.error = error;
        }
        return progress;
    }

    return {
        commitPersistedWorkflow,
        reconcilePersistedWorkflow,
        expectNextOwnerGeneration,
        clearExpectedOwnerGeneration,
        validateExpectedStorageEpoch,
        getExpectedStorageEpoch
    };
}

export function createMediaOwnershipCoordinator(options) {
    const committer = createWorkflowMediaOwnershipCommitter(options);
    return Object.freeze({
        commitPersistentWorkflow: (workflow) => committer.commitPersistedWorkflow(workflow),
        reconcilePersistentWorkflow: committer.reconcilePersistedWorkflow,
        expectTemporaryOwnerGeneration: (request) => committer.expectNextOwnerGeneration(request),
        clearTemporaryOwnerGeneration: (request) => committer.clearExpectedOwnerGeneration(request),
        validateStorageEpoch: (workflowId) => committer.validateExpectedStorageEpoch(workflowId),
        getExpectedStorageEpoch: (workflowId) => committer.getExpectedStorageEpoch(workflowId)
    });
}

