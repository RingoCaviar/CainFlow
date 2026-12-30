import { resolveSaveFilename } from '../../core/save-filename.js';
import { beginCanvasLoad } from '../ui/canvas-load-state.js';
import { getNodeMediaOperationId } from '../media/workflow-media-operation.js';
import { createWorkflowAutosave } from './workflow-autosave.js';
import { createWorkflowOccupancy } from './workflow-occupancy.js';
import { bindPackageActions } from './workflow-package-actions.js';
import { stageProjectMedia } from './workflow-package.js';
import { shareWorkflowJson } from './workflow-json.js';
/**
 * 负责工作流文件管理，包括列表渲染、保存、加载、删除与校验提示。
 */
import { renderWorkflowToolbarStatus } from '../ui/workflow-toolbar-status.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { createSelectionApi } from '../../canvas/selection.js';
import * as localWorkflowServices from '../../services/workflow-api.js';
import {
    buildWorkflowModelWarningMessage,
    resolveWorkflowModelReferences
} from '../persistence/workflow-model-resolver.js';
import { migrateLegacyWorkflowData } from '../persistence/legacy-node-migration.js';
import { openDialogStyle1 } from '../ui/dialog-style-1.js';
import { cleanupElementResources } from '../../core/common-utils.js';
import {
    createWorkflowDesk
} from './workflow-desk.js';
import {
    createWorkflowSessionSelectionAdapter,
    createWorkflowSelectionAdapter
} from './workflow-selection-adapter.js';
import { ensureWorkflowDocumentIdentity } from './workflow-identity.js';
import {
    replaceWorkflowTabData,
    retainActiveWorkflowTabDuringRefresh
} from './workflow-tab-revision.js';
import { removeWorkflowTabsTransaction } from './workflow-tab-close.js';
import { serializeConnection } from '../../canvas/connection-snapshot.js';
import { applyWorkflowPersistenceExtensions } from '../../nodes/node-persistence-extensions.js';
import { preserveEditorNodeSize } from '../../nodes/node-size-persistence.js';
import { remapCopiedPromptImageMentions } from '../../nodes/prompt-image-mentions.js';
import { createLegacyMediaMigrationCoordinator } from '../media/legacy-media-migration.js';
import { readProductRetouchComparison } from '../product-retouch/product-retouch-comparison.js';
import { getCommerceImageSetHistoryAssetKeys } from '../ecommerce-image-set/commerce-image-set-plan.js';
import {
    createMediaOwnershipCoordinator,
    getPromptAgentResultRuns,
    getWorkflowMediaOwnerType,
    prepareWorkflowMediaOwnershipCommit
} from '../media/workflow-media-ownership-commit.js';
import {
    getWorkflowMoveEligibility,
    hasRunningWorkflowInFolder,
    listWorkflowNamesInFolder,
    moveFolderWorkflowsToRoot,
    persistEligibleWorkflowMoves,
    persistWorkflowRenameIfEligible
} from './workflow-folder-policy.js';

export function workflowHasMissingMedia(tab) {
    return (tab?.data?.nodes || []).some((node) => (
        node?.mediaIntegrity?.state === 'missing'
        || node?.data?.mediaIntegrity?.state === 'missing'
    ));
}

export function getWorkflowCardStateLabel({ running, runResult, missingMedia = false }) {
    if (running) return '\u8fd0\u884c\u4e2d';
    if (runResult === 'success') return '\u5df2\u5b8c\u6210';
    if (runResult === 'error') return '\u5931\u8d25';
    if (missingMedia) return '\u5a92\u4f53\u7f3a\u5931';
    return '';
}

function getWorkflowCardTitle(name, isActive, isOpen) {
    const status = isActive ? '当前活动工作流' : isOpen ? '已打开，非当前活动工作流' : '未打开，点击打开';
    return `${name} · ${status}`;
}

