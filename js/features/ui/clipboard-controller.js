/**
 * 负责节点复制、剪切板缓存与粘贴还原逻辑，支持多节点批量复制。
 */
import {
    appendMappedConnectionSnapshots,
    collectConnectionSnapshotsForNodes
} from '../../canvas/connection-copy-utils.js';
import { migrateLegacyNodeData, migrateLegacyWorkflowData } from '../persistence/legacy-node-migration.js';
import { createNodeSerializer } from '../../nodes/node-serializer.js';
import { getCanonicalImageList } from '../execution/execution-data-utils.js';
import { hasNodeCapability, NODE_CAPABILITIES } from '../../nodes/registry.js';
import { getExecutionModeForCopy } from '../../nodes/execution-mode.js';
import { projectFileImportForShare } from '../workflow/file-import.js';
import { createSelectionApi } from '../../canvas/selection.js';
import {
    createGroupId,
    createNoteId,
    serializeGroupRecord,
    serializeNoteRecord
} from '../canvas-organization/group-note-model.js';

const CANVAS_CLIPBOARD_TYPE = 'application/x-cainflow-canvas';

function writeCanvasClipboardMarker(documentRef, id) {
    if (typeof documentRef.execCommand !== 'function') return false;
    let wroteMarker = false;
    const onCopy = event => {
        if (!event.clipboardData) return;
        try {
            event.clipboardData.setData(CANVAS_CLIPBOARD_TYPE, id);
            event.preventDefault();
            wroteMarker = true;
        } catch {
            // Some WebViews expose copy events but reject custom formats.
        }
    };
    documentRef.addEventListener('copy', onCopy, true);
    try {
        // Publish during the copy gesture. The graph and its protected media stay in memory.
        return documentRef.execCommand('copy') && wroteMarker;
    } catch {
        return false;
    } finally {
        documentRef.removeEventListener('copy', onCopy, true);
    }
}