export function createWorkflowManagerApi({
    state,
    workflowServices = localWorkflowServices,
    retainUnnamedDraft = false,
    createOccupancy = createWorkflowOccupancy,
    selectionApi = createSelectionApi({ state }),
    nodeSerializer,
    viewportApi,
    addNode,
    updateAllConnections,
    updatePortStyles,
    onConnectionsChanged = () => {},
    scheduleSave,
    saveSession = () => {},
    showToast,
    panelManager,
    clearImageAssets = null,
    clearOrphanedNodeAssets = null,
    clearOrphanedImageImportAssets = null,
    referenceMediaAsset = async () => false,
    removeMediaReference = async () => false,
    cancelWorkflowNodeMediaOperation = null,
    releaseWorkflowMediaAssets = async () => false,
    getStorageSafetyStatus = async () => null,
    getMediaOwnerReferenceList = async () => null,
    listMediaOwnerReferenceLists = async () => [],
    recordMediaWorkflowRevision = async () => false,
    replaceMediaOwnerReferenceList = async () => null,
    putMediaAsset = async () => null,
    getImageAssetBlob,
    getImageAsset = async () => null,
    getImageAssetList = async () => [],
    mediaAssetExists = async () => true,
    deleteImageAsset = async () => false,
    clearUndoStack = () => {},
    pushHistory = () => {},
    updateCacheUsage = () => {},
    recordWorkflowDiagnostic = async () => {},
    onWorkflowViewApplied = () => {},
    restoreGroupsAndNotes = null,
    onRetouchComparisonRemoved = () => {},
    onWorkflowReleased = () => {},
    getPromptAgentState = () => null,
    applyPromptAgentState = () => {},
    refreshRecoverableMediaNodes = async () => {},
    waitForImageRestores = async () => {},
    beginMediaRestoreBatch = () => {},
    endMediaRestoreBatch = () => {},
    finalizeMediaRestoreBatch = async () => {},
    prepareDetachedEditorView = null,
    releaseDetachedEditorView = () => false,
    documentRef = document,
    windowRef = window,
    localStorageRef = localStorage
}) {
    const {
        createWorkflowFolder: createWorkflowFolderService,
        deleteWorkflowFolder: deleteWorkflowFolderService,
        deleteWorkflowFile: deleteWorkflowFileService,
        fetchWorkflows: fetchWorkflowsService,
        fetchWorkflowEntries: fetchWorkflowEntriesService,
        loadWorkflowFromFile: loadWorkflowFromFileService,
        readWorkflowProtection,
        renameWorkflowFolder: renameWorkflowFolderService,
        renameWorkflowFile: renameWorkflowFileService,
        saveWorkflowToFile: saveWorkflowToFileService
    } = workflowServices;
    const legacyMediaMigration = createLegacyMediaMigrationCoordinator({
        getImageAsset, getImageAssetList, putMediaAsset, removeMediaReference, deleteImageAsset
    });
    const mediaOwnership = createMediaOwnershipCoordinator({
        getStorageSafetyStatus,
        getMediaOwnerReferenceList,
        listMediaOwnerReferenceLists,
        recordMediaWorkflowRevision,
        replaceMediaOwnerReferenceList,
        removeMediaReference,
        cancelWorkflowNodeMediaOperation
    });
    async function referenceCopiedWorkflowMedia(workflowData, workflowId) {
        const appliedRefs = [];
        for (const node of workflowData?.nodes || []) {
            const ownerType = getWorkflowMediaOwnerType(node);
            const mediaKeys = Array.isArray(node?.mediaAssetKeys) ? node.mediaAssetKeys : node?.data?.mediaAssetKeys;
            const importKey = ownerType === 'workflow-import'
                ? (node?.imageImportAssetKey || node?.data?.imageImportAssetKey || '')
                : '';
            const comparison = readProductRetouchComparison(node);
            const keys = comparison ? [comparison.resultAssetKey, comparison.originalAssetKey]
                : mediaKeys?.length > 0 ? mediaKeys : [importKey];
            const history = node.type === 'ECommerceImageSet'
                ? getCommerceImageSetHistoryAssetKeys(node.commerceImageSet ?? node.data?.commerceImageSet) : [];
            for (const key of new Set([...keys, ...history].filter(key => typeof key === 'string' && key.startsWith('media:')))) {
                if (!await referenceMediaAsset(ownerType, `${workflowId}:${node.id}`, key)) {
                    await Promise.all(appliedRefs.map(({ ownerType: appliedOwnerType, ownerId, assetKey }) =>
                        removeMediaReference(appliedOwnerType, ownerId, assetKey)));
                    return false;
                }
                appliedRefs.push({ ownerType, ownerId: `${workflowId}:${node.id}`, assetKey: key });
            }
        }
        return true;
    }
    const WORKFLOW_VERSION = '1.3';
    const TAB_COLORS = 6;
    const RUN_RESULT_SUCCESS = 'success';
    const RUN_RESULT_ERROR = 'error';
    const WORKFLOW_ROOT_DROP_GAP = 12;
    const WORKFLOW_SIDEBAR_DEFAULT_WIDTH = 320;
    const WORKFLOW_SIDEBAR_MIN_WIDTH = 260;
    const WORKFLOW_SIDEBAR_MAX_WIDTH = 680;
    const WORKFLOW_LIST_DEFERRED_RENDER_THRESHOLD = 200;
    const WORKFLOW_LIST_RENDER_CHUNK_SIZE = 80;
    let workflowSelectionMode = false;
    let draggingWorkflowName = '';
    let pendingAssetCleanupIncludeCanvas = false;
    let assetCleanupRunning = false;
    let assetCleanupQueued = false;
    let cachedWorkflowEntries = { workflows: [], folders: [] };
    let hasCachedWorkflowEntries = false;
    let workflowListRenderSequence = 0;
    const pendingLegacyMediaMigrations = new Map();
    const removedNodeMedia = new Map();

    function nodeMediaOperationIds(node, workflowId) {
        const receipts = node.data?.mediaOwnershipTemporaryOwners;
        return Array.isArray(receipts)
            ? receipts.map(receipt => getNodeMediaOperationId(receipt?.ownerId, workflowId, node.id)).filter(Boolean)
            : [];
    }

    function rememberRemovedNodeMedia(node) {
        const workflowId = getActiveWorkflowId();
        if (!workflowId || !node?.id) return;
        const keys = [node.imageImportAssetKey, node.data?.imageImportAssetKey, node.data?.mediaAssetKeys?.[0]];
        const legacy = node.type === 'ImageImport' && !keys.some(key => typeof key === 'string' && key.startsWith('media:'));
        const operations = nodeMediaOperationIds(node, workflowId);
        if (!legacy && !operations.length) return;
        if (!removedNodeMedia.has(workflowId)) removedNodeMedia.set(workflowId, new Map());
        const pending = removedNodeMedia.get(workflowId);
        const entry = pending.get(node.id) || { operations: new Set(), legacy: false };
        operations.forEach(operation => entry.operations.add(operation));
        entry.legacy ||= Boolean(legacy);
        pending.set(node.id, entry);
    }

    async function releaseRemovedNodeMedia(document) {
        const workflowId = document.workflowId;
        const pending = removedNodeMedia.get(workflowId);
        if (!pending) return;
        const present = new Map((document.nodes || []).map(node => [node.id, node]));
        let sweepLegacyImports = false;
        for (const [nodeId, entry] of pending) {
            const saved = present.get(nodeId);
            if (saved) {
                // This revision may precede the deletion, or contain an undo.
                for (const operation of nodeMediaOperationIds(saved, workflowId)) entry.operations.delete(operation);
                if (getActiveWorkflowId() === workflowId && state.nodes.has(nodeId)) entry.legacy = false;
            } else {
                sweepLegacyImports ||= entry.legacy;
                entry.legacy = false;
                for (const operation of entry.operations) {
                    if (await cancelWorkflowNodeMediaOperation?.(workflowId, nodeId, operation)) entry.operations.delete(operation);
                }
            }
            if (!entry.legacy && !entry.operations.size) pending.delete(nodeId);
        }
        if (!pending.size) removedNodeMedia.delete(workflowId);
        if (sweepLegacyImports) await clearOrphanedImageImportAssets?.();
    }
    const pendingMediaReleaseStorageKey = 'cainflow_pending_workflow_media_releases';
    const selectedWorkflowNames = new Set();
    const workflowMutationProjectionTokens = new WeakMap();
    const workflowDesk = createWorkflowDesk({
        resolveSelection: async (selection) => selection?.resolve?.() || selection,
        prepareEditorView: async (target) => target.editorView,
        commitSafeEmpty: async () => applySafeEmptyWorkflow({ publishActiveState: false }),
        createWorkflowId,
        recordDiagnostic: recordWorkflowDiagnostic,
        mutateWorkflow: (operation) => mutateWorkflowThroughDesk(operation),
        commitWorkflowMutation: (operation) => commitWorkflowMutationProjection(operation),
        rollbackWorkflowMutation: (operation, projectionToken) => (
            rollbackWorkflowMutationProjection(operation, projectionToken)
        ),
        finalizeWorkflowMutation: (operation) => finalizeWorkflowMutationProjection(operation)
    });

    const saveOutcomes = new Map();
    const legacySaveBases = new Map();
    let visibleSaveWarning;
    const relocatingWorkflows = new Set();
    const deletingWorkflows = new Set();
    const occupancy = createOccupancy(windowRef, () => state.workflowTabs || [], async tabs => {
        for (const tab of [...tabs]) {
            const id = tab.workflowId;
            const revision = tab.data?.mediaOwnershipRevision;
            if (!id || !revision || tab.identityPendingSave) continue;
            const saved = await loadWorkflowFromFileService(tab.name, { fresh: true });
            if (!state.workflowTabs?.includes(tab) || tab.data?.mediaOwnershipRevision !== revision) continue;
            if (saved?.workflowId === id && saved.mediaOwnershipRevision === revision) continue;
            // Keep the local graph and its original save fence, including for
            // background tabs. Only an explicit reopen should replace a draft.
            if (tab.dirty) await saveSession();
            showToast(`“${tab.name}”的磁盘版本已变化或不可用。请重新载入，或使用“另存为”保留当前修改。`, 'warning');
        }
    }, {
        active: () => getActiveWorkflowTab(),
        copied: message => {
            renderWorkflowList();
            showToast(message, 'success');
        },
        flush: async () => { await saveSession(); await flushAutosave(); }
    });
    const autosave = createWorkflowAutosave({
        isBlocked: id => relocatingWorkflows.has(id) || deletingWorkflows.has(id),
        canSave: () => !state.canvasPlanApplying && !state.historyTransitionInProgress && !state.dragging && !state.resizing,
        save: async (workflowId) => {
            const tab = (state.workflowTabs || []).find(tab => tab.workflowId === workflowId);
            if (!tab) return true;
            if (getActiveWorkflowId() === workflowId) snapshotActiveWorkflow();
            return (await workflowDesk.workflow(workflowId).save())?.status === 'committed';
        },
        onSaved: (workflowId, pending) => {
            const tab = (state.workflowTabs || []).find(tab => tab.workflowId === workflowId);
            if (tab) tab.dirty = pending;
            void occupancy.sync();
            if (!pending && tab) refreshWorkflowCardState(tab.name);
            void Promise.resolve(saveSession()).catch(error => console.warn('Session save failed:', error));
        },
        onFailure: (workflowId, error, version) => {
            if (!autosave.isPending(workflowId)) return;
            const outcome = error?.outcome || { documentPersisted: false };
            recordSaveFailure(workflowId, { ...outcome, error, version: outcome.version ?? version });
            void Promise.resolve(saveSession()).catch(error => console.warn('Session save failed:', error));
        }
    });

    function recordSaveFailure(workflowId, outcome) {
        const previous = saveOutcomes.get(workflowId);
        const attempts = previous && !previous.ok && previous.documentRevision === outcome.documentRevision
            ? (previous.attempts || 0) + 1 : 1;
        saveOutcomes.set(workflowId, { ...outcome, attempts });
        const tab = (state.workflowTabs || []).find(tab => tab.workflowId === workflowId);
        if (!tab) return;
        if (outcome.documentPersisted && outcome.storageEpoch && tab.data.mediaOwnershipRevision === outcome.documentRevision) {
            tab.data.mediaOwnershipStorageEpoch = outcome.storageEpoch;
        }
        tab.dirty = getWorkflowSaveState(workflowId).pendingEdits;
        void occupancy.sync();
        refreshWorkflowCardState(tab.name);
    }

    async function restoreHandoff(tab, { openedFromFile = false } = {}) {
        const id = tab?.workflowId;
        const revision = tab?.data?.mediaOwnershipRevision;
        const epoch = tab?.data?.mediaOwnershipStorageEpoch;
        const migration = pendingLegacyMediaMigrations.get(id);
        if (!id || !revision || !epoch || tab.identityPendingSave || migration?.needsPublication) return;
        // File reads are also used for export. Only the committed tab identity
        // can finish a publication, including after a duplicate ID was repaired.
        const current = () => getWorkflowTab(tab.name) === tab && tab.workflowId === id && tab.data?.workflowId === id
            && tab.data.mediaOwnershipRevision === revision && tab.data.mediaOwnershipStorageEpoch === epoch;
        const saved = await loadWorkflowFromFileService(tab.name, { fresh: true }).catch(() => null);
        if (!current() || saved?.workflowId !== id || saved.mediaOwnershipRevision !== revision
                || saved.mediaOwnershipStorageEpoch !== epoch) return;
        const outcome = await finishPublishedWorkflow({ name: tab.name, document: saved, storageEpoch: epoch, migration });
        if (!current()) return;
        // A freshly opened copy has no local handoff to replay. A restored
        // session may have lost its storage, so keep the retry guard there.
        if (openedFromFile && outcome.storageEpochMismatch) return;
        if (outcome.ok) {
            if (saveOutcomes.get(id)?.resume && !tab.dirty) autosave.forget(id);
            saveOutcomes.set(id, outcome);
        } else {
            if (!autosave.isPending(id)) autosave.change(id);
            recordSaveFailure(id, { ...outcome, version: tab.dirty ? -1 : autosave.pendingVersion(id) });
        }
        refreshWorkflowCardState(tab.name);
    }

    function saveWarningFor(tab) {
        const id = tab?.workflowId;
        const outcome = saveOutcomes.get(id);
        if (!outcome || outcome.ok || !autosave.isPending(id)) return null;
        const detail = outcome.error?.message;
        const reason = detail && detail !== '工作流保存失败' ? `：${detail}` : '';
        const label = outcome.publicationUnknown ? '写入待确认' : outcome.status === 409 ? '版本冲突'
            : !outcome.documentPersisted ? '保存失败' : outcome.missingAsset ? '素材缺失'
            : outcome.mediaStatus === 'unverified' ? '素材库待核对'
            : outcome.mediaStatus === 'pending-release' ? '缓存清理未完成' : '素材同步未完成';
        let message = outcome.documentPersisted ? detail : `自动保存失败，修改已保留${reason}`;
        if (outcome.status === 409) message = `自动保存失败，版本冲突，修改已保留${reason}`;
        if (outcome.publicationUnknown) message = `写入结果待确认，修改已保留，请核对已保存的版本或另存为`;
        if (outcome.documentPersisted && getWorkflowSaveState(id).pendingEdits) message += '。另有新修改待写入';
        const quiet = outcome.documentPersisted && !outcome.missingAsset && outcome.attempts === 1
            && ['pending-references', 'pending-release'].includes(outcome.mediaStatus);
        return { id, label, quiet, mcpConflict: outcome.mcpConflict, message: `工作流「${tab.name}」${message}` };
    }

    function createSaveRetry(warning, inList) {
        const retry = documentRef.createElement('button');
        retry.type = 'button';
        retry.className = inList ? 'workflow-save-retry' : 'btn btn-secondary';
        const action = warning.mcpConflict ? '重新打开' : '重试';
        retry.textContent = inList ? warning.label + ' · ' + action : action;
        retry.title = warning.message;
        retry.setAttribute('aria-label', warning.message + '，' + action);
        retry.addEventListener('click', async event => {
            event.stopPropagation();
            retry.disabled = true;
            try {
                if (warning.mcpConflict) {
                    const tab = state.workflowTabs.find(tab => tab.workflowId === warning.id);
                    if (tab) await reopenWorkflowFromFile(tab.name);
                } else await flushAutosave([warning.id]);
            } finally { retry.disabled = false; }
        });
        return retry;
    }

    function syncSaveWarning() {
        const active = saveWarningFor(getActiveWorkflowTab());
        const warning = active?.quiet ? null : active;
        if (visibleSaveWarning?.id === warning?.id && visibleSaveWarning?.message === warning?.message) return;
        visibleSaveWarning?.toast?.dismiss?.();
        visibleSaveWarning?.toast?.element?.remove?.();
        visibleSaveWarning = null;
        if (!warning) return;
        const toast = showToast(warning.message, 'error', 0);
        visibleSaveWarning = { ...warning, toast };
        if (toast?.element && documentRef.createElement) toast.element.appendChild(createSaveRetry(warning, false));
    }

    function syncSaveRetry(item, tab) {
        const warning = saveWarningFor(tab);
        const label = item.querySelector('.workflow-item-state');
        if (!label) return;
        label.hidden = Boolean(warning && !warning.quiet);
        if (warning?.quiet) label.textContent = '正在同步素材';
        const current = item.querySelector('.workflow-save-retry');
        if (current && !warning?.quiet && current.title === warning?.message) return;
        current?.remove();
        if (warning && !warning.quiet) label.after(createSaveRetry(warning, true));
    }

    function queueAutosave(tab) {
        if (!tab) return;
        tab.dirty = true;
        void occupancy.sync();
        autosave.change(tab.workflowId || tab.data?.workflowId);
    }

    async function flushAutosave(workflowIds, options) {
        snapshotActiveWorkflow();
        const ids = workflowIds || workflowDesk.snapshot().open.map(record => record.workflowId);
        for (const id of ids) {
            const tab = (state.workflowTabs || []).find(tab => tab.workflowId === id);
            if ((tab?.dirty || getOpenWorkflowRecord(id)?.pendingExplicitSave) && !autosave.isPending(id)) {
                autosave.change(id);
            }
        }
        const flushed = await autosave.flush(ids, options);
        return { ...flushed, results: flushed.results.map(result => ({
            ...result, ...getWorkflowSaveState(result.workflowId)
        })) };
    }

    function getWorkflowSaveState(workflowId) {
        const outcome = saveOutcomes.get(workflowId);
        if (!outcome) return { pendingEdits: autosave.isPending(workflowId) };
        const { documentPersisted, documentRevision, publicationUnknown = false, storageEpoch, mediaStatus } = outcome;
        return {
            documentPersisted, documentRevision, publicationUnknown, storageEpoch, mediaStatus,
            documentStatus: documentPersisted ? 'committed' : publicationUnknown ? 'unknown'
                : outcome.status === 409 ? 'conflict' : 'failed',
            pendingEdits: autosave.isPending(workflowId)
                && (!documentPersisted || autosave.pendingVersion(workflowId) !== outcome.version)
        };
    }

    function hasPendingAutosave() {
        return autosave.hasPending() || (state.workflowTabs || []).some(tab => tab.dirty)
            || workflowDesk.snapshot().open.some(record => record.pendingExplicitSave);
    }

    function readPendingMediaReleases() {
        try {
            const value = JSON.parse(localStorageRef?.getItem?.(pendingMediaReleaseStorageKey) || '[]');
            return [...new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && id))];
        } catch {
            return [];
        }
    }

    function writePendingMediaReleases(workflowIds) {
        try {
            localStorageRef?.setItem?.(pendingMediaReleaseStorageKey, JSON.stringify([...new Set(workflowIds)]));
        } catch (error) {
            console.warn('Persisting pending workflow media releases failed:', error);
        }
    }

    async function releaseOrQueueWorkflowMedia(workflowIds) {
        const pending = new Set(readPendingMediaReleases());
        for (const workflowId of new Set(workflowIds.filter(Boolean))) {
            try {
                if (await releaseWorkflowMediaAssets(workflowId)) pending.delete(workflowId);
                else pending.add(workflowId);
            } catch (error) {
                pending.add(workflowId);
                console.warn('Releasing workflow Media owners failed:', error);
            }
        }
        writePendingMediaReleases([...pending]);
        return pending.size === 0;
    }
    const getActiveWorkflow = () => workflowDesk.snapshot().active;
    const getActiveWorkflowId = () => getActiveWorkflow()?.workflowId || '';
    const getActiveWorkflowName = () => getActiveWorkflow()?.label || '';
    const getOpenWorkflowRecord = (workflowId) => workflowDesk.snapshot().open
        .find((record) => record.workflowId === workflowId) || null;
    const isWorkflowRunning = (tab) => getOpenWorkflowRecord(tab?.workflowId)?.running === true;
    const getRunningWorkflowNames = () => workflowDesk.snapshot().open
        .filter(({ running }) => running)
        .map(({ label }) => label);
    const inactiveFileImportBatches = new Map();

    function publishWorkflowView(workflow) {
        const batches = inactiveFileImportBatches.get(workflow.workflowId);
        if (batches?.length) {
            const excludeNodeIds = new Set(batches.flat());
            for (const batch of batches) {
                if (batch.some(id => state.nodes.has(id))) pushHistory({ excludeNodeIds });
                batch.forEach(id => excludeNodeIds.delete(id));
            }
            inactiveFileImportBatches.delete(workflow.workflowId);
        }
        onWorkflowViewApplied(workflow);
    }

    const workflowSessionActivator = createWorkflowSessionSelectionAdapter({
        state,
        workflowDesk,
        createWorkflowId,
        prepareEditorView: prepareDetachedEditorView,
        resolveLegacyWorkflowName: async () => {
            const names = await fetchWorkflows({ fallback: null });
            return Array.isArray(names) ? findNextUntitledName(names) : `未命名工作流-${createWorkflowId()}`;
        },
        applyViewport: () => viewportApi.updateCanvasTransform({ updateConnections: false }),
        onViewApplied: publishWorkflowView
    });
    const workflowTargetSelection = createWorkflowSelectionAdapter({
        state,
        getActiveWorkflow,
        workflowDesk,
        createWorkflowId,
        getWorkflowTab,
        ensureWorkflowIdentity: (tab, data) => ensureWorkflowDocumentIdentity(tab, createWorkflowId, data),
        loadWorkflowFromFile,
        prepareWorkflowView,
        prepareEditorView: prepareDetachedEditorView,
        snapshotActiveWorkflow,
        cloneWorkflowData,
        getEmptyWorkflowData,
        resolveWorkflowModelReferences,
        clearUndoStack,
        updatePortStyles,
        applyViewport: () => viewportApi.updateCanvasTransform(),
        onViewApplied: publishWorkflowView,
        onConnectionsChanged,
        scheduleAssetCleanup: scheduleOpenWorkflowAssetCleanup,
        showToast,
        renderWorkflowList,
        scheduleSave,
        saveSession,
        releaseEditorView: releaseDetachedEditorView,
        releaseWorkflowTabMemory,
        enterSafeEmpty: applySafeEmptyWorkflow,
        tabColorCount: TAB_COLORS
    });
    const workflowTargetActivator = { async activate(name, options) {
        const finish = beginCanvasLoad(documentRef);
        try {
            const loading = options?.reloadFromFile || !getWorkflowTab(name);
            const result = await occupancy.duringOpen(reserve => workflowTargetSelection.activate(name, { ...options, reserve }));
            if (result && loading && getActiveWorkflowName() === name) {
                await restoreHandoff(getActiveWorkflowTab(), { openedFromFile: true });
            }
            finish(result === false && state.nodes.size === 0);
            return result;
        } catch (error) { finish(true); throw error; }
    } };

    function applySafeEmptyWorkflow({ publishActiveState = true } = {}) {
        for (const [, node] of state.nodes) {
            try { cleanupElementResources(node.el); } catch {}
            try { node.el?.remove?.(); } catch {}
        }
        state.nodes.clear();
        state.connections = [];
        if (typeof restoreGroupsAndNotes === 'function') {
            restoreGroupsAndNotes([], []);
        } else {
            state.groups?.clear?.();
            state.notes?.clear?.();
            state.selectedGroupId = null;
            state.selectedNoteId = null;
        }
        selectionApi.reset();
        clearUndoStack();
        const centered = getCenteredCanvasState();
        state.canvas.x = centered.x;
        state.canvas.y = centered.y;
        state.canvas.zoom = centered.zoom;
        try { viewportApi.updateCanvasTransform(); } catch {}
        try { onWorkflowViewApplied({ workflowName: '', workflowId: '' }); } catch {}
    }

    function createWorkflowId() {
        if (typeof windowRef?.crypto?.randomUUID === 'function') return windowRef.crypto.randomUUID();
        return `wf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 11)}`;
    }

    async function recoverMcpConflict(tab) {
        const id = tab.workflowId;
        const version = autosave.pendingVersion(id);
        const current = () => getWorkflowTab(tab.name) === tab && tab.workflowId === id
            && autosave.pendingVersion(id) === version;
        const confirmed = await confirmWorkflowDelete({
            title: '重新打开工作流',
            message: `Canvas MCP 已更新「${tab.name}」。要载入已保存的版本吗？`,
            note: '重新打开会放弃当前窗口未保存的修改。需要保留时，请先取消并选择“另存为”。',
            yesText: '放弃修改并重新打开', noText: '取消', focusCancel: true
        });
        if (!confirmed || !current()) return { ok: false };
        const ok = await workflowTargetActivator.activate(tab.name, {
            reloadFromFile: true, expectedWorkflowId: id, isCurrent: current
        });
        // Only retire the rejected draft after the replacement view has committed.
        if (ok && autosave.pendingVersion(id) === version) {
            autosave.forget(id);
            if (saveOutcomes.get(id)?.mcpConflict) saveOutcomes.delete(id);
            refreshWorkflowCardState(tab.name);
            await occupancy.sync();
            await saveSession();
        }
        return { ok, handled: ok };
    }

    async function mutateWorkflowThroughDesk(operation) {
        if (operation.kind === 'relabel-many') {
            const ids = operation.changes.map(change => change.workflowId);
            const saved = await flushAutosave(ids);
            if (saved.results.some(item => item.status !== 'committed')) return { ok: false };
            ids.forEach(id => relocatingWorkflows.add(id));
            const payload = await renameWorkflowFolderOnDisk(operation.previousFolderId, operation.folderId);
            if (!payload) ids.forEach(id => relocatingWorkflows.delete(id));
            return { ok: !!payload, projection: payload, compensate: async () => {
                try {
                    if (!await renameWorkflowFolderOnDisk(operation.folderId, operation.previousFolderId)) throw new Error('Workflow folder rename compensation failed');
                } finally { ids.forEach(id => relocatingWorkflows.delete(id)); }
            } };
        }
        const tab = (state.workflowTabs || []).find((candidate) => (
            candidate?.workflowId === operation.workflowId
            || candidate?.data?.workflowId === operation.workflowId
        ));
        if (!tab) return { ok: false, kind: 'closed-workflow-handle' };
        if (operation.kind === 'save') {
            const data = tab.data;
            const version = autosave.pendingVersion(operation.workflowId);
            const recovery = saveOutcomes.get(operation.workflowId);
            let outcome;
            if (recovery?.resume) {
                outcome = await saveWorkflowToFile(tab.name, data, { recovery });
                if (recovery.version !== version && !outcome.ok && outcome.documentPersisted
                    && outcome.mediaStatus === 'pending-references' && outcome.documentRevision === data.mediaOwnershipRevision
                    && outcome.storageEpoch && !pendingLegacyMediaMigrations.has(operation.workflowId)) {
                    // A later edit can remove a broken reference. Publish only over the
                    // same verified file and storage, retaining all prior protection until commit.
                    outcome = await saveWorkflowToFile(tab.name, data, {
                        returnOutcome: true, strictRevision: true, expectedStorageEpoch: outcome.storageEpoch
                    });
                } else if (outcome.ok && recovery.version !== version) outcome = null;
                else outcome.version = recovery.version;
            }
            outcome ||= await saveWorkflowToFile(tab.name, data, {
                returnOutcome: true, strictRevision: creatingEmptyWorkflow?.sourceId === operation.workflowId
            });
            outcome.version ??= version;
            if (!outcome.ok) throw Object.assign(new Error(outcome.error?.message || '工作流保存失败'), { outcome });
            saveOutcomes.set(operation.workflowId, outcome);
            return { ok: outcome.ok };
        }
        if (operation.kind === 'reload' && autosave.isPending(operation.workflowId)
            && saveOutcomes.get(operation.workflowId)?.mcpConflict) {
            return recoverMcpConflict(tab);
        }
        if (operation.kind !== 'save' && operation.kind !== 'close') {
            const saved = await flushAutosave([operation.workflowId]);
            if (saved.results.some(result => result.status !== 'committed')) {
                if (!saveOutcomes.get(operation.workflowId)?.mcpConflict) return { ok: false };
                if (operation.kind === 'reload') return recoverMcpConflict(tab);
                if (operation.kind !== 'save-as' || typeof operation.persist !== 'function') return { ok: false };
            }
        }
        if (operation.kind === 'rename' || operation.kind === 'move') {
            const previousName = tab.name;
            relocatingWorkflows.add(operation.workflowId);
            const ok = await renameWorkflowFile(previousName, operation.label);
            if (!ok) relocatingWorkflows.delete(operation.workflowId);
            return {
                ok,
                compensate: async () => {
                    try {
                        if (!(await renameWorkflowFile(operation.label, previousName))) throw new Error('Workflow rename compensation failed');
                    } finally { relocatingWorkflows.delete(operation.workflowId); }
                }
            };
        }
        if (operation.kind === 'reload') {
            const ok = await workflowTargetActivator.activate(tab.name, { reloadFromFile: true });
            return { ok, handled: ok };
        }
        if (operation.kind === 'close') {
            if ((state.workflowTabs || []).length === 1 && getActiveWorkflowId() === operation.workflowId) {
                return { ok: true };
            }
            if (getActiveWorkflowId() !== operation.workflowId) {
                return { ok: true, projectionOnly: true };
            }
            const ok = await removeWorkflowTab(tab.name, { closeToken: operation.closeToken });
            return { ok, handled: ok };
        }
        if (operation.kind === 'copy' || operation.kind === 'save-as') {
            const data = cloneWorkflowData(tab.data);
            data.workflowId = operation.newWorkflowId;
            data.mediaOwnershipRevision = 0;
            const nodeIds = new Map((data.nodes || []).map(node => [node.id, node.id]));
            const connectionIds = new Map((data.connections || []).map(edge => [edge.id, edge.id]));
            for (const node of data.nodes || []) {
                // Temporary writes belong to the source workflow. The copy's
                // formal owner keeps the shared asset without releasing them.
                if (node.data) delete node.data.mediaOwnershipTemporaryOwners;
                delete node.mediaOwnershipTemporaryOwners;
                if (node.imagePromptMentions?.length) node.imagePromptMentions = remapCopiedPromptImageMentions(node.imagePromptMentions, {
                    nodeIds, connectionIds, fromWorkflowId: operation.workflowId, toWorkflowId: operation.newWorkflowId
                });
            }
            for (const run of getPromptAgentResultRuns(data)) {
                // The copy gains its own durable owner during the normal save.
                // Its source's pending-operation protection remains source-only.
                delete run.mediaOwnershipTemporaryOwners;
                if (run.status === 'running' || run.status === 'pending') run.status = 'interrupted';
                if (run.mediaAssetKeys?.length) run.persistenceStatus = 'saved';
                delete run.persistenceError;
            }
            const ok = typeof operation.persist === 'function'
                ? await operation.persist({
                    workflowId: operation.newWorkflowId,
                    label: operation.label,
                    data
                })
                : await saveWorkflowToFile(operation.label, data);
            // Internal copies already acquired formal owners in saveWorkflowToFile.
            // External JSON exports still need their independent retained references.
            if (ok && typeof operation.persist === 'function'
                && !await referenceCopiedWorkflowMedia(data, operation.newWorkflowId)) return false;
            const createdTab = operation.registerOpen !== false ? {
                    workflowId: operation.newWorkflowId,
                    name: operation.label,
                    data,
                    dirty: false,
                    colorIndex: state.workflowTabs.length % TAB_COLORS,
                    runResult: ''
                } : null;
            return {
                ok,
                projection: createdTab,
                compensate: typeof operation.compensate === 'function'
                    ? operation.compensate
                    : (typeof operation.persist === 'function' ? undefined : async () => {
                        if (!(await deleteWorkflowFile(operation.label))) {
                            throw new Error('Workflow copy compensation failed');
                        }
                    })
            };
        }
        return { ok: false, kind: 'unsupported-workflow-mutation' };
    }

    function commitWorkflowMutationProjection(operation) {
        if (operation.kind === 'rename' || operation.kind === 'move') {
            const tab = (state.workflowTabs || []).find((candidate) => candidate.workflowId === operation.workflowId);
            replaceWorkflowNameInState(operation.previousLabel, operation.label, { publishActiveState: false });
            relocatingWorkflows.delete(operation.workflowId);
            if (tab?.dirty) queueAutosave(tab);
            return Object.freeze({ tab });
        }
        if ((operation.kind === 'copy' || operation.kind === 'save-as') && operation.registerOpen) {
            state.workflowTabs.push(operation.projection);
            return Object.freeze({ tab: operation.projection });
        }
        if (operation.kind === 'relabel-many') {
            const folder = getWorkflowFolderById(operation.previousFolderId);
            const entries = (operation.projection?.moved || []).map(({ old, new: next }) => Object.freeze({
                tab: getWorkflowTab(old),
                previousLabel: old,
                label: next
            })).filter(({ tab }) => !!tab);
            applyMovedWorkflowNames(operation.projection?.moved || [], { publishActiveState: false });
            replaceWorkflowFolderInState(operation.previousFolderId, operation.folderId);
            for (const { tab } of entries) {
                relocatingWorkflows.delete(tab.workflowId);
                if (tab.dirty) queueAutosave(tab);
            }
            return Object.freeze({ folder, entries: Object.freeze(entries) });
        }
        if (operation.kind === 'close-many') {
            const previousTabs = state.workflowTabs;
            const closingIds = new Set(operation.workflowIds);
            const removedTabs = previousTabs.filter((tab) => closingIds.has(tab.workflowId));
            const nextTabs = previousTabs.filter((tab) => !closingIds.has(tab.workflowId));
            state.workflowTabs = nextTabs;
            const token = Object.freeze({ previousTabs, nextTabs, removedTabs: Object.freeze(removedTabs) });
            workflowMutationProjectionTokens.set(operation, token);
            return token;
        }
        return Object.freeze({});
    }

    function rollbackWorkflowMutationProjection(operation, projectionToken = {}) {
        if (operation.kind === 'rename' || operation.kind === 'move') {
            if (!projectionToken.tab
                || !(state.workflowTabs || []).includes(projectionToken.tab)
                || getWorkflowTab(operation.label) !== projectionToken.tab) {
                throw new Error('Workflow projection rollback lost ownership');
            }
            replaceWorkflowNameInState(operation.label, operation.previousLabel, { publishActiveState: false });
            return;
        }
        if ((operation.kind === 'copy' || operation.kind === 'save-as') && operation.registerOpen) {
            state.workflowTabs = state.workflowTabs.filter((candidate) => candidate !== projectionToken.tab);
            return;
        }
        if (operation.kind === 'relabel-many') {
            let lostOwnership = false;
            for (const { tab, previousLabel, label } of projectionToken.entries || []) {
                if ((state.workflowTabs || []).includes(tab) && getWorkflowTab(label) === tab) {
                    replaceWorkflowNameInState(label, previousLabel, { publishActiveState: false });
                } else {
                    lostOwnership = true;
                }
            }
            if (projectionToken.folder
                && (state.workflowFolders || []).includes(projectionToken.folder)
                && projectionToken.folder.id === operation.folderId) {
                replaceWorkflowFolderInState(operation.folderId, operation.previousFolderId);
            } else {
                lostOwnership = true;
            }
            if (lostOwnership) throw new Error('Workflow folder projection rollback lost ownership');
            return;
        }
        if (operation.kind === 'close-many') {
            if (state.workflowTabs !== projectionToken.nextTabs) {
                throw new Error('Workflow close projection rollback lost ownership');
            }
            state.workflowTabs = projectionToken.previousTabs;
            workflowMutationProjectionTokens.delete(operation);
        }
    }

    function finalizeWorkflowMutationProjection(operation) {
        if (operation.kind !== 'close-many') return;
        const projectionToken = workflowMutationProjectionTokens.get(operation);
        workflowMutationProjectionTokens.delete(operation);
        for (const tab of projectionToken?.removedTabs || []) releaseWorkflowTabMemory(tab);
        renderWorkflowList();
        scheduleSave({ dirty: false });
    }

    const getWorkflowIdentity = (tab) => tab?.workflowId || tab?.data?.workflowId || '';

    function normalizeWorkflowSidebarWidth(value) {
        const width = Number(value);
        const viewportWidth = Number(windowRef?.innerWidth) || 0;
        const viewportMax = viewportWidth > 0
            ? Math.max(WORKFLOW_SIDEBAR_MIN_WIDTH, viewportWidth - 96)
            : WORKFLOW_SIDEBAR_MAX_WIDTH;
        const maxWidth = Math.min(WORKFLOW_SIDEBAR_MAX_WIDTH, viewportMax);
        if (!Number.isFinite(width) || width <= 0) {
            return Math.min(WORKFLOW_SIDEBAR_DEFAULT_WIDTH, maxWidth);
        }
        return Math.max(WORKFLOW_SIDEBAR_MIN_WIDTH, Math.min(maxWidth, Math.round(width)));
    }

    function applyWorkflowSidebarWidth(width = state.workflowSidebarWidth) {
        const normalizedWidth = normalizeWorkflowSidebarWidth(width);
        state.workflowSidebarWidth = normalizedWidth;
        const sidebar = documentRef.getElementById('workflow-sidebar');
        if (!sidebar) return;
        sidebar.style.setProperty('--workflow-sidebar-width', `${normalizedWidth}px`);
    }

    function bindWorkflowSidebarResize() {
        const sidebar = documentRef.getElementById('workflow-sidebar');
        const handle = documentRef.getElementById('workflow-sidebar-resize-handle');
        if (!sidebar || !handle || handle.dataset.bound === '1') return;
        handle.dataset.bound = '1';

        let resizing = false;

        const onPointerMove = (event) => {
            if (!resizing) return;
            const rect = sidebar.getBoundingClientRect();
            applyWorkflowSidebarWidth(event.clientX - rect.left);
        };

        const stopResize = () => {
            if (!resizing) return;
            resizing = false;
            documentRef.body?.classList.remove('workflow-sidebar-resizing');
            windowRef.removeEventListener('pointermove', onPointerMove);
            windowRef.removeEventListener('pointerup', stopResize);
            windowRef.removeEventListener('pointercancel', stopResize);
            scheduleSave({ dirty: false });
        };

        handle.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            event.stopPropagation();
            resizing = true;
            documentRef.body?.classList.add('workflow-sidebar-resizing');
            applyWorkflowSidebarWidth();
            windowRef.addEventListener('pointermove', onPointerMove);
            windowRef.addEventListener('pointerup', stopResize);
            windowRef.addEventListener('pointercancel', stopResize);
        });

        windowRef.addEventListener('resize', () => {
            applyWorkflowSidebarWidth();
        });
    }

    function normalizeWorkflowRunResult(value) {
        return value === RUN_RESULT_SUCCESS || value === RUN_RESULT_ERROR ? value : '';
    }

    async function fetchWorkflows({ fallback = [] } = {}) {
        const workflows = await fetchWorkflowsService();
        return Array.isArray(workflows) ? workflows : fallback;
    }

    async function fetchWorkflowEntries() {
        return fetchWorkflowEntriesService();
    }

    function updateWorkflowEntriesCache(entries) {
        cachedWorkflowEntries = {
            workflows: Array.from(new Set(Array.isArray(entries?.workflows) ? entries.workflows.filter(Boolean) : [])),
            folders: Array.from(new Set(Array.isArray(entries?.folders) ? entries.folders.filter(Boolean) : []))
        };
        hasCachedWorkflowEntries = true;
        return cachedWorkflowEntries;
    }

    async function getWorkflowEntriesForRender({ forceReload = false } = {}) {
        if (!forceReload && hasCachedWorkflowEntries) return cachedWorkflowEntries;
        const entries = await fetchWorkflowEntries().catch(error => {
            showToast(`无法读取工作流目录：${error.message}`, 'error');
            return null;
        });
        if (!entries) return hasCachedWorkflowEntries ? cachedWorkflowEntries : null;
        return updateWorkflowEntriesCache(entries);
    }

    function removeWorkflowEntriesFromCache(names = []) {
        if (!hasCachedWorkflowEntries || !Array.isArray(names) || names.length === 0) return;
        const deleted = new Set(names.filter(Boolean));
        cachedWorkflowEntries = {
            workflows: cachedWorkflowEntries.workflows.filter((name) => !deleted.has(name)),
            folders: cachedWorkflowEntries.folders.slice()
        };
    }

    const workflowWriteQueues = new Map();
    function saveWorkflowToFile(name, data, options = {}) {
        const id = data?.workflowId || name;
        if (deletingWorkflows.has(id)) {
            const outcome = { ok: false, documentPersisted: false, error: new Error('工作流正在删除') };
            return Promise.resolve(options.returnOutcome || options.recovery ? outcome : false);
        }
        const previous = workflowWriteQueues.get(id) || Promise.resolve();
        const next = previous.catch(() => {}).then(() => options.recovery
            ? options.recovery.resume()
            : persistWorkflowFile(name, data, options));
        workflowWriteQueues.set(id, next);
        void next.finally(() => {
            if (workflowWriteQueues.get(id) === next) workflowWriteQueues.delete(id);
        }).catch(() => {});
        return next;
    }

    async function checkRetouchComparisonOriginals(workflow) {
        const visible = workflow.workflowId === getActiveWorkflowId();
        const reads = new Map();
        const candidates = [];
        for (const savedNode of workflow.nodes || []) {
            const pair = readProductRetouchComparison(savedNode);
            if (!pair || pair.originalAssetKey === pair.resultAssetKey) continue;
            if (!reads.has(pair.originalAssetKey)) {
                reads.set(pair.originalAssetKey, Promise.resolve().then(() => mediaAssetExists(pair.originalAssetKey)).catch(() => undefined));
            }
            const liveNode = visible ? state.nodes.get(savedNode.id) : null;
            const livePair = readProductRetouchComparison(liveNode);
            const liveComparison = livePair?.originalAssetKey === pair.originalAssetKey && livePair.resultAssetKey === pair.resultAssetKey
                ? liveNode.data?.productRetouchComparison : null;
            candidates.push({ savedNode, liveNode, liveComparison, pair, read: reads.get(pair.originalAssetKey) });
        }
        const missing = await Promise.all(candidates.map(async (candidate) => (await candidate.read === false ? candidate : null)));
        return new Map(missing.filter(Boolean).map(candidate => [candidate.savedNode, candidate]));
    }

    function omitMissingRetouchComparisons(nodes, missing) {
        return nodes.map(node => {
            if (!missing.has(node)) return node;
            const clean = { ...node };
            delete clean.productRetouchComparison;
            if (Object.hasOwn(clean.data || {}, 'productRetouchComparison')) {
                clean.data = { ...clean.data };
                delete clean.data.productRetouchComparison;
            }
            return clean;
        });
    }

    // The published workflow is also the recovery record. A retry may confirm
    // that revision and resume its handoff, but must never publish it again.
    async function finishPublishedWorkflow({ name, document, storageEpoch, migration, verify = false, publicationUnknown = false }) {
        const { workflowId, mediaOwnershipRevision: documentRevision } = document;
        const recovery = {
            ok: false, documentPersisted: !publicationUnknown, documentRevision, storageEpoch, publicationUnknown,
            mediaStatus: 'unverified',
            resume: () => finishPublishedWorkflow({ name, document, storageEpoch, migration, verify: true, publicationUnknown: recovery.publicationUnknown })
        };
        try {
            if (verify) {
                const saved = await loadWorkflowFromFileService(name, { fresh: true });
                if (publicationUnknown && storageEpoch && saved?.workflowId === workflowId
                    && Number(saved.mediaOwnershipRevision || 0) === documentRevision - 1
                    && (await getStorageSafetyStatus())?.storageEpoch === storageEpoch) {
                    // Readback confirms the original revision is still authoritative.
                    // Fence this attempt to that revision, without a conflict rebase.
                    return persistWorkflowFile(name, { ...document, mediaOwnershipRevision: documentRevision - 1 },
                        { returnOutcome: true, strictRevision: true });
                }
                if (!storageEpoch || saved?.workflowId !== workflowId || saved.mediaOwnershipRevision !== documentRevision
                    || (saved.mediaOwnershipStorageEpoch && saved.mediaOwnershipStorageEpoch !== storageEpoch)) {
                    throw new Error('无法核实原工作流和版本，请检查存储后重试');
                }
                if (publicationUnknown && !matchesPublishedDocument(saved, document)) {
                    throw new Error('写入结果待确认，修改已保留，请核对磁盘版本或另存为');
                }
                recovery.publicationUnknown = false;
                recovery.documentPersisted = true;
                const tab = getWorkflowTab(name);
                if (tab?.workflowId === workflowId) {
                    if (Number(tab.data.mediaOwnershipRevision || 0) > documentRevision) throw new Error('工作流已更新，请重新载入');
                    tab.data.mediaOwnershipRevision = documentRevision;
                    tab.data.mediaOwnershipStorageEpoch = storageEpoch;
                }
            }
            const progress = await mediaOwnership.reconcilePersistentWorkflow(cloneWorkflowData(document), {
                expectedStorageEpoch: storageEpoch
            });
            recovery.mediaStatus = progress.mediaStatus;
            recovery.storageEpochMismatch = progress.storageEpochMismatch === true;
            recovery.missingAsset = progress.missingAsset === true;
            recovery.storageEpoch ||= progress.storageEpoch;
            if (progress.mediaStatus !== 'committed') throw progress.error || new Error('媒体交接中断');
            recovery.mediaStatus = 'pending-release';
            await releaseRemovedNodeMedia(document);
            await migration?.commit();
            pendingLegacyMediaMigrations.delete(workflowId);
            const currentTab = getWorkflowTab(name);
            if (currentTab?.workflowId === workflowId && currentTab.data.mediaOwnershipRevision === documentRevision) {
                const savedNodes = new Map((currentTab.data.nodes || []).map(node => [node.id, node]));
                for (const node of document.nodes || []) {
                    if (!node.data?.mediaOwnershipTemporaryOwners?.length) continue;
                    const committed = new Set(node.data.mediaOwnershipTemporaryOwners.map(owner => owner.ownerId));
                    const holders = [savedNodes.get(node.id)?.data];
                    if (workflowId === getActiveWorkflowId()) holders.push(state.nodes.get(node.id)?.data);
                    for (const holder of holders) {
                        if (!holder?.mediaOwnershipTemporaryOwners) continue;
                        const remaining = holder.mediaOwnershipTemporaryOwners.filter(owner => !committed.has(owner.ownerId));
                        if (remaining.length) holder.mediaOwnershipTemporaryOwners = remaining;
                        else delete holder.mediaOwnershipTemporaryOwners;
                    }
                }
                delete currentTab.data.mediaOwnershipRestoreOwnerIds;
            }
            updateCacheUsage();
            return { ok: true, documentPersisted: true, mediaStatus: 'committed', documentRevision, storageEpoch: recovery.storageEpoch };
        } catch (error) {
            if (migration) pendingLegacyMediaMigrations.set(workflowId, migration);
            const reason = recovery.missingAsset ? '本地找不到引用的素材，恢复素材或移除对应节点后可继续保存'
                : recovery.mediaStatus === 'pending-release' ? '素材已同步，临时保护尚未清理'
                : recovery.mediaStatus === 'unverified' ? '暂时无法核实素材库版本' : '素材引用尚未同步到本地素材库';
            return { ...recovery, error: recovery.documentPersisted
                ? new Error(`文档已保存，${reason}，请重试`, { cause: error }) : error };
        }
    }

    function matchesPublishedDocument(persisted, intended) {
        const marker = persisted?.canvasMcpWriteRevision;
        const expected = Number.isSafeInteger(marker) && marker > 0 && marker < intended.mediaOwnershipRevision
            ? { ...intended, canvasMcpWriteRevision: marker } : intended;
        return JSON.stringify(persisted) === JSON.stringify(expected);
    }

    function matchesLegacySaveBase(id, document) {
        const base = legacySaveBases.get(id);
        if (!base) return false;
        const content = value => JSON.stringify(value, (key, item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
            const keys = Object.keys(item).sort().filter(field => item !== value
                || !['mediaOwnershipRevision', 'mediaOwnershipStorageEpoch'].includes(field));
            return Object.fromEntries(keys.map(field => [field, item[field]]));
        });
        return content(base) === content(document);
    }

    async function persistWorkflowFile(name, data, {
        returnOutcome = false, createOnly = false, strictRevision = false, expectedStorageEpoch, isCurrent = () => true
    } = {}) {
        const migrationKey = data?.workflowId || '';
        let migration = pendingLegacyMediaMigrations.get(migrationKey) || null;
        let documentPersisted = false;
        const previousMediaOwnershipRevision = data?.mediaOwnershipRevision;
        const expectedRevision = Number(previousMediaOwnershipRevision || 0);
        try {
            if (expectedRevision && !createOnly && !await occupancy.beforeSave()) {
                throw new Error('未能恢复工作流占用，请检查本机服务后重试');
            }
            if (!await mediaOwnership.validateStorageEpoch(data?.workflowId || '')) {
                throw new Error('媒体存储版本已变化，请重新确认操作');
            }
            const storageEpoch = mediaOwnership.getExpectedStorageEpoch(migrationKey)
                || (await getStorageSafetyStatus())?.storageEpoch;
            if (expectedStorageEpoch && storageEpoch !== expectedStorageEpoch) {
                throw new Error('媒体存储版本已变化，请重新确认操作');
            }
            migration ||= await legacyMediaMigration.stageWorkflow(data);
            const savedNodes = data.nodes;
            const missingComparisons = await checkRetouchComparisonOriginals(data);
            const documentData = missingComparisons.size ? { ...data, nodes: omitMissingRetouchComparisons(savedNodes, missingComparisons) } : data;
            let preparedWorkflow = prepareWorkflowMediaOwnershipCommit(documentData);
            if (storageEpoch) preparedWorkflow.mediaOwnershipStorageEpoch = storageEpoch;
            if (!isCurrent()) throw new Error('画布状态已变化，请重新发起操作。');
            let writeDocument = stripInlineImagesFromWorkflowData(preparedWorkflow);
            let result = await saveWorkflowToFileService(name, writeDocument, {
                createOnly,
                strictRevision: strictRevision || (expectedRevision > 0 && !getWorkflowTab(name)?.identityPendingSave
                    && !getOpenWorkflowRecord(migrationKey)?.pendingExplicitSave),
                expectedMediaOwnershipRevision: expectedRevision,
                expectedStorageEpoch: storageEpoch
            });
            const isMediaOwnershipRevisionConflict = !createOnly && !strictRevision && result?.status === 409
                && result?.detail === 'Workflow media ownership revision conflict';
            if (isMediaOwnershipRevisionConflict) {
                const persistedWorkflow = await loadWorkflowFromFileService(name, { fresh: true });
                const persistedRevision = Number(persistedWorkflow?.mediaOwnershipRevision);
                const mcpRevision = persistedWorkflow?.canvasMcpWriteRevision;
                const sameWorkflow = persistedWorkflow?.workflowId === data?.workflowId;
                if (sameWorkflow && Number.isSafeInteger(mcpRevision)
                    && mcpRevision > expectedRevision && mcpRevision <= persistedRevision) {
                    result = { ...result, mcpConflict: true };
                } else if (sameWorkflow && Number.isSafeInteger(persistedRevision) && persistedRevision >= 0
                    && expectedRevision === 0 && matchesLegacySaveBase(migrationKey, persistedWorkflow)) {
                    const attemptedRevision = preparedWorkflow.mediaOwnershipRevision;
                    preparedWorkflow = prepareWorkflowMediaOwnershipCommit({
                        ...documentData, mediaOwnershipRevision: persistedRevision
                    });
                    if (storageEpoch) preparedWorkflow.mediaOwnershipStorageEpoch = storageEpoch;
                    // Carry only restore intents that belonged to this write onto its retried revision.
                    if (Array.isArray(preparedWorkflow.mediaOwnershipRestoreOwnerIds)) {
                        preparedWorkflow.mediaOwnershipRestoreOwnerIds = preparedWorkflow.mediaOwnershipRestoreOwnerIds.map(marker => (
                            Number(marker?.documentRevision) === attemptedRevision
                                ? { ...marker, documentRevision: preparedWorkflow.mediaOwnershipRevision }
                                : marker
                        ));
                    }
                    writeDocument = stripInlineImagesFromWorkflowData(preparedWorkflow);
                    result = await saveWorkflowToFileService(name, writeDocument, {
                        expectedMediaOwnershipRevision: persistedRevision,
                        expectedStorageEpoch: storageEpoch, strictRevision: true
                    });
                } else if (sameWorkflow) {
                    result = { ...result, message: '磁盘上的工作流已有其他修改，请重新载入，或使用“另存为”保留当前修改' };
                } else if (persistedWorkflow?.workflowId
                    && persistedWorkflow.workflowId !== data?.workflowId) {
                    result = {
                        ...result,
                        message: '同名工作流已属于另一工作流，请使用“另存为”保存当前工作流'
                    };
                }
            }
            let publicationUnknown = false;
            if (result?.ok === false && result.status === undefined) {
                const persisted = await loadWorkflowFromFileService(name, { fresh: true }).catch(() => null);
                if (matchesPublishedDocument(persisted, writeDocument)) result = true;
                else publicationUnknown = true;
            }
            if (result !== true) {
                if (previousMediaOwnershipRevision === undefined) delete data.mediaOwnershipRevision;
                else data.mediaOwnershipRevision = previousMediaOwnershipRevision;
                if (publicationUnknown) {
                    if (migration) pendingLegacyMediaMigrations.set(migrationKey, migration);
                } else {
                    await migration?.rollback();
                    pendingLegacyMediaMigrations.delete(migrationKey);
                }
                const mcpConflict = result?.status === 409 && (result.mcpConflict === true
                    || result.detail === 'Workflow was changed by Canvas MCP; reload the saved workflow before saving');
                const error = new Error(mcpConflict ? 'Canvas MCP 已修改此工作流，请重新载入已保存的版本，或使用“另存为”保留当前修改'
                    : publicationUnknown ? '写入结果待确认，请核对已保存的版本，或另存为保留修改'
                    : result?.message || result?.detail || '工作流文件写入失败');
                if (!returnOutcome) showToast(error.message, 'error');
                if (!returnOutcome) return false;
                const outcome = { ok: false, documentPersisted: false, publicationUnknown, mcpConflict, error, status: result?.status,
                    documentRevision: preparedWorkflow.mediaOwnershipRevision, storageEpoch };
                if (publicationUnknown) outcome.resume = () => finishPublishedWorkflow({
                    name, document: writeDocument, storageEpoch, migration, verify: true, publicationUnknown: true
                });
                return outcome;
            }
            documentPersisted = true;
            legacySaveBases.delete(migrationKey);
            data.mediaOwnershipRevision = preparedWorkflow.mediaOwnershipRevision;
            if (storageEpoch) data.mediaOwnershipStorageEpoch = storageEpoch;
            // The active session can replace the tab's snapshot while the file write is pending.
            const currentTab = getWorkflowTab(name);
            if (currentTab?.data && currentTab.workflowId === data.workflowId
                && Number(currentTab.data.mediaOwnershipRevision || 0) < data.mediaOwnershipRevision) {
                currentTab.data.mediaOwnershipRevision = data.mediaOwnershipRevision;
                if (storageEpoch) currentTab.data.mediaOwnershipStorageEpoch = storageEpoch;
            }
            if (missingComparisons.size && data.nodes === savedNodes) data.nodes = documentData.nodes;
            if (data.workflowId === getActiveWorkflowId()) {
                for (const { liveNode, liveComparison, pair } of missingComparisons.values()) {
                    if (!liveComparison || state.nodes.get(liveNode.id) !== liveNode
                        || liveNode.data?.productRetouchComparison !== liveComparison) continue;
                    const currentPair = readProductRetouchComparison(liveNode);
                    if (currentPair?.originalAssetKey !== pair.originalAssetKey || currentPair.resultAssetKey !== pair.resultAssetKey) continue;
                    delete liveNode.data.productRetouchComparison;
                    onRetouchComparisonRemoved(liveNode.id);
                }
            }
            if (preparedWorkflow.mediaOwnershipRestoreOwnerIds) {
                data.mediaOwnershipRestoreOwnerIds = preparedWorkflow.mediaOwnershipRestoreOwnerIds;
            }
            const outcome = await finishPublishedWorkflow({ name, document: writeDocument, storageEpoch, migration });
            if (!outcome.ok && !returnOutcome) showToast(outcome.error.message, 'warning');
            return returnOutcome ? outcome : outcome.ok;
        } catch (error) {
            if (documentPersisted) {
                // The canonical keys are now durable. Keep their stable temporary
                // owner alive so a subsequent save or restart can finish promotion.
                if (migration) pendingLegacyMediaMigrations.set(migrationKey, migration);
            } else {
                await migration?.rollback();
                pendingLegacyMediaMigrations.delete(migrationKey);
            }
            if (!returnOutcome) showToast(error?.message || '图片缓存迁移失败', 'error');
            return returnOutcome ? { ok: false, documentPersisted, error } : false;
        }
    }

    async function loadWorkflowFromFile(name, reserve) {
        let result = await loadWorkflowFromFileService(name);
        if (result?.workflowId && reserve) {
            const workflowId = result.workflowId;
            if (!await reserve([{ workflowId }])) throw new Error('工作流占用登记失败，请重试');
            // A writer may have won the lock after the initial identity lookup.
            result = await loadWorkflowFromFileService(name, { fresh: true });
            if (result?.workflowId !== workflowId) throw new Error('工作流身份已变化，请重新打开');
        }
        if (result?.ok === false) {
            showToast(result.message, 'error');
            return null;
        }
        // A legacy document may not yet have an identity. Assign it before staging
        // the temporary owner so the owner survives tab activation and later save.
        const existingId = getWorkflowTab(name)?.workflowId;
        if (existingId && result.workflowId && result.workflowId !== existingId) {
            throw new Error('磁盘上的工作流身份已变化，请核对文件后再打开');
        }
        ensureWorkflowDocumentIdentity({ data: result, workflowId: existingId }, createWorkflowId, result);
        try {
            const migration = await legacyMediaMigration.stageWorkflow(result);
            if (migration) pendingLegacyMediaMigrations.set(result.workflowId, migration);
        } catch (error) {
            // Reading a legacy workflow must stay non-destructive when its new
            // Media asset cannot be staged; a later read/save can retry.
            console.warn('Legacy media migration staging failed:', error);
        }
        return result;
    }

    async function releaseDeletedWorkflows(workflowIds) {
        for (const id of workflowIds) {
            removedNodeMedia.delete(id);
            autosave.forget(id);
            saveOutcomes.delete(id);
            legacySaveBases.delete(id);
            pendingLegacyMediaMigrations.delete(id);
        }
        syncSaveWarning();
        await releaseOrQueueWorkflowMedia(workflowIds);
    }

    async function deleteWorkflowFile(name) {
        const tab = getWorkflowTab(name);
        const storedData = tab?.data || await loadWorkflowFromFileService(name);
        const workflowId = tab?.workflowId || storedData?.workflowId || '';
        if (storedData?.ok === false) {
            showToast(storedData.message, 'error');
            return false;
        }
        const result = await deleteWorkflowFileService(name, workflowId);
        if (result !== true) {
            showToast(result.message, 'error');
            return false;
        }
        if (workflowId) await releaseDeletedWorkflows([workflowId]);
        return true;
    }

    async function renameWorkflowFile(oldName, newName) {
        const result = await renameWorkflowFileService(oldName, newName);
        if (result !== true) {
            showToast(result.message, 'error');
            return false;
        }
        return true;
    }

    async function createWorkflowFolderOnDisk(name) {
        const result = await createWorkflowFolderService(name);
        if (result !== true) {
            showToast(result.message, 'error');
            return false;
        }
        return true;
    }

    async function renameWorkflowFolderOnDisk(oldName, newName) {
        const result = await renameWorkflowFolderService(oldName, newName);
        if (result?.ok === false) {
            showToast(result.message, 'error');
            return null;
        }
        return result;
    }

    async function deleteWorkflowFolderOnDisk(name, { deleteContents = false } = {}) {
        const workflowIds = new Map();
        if (deleteContents) {
            const names = listWorkflowNamesInFolder(name, state.workflowFolders);
            for (const workflowName of names) {
                const tab = getWorkflowTab(workflowName);
                const data = tab?.data || await loadWorkflowFromFileService(workflowName);
                if (data?.ok === false) {
                    showToast(data.message, 'error');
                    return null;
                }
                const workflowId = tab?.workflowId || data?.workflowId || '';
                if (workflowId) workflowIds.set(workflowName, workflowId);
            }
        }
        const result = await deleteWorkflowFolderService(name, {
            deleteContents, expectedWorkflowIds: deleteContents ? Object.fromEntries(workflowIds) : undefined
        });
        if (result?.ok === false) {
            showToast(result.message, 'error');
            return null;
        }
        if (deleteContents) {
            await releaseDeletedWorkflows(result.deleted.map(name => workflowIds.get(name)).filter(Boolean));
        }
        return result;
    }

    function escapeHtml(value) {
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function promptWorkflowCloseDecision({
        title = '关闭工作流',
        message = '',
        note = '选择“是”会保存并关闭，选择“否”会直接关闭，选择“取消”会保留当前工作流。',
        yesText = '是',
        noText = '否',
        cancelText = '取消',
        signal = null
    } = {}) {
        return openDialogStyle1({
            id: 'workflow-confirm-dialog',
            title,
            message,
            note,
            cancelActionId: 'cancel',
            documentRef,
            signal,
            actions: [
                { id: 'cancel', label: cancelText, variant: 'secondary' },
                { id: 'discard', label: noText, variant: 'secondary' },
                { id: 'save', label: yesText, variant: 'primary', autofocus: true }
            ]
        });
    }

    async function confirmWorkflowAction(options = {}) {
        const decision = await promptWorkflowCloseDecision(options);
        return decision === 'save';
    }

    function promptWorkflowDeleteDecision({
        title = '删除工作流',
        message = '',
        note = '选择“是”会删除，选择“否”会保留。',
        yesText = '是',
        noText = '否',
        focusCancel = false
    } = {}) {
        return openDialogStyle1({
            id: 'workflow-delete-dialog',
            title,
            message,
            note,
            cancelActionId: 'cancel',
            documentRef,
            actions: [
                { id: 'decline', label: noText, variant: 'secondary', autofocus: focusCancel },
                { id: 'confirm', label: yesText, variant: 'primary', autofocus: !focusCancel }
            ]
        });
    }

    async function confirmWorkflowDelete(options = {}) {
        const decision = await promptWorkflowDeleteDecision(options);
        return decision === 'confirm';
    }

    function getWorkflowPayload() {
        return applyWorkflowPersistenceExtensions(getActiveWorkflowTab()?.data, {
            canvas: { x: state.canvas.x, y: state.canvas.y, zoom: state.canvas.zoom },
            nodes: nodeSerializer.serializeNodes(),
            connections: state.connections.map(serializeConnection),
            groups: nodeSerializer.serializeGroups?.() || [],
            notes: nodeSerializer.serializeNotes?.() || [],
            promptAgent: getPromptAgentState(),
            version: WORKFLOW_VERSION
        });
    }

    function cloneWorkflowData(data) {
        if (!data || typeof data !== 'object') return getEmptyWorkflowData();
        try {
            return JSON.parse(JSON.stringify(data));
        } catch {
            return {
                canvas: { ...(data.canvas || {}) },
                nodes: Array.isArray(data.nodes) ? data.nodes.map((node) => ({ ...node })) : [],
                connections: Array.isArray(data.connections) ? data.connections.map((connection) => ({ ...connection })) : [],
                groups: Array.isArray(data.groups) ? data.groups.map((group) => ({ ...group })) : [],
                notes: Array.isArray(data.notes) ? data.notes.map((note) => ({ ...note })) : [],
                promptAgent: data.promptAgent ? { ...data.promptAgent } : null,
                version: data.version || WORKFLOW_VERSION
            };
        }
    }

    function cloneWorkflowItem(item) {
        if (!item || typeof item !== 'object') return item;
        try {
            return JSON.parse(JSON.stringify(item));
        } catch {
            return { ...item };
        }
    }

    function normalizeConnectionId(connection, index = 0) {
        if (connection?.id) return String(connection.id);
        const from = connection?.from || {};
        const to = connection?.to || {};
        return [
            from.nodeId || '',
            from.port || '',
            to.nodeId || '',
            to.port || '',
            connection?.type || '',
            index
        ].join('::');
    }

    function mergeRunWorkflowData(currentData, runtimeData, options = {}) {
        const current = cloneWorkflowData(currentData);
        const runtime = cloneWorkflowData(runtimeData);
        const runtimeNodes = Array.isArray(runtime.nodes) ? runtime.nodes : [];
        const baseNodeIds = options.baseNodeIds instanceof Set ? options.baseNodeIds : null;
        const baseConnectionIds = options.baseConnectionIds instanceof Set ? options.baseConnectionIds : null;
        const mergeNodeIds = options.mergeNodeIds instanceof Set ? options.mergeNodeIds : null;
        const mergedNodeIds = new Set();
        const runtimeNodeById = new Map(runtimeNodes.map((node) => [node?.id, node]).filter(([id]) => id));
        const mergedNodes = [];

        (Array.isArray(current.nodes) ? current.nodes : []).forEach((node) => {
            if (!node?.id) return;
            const runtimeNode = runtimeNodeById.get(node.id);
            const shouldMergeRuntimeNode = runtimeNode && (!mergeNodeIds || mergeNodeIds.has(node.id));
            // Runtime results can arrive after the editor has moved or resized this node.
            mergedNodes.push(shouldMergeRuntimeNode ? preserveEditorNodeSize({
                ...cloneWorkflowItem(runtimeNode),
                x: node.x ?? runtimeNode.x,
                y: node.y ?? runtimeNode.y,
                ...(node.type === 'ProductRetouch' && node.productRetouch ? { productRetouch: node.productRetouch } : {})
            }, node) : node);
            mergedNodeIds.add(node.id);
            runtimeNodeById.delete(node.id);
        });

        runtimeNodeById.forEach((node, nodeId) => {
            if (!nodeId) return;
            if (baseNodeIds?.has(nodeId)) return;
            mergedNodes.push(node);
            mergedNodeIds.add(nodeId);
        });

        const mergedConnections = [];
        const mergedConnectionIds = new Set();
        (Array.isArray(current.connections) ? current.connections : []).forEach((connection, index) => {
            if (!connection?.from?.nodeId || !connection?.to?.nodeId) return;
            if (!mergedNodeIds.has(connection.from.nodeId) || !mergedNodeIds.has(connection.to.nodeId)) return;
            mergedConnectionIds.add(normalizeConnectionId(connection, index));
            mergedConnections.push(connection);
        });

        (Array.isArray(runtime.connections) ? runtime.connections : []).forEach((connection, index) => {
            if (!connection?.from?.nodeId || !connection?.to?.nodeId) return;
            if (!mergedNodeIds.has(connection.from.nodeId) || !mergedNodeIds.has(connection.to.nodeId)) return;
            const connectionId = normalizeConnectionId(connection, index);
            if (mergedConnectionIds.has(connectionId)) return;
            if (baseConnectionIds?.has(connectionId)) return;
            mergedConnectionIds.add(connectionId);
            mergedConnections.push(connection);
        });

        return {
            ...current,
            canvas: current.canvas || runtime.canvas || getEmptyWorkflowData().canvas,
            nodes: mergedNodes,
            connections: mergedConnections,
            version: runtime.version || current.version || WORKFLOW_VERSION
        };
    }

    function getSafeWorkflowFileName(name) {
        const safeName = String(name || 'workflow')
            .trim()
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, '_')
            .replace(/^\.+/, '')
            .slice(0, 80);
        return safeName || 'workflow';
    }

    function downloadWorkflowJson(name, data) {
        const blob = new Blob([JSON.stringify(prepareWorkflowExport(data), null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = documentRef.createElement('a');
        link.href = url;
        link.download = resolveSaveFilename(getSafeWorkflowFileName(name), {
            mime: 'application/json',
            fallbackExtension: '.json'
        });
        link.style.display = 'none';
        documentRef.body?.appendChild(link);
        link.click();
        link.remove?.();
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }

    async function getWorkflowDataForAction(name) {
        if (!name) return null;
        if (getActiveWorkflowName() === name) snapshotActiveWorkflow();
        const tab = getWorkflowTab(name);
        if (tab) return cloneWorkflowData(tab.data);
        const data = await loadWorkflowFromFile(name);
        return data ? cloneWorkflowData(data) : null;
    }

    function collectOpenWorkflowNodeIds({ includeCanvas = true } = {}) {
        const ids = new Set();
        (state.workflowTabs || []).forEach((tab) => {
            if (tab?.name === getActiveWorkflowName()) return;
            if (!Array.isArray(tab?.data?.nodes)) return;
            tab.data.nodes.forEach((node) => {
                if (node?.id) {
                    ids.add(node.id);
                    if (tab.workflowId) ids.add(`${tab.workflowId}:${node.id}`);
                }
            });
        });
        if (includeCanvas) {
            state.nodes.forEach((node, id) => {
                const nodeId = node?.id || id;
                ids.add(nodeId);
                const workflowId = getActiveWorkflowId();
                if (workflowId && nodeId) ids.add(`${workflowId}:${nodeId}`);
            });
        }
        return ids;
    }

    async function cleanupOpenWorkflowAssets({ includeCanvas = true } = {}) {
        if (typeof clearOrphanedNodeAssets === 'function') {
            const ok = await clearOrphanedNodeAssets(collectOpenWorkflowNodeIds({ includeCanvas }));
            updateCacheUsage();
            return ok;
        }
        if (clearImageAssets) {
            const ok = await clearImageAssets({ preserveHistory: true });
            updateCacheUsage();
            return ok;
        }
        return true;
    }

    function scheduleOpenWorkflowAssetCleanup({ includeCanvas = true } = {}) {
        pendingAssetCleanupIncludeCanvas = pendingAssetCleanupIncludeCanvas || includeCanvas;
        assetCleanupQueued = true;
        if (assetCleanupRunning) return;

        assetCleanupRunning = true;
        windowRef.setTimeout(async () => {
            try {
                while (assetCleanupQueued) {
                    const nextIncludeCanvas = pendingAssetCleanupIncludeCanvas;
                    assetCleanupQueued = false;
                    pendingAssetCleanupIncludeCanvas = false;
                    await cleanupOpenWorkflowAssets({ includeCanvas: nextIncludeCanvas });
                }
            } catch (error) {
                console.warn('Deferred workflow asset cleanup failed:', error);
            } finally {
                assetCleanupRunning = false;
                if (assetCleanupQueued) {
                    scheduleOpenWorkflowAssetCleanup({ includeCanvas: pendingAssetCleanupIncludeCanvas });
                }
            }
        }, 0);
    }

    function getWorkflowTab(name) {
        return (state.workflowTabs || []).find((tab) => tab.name === name) || null;
    }

    function getActiveWorkflowTab() {
        return getActiveWorkflowName() ? getWorkflowTab(getActiveWorkflowName()) : null;
    }

    function captureActiveWorkflowSnapshot(tab) {
        const previousData = tab.data || {};
        const snapshot = getWorkflowPayload();
        snapshot.workflowId = getActiveWorkflowId();
        if (previousData.mediaOwnershipRevision !== undefined) {
            snapshot.mediaOwnershipRevision = previousData.mediaOwnershipRevision;
        }
        if (previousData.mediaOwnershipStorageEpoch) snapshot.mediaOwnershipStorageEpoch = previousData.mediaOwnershipStorageEpoch;
        if (Array.isArray(previousData.mediaOwnershipRestoreOwnerIds)) {
            snapshot.mediaOwnershipRestoreOwnerIds = previousData.mediaOwnershipRestoreOwnerIds;
        }
        return snapshot;
    }

    function snapshotActiveWorkflow({ markDirty = false } = {}) {
        const tab = getActiveWorkflowTab();
        if (!tab) return null;
        replaceWorkflowTabData(tab, captureActiveWorkflowSnapshot(tab));
        if (markDirty) queueAutosave(tab);
        syncToolbarWorkflowStatus();
        return tab;
    }

    function syncToolbarWorkflowStatus() {
        syncSaveWarning();
        renderWorkflowToolbarStatus({
            snapshot: workflowDesk.snapshot(),
            dirty: getActiveWorkflowTab()?.dirty === true,
            documentRef
        });
    }

    function refreshWorkflowCardState(name) {
        syncToolbarWorkflowStatus();
        const list = documentRef.getElementById('workflow-list');
        if (!list || !name) return;
        const item = Array.from(list.querySelectorAll('.workflow-item'))
            .find((candidate) => candidate.dataset.name === name);
        if (!item) return;
        const tab = getWorkflowTab(name);
        const isOpen = !!tab;
        const isActive = getActiveWorkflowName() === name;
        const runResult = !isActive ? normalizeWorkflowRunResult(tab?.runResult) : '';
        item.classList.toggle('is-open', isOpen);
        item.classList.toggle('is-active', isActive);
        item.title = getWorkflowCardTitle(name, isActive, isOpen);
        const nameLabel = item.querySelector('.workflow-item-name');
        if (nameLabel) nameLabel.title = item.title;
        item.classList.remove('is-dirty');
        item.classList.toggle('is-running', isWorkflowRunning(tab));
        item.classList.toggle('has-run-result', !!runResult);
        item.classList.toggle('is-run-success', runResult === RUN_RESULT_SUCCESS);
        item.classList.toggle('is-run-error', runResult === RUN_RESULT_ERROR);
        item.classList.toggle('is-selected', selectedWorkflowNames.has(name));
        const stateLabel = item.querySelector('.workflow-item-state');
        if (stateLabel) stateLabel.textContent = getWorkflowCardStateLabel({
            isActive,
            isOpen,
            running: isWorkflowRunning(tab),
            runResult,
            missingMedia: workflowHasMissingMedia(tab)
        });
        syncSaveRetry(item, tab);
    }

    function refreshWorkflowSelectionUi() {
        documentRef.getElementById('workflow-batch-footer')?.classList.toggle('hidden', !workflowSelectionMode);
        const countLabel = documentRef.getElementById('workflow-selection-count');
        if (countLabel) countLabel.textContent = `已选 ${selectedWorkflowNames.size} 项`;
        const deleteButton = documentRef.getElementById('btn-delete-active-workflow');
        if (deleteButton) deleteButton.disabled = !workflowSelectionMode || selectedWorkflowNames.size === 0;
        const list = documentRef.getElementById('workflow-list');
        list?.classList.toggle('workflow-multi-select-mode', workflowSelectionMode);
        list?.querySelectorAll('.workflow-item').forEach((item) => {
            item.classList.toggle('is-selected', selectedWorkflowNames.has(item.dataset.name));
        });

        const batchLabel = documentRef.getElementById('workflow-batch-label');
        if (batchLabel) batchLabel.textContent = workflowSelectionMode ? '退出批量管理' : '批量管理';
    }

    function setWorkflowSelectionMode(enabled) {
        workflowSelectionMode = enabled === true;
        if (!workflowSelectionMode) selectedWorkflowNames.clear();
        refreshWorkflowSelectionUi();
    }

    function toggleWorkflowSelection(name) {
        if (!name) return;
        if (selectedWorkflowNames.has(name)) {
            selectedWorkflowNames.delete(name);
        } else {
            selectedWorkflowNames.add(name);
        }
        refreshWorkflowSelectionUi();
    }

    function pruneWorkflowSelection(names = []) {
        const validNames = new Set(names);
        selectedWorkflowNames.forEach((name) => {
            if (!validNames.has(name)) selectedWorkflowNames.delete(name);
        });
    }

    function getWorkflowBaseName(name) {
        return String(name || '').split('/').filter(Boolean).pop() || String(name || '');
    }

    function hasWorkflowBaseName(names = [], baseName, excludeName = '') {
        return names.some((name) => name !== excludeName && getWorkflowBaseName(name) === baseName);
    }

    function getWorkflowFolderPath(name) {
        const parts = String(name || '').split('/').filter(Boolean);
        if (parts.length <= 1) return '';
        return parts.slice(0, -1).join('/');
    }

    function getFolderDisplayName(folderPath) {
        return String(folderPath || '').split('/').filter(Boolean).pop() || String(folderPath || '文件夹');
    }

    function normalizeWorkflowFolders(names = [], folderPaths = []) {
        const previousFolders = Array.isArray(state.workflowFolders) ? state.workflowFolders : [];
        const collapsedById = new Map(previousFolders.map((folder) => [folder.id, folder.collapsed === true]));
        const previousItemsById = new Map(previousFolders.map((folder) => [
            folder.id,
            Array.isArray(folder.items) ? folder.items.filter((name) => typeof name === 'string' && name) : []
        ]));
        const folderMap = new Map();
        const ensureFolder = (folderPath) => {
            if (!folderPath) return null;
            if (!folderMap.has(folderPath)) {
                folderMap.set(folderPath, {
                    id: folderPath,
                    name: getFolderDisplayName(folderPath),
                    collapsed: collapsedById.get(folderPath) === true,
                    items: []
                });
            }
            return folderMap.get(folderPath);
        };

        folderPaths.forEach((folderPath) => ensureFolder(folderPath));
        const nestedNames = new Set();
        names.forEach((name) => {
            const folderPath = getWorkflowFolderPath(name);
            if (!folderPath) return;
            const folder = ensureFolder(folderPath);
            if (!folder) return;
            folder.items.push(name);
            nestedNames.add(name);
        });

        folderMap.forEach((folder) => {
            const available = new Set(folder.items);
            const previousItems = previousItemsById.get(folder.id) || [];
            const orderedItems = previousItems.filter((name) => available.has(name));
            folder.items.forEach((name) => {
                if (!orderedItems.includes(name)) orderedItems.push(name);
            });
            folder.items = orderedItems;
        });
        state.workflowFolders = Array.from(folderMap.values()).sort((a, b) => a.id.localeCompare(b.id));
        return nestedNames;
    }

    function normalizeWorkflowOrder(names = [], folderPaths = []) {
        const validNames = Array.from(new Set(names.filter((name) => typeof name === 'string' && name)));
        const validSet = new Set(validNames);
        const folderItemNames = normalizeWorkflowFolders(validNames, folderPaths);
        const folderIds = new Set((state.workflowFolders || []).map((folder) => folder.id));
        const ordered = Array.isArray(state.workflowOrder)
            ? state.workflowOrder.filter((name, index, arr) => (
                typeof name === 'string'
                && arr.indexOf(name) === index
                && (
                    (name.startsWith('folder:') && folderIds.has(name.slice('folder:'.length)))
                    || (validSet.has(name) && !folderItemNames.has(name))
                )
            ))
            : [];
        state.workflowFolders.forEach((folder) => {
            const token = `folder:${folder.id}`;
            if (!ordered.includes(token)) ordered.push(token);
        });
        validNames.forEach((name) => {
            if (!folderItemNames.has(name) && !ordered.includes(name)) ordered.push(name);
        });
        state.workflowOrder = ordered;
        return ordered;
    }

    function getWorkflowFolderById(folderId) {
        return (state.workflowFolders || []).find((folder) => folder.id === folderId) || null;
    }

    function removeWorkflowFromFolders(name) {
        (state.workflowFolders || []).forEach((folder) => {
            folder.items = Array.isArray(folder.items) ? folder.items.filter((item) => item !== name) : [];
        });
    }

    function replaceWorkflowNameInState(oldName, newName, { publishActiveState = true } = {}) {
        const tab = getWorkflowTab(oldName);
        if (tab) tab.name = newName;
        if (publishActiveState && getActiveWorkflowName() === oldName) {
            workflowDesk.workflow(getActiveWorkflowId()).labelChanged(newName);
        }
        if (Array.isArray(state.workflowOrder)) {
            const orderIndex = state.workflowOrder.indexOf(oldName);
            if (orderIndex >= 0) state.workflowOrder[orderIndex] = newName;
        }
        (state.workflowFolders || []).forEach((folder) => {
            if (!Array.isArray(folder.items)) return;
            const itemIndex = folder.items.indexOf(oldName);
            if (itemIndex >= 0) folder.items[itemIndex] = newName;
        });
        if (selectedWorkflowNames.has(oldName)) {
            selectedWorkflowNames.delete(oldName);
            selectedWorkflowNames.add(newName);
        }
    }

    function applyMovedWorkflowNames(moved = [], { publishActiveState = true } = {}) {
        moved.forEach((item) => {
            const oldName = item?.old || '';
            const newName = item?.new || '';
            if (oldName && newName) replaceWorkflowNameInState(oldName, newName, { publishActiveState });
        });
    }

    function replaceWorkflowFolderInState(oldFolderId, newFolderId) {
        if (Array.isArray(state.workflowOrder)) {
            const oldToken = `folder:${oldFolderId}`;
            const newToken = `folder:${newFolderId}`;
            const orderIndex = state.workflowOrder.indexOf(oldToken);
            if (orderIndex >= 0) state.workflowOrder[orderIndex] = newToken;
        }
        const folder = getWorkflowFolderById(oldFolderId);
        if (folder) {
            folder.id = newFolderId;
            folder.name = getFolderDisplayName(newFolderId);
        }
    }

    function removeWorkflowFolderFromState(folderId) {
        state.workflowOrder = (state.workflowOrder || []).filter((entry) => entry !== `folder:${folderId}`);
        state.workflowFolders = (state.workflowFolders || []).filter((folder) => folder.id !== folderId);
    }

    function syncWorkflowLayoutFromDom() {
        const list = documentRef.getElementById('workflow-list');
        if (!list) return false;
        const rootEntries = [];
        Array.from(list.children).forEach((child) => {
            if (child.classList.contains('workflow-folder')) {
                const folderId = child.dataset.folderId || '';
                const folder = getWorkflowFolderById(folderId);
                if (!folder) return;
                rootEntries.push(`folder:${folderId}`);
                const children = list.querySelector(`.workflow-folder-children[data-folder-id="${folderId}"]`);
                folder.items = children
                    ? Array.from(children.children)
                        .filter((item) => item.classList.contains('workflow-item'))
                        .map((item) => item.dataset.name)
                        .filter(Boolean)
                    : (Array.isArray(folder.items) ? folder.items : []);
                return;
            }
            if (child.classList.contains('workflow-folder-children')) return;
            if (child.classList.contains('workflow-item')) {
                const name = child.dataset.name || '';
                if (name) rootEntries.push(name);
            }
        });
        state.workflowOrder = rootEntries;
        return true;
    }

    function moveWorkflowItemElement(sourceItem, targetItem, placement = 'before') {
        if (!sourceItem || !targetItem || sourceItem === targetItem) return false;
        const list = targetItem.parentElement;
        if (!list) return false;
        const targetReference = placement === 'after' ? targetItem.nextSibling : targetItem;
        if (targetReference === sourceItem) return false;
        list.insertBefore(sourceItem, targetReference);
        return true;
    }

    function getDraggedWorkflowItemsInContainer(sourceName, container) {
        if (!container) return [];
        const draggedNames = new Set(getDraggedWorkflowNames(sourceName));
        return Array.from(container.children)
            .filter((candidate) => candidate.classList?.contains('workflow-item') && draggedNames.has(candidate.dataset.name));
    }

    function moveWorkflowItemGroupElements(sourceItems, targetItem, placement = 'before') {
        if (!Array.isArray(sourceItems) || sourceItems.length === 0 || !targetItem) return false;
        const list = targetItem.parentElement;
        if (!list) return false;
        const sourceSet = new Set(sourceItems);
        if (sourceSet.has(targetItem)) return false;

        let targetReference = placement === 'after' ? targetItem.nextSibling : targetItem;
        while (targetReference && sourceSet.has(targetReference)) {
            targetReference = targetReference.nextSibling;
        }

        const fragment = documentRef.createDocumentFragment();
        sourceItems.forEach((sourceItem) => {
            if (sourceItem.parentElement === list) fragment.appendChild(sourceItem);
        });
        list.insertBefore(fragment, targetReference);
        return true;
    }

    function clearWorkflowDragState(list = documentRef.getElementById('workflow-list')) {
        draggingWorkflowName = '';
        list?.classList.remove('workflow-list-dragging');
        list?.querySelectorAll('.workflow-item').forEach((candidate) => {
            candidate.classList.remove('is-dragging');
        });
        list?.querySelectorAll('.workflow-folder, .workflow-folder-children').forEach((candidate) => {
            candidate.classList.remove('is-drop-target');
            candidate.classList.remove('is-root-drop-target');
        });
    }

    function clearWorkflowRootDropTargets(list = documentRef.getElementById('workflow-list')) {
        list?.querySelectorAll('.workflow-folder.is-root-drop-target').forEach((candidate) => {
            candidate.classList.remove('is-root-drop-target');
        });
    }

    function markWorkflowRootDropTarget(folderEl, list = documentRef.getElementById('workflow-list')) {
        clearWorkflowRootDropTargets(list);
        folderEl?.classList.add('is-root-drop-target');
    }

    function canDropWorkflowToRoot(sourceName) {
        return !!getWorkflowFolderPath(sourceName);
    }

    function getDraggedWorkflowNames(sourceName) {
        if (!sourceName) return [];
        if (workflowSelectionMode && selectedWorkflowNames.has(sourceName)) {
            return Array.from(selectedWorkflowNames).filter(Boolean);
        }
        return [sourceName];
    }

    function canDropDraggedWorkflowsToRoot(sourceName) {
        return getDraggedWorkflowNames(sourceName).some((name) => canDropWorkflowToRoot(name));
    }

    function isFolderTopRootDropZone(event, folderEl) {
        const rect = folderEl?.getBoundingClientRect();
        if (!rect) return false;
        return event.clientY <= rect.top + WORKFLOW_ROOT_DROP_GAP;
    }

    function getFolderRootGapTarget(event, list = documentRef.getElementById('workflow-list')) {
        if (!list) return null;
        return Array.from(list.querySelectorAll('.workflow-folder')).find((folderEl) => {
            const rect = folderEl.getBoundingClientRect();
            return event.clientY >= rect.top - WORKFLOW_ROOT_DROP_GAP
                && event.clientY <= rect.top + WORKFLOW_ROOT_DROP_GAP;
        }) || null;
    }

    function getWorkflowFolderElement(folderId, list = documentRef.getElementById('workflow-list')) {
        if (!list) return null;
        return Array.from(list.querySelectorAll('.workflow-folder'))
            .find((folderEl) => folderEl.dataset.folderId === folderId) || null;
    }

    function isFolderChildrenRootDropZone(event, childrenEl, sourceName, folderId) {
        if (getWorkflowFolderPath(sourceName) !== folderId) return false;
        if (event.target !== childrenEl) return false;
        const rect = childrenEl.getBoundingClientRect();
        return event.clientY <= rect.top + WORKFLOW_ROOT_DROP_GAP
            || event.clientX <= rect.left + WORKFLOW_ROOT_DROP_GAP + 8;
    }

    function canMoveWorkflows(names) {
        const eligibility = getWorkflowMoveEligibility(names, { runningWorkflowNames: getRunningWorkflowNames });
        if (eligibility.allowed) return true;
        showToast('运行中的工作流暂不能移动', 'warning');
        return false;
    }

    async function moveWorkflowsToFolder(names, folderId) {
        const folder = getWorkflowFolderById(folderId);
        if (!folder || !Array.isArray(names) || names.length === 0) return false;
        if (!canMoveWorkflows(names)) return false;
        const moves = names.filter(Boolean).map((name) => ({
            name,
            nextName: `${folder.id}/${getWorkflowBaseName(name)}`
        })).filter(({ name, nextName }) => nextName !== name);
        const result = await persistEligibleWorkflowMoves(moves, {
            runningWorkflowNames: getRunningWorkflowNames,
            persist: ({ name, nextName }) => {
                const tab = getWorkflowTab(name);
                return tab ? workflowDesk.workflow(getWorkflowIdentity(tab)).move(nextName) : false;
            },
            onMoved: () => {}
        });
        folder.collapsed = false;
        if (result.blocked.length > 0) showToast('运行中的工作流暂不能移动', 'warning');
        if (result.failed.length > 0) showToast(`${result.failed.length} 个工作流移动失败`, 'warning');
        return result.moved.length > 0;
    }

    async function moveWorkflowsToRoot(names) {
        if (!Array.isArray(names) || names.length === 0) return false;
        if (!canMoveWorkflows(names)) return false;
        const moves = names.filter(Boolean).map((name) => ({
            name,
            nextName: getWorkflowBaseName(name)
        })).filter(({ name, nextName }) => nextName !== name);
        const result = await persistEligibleWorkflowMoves(moves, {
            runningWorkflowNames: getRunningWorkflowNames,
            persist: ({ name, nextName }) => {
                const tab = getWorkflowTab(name);
                return tab ? workflowDesk.workflow(getWorkflowIdentity(tab)).move(nextName) : false;
            },
            onMoved: () => {}
        });
        if (result.blocked.length > 0) showToast('运行中的工作流暂不能移动', 'warning');
        if (result.failed.length > 0) showToast(`${result.failed.length} 个工作流移动失败`, 'warning');
        return result.moved.length > 0;
    }

    function getNextFolderName() {
        const existing = new Set((state.workflowFolders || []).map((folder) => folder.name));
        if (!existing.has('新建文件夹')) return '新建文件夹';
        let index = 1;
        while (existing.has(`新建文件夹 ${index}`)) index += 1;
        return `新建文件夹 ${index}`;
    }

    async function createWorkflowFolder() {
        const folderName = getNextFolderName();
        if (!(await createWorkflowFolderOnDisk(folderName))) return false;
        state.workflowOrder = Array.isArray(state.workflowOrder) ? state.workflowOrder : [];
        state.workflowOrder.push(`folder:${folderName}`);
        renderWorkflowList();
        scheduleSave({ dirty: false });
        showToast(`已新建文件夹「${folderName}」`, 'success');
        return true;
    }

    async function promptRenameWorkflowFolder(folderId) {
        const runningInFolder = hasRunningWorkflowInFolder(folderId, {
            folders: state.workflowFolders,
            runningWorkflowNames: getRunningWorkflowNames
        });
        if (runningInFolder) {
            showToast('文件夹中有工作流正在运行，暂不能重命名', 'warning');
            return;
        }
        if (!folderId) return false;
        const parentPath = getWorkflowFolderPath(folderId);
        const oldBaseName = getFolderDisplayName(folderId);
        const result = await openDialogStyle1({
            id: 'workflow-folder-rename-dialog',
            title: '重命名文件夹',
            message: '请输入新的文件夹名称。',
            note: '名称不能包含 \\ / : * ? " < > |',
            cancelActionId: 'cancel',
            submitActionId: 'confirm',
            documentRef,
            input: {
                id: 'workflow-folder-rename-input',
                label: '文件夹名称',
                value: oldBaseName,
                maxLength: 120,
                rejectPattern: /[\\/:*?"<>|]/
            },
            actions: [
                { id: 'cancel', label: '取消', variant: 'secondary' },
                { id: 'confirm', label: '确定', variant: 'primary' }
            ]
        });
        if (result?.actionId !== 'confirm') return false;

        const newBaseName = result.value.trim();
        if (!newBaseName) {
            showToast('请输入新的文件夹名称', 'warning');
            return false;
        }
        if (newBaseName === oldBaseName) {
            showToast('文件夹名称未改变', 'info');
            return false;
        }
        if (/[\\/:*?"<>|]/.test(newBaseName)) {
            showToast('文件夹名称不能包含 \\ / : * ? " < > |', 'warning');
            return false;
        }

        const newFolderId = parentPath ? `${parentPath}/${newBaseName}` : newBaseName;
        if (getWorkflowFolderById(newFolderId)) {
            showToast(`已存在名为「${newBaseName}」的文件夹`, 'warning');
            return false;
        }

        const workflowNames = listWorkflowNamesInFolder(folderId, state.workflowFolders);
        const folderRename = await persistWorkflowRenameIfEligible(workflowNames, {
            runningWorkflowNames: getRunningWorkflowNames,
            persist: () => {
                const openChanges = workflowNames.map((name) => {
                    const tab = getWorkflowTab(name);
                    if (!tab) return null;
                    const suffix = name.slice(folderId.length).replace(/^\//, '');
                    return {
                        workflowId: getWorkflowIdentity(tab),
                        label: `${newFolderId}/${suffix}`
                    };
                }).filter(Boolean);
                return workflowDesk.workflows(openChanges.map(({ workflowId }) => workflowId)).relabel(openChanges, {
                    previousFolderId: folderId,
                    folderId: newFolderId
                });
            }
        });
        if (!folderRename.allowed) {
            showToast('文件夹中有工作流正在运行，暂不能重命名', 'warning');
            return false;
        }
        const payload = folderRename.result;
        if (!payload || payload.status !== 'committed') return false;
        showToast(`文件夹「${oldBaseName}」已重命名为「${newBaseName}」`, 'success');
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return true;
    }

    async function confirmAndDeleteWorkflowFolder(folderId) {
        if (!folderId) return false;
        const folderName = getFolderDisplayName(folderId);
        const workflowNames = listWorkflowNamesInFolder(folderId, state.workflowFolders);
        const result = await openDialogStyle1({
            id: 'workflow-folder-delete-dialog',
            title: '删除文件夹',
            message: `要删除文件夹「${folderName}」吗？`,
            note: workflowNames.length > 0
                ? `文件夹内有 ${workflowNames.length} 个工作流。可以一起删除，也可以只删除文件夹并把工作流移到根目录。`
                : '这个文件夹内没有工作流，将直接删除文件夹。',
            cancelActionId: 'cancel',
            submitActionId: 'move-out',
            documentRef,
            actions: workflowNames.length > 0
                ? [
                    { id: 'cancel', label: '取消', variant: 'secondary' },
                    { id: 'move-out', label: '只删除文件夹', variant: 'secondary', autofocus: true },
                    { id: 'delete-contents', label: '删除文件夹和工作流', variant: 'danger' }
                ]
                : [
                    { id: 'cancel', label: '取消', variant: 'secondary' },
                    { id: 'move-out', label: '删除文件夹', variant: 'danger', autofocus: true }
                ]
        });
        if (result === 'cancel' || result?.actionId === 'cancel') return false;

        const actionId = typeof result === 'string' ? result : result?.actionId;
        const deleteContents = actionId === 'delete-contents';
        if (deleteContents) {
            const dirtyNames = workflowNames.filter((name) => getWorkflowTab(name)?.dirty === true);
            if (dirtyNames.length > 0) {
                const discardConfirmed = await confirmWorkflowDelete({
                    title: '删除未保存的工作流',
                    message: `文件夹内有 ${dirtyNames.length} 个工作流存在未保存修改，仍要删除吗？`,
                    note: '选择“是”会直接删除文件，并丢失未保存修改；选择“否”会停止删除。',
                    noText: '否'
                });
                if (!discardConfirmed) return false;
            }
        }

        let payload = null;
        let removedNames = [];
        if (deleteContents) {
            const removal = await deleteWorkflowTabs(workflowNames, async () => {
                payload = await deleteWorkflowFolderOnDisk(folderId, { deleteContents: true });
                return payload?.deleted || [];
            });
            removedNames = removal.removedNames;
        } else {
            const moveResult = await moveFolderWorkflowsToRoot(folderId, {
                folders: state.workflowFolders,
                runningWorkflowNames: getRunningWorkflowNames,
                persistMove: () => deleteWorkflowFolderOnDisk(folderId, { deleteContents: false })
            });
            if (!moveResult.allowed) {
                showToast('文件夹中有工作流正在运行，暂不能移动', 'warning');
                return false;
            }
            payload = moveResult.payload;
        }
        if (!payload) return false;
        if (deleteContents) {
            removeDeletedWorkflowMetadata(removedNames);
            showToast(`已删除文件夹${removedNames.length ? `和 ${removedNames.length} 个工作流` : ''}`, 'info');
        } else {
            applyMovedWorkflowNames(payload.moved || []);
            showToast((payload.moved || []).length > 0
                ? `已删除文件夹，${payload.moved.length} 个工作流已移到根目录`
                : '已删除文件夹', 'info');
        }
        removeWorkflowFolderFromState(folderId);
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return true;
    }

    function clearWorkflowRunResult(name) {
        const tab = getWorkflowTab(name);
        if (!tab || !tab.runResult) return false;
        tab.runResult = '';
        refreshWorkflowCardState(name);
        return true;
    }

    function syncActiveWorkflowBeforeSessionSave({
        dirty = false,
        skipWorkflowAutosave = false,
        mediaOwnershipRestoreOwnerIds = [],
        mediaOwnershipRestoreIntent = 'undo',
        mediaOwnershipClearRestoreMarkers = false
    } = {}) {
        const tab = snapshotActiveWorkflow({ markDirty: dirty && !skipWorkflowAutosave });
        if (tab && mediaOwnershipClearRestoreMarkers) delete tab.data.mediaOwnershipRestoreOwnerIds;
        if (tab && mediaOwnershipRestoreOwnerIds.length > 0) {
            const documentRevision = Number(tab.data.mediaOwnershipRevision || 0) + 1;
            tab.data.mediaOwnershipRestoreOwnerIds = [...new Set(mediaOwnershipRestoreOwnerIds)].map((ownerId) => ({
                ownerId,
                documentRevision,
                intent: mediaOwnershipRestoreIntent === 'redo' ? 'redo' : 'undo'
            }));
        }
        if (tab && dirty) refreshWorkflowCardState(tab.name);
        if (!skipWorkflowAutosave) queuePendingWorkflowSaves();
    }

    function queuePendingWorkflowSaves() {
        for (const record of workflowDesk.snapshot().open) {
            const tab = getWorkflowTab(record.label);
            if ((tab?.dirty || record.pendingExplicitSave) && !autosave.isPending(record.workflowId)) queueAutosave(tab);
        }
    }

    function markActiveWorkflowDirty({ capture = true } = {}) {
        const tab = capture ? snapshotActiveWorkflow({ markDirty: true }) : getActiveWorkflowTab();
        if (!capture && tab) queueAutosave(tab);
        if (tab) refreshWorkflowCardState(tab.name);
    }

    function mutatePromptAgentByWorkflowId(workflowId, reducer) {
        const tab = (state.workflowTabs || []).find((candidate) => candidate.workflowId === workflowId);
        if (!tab?.data || typeof reducer !== 'function') return false;
        const active = getActiveWorkflowId() === workflowId;
        const current = active ? getPromptAgentState() : tab.data.promptAgent;
        const next = reducer(cloneWorkflowItem(current || null));
        if (!next || typeof next !== 'object' || typeof next.then === 'function') return false;
        const snapshot = cloneWorkflowItem(next);
        if (active) applyPromptAgentState(cloneWorkflowItem(snapshot), workflowId);
        // Do not replace the document captured when generation began: graph,
        // model settings and other conversation turns may have changed since.
        replaceWorkflowTabData(tab, { ...tab.data, promptAgent: snapshot });
        queueAutosave(tab);
        refreshWorkflowCardState(tab.name);
        scheduleSave({ dirty: false });
        return true;
    }

    function refreshActiveWorkflowIntegrityState() {
        const tab = snapshotActiveWorkflow({ markDirty: false });
        if (!tab) return false;
        refreshWorkflowCardState(tab.name);
        return true;
    }

    function normalizeWorkflowTabs() {
        state.workflowTabs = Array.isArray(state.workflowTabs) ? state.workflowTabs : [];
        state.workflowTabs = state.workflowTabs
            .filter((tab) => tab?.name && tab?.data)
            .map((tab, index) => {
                const normalized = {
                    workflowId: tab.workflowId || tab.data?.workflowId || '',
                    name: String(tab.name),
                    data: tab.data,
                    dataRevision: Number.isSafeInteger(tab.dataRevision) ? tab.dataRevision : 0,
                    dirty: tab.dirty === true,
                    colorIndex: Number.isInteger(tab.colorIndex) ? tab.colorIndex : index,
                    runResult: normalizeWorkflowRunResult(tab.runResult)
                };
                return normalized;
            });
    }

    function releaseWorkflowTabMemory(tab) {
        inactiveFileImportBatches.delete(tab?.workflowId || tab?.data?.workflowId);
        legacySaveBases.delete(tab?.workflowId);
        if (!tab || typeof tab !== 'object') return;
        if (!autosave.isPending(tab.workflowId)) {
            saveOutcomes.delete(tab.workflowId);
        }
        onWorkflowReleased(tab.workflowId || tab.data?.workflowId || '');
        releaseDetachedEditorView({
            workflowName: tab.name || '',
            workflowId: tab.workflowId || tab.data?.workflowId || ''
        });
        replaceWorkflowTabData(tab, null);
        tab.runResult = '';
    }

    async function pruneWorkflowStateToNames(names = []) {
        normalizeWorkflowTabs();
        const validNames = new Set(names.filter((name) => typeof name === 'string' && name));
        const previousTabs = state.workflowTabs || [];
        const retainedTabs = retainActiveWorkflowTabDuringRefresh(
            state.workflowTabs,
            validNames,
            { workflowId: getActiveWorkflowId(), workflowName: getActiveWorkflowName() }
        );
        const retained = new Set(retainedTabs);
        const staleTabs = previousTabs.filter((tab) => !retained.has(tab));
        const openWorkflowIds = new Set(workflowDesk.snapshot().open.map(({ workflowId }) => workflowId));
        const staleOpenWorkflowIds = staleTabs
            .map(getWorkflowIdentity)
            .filter((workflowId) => workflowId && openWorkflowIds.has(workflowId));
        if (staleOpenWorkflowIds.length > 0) {
            const closed = await workflowDesk.workflows(staleOpenWorkflowIds).close();
            if (closed.status !== 'committed') return false;
        }
        staleTabs.forEach((tab) => {
            if (!openWorkflowIds.has(getWorkflowIdentity(tab))) releaseWorkflowTabMemory(tab);
        });
        state.workflowTabs = (state.workflowTabs || []).filter((tab) => retained.has(tab));
        state.workflowOrder = (state.workflowOrder || []).filter((entry) => (
            entry.startsWith('folder:') || validNames.has(entry)
        ));
        (state.workflowFolders || []).forEach((folder) => {
            folder.items = Array.isArray(folder.items)
                ? folder.items.filter((name) => validNames.has(name))
                : [];
        });
        selectedWorkflowNames.forEach((name) => {
            if (!validNames.has(name)) selectedWorkflowNames.delete(name);
        });
        return true;
    }

    function findNextUntitledName(names) {
        if (!hasWorkflowBaseName(names, '未命名工作流')) return '未命名工作流';
        let index = 1;
        while (hasWorkflowBaseName(names, `未命名工作流 ${index}`)) index += 1;
        return `未命名工作流 ${index}`;
    }

    function renderWorkflowEmpty(list, text = '暂无保存的工作流') {
        list.innerHTML = `<div class="workflow-empty">${escapeHtml(text)}</div>`;
    }

    function getCenteredCanvasState() {
        const canvasContainer = documentRef.getElementById('canvas-container');
        return {
            x: (canvasContainer?.clientWidth || windowRef.innerWidth || 0) / 2,
            y: (canvasContainer?.clientHeight || windowRef.innerHeight || 0) / 2,
            zoom: 1
        };
    }

    function isInlineImageData(value) {
        return typeof value === 'string' && /^data:image\//i.test(value.trim());
    }

    function stripInlineImagesFromNode(node) {
        if (!node || typeof node !== 'object') return node;
        const sanitized = { ...node };
        const data = sanitized.data && typeof sanitized.data === 'object'
            ? { ...sanitized.data }
            : null;

        delete sanitized.imageData;
        delete sanitized.imageDataList;
        delete sanitized.imageList;
        delete sanitized.images;
        delete sanitized.imagePreviewThumbnail;

        if (isInlineImageData(sanitized.compareImageA)) delete sanitized.compareImageA;
        if (isInlineImageData(sanitized.compareImageB)) delete sanitized.compareImageB;

        if (data) {
            if (isInlineImageData(data.image)) delete data.image;
            delete data.images;
            delete data.imageData;
            delete data.imageDataList;
            delete data.imageList;
            delete data.imagePreviewThumbnail;
            if (isInlineImageData(data.compareImageA)) delete data.compareImageA;
            if (isInlineImageData(data.compareImageB)) delete data.compareImageB;
            sanitized.data = data;
        }

        return sanitized;
    }

    function stripInlineImagesFromWorkflowData(workflowData) {
        if (!workflowData || typeof workflowData !== 'object') return workflowData;
        const sanitized = { ...workflowData };
        if (Array.isArray(workflowData.nodes)) {
            sanitized.nodes = workflowData.nodes.map(stripInlineImagesFromNode);
        }
        if (Array.isArray(workflowData.connections)) {
            sanitized.connections = workflowData.connections.map((connection) => ({ ...connection }));
        }
        return sanitized;
    }

    function getEmptyWorkflowData() {
        return {
            canvas: getCenteredCanvasState(),
            nodes: [],
            connections: [],
            groups: [],
            notes: [],
            version: WORKFLOW_VERSION
        };
    }

    function prepareWorkflowExport(workflowData) {
        // Save As has already allocated a new identity for retained media.
        const { workflowId, mediaOwnershipRevision } = workflowData;
        return { ...shareWorkflowJson(stripInlineImagesFromWorkflowData(workflowData)), workflowId, mediaOwnershipRevision };
    }

    function hasCurrentCanvasContent() {
        return state.nodes.size > 0 || state.connections.length > 0;
    }

    function getNewWorkflowData({ inheritCurrentCanvas = false } = {}) {
        return inheritCurrentCanvas && hasCurrentCanvasContent()
            ? getWorkflowPayload()
            : getEmptyWorkflowData();
    }

    function centerEmptyWorkflowCanvas() {
        const centered = getCenteredCanvasState();
        state.canvas.x = centered.x;
        state.canvas.y = centered.y;
        state.canvas.zoom = centered.zoom;
        viewportApi.updateCanvasTransform();
    }

    async function ensureActiveWorkflowExists({ inheritCurrentCanvas = true, showNotice = true, applyToCanvas = false, centerEmptyCanvas = false } = {}) {
        normalizeWorkflowTabs();
        if (getActiveWorkflowTab()) return true;

        const names = await fetchWorkflows();
        const name = findNextUntitledName(names);
        if (retainUnnamedDraft && inheritCurrentCanvas) {
            // The first run promotes the draft itself. Opening through openWorkflow
            // would also archive it under the same name with a different ID.
            const saved = await persistUnnamedDraft(name);
            return saved && workflowTargetActivator.activate(name, saved);
        }

        const data = getNewWorkflowData({ inheritCurrentCanvas });
        const tab = {
            name,
            data,
            dirty: false,
            colorIndex: (state.workflowTabs || []).length % TAB_COLORS
        };
        ensureWorkflowDocumentIdentity(tab, createWorkflowId);
        state.workflowTabs.push(tab);
        await occupancy.sync();
        if (applyToCanvas || !getActiveWorkflowName()) await openWorkflow(name);
        if (centerEmptyCanvas && !inheritCurrentCanvas) {
            centerEmptyWorkflowCanvas();
            data.canvas = { x: state.canvas.x, y: state.canvas.y, zoom: state.canvas.zoom };
            const tab = getWorkflowTab(name);
            if (tab) replaceWorkflowTabData(tab, data);
        }
        scheduleSave({ dirty: false });

        const saved = await saveWorkflowToFile(name, data);
        renderWorkflowList();
        if (showNotice) {
            showToast(saved ? `已自动新建工作流「${name}」` : `已创建工作流「${name}」，但保存文件失败`, saved ? 'info' : 'warning');
        }
        return true;
    }

    async function deleteWorkflowTabs(names, persistRemoval) {
        const result = await withWorkflowClose(async () => {
            const tabs = names.map(name => getWorkflowTab(name)).filter(Boolean);
            if (tabs.some(isWorkflowRunning)) {
                showToast('所选工作流正在运行，请停止后再删除', 'warning');
                return false;
            }
            const ids = tabs.map(tab => tab.workflowId);
            ids.forEach(id => deletingWorkflows.add(id));
            try {
                // A confirmed deletion may discard pending edits. Wait for writes
                // already in flight so they cannot recreate the deleted file.
                await Promise.allSettled(ids.map(id => workflowWriteQueues.get(id)));
                return await removeWorkflowTabsNow(names, { persistRemoval });
            } finally {
                ids.forEach(id => deletingWorkflows.delete(id));
            }
        });
        return result || { complete: false, removedNames: [] };
    }

    // Closing a tab can enter the lock again while preparing its replacement.
    let inputLocks = 0;
    let loadWarnings = 0;
    async function withWorkflowInputLock(action) {
        const body = documentRef.body;
        if (!body || (!inputLocks && body.inert)) return action();
        inputLocks++;
        if (!loadWarnings) body.inert = true;
        try { return await action(); }
        finally {
            if (--inputLocks === 0) body.inert = false;
        }
    }

    async function showWorkflowLoadWarning(options) {
        // The modal masks its own background. An inert body would also block the modal itself.
        loadWarnings++;
        if (inputLocks) documentRef.body.inert = false;
        try { return await openDialogStyle1(options); }
        finally {
            if (--loadWarnings === 0 && inputLocks) documentRef.body.inert = true;
        }
    }

    async function removeWorkflowTabsNow(names, { persistRemoval, closeToken = null } = {}) {
        const removingNames = new Set(names);
        const removesActiveWorkflow = removingNames.has(getActiveWorkflowName());
        const previousActiveWorkflowId = getActiveWorkflowId();
        const previousActiveWorkflowName = getActiveWorkflowName();
        if (removesActiveWorkflow && (state.workflowTabs || []).every(tab => removingNames.has(tab.name)) && persistRemoval) {
            const removedNames = await persistRemoval(names);
            // Close inactive records first, then let WorkflowDesk commit its safe-empty view.
            const tabs = [...(state.workflowTabs || [])].sort((a, b) => Number(a.name === previousActiveWorkflowName) - Number(b.name === previousActiveWorkflowName));
            for (const tab of tabs) {
                if (!removedNames.includes(tab.name)) continue;
                await workflowDesk.workflow(tab.workflowId).close();
                releaseClosedWorkflowTabs();
                autosave.forget(tab.workflowId);
            }
            renderWorkflowList();
            scheduleSave({ dirty: false });
            return { removed: removedNames.length > 0, complete: removedNames.length === names.length,
                removedNames, tabs: state.workflowTabs };
        }
        let fallbackTab = null;
        let createdFallback = false;
        let fallbackCleaned = false;

        if (removesActiveWorkflow) {
            fallbackTab = (state.workflowTabs || []).find((tab) => !removingNames.has(tab.name)) || null;
            if (!fallbackTab) {
                const persistedNames = await fetchWorkflows();
                const openNames = (state.workflowTabs || []).map((tab) => tab.name);
                const fallbackName = findNextUntitledName([...persistedNames, ...openNames]);
                fallbackTab = {
                    name: fallbackName,
                    data: getNewWorkflowData({ inheritCurrentCanvas: false }),
                    dirty: false,
                    colorIndex: (state.workflowTabs || []).length % TAB_COLORS
                };
                ensureWorkflowDocumentIdentity(fallbackTab, createWorkflowId);
                state.workflowTabs.push(fallbackTab);
                createdFallback = true;
            }
        }

        const result = await removeWorkflowTabsTransaction({
            tabs: state.workflowTabs || [],
            names,
            activeWorkflowName: getActiveWorkflowName(),
            activateFallback: () => openWorkflow(fallbackTab.name, { closeToken }),
            rollbackFallback: async () => {
                const previousTab = (state.workflowTabs || []).find((tab) => (
                    previousActiveWorkflowId && tab.workflowId === previousActiveWorkflowId
                )) || getWorkflowTab(previousActiveWorkflowName);
                if (!previousTab || !(await openWorkflow(previousTab.name))) return false;
                if (createdFallback) {
                    state.workflowTabs = (state.workflowTabs || []).filter((tab) => tab !== fallbackTab);
                    releaseWorkflowTabMemory(fallbackTab);
                    fallbackCleaned = true;
                }
                return true;
            },
            persistRemoval,
            releaseTab: persistRemoval ? undefined : releaseWorkflowTabMemory
        });
        if (!result.removed) {
            if (createdFallback && !result.activated && !fallbackCleaned) {
                state.workflowTabs = (state.workflowTabs || []).filter((tab) => tab !== fallbackTab);
                releaseWorkflowTabMemory(fallbackTab);
            }
            renderWorkflowList();
            return result;
        }

        if (persistRemoval) {
            const removedIds = workflowDesk.snapshot().open.filter(record => result.removedNames.includes(record.label))
                .map(record => record.workflowId);
            await workflowDesk.workflows(removedIds).close();
        } else {
            state.workflowTabs = result.tabs;
        }
        if (createdFallback) await saveWorkflowToFile(fallbackTab.name, fallbackTab.data);
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return result;
    }

    async function removeWorkflowTab(name, options = {}) {
        return (await withWorkflowInputLock(() => removeWorkflowTabsNow([name], options))).complete;
    }

    async function promptRenameWorkflow(oldName) {
        if (!oldName) return;
        if (isWorkflowRunning(getWorkflowTab(oldName))) {
            showToast('运行中的工作流暂不能重命名', 'warning');
            return;
        }
        const folderPath = getWorkflowFolderPath(oldName);
        const oldBaseName = getWorkflowBaseName(oldName);
        const result = await openDialogStyle1({
            id: 'workflow-rename-dialog',
            title: '重命名工作流',
            message: '请输入新的工作流名称。',
            note: '名称不能包含 \\ / : * ? " < > |',
            cancelActionId: 'cancel',
            submitActionId: 'confirm',
            documentRef,
            input: {
                id: 'workflow-rename-input',
                label: '工作流名称',
                value: oldBaseName,
                maxLength: 120,
                rejectPattern: /[\\/:*?"<>|]/
            },
            actions: [
                { id: 'cancel', label: '取消', variant: 'secondary' },
                { id: 'confirm', label: '确定', variant: 'primary' }
            ]
        });
        if (result?.actionId !== 'confirm') return;

        const newBaseName = result.value.trim();
        if (!newBaseName) {
            showToast('请输入新的工作流名称', 'warning');
            return;
        }
        if (newBaseName === oldBaseName) {
            showToast('工作流名称未改变', 'info');
            return;
        }
        if (/[\\/:*?"<>|]/.test(newBaseName)) {
            showToast('工作流名称不能包含 \\ / : * ? " < > |', 'warning');
            return;
        }
        const newName = folderPath ? `${folderPath}/${newBaseName}` : newBaseName;
        const names = await fetchWorkflows();
        if (hasWorkflowBaseName(names, newBaseName, oldName)) {
            showToast(`已存在名为「${newBaseName}」的工作流`, 'warning');
            return;
        }
        const workflowRename = await persistWorkflowRenameIfEligible([oldName], {
            runningWorkflowNames: getRunningWorkflowNames,
            persist: () => {
                const tab = getWorkflowTab(oldName);
                return tab ? workflowDesk.workflow(getWorkflowIdentity(tab)).rename(newName) : false;
            }
        });
        if (!workflowRename.allowed) {
            showToast('运行中的工作流暂不能重命名', 'warning');
            return;
        }
        if (workflowRename.result) {
            showToast(`工作流「${oldName}」已重命名为「${newName}」`, 'success');
            renderWorkflowList();
            scheduleSave({ dirty: false });
        }
    }

    function bindWorkflowListEvents(list) {
        if (!list || list.dataset.workflowEventsBound === '1') return;
        list.dataset.workflowEventsBound = '1';

        const surfaces = getSurfaceCoordinator(documentRef);
        const openWorkflowMenu = (menu, trigger) => {
            menu.classList.remove('hidden');
            surfaces?.openPopover(menu.id, { element: menu, trigger, close: () => menu.classList.add('hidden') });
        };

        const getEventWorkflowItem = (event) => {
            const item = event.target?.closest?.('.workflow-item');
            return item && list.contains(item) ? item : null;
        };
        const getEventWorkflowFolder = (event) => {
            const folderEl = event.target?.closest?.('.workflow-folder');
            return folderEl && list.contains(folderEl) ? folderEl : null;
        };
        const getEventWorkflowFolderChildren = (event) => {
            const childrenEl = event.target?.closest?.('.workflow-folder-children');
            return childrenEl && list.contains(childrenEl) ? childrenEl : null;
        };
        const getDragSourceName = (event) => draggingWorkflowName || event.dataTransfer?.getData('text/plain') || '';
        const findWorkflowItemByName = (name) => Array.from(list.querySelectorAll('.workflow-item'))
            .find((candidate) => candidate.dataset.name === name) || null;
        const toggleFolder = (folderId) => {
            const folder = getWorkflowFolderById(folderId);
            if (!folder) return;
            folder.collapsed = !folder.collapsed;
            renderWorkflowList();
            scheduleSave({ dirty: false });
        };

        list.addEventListener('click', async (event) => {
            const item = getEventWorkflowItem(event);
            if (item) {
                const name = item.dataset.name || '';
                if (!name) return;
                const moreButton = event.target?.closest?.('.workflow-item-more');
                if (moreButton) {
                    event.stopPropagation();
                    const menu = documentRef.getElementById('workflow-context-menu');
                    if (!menu) return;
                    documentRef.getElementById('workflow-folder-context-menu')?.classList.add('hidden');
                    menu.dataset.targetName = name;
                    openWorkflowMenu(menu, moreButton);
                    const rect = moreButton.getBoundingClientRect();
                    menu.style.left = `${Math.max(8, Math.min(rect.left, windowRef.innerWidth - menu.offsetWidth - 8))}px`;
                    menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, windowRef.innerHeight - menu.offsetHeight - 8))}px`;
                    refreshWorkflowSelectionUi();
                    return;
                }
                if (workflowSelectionMode) {
                    toggleWorkflowSelection(name);
                    return;
                }
                await openWorkflow(name);
                return;
            }

            const folderEl = getEventWorkflowFolder(event);
            if (!folderEl) return;
            if (event.target?.closest?.('.workflow-folder-toggle')) event.preventDefault();
            toggleFolder(folderEl.dataset.folderId || '');
        });

        list.addEventListener('contextmenu', (event) => {
            const item = getEventWorkflowItem(event);
            if (item) {
                const name = item.dataset.name || '';
                if (!name) return;
                event.preventDefault();
                event.stopPropagation();
                const menu = documentRef.getElementById('workflow-context-menu');
                if (!menu) return;
                documentRef.getElementById('workflow-folder-context-menu')?.classList.add('hidden');
                menu.dataset.targetName = name;
                menu.style.left = `${event.clientX}px`;
                menu.style.top = `${event.clientY}px`;
                openWorkflowMenu(menu, item.querySelector('.workflow-item-more'));
                refreshWorkflowSelectionUi();
                return;
            }

            const folderEl = getEventWorkflowFolder(event);
            if (!folderEl) return;
            event.preventDefault();
            event.stopPropagation();
            const menu = documentRef.getElementById('workflow-folder-context-menu');
            documentRef.getElementById('workflow-context-menu')?.classList.add('hidden');
            if (!menu) return;
            menu.dataset.folderId = folderEl.dataset.folderId || '';
            menu.style.left = `${event.clientX}px`;
            menu.style.top = `${event.clientY}px`;
            openWorkflowMenu(menu, folderEl.querySelector('.workflow-folder-toggle'));
        });

        list.addEventListener('dragstart', (event) => {
            const item = getEventWorkflowItem(event);
            if (!item) return;
            const name = item.dataset.name || '';
            if (!name) return;
            draggingWorkflowName = name;
            item.classList.add('is-dragging');
            list.classList.add('workflow-list-dragging');
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', name);
        });

        list.addEventListener('dragover', (event) => {
            const sourceName = getDragSourceName(event);
            if (!sourceName) return;

            const item = getEventWorkflowItem(event);
            if (item) {
                const name = item.dataset.name || '';
                const draggedNames = getDraggedWorkflowNames(sourceName);
                if (!name || draggedNames.includes(name)) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'move';
                clearWorkflowRootDropTargets(list);
                const rect = item.getBoundingClientRect();
                const placement = event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                const sourceItem = findWorkflowItemByName(sourceName);
                const sameContainer = sourceItem?.parentElement === item.parentElement;
                const sourceItems = sameContainer
                    ? getDraggedWorkflowItemsInContainer(sourceName, item.parentElement)
                    : [];
                const moved = sourceItems.length > 1
                    ? moveWorkflowItemGroupElements(sourceItems, item, placement)
                    : sameContainer && moveWorkflowItemElement(sourceItem, item, placement);
                if (moved) syncWorkflowLayoutFromDom();
                return;
            }

            const folderEl = getEventWorkflowFolder(event);
            if (folderEl) {
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'move';
                if (canDropDraggedWorkflowsToRoot(sourceName) && isFolderTopRootDropZone(event, folderEl)) {
                    folderEl.classList.remove('is-drop-target');
                    markWorkflowRootDropTarget(folderEl, list);
                    return;
                }
                clearWorkflowRootDropTargets(list);
                const folderId = folderEl.dataset.folderId || '';
                const folder = getWorkflowFolderById(folderId);
                if (folder?.collapsed === true) {
                    folder.collapsed = false;
                    folderEl.classList.remove('is-collapsed');
                    const childrenEl = list.querySelector(`.workflow-folder-children[data-folder-id="${folderId}"]`);
                    childrenEl?.classList.remove('hidden');
                }
                folderEl.classList.add('is-drop-target');
                return;
            }

            const childrenEl = getEventWorkflowFolderChildren(event);
            if (childrenEl) {
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'move';
                const folderId = childrenEl.dataset.folderId || '';
                if (isFolderChildrenRootDropZone(event, childrenEl, sourceName, folderId)) {
                    childrenEl.classList.remove('is-drop-target');
                    markWorkflowRootDropTarget(getWorkflowFolderElement(folderId, list), list);
                    return;
                }
                clearWorkflowRootDropTargets(list);
                childrenEl.classList.add('is-drop-target');
                return;
            }

            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            markWorkflowRootDropTarget(
                canDropDraggedWorkflowsToRoot(sourceName) ? getFolderRootGapTarget(event, list) : null,
                list
            );
        });

        list.addEventListener('dragleave', (event) => {
            const folderEl = getEventWorkflowFolder(event);
            if (folderEl) {
                folderEl.classList.remove('is-drop-target');
                folderEl.classList.remove('is-root-drop-target');
            }
            const childrenEl = getEventWorkflowFolderChildren(event);
            if (childrenEl) {
                childrenEl.classList.remove('is-drop-target');
                clearWorkflowRootDropTargets(list);
            }
        });

        list.addEventListener('drop', async (event) => {
            const sourceName = getDragSourceName(event);
            if (!sourceName) return;

            const item = getEventWorkflowItem(event);
            if (item) {
                const name = item.dataset.name || '';
                if (!name || getDraggedWorkflowNames(sourceName).includes(name)) return;
                event.preventDefault();
                event.stopPropagation();
                const sourceItem = findWorkflowItemByName(sourceName);
                const sameContainer = sourceItem?.parentElement === item.parentElement;
                const targetFolderId = item.dataset.folderId || '';
                const movedAcrossFolder = !sameContainer && (
                    targetFolderId
                        ? await moveWorkflowsToFolder(getDraggedWorkflowNames(sourceName), targetFolderId)
                        : await moveWorkflowsToRoot(getDraggedWorkflowNames(sourceName))
                );
                if (movedAcrossFolder) {
                    clearWorkflowDragState(list);
                    renderWorkflowList();
                    scheduleSave({ dirty: false });
                    return;
                }
                if (syncWorkflowLayoutFromDom()) scheduleSave({ dirty: false });
                return;
            }

            const folderEl = getEventWorkflowFolder(event);
            if (folderEl) {
                event.preventDefault();
                event.stopPropagation();
                folderEl.classList.remove('is-drop-target');
                folderEl.classList.remove('is-root-drop-target');
                if (canDropDraggedWorkflowsToRoot(sourceName) && isFolderTopRootDropZone(event, folderEl)) {
                    if (await moveWorkflowsToRoot(getDraggedWorkflowNames(sourceName))) {
                        clearWorkflowDragState(list);
                        renderWorkflowList();
                        scheduleSave({ dirty: false });
                    }
                    return;
                }
                if (await moveWorkflowsToFolder(getDraggedWorkflowNames(sourceName), folderEl.dataset.folderId || '')) {
                    clearWorkflowDragState(list);
                    renderWorkflowList();
                    scheduleSave({ dirty: false });
                }
                return;
            }

            const childrenEl = getEventWorkflowFolderChildren(event);
            if (childrenEl) {
                event.preventDefault();
                event.stopPropagation();
                childrenEl.classList.remove('is-drop-target');
                const folderId = childrenEl.dataset.folderId || '';
                if (isFolderChildrenRootDropZone(event, childrenEl, sourceName, folderId)) {
                    clearWorkflowRootDropTargets(list);
                    if (await moveWorkflowsToRoot(getDraggedWorkflowNames(sourceName))) {
                        clearWorkflowDragState(list);
                        renderWorkflowList();
                        scheduleSave({ dirty: false });
                    }
                    return;
                }
                if (await moveWorkflowsToFolder(getDraggedWorkflowNames(sourceName), folderId)) {
                    clearWorkflowDragState(list);
                    renderWorkflowList();
                    scheduleSave({ dirty: false });
                }
                return;
            }

            event.preventDefault();
            clearWorkflowRootDropTargets(list);
            if (await moveWorkflowsToRoot(getDraggedWorkflowNames(sourceName))) {
                clearWorkflowDragState(list);
                renderWorkflowList();
                scheduleSave({ dirty: false });
            }
        });

        list.addEventListener('dragend', () => {
            clearWorkflowDragState(list);
            if (syncWorkflowLayoutFromDom()) scheduleSave({ dirty: false });
        });
    }

    function waitForWorkflowListRenderFrame() {
        return new Promise((resolve) => {
            const requestFrame = windowRef.requestAnimationFrame || ((callback) => windowRef.setTimeout(callback, 16));
            requestFrame(() => resolve());
        });
    }

    async function renderWorkflowList({ forceReload = true } = {}) {
        void occupancy.sync();
        syncToolbarWorkflowStatus();
        const list = documentRef.getElementById('workflow-list');
        const workflowEntries = await getWorkflowEntriesForRender({ forceReload });
        if (!list || !workflowEntries) return;
        bindWorkflowListEvents(list);
        const renderSequence = ++workflowListRenderSequence;
        const workflowNames = Array.from(new Set(workflowEntries.workflows || []));
        await pruneWorkflowStateToNames(workflowNames);
        const rootEntries = normalizeWorkflowOrder(workflowNames, workflowEntries.folders);
        pruneWorkflowSelection(workflowNames);

        if (rootEntries.length === 0) {
            selectedWorkflowNames.clear();
            renderWorkflowEmpty(list);
            refreshWorkflowSelectionUi();
            return;
        }

        const renderWorkflowItem = (name, folderId = '') => {
            const tab = getWorkflowTab(name);
            const isOpen = !!tab;
            const isActive = getActiveWorkflowName() === name;
            const running = isWorkflowRunning(tab);
            const runResult = !isActive ? normalizeWorkflowRunResult(tab?.runResult) : '';
            const runResultClass = runResult ? `has-run-result is-run-${runResult}` : '';
            const selectedClass = selectedWorkflowNames.has(name) ? 'is-selected' : '';
            const colorIndex = Number.isInteger(tab?.colorIndex) ? tab.colorIndex % TAB_COLORS : 0;
            const displayName = getWorkflowBaseName(name);
            return `
        <div class="workflow-item ${folderId ? 'is-nested' : ''} ${isOpen ? 'is-open' : ''} ${isActive ? 'is-active' : ''}  ${running ? 'is-running' : ''} ${runResultClass} ${selectedClass}"
             data-name="${escapeHtml(name)}"
             data-folder-id="${escapeHtml(folderId)}"
             data-tab-color="${colorIndex}"
             title="${escapeHtml(getWorkflowCardTitle(name, isActive, isOpen))}"
             draggable="true">
            <span class="workflow-select-check" aria-hidden="true"></span>
            <span class="workflow-current-marker" aria-hidden="true">▶</span>
            <span class="workflow-item-name" title="${escapeHtml(getWorkflowCardTitle(name, isActive, isOpen))}" aria-label="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
            <span class="workflow-item-state">${getWorkflowCardStateLabel({
                isActive,
                isOpen,
                running,
                runResult,
                missingMedia: workflowHasMissingMedia(tab)
            })}</span>
            <span class="workflow-dirty-dot" aria-hidden="true"></span>
            <button type="button" class="workflow-item-more" title="工作流操作" aria-label="${escapeHtml(displayName)}的操作" aria-haspopup="true">⋯</button>
        </div>
    `;
        };

        const renderFolderStart = (folder) => {
            const itemCount = Array.isArray(folder.items) ? folder.items.length : 0;
            const collapsed = folder.collapsed === true;
            return `
        <div class="workflow-folder ${collapsed ? 'is-collapsed' : ''}" data-folder-id="${escapeHtml(folder.id)}">
            <button type="button" class="workflow-folder-toggle" title="${collapsed ? '展开文件夹' : '折叠文件夹'}" aria-label="${collapsed ? '展开文件夹' : '折叠文件夹'}">
                <svg class="workflow-folder-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 18l6-6-6-6"></path>
                </svg>
                <svg class="workflow-folder-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1H3V7z"></path>
                    <path d="M3 10h18l-2 9H5L3 10z"></path>
                </svg>
            </button>
            <span class="workflow-folder-name" title="${escapeHtml(folder.name)}">${escapeHtml(folder.name)}</span>
            <span class="workflow-folder-count">${itemCount}</span>
        </div>
        <div class="workflow-folder-children ${collapsed ? 'hidden' : ''}" data-folder-id="${escapeHtml(folder.id)}">
    `;
        };

        const otherCollapsed = list.querySelector('.workflow-other-group')?.open === false;
        const segments = [];
        const openCount = workflowNames.filter(name => !!getWorkflowTab(name)).length;
        const appendGroup = (opened) => {
            rootEntries.forEach(entry => {
                if (entry.startsWith('folder:')) {
                    const folder = getWorkflowFolderById(entry.slice('folder:'.length));
                    if (!folder) return;
                    const items = (folder.items || []).filter(name => !!getWorkflowTab(name) === opened);
                    if (!items.length && (opened || folder.items?.length)) return;
                    segments.push(() => renderFolderStart({ ...folder, items }));
                    items.forEach(name => segments.push(() => renderWorkflowItem(name, folder.id)));
                    segments.push(() => '</div>');
                } else if (workflowNames.includes(entry) && !!getWorkflowTab(entry) === opened) {
                    segments.push(() => renderWorkflowItem(entry));
                }
            });
        };
        segments.push(() => `<div class="workflow-group-heading">已打开 <span>${openCount}</span></div>`);
        appendGroup(true);
        if (!openCount) segments.push(() => '<div class="workflow-group-empty">暂无已打开的工作流</div>');
        segments.push(() => `<details class="workflow-other-group" ${otherCollapsed ? '' : 'open'}><summary class="workflow-group-heading">其他工作流 <span>${workflowNames.length - openCount}</span></summary><div class="workflow-group-items">`);
        appendGroup(false);
        segments.push(() => '</div></details>');

        const htmlParts = [];
        for (let index = 0; index < segments.length; index += 1) {
            if (renderSequence !== workflowListRenderSequence) return;
            if (workflowNames.length > WORKFLOW_LIST_DEFERRED_RENDER_THRESHOLD && index > 0 && index % WORKFLOW_LIST_RENDER_CHUNK_SIZE === 0) {
                await waitForWorkflowListRenderFrame();
                if (renderSequence !== workflowListRenderSequence) return;
            }
            htmlParts.push(segments[index]());
        }
        if (renderSequence !== workflowListRenderSequence) return;
        list.innerHTML = htmlParts.join('');
        list.querySelectorAll('.workflow-item').forEach(item => syncSaveRetry(item, getWorkflowTab(item.dataset.name)));

        refreshWorkflowSelectionUi();
    }

    function removeDeletedWorkflowMetadata(deletedNames) {
        if (!Array.isArray(deletedNames) || deletedNames.length === 0) return;
        const deletedSet = new Set(deletedNames);
        deletedNames.forEach((name) => selectedWorkflowNames.delete(name));
        state.workflowOrder = (state.workflowOrder || []).filter((entry) => !deletedSet.has(entry));
        (state.workflowFolders || []).forEach((folder) => {
            folder.items = Array.isArray(folder.items) ? folder.items.filter((name) => !deletedSet.has(name)) : [];
        });
    }

    async function confirmAndDeleteSelectedWorkflows() {
        const names = Array.from(selectedWorkflowNames);
        if (names.length === 0) return false;

        const confirmed = await confirmWorkflowDelete({
            title: '删除选中的工作流',
            message: `确定要删除选中的 ${names.length} 个工作流吗？`,
            note: '选择“是”会删除这些工作流文件；选择“否”会保留它们。',
            noText: '否'
        });
        if (!confirmed) return false;

        const dirtyNames = names.filter((name) => getWorkflowTab(name)?.dirty === true);
        if (dirtyNames.length > 0) {
            const discardConfirmed = await confirmWorkflowDelete({
                title: '删除未保存的工作流',
                message: `选中的工作流里有 ${dirtyNames.length} 个存在未保存修改，仍要删除文件吗？`,
                note: '选择“是”会直接删除文件，并丢失未保存修改；选择“否”会停止删除。',
                noText: '否'
            });
            if (!discardConfirmed) return false;
        }

        const removal = await deleteWorkflowTabs(names, async (targetNames) => {
            const deletedNames = [];
            for (const name of targetNames) {
                if (await deleteWorkflowFile(name)) deletedNames.push(name);
            }
            return deletedNames;
        });
        const deletedNames = removal.removedNames;
        if (deletedNames.length === 0) return false;
        removeDeletedWorkflowMetadata(deletedNames);
        removeWorkflowEntriesFromCache(deletedNames);
        if (deletedNames.length === names.length) {
            showToast(`已删除 ${deletedNames.length} 个工作流`, 'info');
        } else {
            showToast(`已删除 ${deletedNames.length} 个工作流，${names.length - deletedNames.length} 个删除失败`, 'warning');
        }
        renderWorkflowList({ forceReload: false });
        scheduleSave({ dirty: false });
        return true;
    }

    async function confirmAndDeleteWorkflow(name) {
        const confirmed = await confirmWorkflowDelete({
            title: '删除工作流',
            message: `确定要删除工作流「${name}」吗？`,
            note: '选择“是”会删除工作流文件；选择“否”会保留它。',
            noText: '否'
        });
        if (!confirmed) return false;

        const tab = getWorkflowTab(name);
        if (tab?.dirty) {
            const discardConfirmed = await confirmWorkflowDelete({
                title: '删除未保存的工作流',
                message: `工作流「${name}」有未保存修改，仍要删除文件吗？`,
                note: '选择“是”会直接删除文件，并丢失未保存修改；选择“否”会停止删除。',
                noText: '否'
            });
            if (!discardConfirmed) return false;
        }

        const removal = await deleteWorkflowTabs([name], async () => (await deleteWorkflowFile(name)) ? [name] : []);
        if (removal.complete) {
            removeDeletedWorkflowMetadata(removal.removedNames);
            removeWorkflowEntriesFromCache([name]);
            showToast('已删除', 'info');
            renderWorkflowList({ forceReload: false });
            scheduleSave({ dirty: false });
            return true;
        }
        return false;
    }

    async function prepareWorkflowView(data, { signal = null, isCurrent = () => true, workflowName = '' } = {}) {
        data = migrateLegacyWorkflowData(data);
        if (signal?.aborted || !isCurrent()) return false;
        const modelResolution = resolveWorkflowModelReferences(data, state);
        const target = workflowName || data.name || data.workflowId || '导入的工作流';
        const remapped = modelResolution.remappedModels.map(item => `${item.from} → ${item.to}`);
        const warnings = [buildWorkflowModelWarningMessage(modelResolution)];
        if (remapped.length) warnings.push(`建议匹配以下模型引用：\n${remapped.join('\n')}`);
        if (warnings.some(Boolean)) {
            const decision = await showWorkflowLoadWarning({
                id: 'workflow-confirm-dialog', documentRef, signal,
                title: `加载工作流「${target}」`,
                message: warnings.filter(Boolean).join('\n\n'),
                note: '继续加载会切换画布并使用匹配结果。取消会保留当前画布和目标工作流的原模型设置。',
                actions: [{ id: 'cancel', label: '取消', variant: 'secondary', autofocus: true },
                    { id: 'save', label: remapped.length ? '确认匹配并加载' : '继续加载', variant: 'primary' }]
            });
            if (decision !== 'save') {
                if (!signal?.aborted && isCurrent()) showToast(`已取消加载工作流「${target}」`, 'info');
                return false;
            }
        }
        if (signal?.aborted || !isCurrent()) return false;
        return { data, modelResolution };
    }

    async function applyWorkflowData(data, options = {}) {
        if (state.canvasPlanApplying || state.historyTransitionInProgress) throw new Error('画布方案正在保存，请稍后切换工作流');
        const { saveSession = true, signal = null, isCurrent = () => true, restoreMode = false } = options;
        const preparedView = options.preparedView || await prepareWorkflowView(data, { signal, isCurrent });
        if (!preparedView) return false;
        data = preparedView.data;
        const { modelResolution } = preparedView;
        beginMediaRestoreBatch();
        try {
            state.connections = [];
            for (const [, node] of state.nodes) {
                cleanupElementResources(node.el);
                node.el.remove();
            }
            state.nodes.clear();
            selectionApi.reset();
            clearUndoStack();

            if (data.canvas) {
                state.canvas.x = data.canvas.x || 0;
                state.canvas.y = data.canvas.y || 0;
                state.canvas.zoom = data.canvas.zoom || 1;
            }

            if (modelResolution.nodes?.length) {
                for (const nodeData of modelResolution.nodes) {
                    const id = addNode(nodeData.type, nodeData.x, nodeData.y, nodeData, true, data.connections || []);
                    if (!id && options.importing) throw new Error('无法恢复节点：' + nodeData.id);
                }
            }

            if (data.connections?.length) {
                for (const conn of data.connections) {
                    if (state.nodes.has(conn.from.nodeId) && state.nodes.has(conn.to.nodeId)) {
                        if (!conn.id) conn.id = 'c_' + Math.random().toString(36).substr(2, 9);
                        state.connections.push(conn);
                    }
                }
            }

            if (typeof restoreGroupsAndNotes === 'function') {
                restoreGroupsAndNotes(data.groups || [], data.notes || []);
            } else {
                state.groups?.clear?.();
                state.notes?.clear?.();
                state.selectedGroupId = null;
                state.selectedNoteId = null;
            }

            updateAllConnections();
            updatePortStyles();
            onConnectionsChanged();
            viewportApi.updateCanvasTransform();
        } finally {
            endMediaRestoreBatch();
        }
        try {
            await finalizeMediaRestoreBatch();
        } catch (error) {
            console.warn('Refresh recoverable media nodes after workflow load failed:', error);
        }
        if (signal?.aborted || !isCurrent()) return false;
        if (!restoreMode && modelResolution.remappedModels.length > 0) {
            showToast(`已自动匹配 ${modelResolution.remappedModels.length} 个模型引用`, 'info', 6000);
        }
        onWorkflowViewApplied({
            workflowName: getActiveWorkflowName(),
            workflowId: getActiveWorkflowId()
        });
        if (!restoreMode) scheduleOpenWorkflowAssetCleanup({ includeCanvas: true });
        if (saveSession) scheduleSave();
        return true;
    }

    async function replaceImportedCanvas(data, modelResolution) {
        if (state.isRunning || isWorkflowRunning(getActiveWorkflowTab())) throw new Error('请先停止工作流');
        const previous = getWorkflowPayload();
        try {
            return await applyWorkflowData(data, {
                preparedView: { data, modelResolution }, importing: true, restoreMode: true
            });
        } catch (error) {
            await applyWorkflowData(previous, {
                preparedView: { data: previous, modelResolution: { nodes: previous.nodes } },
                saveSession: false, restoreMode: true
            });
            throw error;
        }
    }

    async function persistUnnamedDraft(name, canSwitch = () => true) {
        const draft = getWorkflowPayload();
        const snapshot = JSON.stringify(draft);
        const isCurrent = () => canSwitch() && !getActiveWorkflowTab() && JSON.stringify(getWorkflowPayload()) === snapshot;
        ensureWorkflowDocumentIdentity({ data: draft }, createWorkflowId);
        if (!await saveWorkflowToFile(name, draft, { createOnly: true, isCurrent })) return false;
        return { isCurrent, expectedWorkflowId: draft.workflowId };
    }

    async function openWorkflow(name, { reloadFromFile = false, isCurrent, expectedWorkflowId } = {}) {
        if (state.canvasPlanApplying || state.historyTransitionInProgress) return false;
        // A Web visitor can start editing before opening a named workflow.
        // Preserve that graph before its recovery session is replaced.
        if (retainUnnamedDraft && !getActiveWorkflowTab()
            && (hasCurrentCanvasContent() || state.groups?.size || state.notes?.size)) {
            const names = await fetchWorkflows({ fallback: null }).catch(() => null);
            if (!names) {
                showToast('无法读取工作流列表，已保留当前草稿', 'error');
                return false;
            }
            const label = findNextUntitledName(names);
            const saved = await persistUnnamedDraft(label, isCurrent);
            if (!saved) return false;
            isCurrent = saved.isCurrent;
            showToast(`此前的网页草稿已保留为「${label}」`, 'info');
        }
        return workflowTargetActivator.activate(name, { reloadFromFile, isCurrent, expectedWorkflowId });
    }

    async function saveActiveWorkflow() {
        const tab = snapshotActiveWorkflow();
        if (!tab) return false;
        if (!autosave.isPending(tab.workflowId)) queueAutosave(tab);
        const result = await flushAutosave([tab.workflowId], { force: true });
        return result.results.every(item => item.status === 'committed');
    }

    async function persistActiveHistoryTransition({ strictRevision = false } = {}) {
        const tab = snapshotActiveWorkflow();
        if (!tab) return { committed: false };
        const version = autosave.pendingVersion(tab.workflowId);
        const outcome = await saveWorkflowToFile(tab.name, tab.data, { returnOutcome: true, strictRevision });
        if (outcome.ok || outcome.documentPersisted) {
            const id = tab.workflowId;
            if (outcome.ok) {
                if (autosave.pendingVersion(id) === version) autosave.forget(id);
                tab.dirty = autosave.isPending(id);
                void occupancy.sync();
                saveOutcomes.set(id, outcome);
                refreshWorkflowCardState(tab.name);
            } else {
                if (!autosave.isPending(id)) autosave.change(id);
                recordSaveFailure(id, { ...outcome, version: version ?? autosave.pendingVersion(id) });
            }
            return { committed: true, ownershipPending: !outcome.ok };
        }
        return { committed: false, ...(outcome.publicationUnknown ? { publicationUnknown: true } : {}) };
    }

    async function saveAllOpenWorkflows({ workflowIds: requestedIds, dirtyOnly = false } = {}) {
        const workflowIds = workflowDesk.snapshot().open
            .filter(record => (!requestedIds || requestedIds.includes(record.workflowId))
                && (!dirtyOnly || getWorkflowTab(record.label)?.dirty || record.pendingExplicitSave || autosave.isPending(record.workflowId)))
            .map(record => record.workflowId);
        if (!dirtyOnly) {
            for (const id of workflowIds) {
                if (!autosave.isPending(id)) queueAutosave(getWorkflowTab(getOpenWorkflowRecord(id)?.label));
            }
        }
        return flushAutosave(workflowIds);
    }

    async function reopenWorkflowFromFile(name) {
        if (!name) return false;
        const tab = getWorkflowTab(name);
        if (!tab) return openWorkflow(name, { reloadFromFile: true });
        if (isWorkflowRunning(tab)) {
            showToast('该工作流正在运行，暂不能重新打开', 'warning');
            return false;
        }

        return (await workflowDesk.workflow(getWorkflowIdentity(tab)).reload()).status === 'committed';
    }

    async function exportWorkflowByName(name) {
        const fileName = resolveSaveFilename(getSafeWorkflowFileName(name), {
            mime: 'application/json',
            fallbackExtension: '.json'
        });

        try {
            const tab = getWorkflowTab(name);
            if (!tab) {
                showToast('请先打开工作流再执行另存为', 'warning');
                return false;
            }
            const persistExport = async ({ data }) => {
                const exportBlob = new Blob([JSON.stringify(prepareWorkflowExport(data), null, 2)], { type: 'application/json' });
                if (windowRef.__cainflowRuntime?.target !== 'web' && windowRef.__cainflowDesktop?.saveFile) {
                    const destination = await windowRef.__cainflowDesktop.saveFile(fileName, exportBlob.type, exportBlob);
                    if (!destination) return false;
                } else if (typeof windowRef.showSaveFilePicker === 'function') {
                    const handle = await windowRef.showSaveFilePicker({
                        suggestedName: fileName,
                        types: [
                            {
                                description: 'CainFlow 工作流 JSON',
                                accept: { 'application/json': ['.json'] }
                            }
                        ]
                    });
                    const writable = await handle.createWritable();
                    await writable.write(exportBlob);
                    await writable.close();
                } else {
                    downloadWorkflowJson(name, data);
                }
                return true;
            };
            const result = await workflowDesk.workflow(getWorkflowIdentity(tab)).saveAs(name, {
                persist: persistExport,
                registerOpen: false
            });
            if (!result) return false;
            showToast(`工作流「${name}」已另存为 JSON`, 'success');
            return true;
        } catch (error) {
            if (error?.name !== 'AbortError') {
                showToast(`另存为失败: ${error.message || error}`, 'error');
            }
            return false;
        }
    }

    async function copyWorkflowById(workflowId, label) {
        const result = await workflowDesk.workflow(workflowId).copy(label);
        if (!result) return false;
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return result;
    }

    async function saveWorkflowAsById(workflowId, label) {
        const result = await workflowDesk.workflow(workflowId).saveAs(label);
        if (!result) return false;
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return result;
    }

    function releaseClosedWorkflowTabs() {
        const open = new Set(workflowDesk.snapshot().open.map(record => record.workflowId));
        for (const tab of state.workflowTabs || []) if (!open.has(tab.workflowId)) releaseWorkflowTabMemory(tab);
        state.workflowTabs = (state.workflowTabs || []).filter(tab => open.has(tab.workflowId));
    }

    let closingWorkflows = false;
    async function withWorkflowClose(action) {
        if (closingWorkflows || state.isRunStarting || state.canvasPlanApplying || state.historyTransitionInProgress) {
            showToast('工作流正在提交，请稍后再试', 'warning');
            return false;
        }
        closingWorkflows = true;
        try { return await withWorkflowInputLock(action); }
        finally { closingWorkflows = false; await occupancy.sync(); }
    }

    function closeWorkflow(name) { return withWorkflowClose(() => closeWorkflowNow(name)); }

    async function closeWorkflowNow(name) {
        const tab = getWorkflowTab(name);
        if (!tab) return true;
        if (isWorkflowRunning(tab)) {
            showToast('该工作流正在运行，暂不能关闭', 'warning');
            return false;
        }
        if (getActiveWorkflowName() === name) snapshotActiveWorkflow();

        const saved = await flushAutosave([tab.workflowId]);
        if (saved.results.some(item => item.status !== 'committed')) return false;
        autosave.forget(tab.workflowId);

        const closed = (await workflowDesk.workflow(getWorkflowIdentity(tab)).close()).status === 'committed';
        if (closed) releaseClosedWorkflowTabs();
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return closed;
    }

    function closeOtherWorkflows() { return withWorkflowClose(closeOtherWorkflowsNow); }

    async function closeOtherWorkflowsNow() {
        try {
            const runningInactiveTab = (state.workflowTabs || []).find((tab) => (
                tab.name !== getActiveWorkflowName() && isWorkflowRunning(tab)
            ));
            if (runningInactiveTab) {
                showToast('有其他工作流正在运行，暂不能关闭其他工作流', 'warning');
                return false;
            }
            snapshotActiveWorkflow();

            const tabs = Array.isArray(state.workflowTabs) ? state.workflowTabs.slice() : [];
            if (!getActiveWorkflowTab()) return true;
            const inactiveTabs = tabs.filter((tab) => tab.name !== getActiveWorkflowName());
            if (inactiveTabs.length === 0) {
                showToast('没有其他已打开的工作流', 'info');
                return true;
            }

            const inactiveWorkflowIds = inactiveTabs.map(getWorkflowIdentity);
            const saved = await flushAutosave(inactiveWorkflowIds);
            if (saved.results.some(item => item.status !== 'committed')) return false;
            const closed = await workflowDesk.workflows(inactiveWorkflowIds).close();
            if (closed.status !== 'committed') return false;
            inactiveWorkflowIds.forEach(id => autosave.forget(id));
            return true;
        } catch (error) {
            showToast(`关闭其他工作流失败: ${error.message || error}`, 'error', 6000);
            return false;
        }
    }

    async function reloadAfterWorkflowImport(preferredName = '') {
        normalizeWorkflowTabs();
        const names = await fetchWorkflows();
        const nextName = names.includes(preferredName)
            ? preferredName
            : (names.includes(getActiveWorkflowName()) ? getActiveWorkflowName() : names[0]);

        if (nextName) {
            if (!await openWorkflow(nextName, { reloadFromFile: true })) return false;
            const activeTab = getWorkflowTab(nextName);
            state.workflowTabs.forEach((item) => {
                if (item !== activeTab) releaseWorkflowTabMemory(item);
            });
            state.workflowTabs = activeTab ? [activeTab] : [];
        } else {
            if (!(await createNewWorkflow())) return false;
        }
        await renderWorkflowList();
        scheduleSave({ dirty: false });
        return true;
    }

    async function requestWorkflowName(title, suggested = '', submitInput = null) {
        const result = await openDialogStyle1({
            id: 'workflow-name-dialog', title, message: '请输入工作流名称。',
            submitInput,
            cancelActionId: 'cancel', submitActionId: 'confirm', documentRef,
            input: { id: 'workflow-name-input', label: '工作流名称', value: suggested,
                maxLength: 120, rejectPattern: /[\\/:*?"<>|]/ },
            actions: [{ id: 'cancel', label: '取消', variant: 'secondary' },
                { id: 'confirm', label: '确定', variant: 'primary' }]
        });
        if (result?.actionId !== 'confirm') return null;
        const name = result.value.trim();
        if (!name || /[\\/:*?"<>|]/.test(name)) { showToast('请输入有效的工作流名称', 'warning'); return null; }
        return name;
    }

    async function promptCopyWorkflow(name) {
        if (!getWorkflowTab(name) && !await openWorkflow(name)) return false;
        const label = await requestWorkflowName('创建工作流副本', `${getWorkflowBaseName(name)} 副本`);
        if (!label) return false;
        if (hasWorkflowBaseName(await fetchWorkflows(), label)) {
            showToast(`已存在名为「${label}」的工作流`, 'warning'); return false;
        }
        const copied = await copyWorkflowById(getWorkflowTab(name).workflowId, label);
        return copied ? openWorkflow(label) : false;
    }

    let creatingEmptyWorkflow = null;

    async function protectSourceBeforeCreation(source, persisted, attempt) {
        if (!source) return null;
        const { workflowId, name } = source;
        const legacy = !source.data.mediaOwnershipRevision || !source.data.mediaOwnershipStorageEpoch;
        if (!autosave.isPending(workflowId) && (!persisted.includes(name) || legacy)) {
            queueAutosave(source);
        }
        if (source.dirty || getWorkflowSaveState(workflowId).pendingEdits || getOpenWorkflowRecord(workflowId)?.pendingExplicitSave) {
            attempt.saving = true;
            await flushAutosave([workflowId], { force: true });
            attempt.saving = false;
        }
        const saved = getWorkflowSaveState(workflowId);
        const blocked = reason => new Error(`工作流「${name}」${reason}，请处理后重试。`);
        if (saved.publicationUnknown) throw blocked('写入结果待确认');
        if (saved.documentStatus === 'conflict') throw blocked('版本冲突');
        if (saved.documentStatus === 'failed') throw blocked('保存失败，修改已保留');
        if (saved.pendingEdits || source.dirty) throw blocked('仍有新修改待写入');
        if (saved.documentStatus && (!saved.documentPersisted || saved.documentStatus !== 'committed')) {
            throw blocked('文档尚未确认写入');
        }
        const revision = source.data.mediaOwnershipRevision;
        const epoch = source.data.mediaOwnershipStorageEpoch;
        if (saved.documentStatus && !['committed', 'pending-references', 'pending-release'].includes(saved.mediaStatus)) {
            throw blocked('媒体存储版本待确认');
        }
        if (!revision || !epoch || (saved.documentStatus && (saved.documentRevision !== revision || saved.storageEpoch !== epoch))) {
            throw blocked('文档版本或存储版本不一致');
        }
        async function verify() {
            const proof = await readWorkflowProtection(name).catch(() => null);
            if (!proof) throw blocked('无法核实文档版本和媒体保护');
            if (proof.workflowId !== workflowId || proof.documentRevision !== revision) throw blocked('磁盘文档版本冲突');
            if (proof.storageEpoch !== epoch) throw blocked('媒体存储版本已变化');
            if (proof.protected !== true) throw blocked('媒体保护或恢复记录不完整');
        }
        function unchanged() {
            const active = getActiveWorkflowTab();
            return active?.workflowId === workflowId && active.name === name
                && active.data.mediaOwnershipRevision === revision && active.data.mediaOwnershipStorageEpoch === epoch
                && !active.dirty && !getWorkflowSaveState(workflowId).pendingEdits;
        }
        await verify();
        return { unchanged, verify };
    }

    function isWorkflowCreationBusy() {
        return state.canvasPlanApplying || state.historyTransitionInProgress || closingWorkflows
            || state.isRunStarting || state.dragging || state.resizing;
    }

    function createEmptyWorkflow(options) {
        return createWorkflowDocument(options);
    }

    async function createWorkflowDocument({ name, isCurrent = () => true } = {}, project) {
        const requestedName = typeof name === 'string' ? name.trim() : '';
        if (name !== undefined && (!requestedName || requestedName.length > 120
            || /[\\/:*?"<>|\x00-\x1F\x7F]|\.$/.test(requestedName)
            || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(requestedName))) {
            throw new Error('请输入有效的工作流名称，最多 120 个字符。');
        }
        const previous = creatingEmptyWorkflow;
        // A cancelled name or media lookup is read-only. Keep source and destination writes exclusive.
        if (isWorkflowCreationBusy() || (previous && (previous.saving || previous.isCurrent()))) {
            throw new Error('画布正在处理其他操作，请稍后新建。');
        }
        const sourceWorkflowId = getActiveWorkflowId();
        let source;
        const canContinue = () => isCurrent() && getActiveWorkflowId() === sourceWorkflowId
            && !isWorkflowCreationBusy() && (!source || source.unchanged());
        if (!canContinue()) throw new Error('画布状态已变化，请重新发起操作。');

        const attempt = { sourceId: sourceWorkflowId, isCurrent, saving: false };
        creatingEmptyWorkflow = attempt;
        try {
            const persisted = await fetchWorkflows({ fallback: null }).catch(() => null);
            if (creatingEmptyWorkflow !== attempt || !canContinue()) throw new Error('画布状态已变化，请重新发起操作。');
            if (!persisted) throw new Error('读取工作流列表失败，请稍后重试。');
            const names = [...persisted, ...(state.workflowTabs || []).map(tab => tab.name)];
            const label = requestedName || findNextUntitledName(names);
            if (hasWorkflowBaseName(names.map(value => value.toLowerCase()), label.toLowerCase())) {
                throw new Error(`已存在名为「${label}」的工作流。`);
            }
            source = await protectSourceBeforeCreation(getActiveWorkflowTab(), persisted, attempt);
            if (creatingEmptyWorkflow !== attempt || !canContinue()) throw new Error('画布状态已变化，请重新发起操作。');
            attempt.saving = true;
            const data = project ? migrateLegacyWorkflowData(structuredClone(project.graph))
                : getNewWorkflowData({ inheritCurrentCanvas: false });
            const workflowId = ensureWorkflowDocumentIdentity({ data }, createWorkflowId);
            const commit = () => saveWorkflowToFile(label, data, {
                returnOutcome: true, createOnly: true, isCurrent: canContinue
            });
            const saved = project ? await stageProjectMedia({ graph: data, assets: project.assets },
                { putMediaAsset, removeMediaReference }, commit) : await commit();
            const kind = project ? '项目工作流' : '空白工作流';
            if (!saved.documentPersisted) {
                if (saved.publicationUnknown) {
                    void renderWorkflowList();
                    throw new Error(`${kind}「${label}」写入结果待确认，请先核对工作流列表。`);
                }
                if (saved.status === 409) throw new Error('工作流名称或存储状态已变化，请重新发起操作。');
                if (!canContinue()) throw new Error('画布状态已变化，请重新发起操作。');
                throw new Error(`保存${kind}失败，请稍后重试。`);
            }
            // A background edit or a storage change may arrive while publishing the new file.
            const protectionFailure = source && canContinue() ? await source.verify().then(() => null, error => error) : null;
            if (protectionFailure || !canContinue() || !await openWorkflow(label, { isCurrent: canContinue, expectedWorkflowId: workflowId })) {
                void renderWorkflowList();
                const detail = protectionFailure?.message || '';
                throw Object.assign(new Error(`${detail}${kind}「${label}」已保存，请从工作流列表打开。`), {
                    createdWorkflow: { name: label, workflowId }
                });
            }
            return { workflowId, name: label };
        } finally {
            if (creatingEmptyWorkflow === attempt) creatingEmptyWorkflow = null;
        }
    }

    function createNewWorkflow() {
        return promptNewWorkflow();
    }

    async function promptNewWorkflow(project) {
        const sourceId = getActiveWorkflowId();
        let activated = false;
        await requestWorkflowName(project ? '导入项目包为新工作流' : '新建工作流', '', async (name, isCurrent) => {
            try {
                await createWorkflowDocument({ name, isCurrent: () => isCurrent() && sourceId === getActiveWorkflowId() }, project);
                activated = true;
            } catch (error) {
                if (!error.createdWorkflow) throw error;
                showToast(error.message, 'warning');
            }
        });
        return activated;
    }

    async function ensureOpenWorkflow({ useCurrentCanvas = true, expectedWorkflowId } = {}) {
        if (expectedWorkflowId !== undefined) {
            const activeTab = getActiveWorkflowTab();
            return Boolean(expectedWorkflowId && activeTab?.workflowId === expectedWorkflowId);
        }
        const names = await fetchWorkflows({ fallback: null });
        if (!Array.isArray(names)) {
            if (getActiveWorkflowTab()) return true;
            return ensureActiveWorkflowExists({ inheritCurrentCanvas: useCurrentCanvas });
        }
        await pruneWorkflowStateToNames(names);
        const activeTab = getActiveWorkflowTab();
        if (activeTab) return true;
        const fallbackName = names[0] || '';
        if (fallbackName) {
            return openWorkflow(fallbackName);
        }
        return ensureActiveWorkflowExists({ inheritCurrentCanvas: useCurrentCanvas });
    }

    function initWorkflow() {
        void releaseOrQueueWorkflowMedia(readPendingMediaReleases());
        const btnToggle = documentRef.getElementById('btn-toggle-workflow');
        const btnClose = documentRef.getElementById('btn-close-workflow');
        const btnDeleteActive = documentRef.getElementById('btn-delete-active-workflow');
        const btnNew = documentRef.getElementById('btn-new-workflow');
        const btnNewFolder = documentRef.getElementById('btn-new-workflow-folder');
        const btnCloseOther = documentRef.getElementById('btn-close-other-workflows');
        const headerMore = documentRef.getElementById('workflow-header-more');
        bindPackageActions({
            menu: headerMore?.querySelector?.('.workflow-header-menu'), documentRef, windowRef, showToast,
            getImageAssetBlob, createFromPackage: promptNewWorkflow,
            exportSource: () => ({
                name: getSafeWorkflowFileName(getActiveWorkflowTab()?.name),
                graph: stripInlineImagesFromWorkflowData(getWorkflowPayload())
            })
        });
        const closeHeaderMore = () => { if (headerMore) headerMore.open = false; };
        headerMore?.addEventListener('click', (event) => {
            if (event.target.closest('button')) closeHeaderMore();
        });
        documentRef.addEventListener('click', (event) => {
            if (!headerMore?.contains(event.target)) closeHeaderMore();
        });
        getSurfaceCoordinator(documentRef)?.registerDisclosure(headerMore);
        documentRef.getElementById('btn-workflow-batch')?.addEventListener('click', () => {
            setWorkflowSelectionMode(!workflowSelectionMode);
        });

        if (!btnToggle) return;

        applyWorkflowSidebarWidth();
        bindWorkflowSidebarResize();

        btnToggle.addEventListener('click', () => {
            panelManager.toggle('workflow', () => {
                renderWorkflowList();
            });
        });

        btnClose?.addEventListener('click', () => {
            closeHeaderMore();
            panelManager.close('workflow');
        });

        btnNew?.addEventListener('click', () => {
            createNewWorkflow();
        });

        btnNewFolder?.addEventListener('click', () => {
            createWorkflowFolder();
        });

        btnCloseOther?.addEventListener('click', () => {
            void closeOtherWorkflows();
        });


        btnDeleteActive?.addEventListener('click', async () => {
            if (workflowSelectionMode) {
                if (selectedWorkflowNames.size === 0) {
                    showToast('请先选择要删除的工作流', 'warning');
                    return;
                }
                await confirmAndDeleteSelectedWorkflows();
                return;
            }
        });

        const menu = documentRef.getElementById('workflow-context-menu');
        const folderMenu = documentRef.getElementById('workflow-folder-context-menu');
        const getMenuTargetName = () => menu?.dataset?.targetName || '';
        const getFolderMenuTargetId = () => folderMenu?.dataset?.folderId || '';
        const hideWorkflowMenu = () => menu?.classList.add('hidden');
        const hideWorkflowFolderMenu = () => folderMenu?.classList.add('hidden');
        const hideWorkflowMenus = () => {
            hideWorkflowMenu();
            hideWorkflowFolderMenu();
        };

        documentRef.getElementById('workflow-sidebar')?.addEventListener('contextmenu', (event) => {
            if (event.target.closest('.workflow-item, .workflow-folder, button, .context-menu')) return;
            event.preventDefault();
            event.stopPropagation();
            hideWorkflowMenus();
        });

        documentRef.getElementById('workflow-sidebar')?.addEventListener('dblclick', (event) => {
            if (event.target.closest('.workflow-item, .workflow-folder, button, .context-menu')) return;
            if (!workflowSelectionMode) return;
            event.preventDefault();
            event.stopPropagation();
            setWorkflowSelectionMode(false);
        });

        const bindWorkflowMenuAction = (id, action) => {
            documentRef.getElementById(id)?.addEventListener('click', async (event) => {
                event.stopPropagation();
                const name = getMenuTargetName();
                hideWorkflowMenus();
                if (!name) return;
                await action(name);
            });
        };
        const bindWorkflowFolderMenuAction = (id, action) => {
            documentRef.getElementById(id)?.addEventListener('click', async (event) => {
                event.stopPropagation();
                const folderId = getFolderMenuTargetId();
                hideWorkflowMenus();
                if (!folderId) return;
                await action(folderId);
            });
        };

        bindWorkflowMenuAction('menu-close-workflow', closeWorkflow);
        bindWorkflowMenuAction('menu-copy-workflow', promptCopyWorkflow);
        bindWorkflowMenuAction('menu-reopen-workflow', reopenWorkflowFromFile);
        bindWorkflowMenuAction('menu-save-as-workflow', exportWorkflowByName);

        documentRef.getElementById('menu-rename-workflow')?.addEventListener('click', async (event) => {
            event.stopPropagation();
            const oldName = getMenuTargetName();
            hideWorkflowMenus();
            await promptRenameWorkflow(oldName);
        });

        documentRef.getElementById('menu-delete-workflow')?.addEventListener('click', async (event) => {
            event.stopPropagation();
            const name = getMenuTargetName();
            hideWorkflowMenus();
            await confirmAndDeleteWorkflow(name);
        });

        bindWorkflowFolderMenuAction('menu-rename-workflow-folder', promptRenameWorkflowFolder);
        bindWorkflowFolderMenuAction('menu-delete-workflow-folder', confirmAndDeleteWorkflowFolder);

        windowRef.addEventListener('click', hideWorkflowMenus);
        refreshWorkflowSelectionUi();
    }

    function updateWorkflowTabDataByName(name, data, options = {}) {
        if (!name || !data) return false;
        let tab = getWorkflowTab(name);
        const sourceData = tab && getActiveWorkflowName() === name && options.mergeWithCanvas === true
            ? captureActiveWorkflowSnapshot(tab)
            : tab?.data;
        const nextData = options.mergeRunResults === true
            ? mergeRunWorkflowData(sourceData, data, {
                baseNodeIds: options.baseNodeIds,
                baseConnectionIds: options.baseConnectionIds,
                mergeNodeIds: options.mergeNodeIds
            })
            : cloneWorkflowData(data);
        if (!tab) {
            tab = {
                name,
                data: nextData,
                dirty: options.dirty === true,
                colorIndex: (state.workflowTabs || []).length % TAB_COLORS,
                runResult: normalizeWorkflowRunResult(options.runResult)
            };
            state.workflowTabs.push(tab);
        } else {
            releaseDetachedEditorView({
                workflowName: tab.name || '',
                workflowId: tab.workflowId || tab.data?.workflowId || ''
            });
            replaceWorkflowTabData(tab, nextData);
            if (options.dirty === true) queueAutosave(tab);
            if (options.runResult !== undefined) tab.runResult = normalizeWorkflowRunResult(options.runResult);
        }
        if (options.dirty === true && !autosave.isPending(tab.workflowId)) queueAutosave(tab);
        refreshWorkflowCardState(name);
        return true;
    }

    function appendInactiveFileImports(workflowId, nodes) {
        const tab = (state.workflowTabs || []).find(candidate => candidate.workflowId === workflowId);
        if (!tab?.data || workflowId === getActiveWorkflowId()) return false;
        const saved = updateWorkflowTabDataByName(tab.name, {
            ...tab.data,
            nodes: [...(tab.data.nodes || []), ...nodes]
        }, { dirty: true });
        if (saved) {
            const batches = inactiveFileImportBatches.get(workflowId) || [];
            batches.push(nodes.map(node => node.id));
            inactiveFileImportBatches.set(workflowId, batches);
            scheduleSave({ dirty: false });
        }
        return saved;
    }

    function projectWorkflowRunningStateById(workflowId, running = false) {
        const tab = (state.workflowTabs || []).find((candidate) => candidate.workflowId === workflowId);
        if (!tab) return false;
        if (running === true) tab.runResult = '';
        if (getActiveWorkflowId() === workflowId) {
            state.nodes.forEach((node) => node.el?.classList.remove('workflow-running-locked'));
        }
        refreshWorkflowCardState(tab.name);
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return true;
    }

    function setWorkflowRunResultById(workflowId, result = '') {
        const tab = (state.workflowTabs || []).find((candidate) => candidate.workflowId === workflowId);
        if (!tab) return false;
        tab.runResult = getActiveWorkflowId() === workflowId ? '' : normalizeWorkflowRunResult(result);
        refreshWorkflowCardState(tab.name);
        renderWorkflowList();
        scheduleSave({ dirty: false });
        return true;
    }

    return {
        applyWorkflowSidebarWidth,
        replaceImportedCanvas,
        restoreDraft: data => applyWorkflowData(data, { saveSession: false, restoreMode: true }),
        activateRestoredWorkflowState: async (...args) => {
            const result = await occupancy.duringOpen(async reserve => {
                await reserve(args[0]?.workflowTabs || []);
                return workflowSessionActivator.activate(...args);
            });
            if (result) {
                for (const tab of state.workflowTabs || []) {
                    if (!tab.dirty && !tab.data?.mediaOwnershipRevision && tab.data) {
                        legacySaveBases.set(tab.workflowId, cloneWorkflowData(tab.data));
                    }
                    await restoreHandoff(tab);
                }
            }
            queuePendingWorkflowSaves();
            return result;
        },
        initWorkflow,
        fetchWorkflows,
        refreshWorkflowList: renderWorkflowList,
        isActiveWorkflowRunning: () => isWorkflowRunning(getActiveWorkflowTab()),
        createNewWorkflow,
        createEmptyWorkflow,
        loadWorkflowFromFile,
        openWorkflow,
        saveActiveWorkflow,
        expectNextMediaOwnerGeneration: (expectation) => mediaOwnership.expectTemporaryOwnerGeneration(expectation),
        clearExpectedMediaOwnerGeneration: (expectation) => mediaOwnership.clearTemporaryOwnerGeneration(expectation),
        saveAllOpenWorkflows,
        flushAutosave,
        getWorkflowSaveState,
        hasPendingAutosave,
        markActiveWorkflowDirty,
        appendInactiveFileImports,
        mutatePromptAgentByWorkflowId,
        refreshActiveWorkflowIntegrityState,
        snapshotActiveWorkflow,
        getActiveWorkflowName,
        getActiveWorkflowId,
        rememberRemovedNodeMedia,
        getActiveWorkflow,
        getWorkflowNameById: (workflowId) => (state.workflowTabs || [])
            .find((tab) => tab.workflowId === workflowId)?.name || '',
        getActiveWorkflowSnapshot: () => {
            const tab = snapshotActiveWorkflow();
            return tab ? cloneWorkflowData(tab.data) : getWorkflowPayload();
        },
        getActiveWorkflowRuntimeData: () => {
            const tab = snapshotActiveWorkflow();
            return tab ? tab.data : getWorkflowPayload();
        },
        getWorkflowTabSnapshot: (name) => {
            const tab = getWorkflowTab(name);
            return tab ? cloneWorkflowData(tab.data) : null;
        },
        updateWorkflowTabDataById: (workflowId, data, options = {}) => {
            const tab = (state.workflowTabs || []).find((candidate) => candidate.workflowId === workflowId);
            if (!tab) return false;
            return updateWorkflowTabDataByName(tab.name, data, options);
        },
        workflowDesk,
        projectWorkflowRunningStateById,
        setWorkflowRunResultById,
        syncActiveWorkflowBeforeSessionSave,
        persistActiveHistoryTransition,
        cleanupOpenWorkflowAssets,
        ensureOpenWorkflow,
        copyWorkflowById,
        saveWorkflowAsById,
        closeOtherWorkflows,
        reloadAfterWorkflowImport
    };
}