export function createClipboardControllerApi({
    state,
    selectionApi = createSelectionApi({ state }),
    documentRef = document,
    showToast,
    addNode,
    pushHistory = () => {},
    getWorkflowId = () => '',
    mediaProtection = { protect() {}, release: async () => {} },
    updateAllConnections,
    updatePortStyles,
    scheduleSave,
    onConnectionsChanged = () => {},
    getCanvasOrgApi = () => null
}) {
    let publishedClipboardId = null;
    let localCopyIsLatest = false;

    function markNativeClipboardEvent() {
        localCopyIsLatest = false;
    }

    function hasClipboardNodes() {
        return Boolean(
            state.clipboard && (
                (Array.isArray(state.clipboard.nodes) && state.clipboard.nodes.length > 0)
                || Boolean(state.clipboard.group)
                || (Array.isArray(state.clipboard.notes) && state.clipboard.notes.length > 0)
            )
        );
    }

    function shouldPreferInternalClipboard(data) {
        if (!hasClipboardNodes()) return false;
        if (!data) return localCopyIsLatest;
        const marker = data.getData?.(CANVAS_CLIPBOARD_TYPE);
        if (publishedClipboardId && marker) return marker === publishedClipboardId;
        const hasNativeContent = data.types?.length || data.items?.length
            || data.files?.length || data.getData?.('text/plain');
        if (!hasNativeContent) return true;
        // A WebView that refused the marker can still paste the most recent local copy.
        return !publishedClipboardId && localCopyIsLatest;
    }

    const nodeSerializer = createNodeSerializer({ state, documentRef });
    let clipboardMediaSnapshot = null;

    function replaceClipboard(clipboard, { publish = true } = {}) {
        const next = { historyId: `clipboard:${crypto.randomUUID()}`, nodes: clipboard.nodes || [] };
        mediaProtection.protect(next, getWorkflowId());
        const previous = clipboardMediaSnapshot;
        clipboardMediaSnapshot = next;
        state.clipboard = clipboard;
        if (previous) void mediaProtection.release(previous);
        publishedClipboardId = publish && writeCanvasClipboardMarker(documentRef, next.historyId) ? next.historyId : null;
        localCopyIsLatest = true;
    }

    function serializeOneNode(nodeId) {
        const snapshot = nodeSerializer.serializeNodes([nodeId])[0];
        if (!snapshot) return null;
        // Copying produces an independent node; explicit cloning adds its own binding.
        const { isClone, cloneSourceId, concurrentRequestStatus, ...copy } = snapshot;
        for (const field of Object.keys(copy)) {
            if (field.startsWith('imageTask')) delete copy[field];
        }
        if (copy.type === 'VideoGenerate') {
            for (const field of ['videoId', 'videoStatus', 'videoStatusText', 'videoCreateHttpStatus', 'videoCreateStatus', 'videoStatusUpdateTime']) delete copy[field];
        }
        const node = state.nodes.get(nodeId);
        const durable = copy.mediaAssetKeys?.length || [copy.imageAssetKey, copy.imageImportAssetKey].some(key => key?.startsWith('media:'));
        const canCopyPixels = hasNodeCapability(node.type, NODE_CAPABILITIES.RECOVERABLE_IMAGE_ASSET) || hasNodeCapability(node.type, NODE_CAPABILITIES.INLINE_IMAGE_DATA);
        if (!durable && copy.imageResultPersistence !== 'transient' && canCopyPixels) {
            const images = getCanonicalImageList(node, { includeResizePreview: false });
            if (images.length && !(node.type === 'ImageImport' && copy.importMode === 'url')) {
                copy.images = images.slice();
                // Canonical image nodes restore the whole batch. A scalar alias would append the first result twice.
                if (!hasNodeCapability(node.type, NODE_CAPABILITIES.CANONICAL_IMAGES)) copy.imageData = images[0];
                copy.imageCount = images.length;
            }
        }
        return projectFileImportForShare(copy);
    }

    function copySelectedNode() {
        if (state.selectedGroupId && state.groups?.has(state.selectedGroupId)) {
            const group = state.groups.get(state.selectedGroupId);
            const memberNodeIds = (group.nodeIds || []).filter((id) => state.nodes.has(id));
            const memberNoteIds = (group.noteIds || []).filter((id) => state.notes?.has(id));
            const nodes = memberNodeIds.map((id) => serializeOneNode(id)).filter(Boolean);
            const notes = memberNoteIds.map((id) => serializeNoteRecord(state.notes.get(id)));
            const { internalConnections } = collectConnectionSnapshotsForNodes(state, memberNodeIds);
            const groupSnapshot = serializeGroupRecord(group);
            replaceClipboard({
                kind: 'group',
                sourceWorkflowId: getWorkflowId(),
                group: groupSnapshot,
                nodes,
                notes,
                connections: internalConnections,
                externalConnections: [],
                center: {
                    x: groupSnapshot.x + groupSnapshot.width / 2,
                    y: groupSnapshot.y + groupSnapshot.height / 2
                }
            });
            showToast(`已复制分组「${groupSnapshot.title}」（${nodes.length} 节点${notes.length ? `，${notes.length} 便签` : ''}）`, 'success');
            return;
        }

        if (state.selectedNoteId && state.notes?.has(state.selectedNoteId)) {
            const noteSnapshot = serializeNoteRecord(state.notes.get(state.selectedNoteId));
            replaceClipboard({
                kind: 'note',
                sourceWorkflowId: getWorkflowId(),
                nodes: [],
                notes: [noteSnapshot],
                connections: [],
                externalConnections: [],
                center: {
                    x: noteSnapshot.x + noteSnapshot.width / 2,
                    y: noteSnapshot.y + noteSnapshot.height / 2
                }
            });
            showToast('已复制注释便签', 'success');
            return;
        }

        const selectedIds = Array.from(state.selectedNodes);
        if (selectedIds.length === 0) return showToast('未选中节点', 'warning');

        const nodes = selectedIds.map((id) => serializeOneNode(id)).filter((node) => !!node);
        if (nodes.length === 0) return;

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        nodes.forEach((node) => {
            minX = Math.min(minX, node.x);
            minY = Math.min(minY, node.y);
            maxX = Math.max(maxX, node.x + (node.width || 240));
            maxY = Math.max(maxY, node.y + (node.height || 100));
        });

        const {
            internalConnections,
            externalConnections
        } = collectConnectionSnapshotsForNodes(state, selectedIds);

        replaceClipboard({
            sourceWorkflowId: getWorkflowId(),
            nodes,
            connections: internalConnections,
            externalConnections,
            center: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }
        });
        showToast(`已复制 ${nodes.length} 个节点`, 'success');
    }

    function pasteNode(options = {}) {
        if (!hasClipboardNodes()) {
            return showToast('剪贴板为空', 'warning');
        }

        const currentWorkflowId = getWorkflowId();
        const includeExternalConnections = options.includeExternalConnections === true
            && Boolean(state.clipboard.sourceWorkflowId)
            && state.clipboard.sourceWorkflowId === currentWorkflowId;
        const mousePos = options.position && Number.isFinite(options.position.x) && Number.isFinite(options.position.y)
            ? options.position
            : state.mouseCanvas;
        const clip = state.clipboard.nodes?.some(node => node.type === 'BatchSweep')
            ? migrateLegacyWorkflowData(state.clipboard) : state.clipboard;
        const canvasOrgApi = getCanvasOrgApi?.();

        if (clip.kind === 'group' && clip.group && canvasOrgApi) {
            const idMap = new Map();
            const newNodeIds = [];
            const newNoteIds = [];
            const dx = Math.round(mousePos.x - clip.center.x);
            const dy = Math.round(mousePos.y - clip.center.y);

            pushHistory();
            for (const data of clip.nodes || []) {
                const copiedMode = getExecutionModeForCopy(data);
                const copiedPayload = {
                    ...data,
                    id: null,
                    executionMode: copiedMode,
                    enabled: copiedMode !== 'disabled'
                };
                if (copiedPayload.type === 'TextChat') {
                    copiedPayload.fixed = copiedMode === 'freeze';
                }
                const migratedData = migrateLegacyNodeData(copiedPayload);
                const newId = addNode(migratedData.type, data.x + dx, data.y + dy, migratedData, true);
                if (newId) {
                    idMap.set(data.id, newId);
                    newNodeIds.push(newId);
                }
            }

            appendMappedConnectionSnapshots({
                state,
                idMap,
                internalConnections: clip.connections || [],
                externalConnections: [],
                includeExternalConnections: false,
                remapPromptMentions: { fromWorkflowId: clip.sourceWorkflowId, toWorkflowId: currentWorkflowId }
            });

            for (const noteData of clip.notes || []) {
                const newNote = {
                    ...noteData,
                    id: createNoteId(),
                    x: Math.round(noteData.x + dx),
                    y: Math.round(noteData.y + dy)
                };
                canvasOrgApi.addNoteRecordDirect(newNote);
                newNoteIds.push(newNote.id);
            }

            const newGroup = {
                ...clip.group,
                id: createGroupId(),
                title: `${clip.group.title} 副本`,
                x: Math.round(clip.group.x + dx),
                y: Math.round(clip.group.y + dy),
                nodeIds: newNodeIds,
                noteIds: newNoteIds
            };
            canvasOrgApi.addGroupRecordDirect(newGroup);
            canvasOrgApi.selectGroup(newGroup.id);
            canvasOrgApi.syncMemberVisibility();
            updateAllConnections();
            updatePortStyles();
            onConnectionsChanged();
            canvasOrgApi.refreshAllAnchorBadges();
            scheduleSave();
            showToast(`已粘贴分组「${newGroup.title}」`, 'success');
            return;
        }

        if (clip.kind === 'note' && Array.isArray(clip.notes) && clip.notes.length > 0 && canvasOrgApi) {
            const dx = Math.round(mousePos.x - clip.center.x);
            const dy = Math.round(mousePos.y - clip.center.y);
            pushHistory();
            let lastId = null;
            for (const noteData of clip.notes) {
                const newNote = {
                    ...noteData,
                    id: createNoteId(),
                    x: Math.round(noteData.x + dx),
                    y: Math.round(noteData.y + dy)
                };
                canvasOrgApi.addNoteRecordDirect(newNote);
                lastId = newNote.id;
            }
            if (lastId) canvasOrgApi.selectNote(lastId);
            scheduleSave();
            showToast('已粘贴注释便签', 'success');
            return;
        }

        const idMap = new Map();

        const newIds = [];
        pushHistory();
        clip.nodes.forEach((data) => {
            const copiedMode = getExecutionModeForCopy(data);
            const copiedPayload = {
                ...data,
                id: null,
                executionMode: copiedMode,
                enabled: copiedMode !== 'disabled'
            };
            if (copiedPayload.type === 'TextChat') {
                copiedPayload.fixed = copiedMode === 'freeze';
            }
            const migratedData = migrateLegacyNodeData(copiedPayload);
            const offsetX = data.x - clip.center.x;
            const offsetY = data.y - clip.center.y;
            const newId = addNode(migratedData.type, mousePos.x + offsetX, mousePos.y + offsetY, migratedData, true);
            if (newId) {
                idMap.set(data.id, newId);
                newIds.push(newId);
            }
        });
        selectionApi.setSelection(newIds);

        const connectionResult = appendMappedConnectionSnapshots({
            state,
            idMap,
            internalConnections: clip.connections || [],
            externalConnections: clip.externalConnections || [],
            includeExternalConnections,
            remapPromptMentions: { fromWorkflowId: clip.sourceWorkflowId, toWorkflowId: currentWorkflowId }
        });

        updateAllConnections();
        updatePortStyles();
        onConnectionsChanged();
        scheduleSave();

        if (options.includeExternalConnections === true && !includeExternalConnections && clip.externalConnections?.length) {
            showToast(`已粘贴 ${idMap.size} 个节点；跨工作流的外部连线未自动连接`, 'info');
            return;
        }

        if (includeExternalConnections && (connectionResult.externalAdded > 0 || connectionResult.externalSkipped > 0)) {
            const suffix = connectionResult.externalSkipped > 0
                ? `，${connectionResult.externalSkipped} 条外部连线因端口不可用已跳过`
                : '';
            showToast(`已粘贴 ${idMap.size} 个节点，并恢复 ${connectionResult.externalAdded} 条外部连线${suffix}`, 'success');
            return;
        }

        showToast(`已粘贴 ${idMap.size} 个节点`, 'success');
    }

    return {
        serializeOneNode,
        copySelectedNode,
        pasteNode,
        hasClipboardNodes,
        shouldPreferInternalClipboard,
        markNativeClipboardWrite: markNativeClipboardEvent,
        markNativeClipboardEvent,
        hydrateClipboard(data = null) {
            if (!data || typeof data !== 'object') return null;
            const migrated = migrateLegacyWorkflowData(data);
            replaceClipboard(migrated, { publish: false });
            return migrated;
        }
    };
}
