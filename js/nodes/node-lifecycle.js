import { refreshVideoResult } from '../features/media/video/web-video.js';
import { isWebPage, originalPicker } from '../features/workflow/web-original-files.js';
import { restoreTextDraft } from '../features/model-api/index.js';
import { bindFileImportNode, fileImportOutputs, IMPORT_NODE_TYPE, isOriginalFileImport, normalizeFileImport, normalizeImportNodeType } from '../features/workflow/file-import.js';
import { confirmAction } from '../features/ui/app-dialogs.js';
import { isUniversalInputNode, resolveImageGenerationInputContract, resolveUniversalInput } from './universal-input-policy.js';
import { normalizeVisualStyle, normalizeVisualStyleDetailLevel } from '../features/visual-style/visual-style.js';
/**
 * 管理节点的创建、删除、选择、启停与尺寸自适应等生命周期行为。
 */
import { NODE_DEFAULT_TYPES } from '../core/state.js';
import { cleanupElementResources } from '../core/common-utils.js';
import { createSelectionApi } from '../canvas/selection.js';
import { CANVAS_GEOMETRY_SETTLED_EVENT } from '../canvas/canvas-geometry-settled.js';
import { appendMappedConnectionSnapshots } from '../canvas/connection-copy-utils.js';
import { normalizeCommerceImageSetState } from '../features/ecommerce-image-set/commerce-image-set-plan.js';
import { normalizeProductRetouchSettings, readProductRetouchAnalysis } from '../features/product-retouch/product-retouch-settings.js';
import { readProductRetouchComparison } from '../features/product-retouch/product-retouch-comparison.js';
import {
    NODE_EXECUTION_MODES,
    applyNodeExecutionModeToObject,
    canEnableNodeBypass,
    canEnableNodeFreeze,
    getExecutionModeForCopy,
    getNodeExecutionMode,
    normalizeNodeExecutionMode,
    supportsNodeBypass
} from './execution-mode.js';
import { syncNodeFreezeButton } from './node-controls.js';
import { normalizePromptImageMentions } from './prompt-image-mentions.js';
import {
    normalizeConcurrentRequestStatusPayload,
    renderConcurrentRequestStatusPanel
} from '../features/execution/concurrent-request-status-ui.js';
import {
    getCanonicalImageList,
    normalizeImageList,
    setCanonicalImageOutput
} from '../features/execution/execution-data-utils.js';
import { getReferenceImageCount, isMultiConnectionInput, orderInputConnections } from './reference-image-ports.js';
import { getGenerationNodeInputConnectionPolicy } from './generation-input-projection.js';
import { withMinimumMeasurementHeights } from './node-minimum-measurement.js';
import { settleNodeContentLayout } from './node-layout-settlement.js';
import { definitionHasCapability, NODE_CAPABILITIES } from './node-capabilities.js';
import { isImageFirstCardNode, rememberImageFirstRestoredSize, getImageFirstRestoredSize } from './image-first-presentation.js';
import { normalizeRestoredNodeSize } from './node-size-persistence.js';
import { captureNodePersistenceExtensions } from './node-persistence-extensions.js';
import { readGenerationRevision } from './image-generation-revision.js';
import { isPendingImagePreview, syncNodeMediaAspect } from './node-media-aspect.js';
import { renderPorts } from './node-view-factory.js';

const ORIGINAL_FILE_PREVIEW_HEIGHTS = { summary: 112, text: 184 };
const IMAGE_GENERATE_MIN_RESIZE_HEIGHT = 160;

export function createNodeLifecycleApi({
    state,
    selectionApi = createSelectionApi({ state }),
    nodeConfigs,
    createNodeMarkup,
    bindPorts = () => {},
    nodesLayer,
    generateId,
    getActiveWorkflowId = () => state.activeWorkflowId || '',
    getImageAsset,
    getImageAssetBlob,
    getImageAssetList = async () => [],
    persistInlineImageImport = null,
    rememberRemovedNodeMedia = () => {},
    showResolutionBadge,
    restoreImageResizePreview,
    restoreColorResetPreview = () => {},
    renderImageImportUploadState = null,
    renderImagePreviewImage = null,
    renderImageSavePreview = null,
    renderImageComparePreview = null,
    renderImageMergePreview = null,
    bindNodeInteractions,
    deferTextAndVideoCardFit = false,
    observeFileImports = true,
    onOriginalImageChanged = () => {},
    serializeOneNode = null,
    pushHistory,
    scheduleSave,
    showToast,
    updateAllConnections,
    updateDirtyConnections = null,
    scheduleConnectionRefresh = null,
    connectionProjection = null,
    invalidateNodePortCache = null,
    markNodeConnectionsDirty = null,
    updatePortStyles,
    onConnectionsChanged = () => {},
    onNodesRemoved = () => {},
    getCacheSidebarActive,
    updateCacheUsage,
    canvasContainer = null,
    documentRef = document
}) {
    const view = documentRef.defaultView || window;
    let pendingNodeSizeConnectionRefresh = null;
    const pendingNodeSizeConnectionRefreshIds = new Set();
    const NODE_RESIZABLE_MEDIA_SELECTOR = '.file-drop-zone, .preview-container, .save-preview-container, .image-compare-container, .camera-control-node-preview';
    const NODE_SCROLL_CONTENT_SELECTOR = '.chat-response-area, .text-display-box, .node-error-msg';
    const NODE_SCROLLABLE_RESULT_SELECTOR = `${NODE_SCROLL_CONTENT_SELECTOR}, .text-split-preview`;
    const IMAGE_RESTORE_DELAY_MS = 0;
    const FALLBACK_DEFAULT_NODE_WIDTH = 180;
    const FALLBACK_DEFAULT_NODE_HEIGHT = 120;
    const IMAGE_RESTORE_VIEWPORT_PREFETCH_PADDING = 360;
    const pendingImageRestoreTasks = [];
    let imageRestoreQueueRunning = false;
    let activeImageRestoreNodeId = '';
    let imageRestoreSequence = 0;
    const imageRestoreWaiters = new Set();

    function normalizeImageRestoreNodeIds(nodeIds = null) {
        if (nodeIds === null || nodeIds === undefined) return null;
        const rawIds = nodeIds instanceof Set
            ? Array.from(nodeIds)
            : (Array.isArray(nodeIds) ? nodeIds : [nodeIds]);
        return new Set(rawIds.filter(Boolean).map((id) => String(id)));
    }

    function hasPendingImageRestoreForNodes(nodeIds = null) {
        if (!(nodeIds instanceof Set)) {
            return imageRestoreQueueRunning || pendingImageRestoreTasks.length > 0;
        }
        if (nodeIds.size === 0) return false;
        if (activeImageRestoreNodeId && nodeIds.has(activeImageRestoreNodeId)) return true;
        return pendingImageRestoreTasks.some((entry) => entry?.nodeId && nodeIds.has(entry.nodeId));
    }

    function resolveImageRestoreWaiters() {
        imageRestoreWaiters.forEach((entry) => {
            if (hasPendingImageRestoreForNodes(entry.nodeIds)) return;
            entry.resolve();
            imageRestoreWaiters.delete(entry);
        });
    }

    function prioritizeImageRestoreTasks(nodeIds) {
        if (!(nodeIds instanceof Set) || nodeIds.size === 0 || pendingImageRestoreTasks.length < 2) return;
        pendingImageRestoreTasks.forEach((entry) => {
            if (entry?.nodeId && nodeIds.has(entry.nodeId)) {
                entry.explicitPriority = true;
            }
        });
        sortPendingImageRestoreTasks();
    }

    function getImageRestoreCanvasContainer() {
        return canvasContainer || nodesLayer?.parentElement || null;
    }

    function getImageRestoreViewport() {
        const container = getImageRestoreCanvasContainer();
        if (!container) return null;
        const rect = typeof container.getBoundingClientRect === 'function'
            ? container.getBoundingClientRect()
            : null;
        const width = rect?.width || container.clientWidth || 0;
        const height = rect?.height || container.clientHeight || 0;
        const zoom = Number(state.canvas?.zoom) > 0 ? Number(state.canvas.zoom) : 1;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || zoom <= 0) {
            return null;
        }
        const x = Number(state.canvas?.x) || 0;
        const y = Number(state.canvas?.y) || 0;
        return {
            left: -x / zoom,
            top: -y / zoom,
            right: (width - x) / zoom,
            bottom: (height - y) / zoom,
            centerX: (width / 2 - x) / zoom,
            centerY: (height / 2 - y) / zoom
        };
    }

    function getImageRestoreNodeBounds(node) {
        const width = Number(node?.width) || node?.el?.offsetWidth || FALLBACK_DEFAULT_NODE_WIDTH;
        const height = Number(node?.height) || node?.el?.offsetHeight || FALLBACK_DEFAULT_NODE_HEIGHT;
        const left = Number(node?.x) || 0;
        const top = Number(node?.y) || 0;
        return {
            left,
            top,
            right: left + Math.max(width, 1),
            bottom: top + Math.max(height, 1),
            centerX: left + Math.max(width, 1) / 2,
            centerY: top + Math.max(height, 1) / 2
        };
    }

    function imageRestoreBoundsIntersect(bounds, viewport, padding = 0) {
        if (!bounds || !viewport) return false;
        return !(
            bounds.right < viewport.left - padding ||
            bounds.left > viewport.right + padding ||
            bounds.bottom < viewport.top - padding ||
            bounds.top > viewport.bottom + padding
        );
    }

    function getImageRestoreEntryPriority(entry, viewport) {
        if (entry?.explicitPriority === true) {
            return { group: 0, distance: 0, sequence: entry.sequence || 0 };
        }
        const node = entry?.nodeId ? state.nodes.get(entry.nodeId) : null;
        if (!node || !viewport) {
            return { group: viewport ? 4 : 1, distance: 0, sequence: entry?.sequence || 0 };
        }
        const bounds = getImageRestoreNodeBounds(node);
        const visible = imageRestoreBoundsIntersect(bounds, viewport, 0);
        const nearVisible = visible || imageRestoreBoundsIntersect(bounds, viewport, IMAGE_RESTORE_VIEWPORT_PREFETCH_PADDING);
        const dx = bounds.centerX - viewport.centerX;
        const dy = bounds.centerY - viewport.centerY;
        return {
            group: visible ? 1 : (nearVisible ? 2 : 3),
            distance: dx * dx + dy * dy,
            sequence: entry.sequence || 0
        };
    }

    function sortPendingImageRestoreTasks() {
        if (pendingImageRestoreTasks.length < 2) return;
        const viewport = getImageRestoreViewport();
        if (!viewport && !pendingImageRestoreTasks.some((entry) => entry?.explicitPriority === true)) return;
        pendingImageRestoreTasks.sort((a, b) => {
            const priorityA = getImageRestoreEntryPriority(a, viewport);
            const priorityB = getImageRestoreEntryPriority(b, viewport);
            if (priorityA.group !== priorityB.group) return priorityA.group - priorityB.group;
            if (priorityA.distance !== priorityB.distance) return priorityA.distance - priorityB.distance;
            return priorityA.sequence - priorityB.sequence;
        });
    }

    function scheduleNodeSizeConnectionRefresh(nodeId = null) {
        if (nodeId) pendingNodeSizeConnectionRefreshIds.add(nodeId);
        if (pendingNodeSizeConnectionRefresh !== null) return;
        // Connection projections re-read port geometry; keep the ids queued and
        // let the viewport settle flush them together with the content fits.
        if (isGeometryWorkFrozen()) return;
        const requestFrame = view.requestAnimationFrame || ((callback) => view.setTimeout(callback, 16));
        pendingNodeSizeConnectionRefresh = requestFrame(() => {
            pendingNodeSizeConnectionRefresh = null;
            const nodeIds = Array.from(pendingNodeSizeConnectionRefreshIds);
            pendingNodeSizeConnectionRefreshIds.clear();
            connectionProjection?.nodeGeometryChanged(nodeIds);
        });
    }

    function refreshNodeConnectionGeometry(nodeId, { force = false } = {}) {
        if (!force && connectionProjection) {
            connectionProjection.nodeGeometryChanged(nodeId);
            return;
        }
        if (typeof scheduleConnectionRefresh === 'function') {
            scheduleConnectionRefresh({
                nodeIds: nodeId,
                force,
                immediate: force,
                reason: 'node-topology-geometry'
            });
            return;
        }
        if (typeof invalidateNodePortCache === 'function') {
            invalidateNodePortCache(nodeId);
        } else if (typeof markNodeConnectionsDirty === 'function') {
            markNodeConnectionsDirty(nodeId);
        }
        if (!force && typeof updateDirtyConnections === 'function') {
            updateDirtyConnections();
            return;
        }
        updateAllConnections();
    }

    // Every content-fit check reads offsetWidth/offsetHeight, and those reads
    // force synchronous layout across the whole canvas document. Running them
    // from the 50/150ms checks while the viewport is moving turns a pan into
    // hundreds of forced layouts. Record the node instead and settle once.
    const deferredGeometryNodeIds = new Set();
    let deferredGeometryFlushHandle = null;
    const DEFERRED_GEOMETRY_FRAME_BUDGET_MS = 8;

    function isGeometryWorkFrozen() {
        return state.canvas?.isPanning === true || state.isInteracting === true;
    }

    function deferGeometryWork(nodeId) {
        if (nodeId) deferredGeometryNodeIds.add(String(nodeId));
    }

    function scheduleDeferredGeometryFlush() {
        if (deferredGeometryFlushHandle !== null) return;
        const requestFrame = view.requestAnimationFrame || ((callback) => view.setTimeout(callback, 16));
        deferredGeometryFlushHandle = requestFrame(() => {
            deferredGeometryFlushHandle = null;
            flushDeferredGeometryWork();
        });
    }

    function flushDeferredGeometryWork() {
        if (isGeometryWorkFrozen()) return 0;
        const now = () => (typeof view.performance?.now === 'function' ? view.performance.now() : Date.now());
        const startedAt = now();
        let settled = 0;
        while (deferredGeometryNodeIds.size) {
            const nodeId = deferredGeometryNodeIds.values().next().value;
            deferredGeometryNodeIds.delete(nodeId);
            if (!state.nodes.has(nodeId)) continue;
            ensureNodeContentVisible(nodeId);
            scheduleNodeSizeConnectionRefresh(nodeId);
            settled += 1;
            if (now() - startedAt > DEFERRED_GEOMETRY_FRAME_BUDGET_MS) break;
        }
        if (deferredGeometryNodeIds.size) scheduleDeferredGeometryFlush();
        // Connection geometry queued during the gesture drains with the fits.
        if (pendingNodeSizeConnectionRefreshIds.size) scheduleNodeSizeConnectionRefresh();
        return settled;
    }

    function readObservedNodeSize(entry, el) {
        const borderSize = Array.isArray(entry.borderBoxSize)
            ? entry.borderBoxSize[0]
            : entry.borderBoxSize;
        const width = borderSize?.inlineSize || el.offsetWidth || entry.contentRect?.width || 0;
        const height = borderSize?.blockSize || el.offsetHeight || entry.contentRect?.height || 0;
        return {
            width: Math.round(width),
            height: Math.round(height)
        };
    }

    function bindNodeSizeObserver(nodeData) {
        const ResizeObserverCtor = view.ResizeObserver;
        if (!ResizeObserverCtor || !nodeData?.el) return;

        // The initial observer delivery reconciles CSS constraints with the assigned size.
        nodeData.observedWidth = Number(nodeData.width) || 0;
        nodeData.observedHeight = Number(nodeData.height) || 0;

        const observer = new ResizeObserverCtor((entries) => {
            const entry = entries[0];
            if (!entry || !state.nodes.has(nodeData.id)) return;

            const { width, height } = readObservedNodeSize(entry, nodeData.el);
            const widthChanged = Math.abs(width - (nodeData.observedWidth || 0)) > 1;
            const heightChanged = Math.abs(height - (nodeData.observedHeight || 0)) > 1;
            if (!widthChanged && !heightChanged) return;

            nodeData.observedWidth = width;
            nodeData.observedHeight = height;
            if (width > 0) nodeData.width = width;
            if (height > 0) nodeData.height = height;
            scheduleNodeSizeConnectionRefresh(nodeData.id);
        });

        try {
            observer.observe(nodeData.el, { box: 'border-box' });
        } catch {
            observer.observe(nodeData.el);
        }
        nodeData.sizeObserver = observer;
    }

    function disconnectNodeSizeObserver(nodeData) {
        if (nodeData?.sizeObserver) {
            nodeData.sizeObserver.disconnect();
            nodeData.sizeObserver = null;
        }
    }

    function scheduleImageRestoreQueue(callback) {
        if (typeof view.requestAnimationFrame === 'function') {
            return view.requestAnimationFrame(callback);
        }
        return view.setTimeout(callback, 0);
    }

    function runBackgroundImageTask(task, label = 'Background image task failed:') {
        if (typeof task !== 'function') return;
        try {
            const result = task();
            if (result && typeof result.catch === 'function') {
                result.catch((error) => console.warn(label, error));
            }
        } catch (error) {
            console.warn(label, error);
        }
    }

    function updateResolutionBadgeSoon(nodeId, dataUrl) {
        if (!dataUrl || typeof showResolutionBadge !== 'function') return;
        runBackgroundImageTask(() => showResolutionBadge(nodeId, dataUrl), 'Show image resolution failed:');
    }

    function enqueueImageRestoreTask(task, options = {}) {
        if (typeof task !== 'function') return;
        pendingImageRestoreTasks.push({
            task,
            nodeId: options.nodeId ? String(options.nodeId) : '',
            sequence: imageRestoreSequence += 1,
            explicitPriority: options.explicitPriority === true
        });
        // Prioritize when consuming, after the node-construction batch has finished.
        // Sorting here forces a viewport layout read after every appended node.
        if (imageRestoreQueueRunning) return;
        imageRestoreQueueRunning = true;
        scheduleImageRestoreQueue(runNextImageRestoreTask);
    }

    async function runNextImageRestoreTask() {
        const now = () => view.performance?.now?.() ?? Date.now();
        const deadline = now() + 8;
        do {
            sortPendingImageRestoreTasks();
            const entry = pendingImageRestoreTasks.shift();
            if (!entry?.task) break;
            activeImageRestoreNodeId = entry.nodeId || '';
            try {
                await entry.task();
            } catch (error) {
                console.warn('Image node restore failed:', error);
            } finally {
                activeImageRestoreNodeId = '';
                resolveImageRestoreWaiters();
            }
            // Cheap restores share a frame; expensive work still yields between tasks.
        } while (pendingImageRestoreTasks.length > 0 && now() < deadline);

        if (pendingImageRestoreTasks.length > 0) {
            view.setTimeout(() => scheduleImageRestoreQueue(runNextImageRestoreTask), IMAGE_RESTORE_DELAY_MS);
            return;
        }
        activeImageRestoreNodeId = '';
        imageRestoreQueueRunning = false;
        resolveImageRestoreWaiters();
    }

    function waitForImageRestores(nodeIds = null) {
        const normalizedNodeIds = normalizeImageRestoreNodeIds(nodeIds);
        prioritizeImageRestoreTasks(normalizedNodeIds);
        if (!hasPendingImageRestoreForNodes(normalizedNodeIds)) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            imageRestoreWaiters.add({ resolve, nodeIds: normalizedNodeIds });
        });
    }

    function cancelPendingImageRestores() {
        pendingImageRestoreTasks.length = 0;
        resolveImageRestoreWaiters();
    }

    function isRemoteImageUrl(value) {
        return typeof value === 'string' && /^https?:\/\//i.test(value);
    }

    function clampNodeHeight(height, config, options = {}) {
        if (!Number.isFinite(height) || height <= 0) return null;
        const { isRestore = false } = options;
        if (isRestore) {
            const restoreHeightCap = Number(config?.restoreHeightCap);
            if (Number.isFinite(restoreHeightCap) && restoreHeightCap > 0 && height > restoreHeightCap) {
                const restoreHeightFallback = Number(config?.restoreHeightFallback);
                if (Number.isFinite(restoreHeightFallback) && restoreHeightFallback > 0) {
                    return restoreHeightFallback;
                }
                return restoreHeightCap;
            }
        }
        const maxHeight = Number(config?.maxHeight);
        if (Number.isFinite(maxHeight) && maxHeight > 0) {
            return Math.min(height, maxHeight);
        }
        return height;
    }

    function getDefaultNodeWidth(config) {
        const width = Number(config?.defaultWidth);
        return Number.isFinite(width) && width > 0 ? width : FALLBACK_DEFAULT_NODE_WIDTH;
    }

    function getDefaultNodeHeight(config) {
        const height = Number(config?.defaultHeight);
        return Number.isFinite(height) && height > 0 ? height : FALLBACK_DEFAULT_NODE_HEIGHT;
    }

    function getConfiguredMinimumHeight(config) {
        const height = Number(config?.minHeight);
        return Number.isFinite(height) && height > 0 ? height : getDefaultNodeHeight(config);
    }

    function isImageImportUrlMode(node) {
        return node?.type === 'ImageImport' && node.importMode === 'url';
    }

    function isDisplayImageNodeType(type) {
        return type === 'ImagePreview' || type === 'ImageSave' || type === 'ImageMerge';
    }

    function isCanonicalImageNodeType(type) {
        return definitionHasCapability(nodeConfigs[type], NODE_CAPABILITIES.CANONICAL_IMAGES);
    }

    function isRecoverableImageAssetNodeType(type) {
        return definitionHasCapability(nodeConfigs[type], NODE_CAPABILITIES.RECOVERABLE_IMAGE_ASSET);
    }

    function getNodePersistedPreviewThumbnail(node, restoreData = null) {
        const nodeThumbnail = typeof node?.data?.imagePreviewThumbnail === 'string' ? node.data.imagePreviewThumbnail.trim() : '';
        if (nodeThumbnail) return nodeThumbnail;
        const restoreThumbnail = typeof restoreData?.imagePreviewThumbnail === 'string' ? restoreData.imagePreviewThumbnail.trim() : '';
        return restoreThumbnail || '';
    }

    function renderRecoverableNodePreviewThumbnail(type, nodeId, nodeData, thumbnail, restoreData = null) {
        const previewThumbnail = typeof thumbnail === 'string' ? thumbnail.trim() : '';
        if (!previewThumbnail) return false;

        if (nodeData?.data) {
            nodeData.data.imagePreviewThumbnail = previewThumbnail;
        }

        if (type === 'ImageImport') {
            if (typeof renderImageImportUploadState === 'function') {
                renderImageImportUploadState(nodeId, previewThumbnail);
                updateResolutionBadgeSoon(nodeId, previewThumbnail);
                return true;
            }
            return false;
        }

        if (type === 'ImageResize') {
            restoreImageResizePreview(nodeId, previewThumbnail, {
                outputWidth: restoreData?.outputWidth || 0,
                outputHeight: restoreData?.outputHeight || 0,
                outputQuality: restoreData?.outputQuality || null,
                estimatedBytes: restoreData?.estimatedBytes || null
            });
            updateResolutionBadgeSoon(nodeId, previewThumbnail);
            if (nodeData?.data) {
                delete nodeData.data.image;
            }
            nodeData.imageData = null;
            nodeData.imageDataList = [];
            nodeData.resizePreviewData = null;
            return true;
        }

        if (type === 'ColorReset') {
            restoreColorResetPreview(nodeId, previewThumbnail, restoreData || {});
            updateResolutionBadgeSoon(nodeId, previewThumbnail);
            if (nodeData?.data) delete nodeData.data.image;
            nodeData.imageData = null;
            nodeData.imageDataList = [];
            nodeData.colorResetPreviewData = null;
            return true;
        }

        if (type === 'ImageCompare') {
            const previewA = nodeData?.compareImageA || nodeData?.data?.compareImageA || null;
            if (typeof renderImageComparePreview === 'function') {
                renderImageComparePreview(nodeId, previewA, previewThumbnail);
                updateResolutionBadgeSoon(nodeId, previewThumbnail);
                if (nodeData?.data) {
                    delete nodeData.data.image;
                    delete nodeData.data.compareImageB;
                }
                nodeData.compareImageB = null;
                nodeData.imageData = null;
                return true;
            }
            return false;
        }

        if (type === 'ImageGenerate') return false;

        return false;
    }

    function clampNodeWidthToDefault(width, config, { userResized = false } = {}) {
        const defaultWidth = getDefaultNodeWidth(config);
        const configuredMinWidth = Number(config?.minWidth);
        const minWidth = Number.isFinite(configuredMinWidth) && configuredMinWidth > 0
            ? configuredMinWidth
            : defaultWidth;
        const configuredMaxWidth = Number(config?.maxWidth);
        const maxWidth = Number.isFinite(configuredMaxWidth) && configuredMaxWidth >= minWidth
            ? configuredMaxWidth
            : Infinity;
        const numericWidth = Number(width);
        const hasBoundedWidth = Number.isFinite(configuredMinWidth) || Number.isFinite(configuredMaxWidth);
        if (!hasBoundedWidth) {
            return Number.isFinite(numericWidth) && numericWidth > 0
                ? Math.max(numericWidth, defaultWidth)
                : defaultWidth;
        }
        if (!userResized) return defaultWidth;
        return Number.isFinite(numericWidth) && numericWidth > 0
            ? Math.min(maxWidth, Math.max(numericWidth, minWidth))
            : defaultWidth;
    }

    function getPx(style, property) {
        const value = parseFloat(style?.getPropertyValue?.(property) || '0');
        return Number.isFinite(value) ? value : 0;
    }

    function getOuterExtras(style, axis) {
        if (axis === 'x') {
            return getPx(style, 'margin-left') + getPx(style, 'margin-right');
        }
        return getPx(style, 'margin-top') + getPx(style, 'margin-bottom');
    }

    function getBoxExtras(style, axis) {
        if (axis === 'x') {
            return getPx(style, 'padding-left') + getPx(style, 'padding-right') +
                getPx(style, 'border-left-width') + getPx(style, 'border-right-width');
        }
        return getPx(style, 'padding-top') + getPx(style, 'padding-bottom') +
            getPx(style, 'border-top-width') + getPx(style, 'border-bottom-width');
    }

    function getLayoutGap(style, axis) {
        if (axis === 'x') {
            return getPx(style, 'column-gap') || getPx(style, 'gap') || 0;
        }
        return getPx(style, 'row-gap') || getPx(style, 'gap') || 0;
    }

    function getRenderedHeightFloor(el, style, minHeight, marginY) {
        return Math.ceil(Math.max(
            minHeight,
            el.offsetHeight || 0,
            el.scrollHeight || 0
        ) + marginY);
    }

    function isVisibleElement(el) {
        if (!el) return false;
        if (el.checkVisibility && !el.checkVisibility()) return false;
        if (el.classList?.contains('node-select-native') || el.classList?.contains('node-select-panel')) {
            return false;
        }
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'collapse' && el.offsetParent !== null;
    }

    function isResizableMediaElement(el) {
        return Boolean(el?.matches?.(NODE_RESIZABLE_MEDIA_SELECTOR));
    }

    function hasScrollableResultContent(el) {
        return Boolean(
            el?.matches?.(NODE_SCROLLABLE_RESULT_SELECTOR) ||
            el?.querySelector?.(NODE_SCROLLABLE_RESULT_SELECTOR)
        );
    }

    function measureTextWidth(text, font) {
        if (!measureTextWidth.canvas) {
            measureTextWidth.canvas = documentRef.createElement('canvas');
        }
        const context = measureTextWidth.canvas.getContext('2d');
        if (!context) return String(text || '').length * 8;
        context.font = font;
        return context.measureText(String(text || '')).width;
    }

    function getControlContentWidth(control) {
        const style = getComputedStyle(control);
        const font = style.font || `${style.fontSize} ${style.fontFamily}`;
        const horizontalPadding = getPx(style, 'padding-left') + getPx(style, 'padding-right');
        const horizontalBorder = getPx(style, 'border-left-width') + getPx(style, 'border-right-width');
        const minWidth = getPx(style, 'min-width');

        if (control.tagName === 'SELECT') {
            const selectedOption = control.selectedOptions?.[0];
            const optionWidth = Array.from(control.options || []).reduce((max, option) => {
                return Math.max(max, measureTextWidth(option.textContent || option.value || '', font));
            }, measureTextWidth(selectedOption?.textContent || control.value || '', font));
            return Math.ceil(Math.max(minWidth, Math.min(
                optionWidth + horizontalPadding + horizontalBorder + 18,
                236
            )));
        }

        if (control.tagName === 'BUTTON') {
            const text = String(control.textContent || '').replace(/\s+/g, ' ').trim();
            const children = Array.from(control.children).filter(isVisibleElement);
            const childrenWidth = children.reduce((total, child) => total + (child.offsetWidth || 0), 0);
            const gap = getLayoutGap(style, 'x') * Math.max(0, children.length + (text ? 1 : 0) - 1);
            return Math.ceil(Math.max(minWidth, measureTextWidth(text, font) + childrenWidth + gap + horizontalPadding + horizontalBorder));
        }

        if (control.tagName === 'TEXTAREA') {
            return Math.ceil(Math.max(minWidth, horizontalPadding + horizontalBorder + 32));
        }

        const text = control.value || control.placeholder || '';
        return Math.ceil(Math.max(minWidth, measureTextWidth(text, font) + horizontalPadding + horizontalBorder));
    }

    function getElementMinimumSize(el) {
        if (!isVisibleElement(el)) {
            return { width: 0, height: 0 };
        }

        const style = getComputedStyle(el);
        const marginX = getOuterExtras(style, 'x');
        const marginY = getOuterExtras(style, 'y');
        const minWidth = getPx(style, 'min-width');
        const minHeight = getPx(style, 'min-height');

        if (isResizableMediaElement(el)) {
            return {
                width: Math.ceil(minWidth + marginX),
                height: Math.ceil(minHeight + marginY)
            };
        }

        if (el.classList.contains('text-split-preview') && el.querySelector('.text-split-preview-empty')) {
            const children = Array.from(el.children).filter(isVisibleElement);
            const childSizes = children.map((child) => getElementMinimumSize(child));
            const gapY = getLayoutGap(style, 'y');
            const contentHeight = childSizes.reduce((total, size) => total + size.height, 0) +
                Math.max(0, childSizes.length - 1) * gapY;
            const contentWidth = Math.max(0, ...childSizes.map((size) => size.width));
            return {
                width: Math.ceil(Math.max(minWidth, contentWidth + getBoxExtras(style, 'x')) + marginX),
                height: Math.ceil(Math.max(minHeight, contentHeight + getBoxExtras(style, 'y')) + marginY)
            };
        }

        if (el.classList.contains('text-split-preview')) {
            return { width: Math.ceil(minWidth + marginX), height: Math.ceil(minHeight + marginY) };
        }

        if (el.matches?.(NODE_SCROLLABLE_RESULT_SELECTOR) || el.classList.contains('custom-param-list')) {
            const explicitHeightValue = String(el.style?.height || '');
            const explicitHeight = /px$/i.test(explicitHeightValue) ? parseFloat(explicitHeightValue) : NaN;
            const computedHeight = parseFloat(style.height || '0');
            const compactChatPlaceholder = el.closest?.('.node-chat-response-field.is-empty');
            const fixedHeight = !compactChatPlaceholder && Number.isFinite(explicitHeight) && explicitHeight > 0
                ? explicitHeight
                : (Number.isFinite(computedHeight) && computedHeight > 0 ? computedHeight : minHeight);
            return {
                width: Math.ceil(minWidth + getBoxExtras(style, 'x') + marginX),
                height: Math.ceil(Math.max(minHeight, fixedHeight) + marginY)
            };
        }

        if (el.classList.contains('camera-control-summary-grid')) {
            const children = Array.from(el.children).filter(isVisibleElement);
            const childSizes = children.map((child) => getElementMinimumSize(child));
            const columnsText = String(style.gridTemplateColumns || '').trim();
            let parsedColumns = 0;
            let depth = 0;
            let tokenStarted = false;
            for (const char of columnsText) {
                if (char === '(') {
                    depth += 1;
                    tokenStarted = true;
                    continue;
                }
                if (char === ')') {
                    depth = Math.max(0, depth - 1);
                    tokenStarted = true;
                    continue;
                }
                if (/\s/.test(char) && depth === 0) {
                    if (tokenStarted) {
                        parsedColumns += 1;
                        tokenStarted = false;
                    }
                    continue;
                }
                tokenStarted = true;
            }
            if (tokenStarted) parsedColumns += 1;
            const columns = Math.max(
                1,
                parsedColumns || 1,
                children.length > 0 ? 1 : 0
            );
            const rows = Math.max(1, Math.ceil((children.length || 1) / columns));
            const rowHeights = Array.from({ length: rows }, (_, rowIndex) => {
                const start = rowIndex * columns;
                const rowChildren = childSizes.slice(start, start + columns);
                return rowChildren.length ? Math.max(...rowChildren.map((size) => size.height)) : 0;
            });
            const widestChild = childSizes.length ? Math.max(...childSizes.map((size) => size.width)) : minWidth;
            return {
                width: Math.ceil(Math.max(
                    minWidth,
                    columns * widestChild + Math.max(0, columns - 1) * getLayoutGap(style, 'x') + getBoxExtras(style, 'x')
                ) + marginX),
                height: Math.ceil(Math.max(
                    minHeight,
                    rowHeights.reduce((total, size) => total + size, 0) + Math.max(0, rows - 1) * getLayoutGap(style, 'y') + getBoxExtras(style, 'y')
                ) + marginY)
            };
        }

        if (el.matches?.('input, select, textarea, button')) {
            const explicitHeightValue = String(el.style?.height || '');
            const explicitHeight = /px$/i.test(explicitHeightValue) ? parseFloat(explicitHeightValue) : NaN;
            const controlHeight = el.tagName === 'TEXTAREA'
                ? (Number.isFinite(explicitHeight) && explicitHeight > 0 ? explicitHeight : minHeight)
                : el.offsetHeight || 0;
            return {
                width: Math.ceil(Math.max(minWidth, getControlContentWidth(el)) + marginX),
                height: Math.ceil(Math.max(minHeight, controlHeight) + marginY)
            };
        }

        const children = Array.from(el.children).filter(isVisibleElement);
        if (!children.length) {
            const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            const isInlineText = ['LABEL', 'SPAN'].includes(el.tagName) || style.display === 'inline' || style.display === 'inline-flex';
            const textWidth = text && isInlineText
                ? measureTextWidth(text, style.font || `${style.fontSize} ${style.fontFamily}`) + getBoxExtras(style, 'x')
                : 0;
            return {
                width: Math.ceil(Math.max(minWidth, textWidth) + marginX),
                height: Math.ceil(Math.max(minHeight, el.offsetHeight || 0) + marginY)
            };
        }

        const display = style.display || '';
        const flexDirection = style.flexDirection || 'row';
        const isTextSplitBodyGrid = el.classList.contains('node-body') &&
            el.closest?.('.node-text-split') &&
            display.includes('grid');
        const isRowLayout = (display.includes('flex') && !flexDirection.startsWith('column')) ||
            (display.includes('grid') && !isTextSplitBodyGrid) ||
            el.classList.contains('save-btn-group') ||
            el.classList.contains('image-resize-mode-group') ||
            el.classList.contains('generation-count-control') ||
            el.classList.contains('text-split-output-count-control');
        const childSizes = children.map((child) => getElementMinimumSize(child));
        const gapX = getLayoutGap(style, 'x');
        const gapY = getLayoutGap(style, 'y');
        const contentWidth = isRowLayout
            ? childSizes.reduce((total, size) => total + size.width, 0) + Math.max(0, childSizes.length - 1) * gapX
            : Math.max(0, ...childSizes.map((size) => size.width));
        const contentHeight = isRowLayout
            ? Math.max(0, ...childSizes.map((size) => size.height))
            : childSizes.reduce((total, size) => total + size.height, 0) + Math.max(0, childSizes.length - 1) * gapY;

        const calculatedHeight = Math.ceil(Math.max(minHeight, contentHeight + getBoxExtras(style, 'y')) + marginY);
        const shouldUseRenderedHeightFloor = !hasScrollableResultContent(el);
        return {
            width: Math.ceil(Math.max(minWidth, contentWidth + getBoxExtras(style, 'x')) + marginX),
            height: shouldUseRenderedHeightFloor
                ? Math.max(calculatedHeight, getRenderedHeightFloor(el, style, minHeight, marginY))
                : calculatedHeight
        };
    }

    function getHeaderMinimumWidth(header, fallbackWidth) {
        if (!header) return fallbackWidth;
        const style = getComputedStyle(header);
        const paddingX = getPx(style, 'padding-left') + getPx(style, 'padding-right');
        const leftSize = getElementMinimumSize(header.querySelector('.header-left'));
        const rightSize = getElementMinimumSize(header.querySelector('.header-right'));
        const gap = getPx(style, 'column-gap') || getPx(style, 'gap') || 12;
        return Math.ceil(Math.max(fallbackWidth, paddingX + leftSize.width + rightSize.width + gap));
    }

    function getHeaderMeasuredHeight(header) {
        if (!header) return 0;
        const style = getComputedStyle(header);
        return Math.ceil(
            Math.max(
                getPx(style, 'min-height'),
                header.offsetHeight || 0,
                header.scrollHeight || 0
            )
        );
    }

    function getMeasuredNodeMinimumSize(el, config = null, options = {}) {
        if (!el) {
            return {
                minWidth: Number(config?.minWidth) || getDefaultNodeWidth(config),
                minHeight: getConfiguredMinimumHeight(config)
            };
        }

        const header = el.querySelector('.node-header');
        const portsRow = el.querySelector('.node-ports-row');
        const body = el.querySelector('.node-body');
        const originalElHeight = el.style.height;
        const originalBodyFlex = body?.style.flex || '';
        const originalBodyMinHeight = body?.style.minHeight || '';
        const originalBodyOverflowY = body?.style.overflowY || '';
        const originalBodyOverflowX = body?.style.overflowX || '';
        const originalBodyMaxHeight = body?.style.maxHeight || '';
        const originalBodyDisplay = body?.style.display || '';

        el.style.height = 'auto';
        if (body) {
            body.style.flex = '0 0 auto';
            body.style.minHeight = 'auto';
            body.style.overflowY = 'visible';
            body.style.overflowX = 'visible';
            body.style.maxHeight = 'none';
        }
        const configuredMinWidth = Number(config?.minWidth) || getDefaultNodeWidth(config);
        const headerWidth = getHeaderMinimumWidth(header, configuredMinWidth);
        // Floating headers and ports overlay the node. Counting their rendered
        // height as stacked content feeds the current node height back into its
        // next minimum on every resize gesture.
        const isOutOfFlow = element => element && ['absolute', 'fixed'].includes(getComputedStyle(element).position);
        const headerHeight = isOutOfFlow(header) ? 0 : getHeaderMeasuredHeight(header);
        const portsRowSize = portsRow && !isOutOfFlow(portsRow) ? getElementMinimumSize(portsRow) : { width: 0, height: 0 };
        let bodySize = { width: 0, height: 0 };
        let bodyRenderedHeight = 0;
        const flexibleHeightElements = body?.querySelectorAll?.('textarea, .chat-response-area') || [];
        const measureBody = () => {
            bodySize = body ? getElementMinimumSize(body) : { width: 0, height: 0 };
            bodyRenderedHeight = body
                ? (hasScrollableResultContent(body)
                    ? bodySize.height
                    : Math.max(body.offsetHeight || 0, body.scrollHeight || 0))
                : 0;
        };
        if (options.normalizeFlexibleHeights === true) {
            withMinimumMeasurementHeights(flexibleHeightElements, measureBody);
        } else {
            measureBody();
        }
        const bodyMinimumWidth = config?.contentSized === true ? 0 : bodySize.width;

        el.style.height = originalElHeight;
        if (body) {
            body.style.flex = originalBodyFlex;
            body.style.minHeight = originalBodyMinHeight;
            body.style.overflowY = originalBodyOverflowY;
            body.style.overflowX = originalBodyOverflowX;
            body.style.maxHeight = originalBodyMaxHeight;
            body.style.display = originalBodyDisplay;
        }
        const contentMinHeight = Math.ceil(
            headerHeight +
            portsRowSize.height +
            Math.max(bodySize.height, bodyRenderedHeight)
        );
        return {
            minWidth: Math.max(configuredMinWidth, headerWidth, portsRowSize.width, bodyMinimumWidth),
            minHeight: Math.max(getConfiguredMinimumHeight(config), contentMinHeight)
        };
    }

    function getNodeMinimumSize(nodeOrId, options = {}) {
        const node = typeof nodeOrId === 'string' ? state.nodes.get(nodeOrId) : nodeOrId;
        if (!node) {
            return {
                minWidth: FALLBACK_DEFAULT_NODE_WIDTH,
                minHeight: FALLBACK_DEFAULT_NODE_HEIGHT
            };
        }
        const config = nodeConfigs[node.type] || null;
        if (isImageFirstCardNode(node) && node.el?.classList.contains('image-first-card')) {
            if (node.type === 'VisualStyle') return { minWidth: config.minWidth, minHeight: config.minHeight };
            const generation = node.type === 'ImageGenerate';
            const restored = getImageFirstRestoredSize(node);
            const originalWidth = node.el.style.width;
            if (Number(options.width) > 0) node.el.style.width = `${Math.round(options.width)}px`;
            let mediaHeight = 0;
            try {
                if (syncNodeMediaAspect(node)) {
                    const body = node.el.querySelector(':scope > .node-body');
                    const style = node.el.ownerDocument.defaultView.getComputedStyle(node.el);
                    mediaHeight = body.offsetHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
                }
            } finally { node.el.style.width = originalWidth; }
            const manuallySized = options.manualResize === true || node.userResized === true;
            const placeholderHeight = ORIGINAL_FILE_PREVIEW_HEIGHTS[node.el.dataset.originalFilePreview]
                ?? (manuallySized ? (generation ? IMAGE_GENERATE_MIN_RESIZE_HEIGHT : 200) : (generation ? 232 : 300));
            return { minWidth: Math.min(Number(config?.minWidth) || getDefaultNodeWidth(config), restored?.width || Infinity),
                minHeight: mediaHeight || Math.min(placeholderHeight, restored?.height || Infinity) };
        }
        if (isImageImportUrlMode(node)) {
            return {
                minWidth: getDefaultNodeWidth(config),
                minHeight: getConfiguredMinimumHeight(config)
            };
        }
        const measureWidth = Number(options.width);
        const shouldMeasureAtWidth = node.el && Number.isFinite(measureWidth) && measureWidth > 0;
        const originalWidth = shouldMeasureAtWidth ? node.el.style.width : '';
        let measured;
        try {
            if (shouldMeasureAtWidth) {
                node.el.style.width = `${Math.round(measureWidth)}px`;
            }
            measured = getMeasuredNodeMinimumSize(node.el, config, options);
        } finally {
            if (shouldMeasureAtWidth) {
                node.el.style.width = originalWidth;
            }
        }
        const configuredMinWidth = Number(config?.minWidth);
        const configuredMinHeight = Number(config?.minHeight);
        return {
            minWidth: Math.max(
                Number.isFinite(configuredMinWidth) ? configuredMinWidth : 0,
                Number(node.minWidth) || 0,
                measured.minWidth
            ),
            minHeight: Math.max(
                    getConfiguredMinimumHeight(config),
                    Number.isFinite(configuredMinHeight) ? configuredMinHeight : 0,
                    Number(node.minHeight) || 0,
                    measured.minHeight
                )
        };
    }

    function applyNodeSize(node, width, height, options = {}) {
        if (!node?.el) return false;
        // The active gesture owns geometry through release, even if a delayed fit runs.
        if (state.resizing?.node === node) return false;
        // A moving viewport must not measure; the node is fitted once it settles.
        if (isGeometryWorkFrozen()) {
            deferGeometryWork(node.id);
            return false;
        }
        const nextWidth = Math.round(width);
        const nextHeight = Math.round(height);
        // Reapplying the same inline dimensions cannot change the rendered box.
        // Avoid forcing layout while controls and their parameter view are being bound.
        if (node.el.style.width === `${nextWidth}px` && node.el.style.height === `${nextHeight}px`) return false;
        const currentWidth = node.el.offsetWidth || Number(node.width) || 0;
        const currentHeight = node.el.offsetHeight || Number(node.height) || 0;
        const widthChanged = Number.isFinite(nextWidth) && nextWidth > 0 && Math.abs(nextWidth - currentWidth) > 1;
        const heightChanged = Number.isFinite(nextHeight) && nextHeight > 0 && Math.abs(nextHeight - currentHeight) > 1;
        if (!widthChanged && !heightChanged) return false;

        if (widthChanged) {
            node.el.style.width = `${nextWidth}px`;
            node.width = nextWidth;
            node.observedWidth = nextWidth;
        }
        if (heightChanged) {
            node.el.style.height = `${nextHeight}px`;
            node.height = nextHeight;
            node.observedHeight = nextHeight;
        }

        if (options.updateConnections !== false) refreshNodeConnectionGeometry(node.id, { force: options.forceConnectionRefresh === true });
        if (options.save !== false) scheduleSave();
        return true;
    }

    function fitChatResponseAndMeasureNodeMinimum(node, options = {}) {
        const minimum = getNodeMinimumSize(node, options);
        if (node.type !== 'TextChat' || node.userResized !== true || !node.parameterRoot) return minimum;

        const cardHeight = node.el.offsetHeight || Number(node.height);
        const overflow = minimum.minHeight - cardHeight;
        if (!(overflow > 0)) return minimum;

        const response = node.el.querySelector('.node-chat-response-field:not(.is-empty) .chat-response-area');
        const savedHeight = parseFloat(response?.style.height);
        if (!(savedHeight > 0)) return minimum;

        // A fixed reply viewport can scroll inside the user's card. Recover old
        // snapshots where its saved height no longer fits the outer dimensions.
        const responseMinHeight = getPx(getComputedStyle(response), 'min-height');
        const fittedHeight = Math.max(responseMinHeight, savedHeight - overflow);
        if (fittedHeight >= savedHeight) return minimum;
        response.style.height = `${fittedHeight}px`;
        return getNodeMinimumSize(node, options);
    }

    function fitNodeToContent(nodeId, options = {}) {
        const node = state.nodes.get(nodeId);
        if (!node || !node.el) return;
        if (isGeometryWorkFrozen()) { deferGeometryWork(nodeId); return; }
        const config = nodeConfigs[node.type] || null;
        if (syncNodeMediaAspect(node)) {
            const width = node.el.offsetWidth || Number(node.width) || getDefaultNodeWidth(config);
            applyNodeSize(node, width, getNodeMinimumSize(node, { width }).minHeight, options);
            return;
        }
        const usesContentSizedDefault = config?.contentSized === true && node.userResized !== true;
        if (usesContentSizedDefault) {
            const defaultWidth = isImageFirstCardNode(node)
                ? (node.width || getDefaultNodeWidth(config))
                : getDefaultNodeWidth(config);
            const minimum = getNodeMinimumSize(node, { width: defaultWidth });
            applyNodeSize(
                node,
                Math.max(defaultWidth, minimum.minWidth),
                minimum.minHeight,
                options
            );
            return;
        }
        const { allowShrink = false, preserveCurrentWidth = false, reason = '' } = options;
        const baseMinimum = getNodeMinimumSize(node);
        const currentWidth = node.el.offsetWidth || Number(node.width) || baseMinimum.minWidth;
        const minimum = fitChatResponseAndMeasureNodeMinimum(node, { width: currentWidth });
        const currentHeight = node.el.offsetHeight || Number(node.height) || minimum.minHeight;
        const preservesUserSize = node.userResized === true
            && (node.type === 'VideoGenerate' || node.el.classList.contains('image-first-card'));
        const shouldShrink = allowShrink && reason === 'element-resize' && !preservesUserSize;
        const respectsUserWidth = node.userResized === true && currentWidth >= minimum.minWidth;
        const respectsUserHeight = node.userResized === true && currentHeight >= minimum.minHeight;
        const nextWidth = shouldShrink
            ? (preserveCurrentWidth ? currentWidth : minimum.minWidth)
            : (respectsUserWidth ? currentWidth : Math.max(currentWidth, minimum.minWidth));
        const nextHeight = shouldShrink
            ? minimum.minHeight
            : (respectsUserHeight ? currentHeight : Math.max(currentHeight, minimum.minHeight));
        applyNodeSize(node, nextWidth, nextHeight, options);
    }

    function ensureNodeContentVisible(nodeId, options = {}) {
        const node = state.nodes.get(nodeId);
        if (!node || !node.el) return;
        // Chat and video fit after their controls are initialized in the live editor.
        // Measuring the unbound controls would inflate the restored card.
        if (deferTextAndVideoCardFit && (node.type === 'TextChat' || node.type === 'VideoGenerate')) return;
        if (isGeometryWorkFrozen()) { deferGeometryWork(nodeId); return; }
        if (syncNodeMediaAspect(node)) { fitNodeToContent(nodeId, options); return; }
        const config = nodeConfigs[node.type] || null;
        if (config?.contentSized === true && node.userResized !== true) {
            fitNodeToContent(nodeId, options);
            return;
        }
        const minimum = fitChatResponseAndMeasureNodeMinimum(node);
        const currentWidth = node.el.offsetWidth || Number(node.width) || minimum.minWidth;
        const currentHeight = node.el.offsetHeight || Number(node.height) || minimum.minHeight;
        applyNodeSize(
            node,
            Math.max(currentWidth, minimum.minWidth),
            Math.max(currentHeight, minimum.minHeight),
            options
        );
    }

    function enforceNodeContentMinimum(nodeId, options = {}) {
        const node = state.nodes.get(nodeId);
        if (!node || !node.el) return null;
        if (isGeometryWorkFrozen()) { deferGeometryWork(nodeId); return null; }
        const minimum = getNodeMinimumSize(node);
        const currentWidth = node.el.offsetWidth || Number(node.width) || minimum.minWidth;
        const currentHeight = node.el.offsetHeight || Number(node.height) || minimum.minHeight;
        const nextWidth = Math.max(currentWidth, minimum.minWidth);
        const nextHeight = Math.max(currentHeight, minimum.minHeight);
        applyNodeSize(node, nextWidth, nextHeight, options);
        return {
            minWidth: minimum.minWidth,
            minHeight: minimum.minHeight,
            width: nextWidth,
            height: nextHeight
        };
    }

    function scheduleEnsureNodeContentVisible(nodeId, options = {}) {
        const requestFrame = view.requestAnimationFrame || ((callback) => view.setTimeout(callback, 16));
        requestFrame(() => {
            settleNodeContentLayout(nodeId, {
                ensureVisible: (id) => ensureNodeContentVisible(id, options),
                reportGeometry: scheduleNodeSizeConnectionRefresh
            });
        });
    }

    function scheduleNodeContentVisibleChecks(nodeId, options = {}) {
        scheduleEnsureNodeContentVisible(nodeId, options);
        const delays = Array.isArray(options.delays) ? options.delays : [50, 150];
        delays.forEach((delay) => {
            view.setTimeout(() => {
                settleNodeContentLayout(nodeId, {
                    ensureVisible: (id) => ensureNodeContentVisible(id, options),
                    reportGeometry: scheduleNodeSizeConnectionRefresh
                });
            }, delay);
        });
    }

    function normalizeNodeType(type) {
        if (type === 'TextInput' || type === 'TextDisplay') return 'Text';
        return normalizeImportNodeType(type);
    }

    function getNodeDefaultRestoreData(type) {
        if (!NODE_DEFAULT_TYPES.includes(type)) return null;
        const defaults = state.nodeDefaults?.[type];
        if (!defaults) return null;
        if (type === 'CameraControl') {
            return {
                pitch: defaults.pitch ?? 12,
                yaw: defaults.yaw ?? 28,
                distance: defaults.distance ?? 6.5,
                fov: defaults.fov ?? 50,
                roll: defaults.roll ?? 0,
                cameraViewMode: defaults.cameraViewMode === 'thirdPerson' ? 'thirdPerson' : 'firstPerson'
            };
        }
        if (!defaults.apiConfigId && !defaults.providerId) return null;
        return {
            apiConfigId: defaults.apiConfigId || '',
            providerId: defaults.providerId || ''
        };
    }

    function isNodeRunning(nodeId) {
        return state.runningNodeIds?.has(nodeId) || state.nodes.get(nodeId)?.el?.classList.contains('running');
    }

    function hasRunningConnectionEndpoint(nodeId) {
        return isNodeRunning(nodeId) || state.connections.some(link => (
            (link.from.nodeId === nodeId && isNodeRunning(link.to.nodeId)) ||
            (link.to.nodeId === nodeId && isNodeRunning(link.from.nodeId))
        ));
    }

    function normalizeCustomNodeTitle(value) {
        return typeof value === 'string' ? value.trim() : '';
    }

    function getNodeDefaultTitle(nodeData) {
        return nodeData?.defaultTitle || nodeConfigs[nodeData?.type]?.title || nodeData?.type || '节点';
    }

    function applyNodeTitle(nodeData) {
        if (!nodeData?.el) return;
        const defaultTitle = getNodeDefaultTitle(nodeData);
        // Older Agent plans stored an upstream-prefixed title on automatic save nodes.
        // Normalize presentation only: persisted plan baselines must not change on load.
        const legacyAutoSaveTitle = nodeData.type === 'ImageSave' && nodeData.autoAddedForGeneration === true
            && nodeData.customTitle?.endsWith(' · 保存');
        const displayTitle = legacyAutoSaveTitle ? defaultTitle : nodeData.customTitle || defaultTitle;
        const titleEl = nodeData.el.querySelector('.node-title');
        if (titleEl) {
            titleEl.textContent = displayTitle;
            titleEl.title = nodeData.customTitle ? displayTitle : '';
        }
        nodeData.el.dataset.nodeTitle = displayTitle;
    }

    function clonePlainValue(value) {
        if (value === undefined) return undefined;
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return value;
        }
    }

    function bindVisibleFileImportNode(nodeData) {
        if (nodeData?.type === 'VideoGenerate' && isWebPage(documentRef.defaultView || globalThis) && getImageAssetBlob) {
            refreshVideoResult(nodeData, getImageAssetBlob);
        }
        if (nodeData?.type !== IMPORT_NODE_TYPE) return;
        const { id, el } = nodeData;
        if (nodeData.refreshFileImport) { void nodeData.refreshFileImport(); return; }
        const windowRef = documentRef.defaultView || globalThis;
        const isCurrent = () => state.nodes.get(id) === nodeData;
        let replacing = false;
        let pendingConflictIds = new Set();
        function checkModel(edge) {
            const target = state.nodes.get(edge.to.nodeId);
            const port = edge.to.port;
            if (getGenerationNodeInputConnectionPolicy(target, port)?.supported === false) return '当前模型不支持此输入';
            if (target?.type === 'ImageGenerate' && edge.from.port === 'image') {
                const contract = resolveImageGenerationInputContract(state, target);
                if (contract.error) return contract.error;
                if (port === 'mask' ? !contract.supportsMask : !contract.supportsReferences || contract.maxReferences === 0) {
                    return '当前生图模型不支持此图片输入';
                }
            }
            return '';
        }
        const canChange = workflowId => isCurrent() && getActiveWorkflowId() === workflowId
            && !state.runningNodeIds?.has(id) && nodeData.enabled !== false && !nodeData.isClone;
        let changing = false;
        async function changeSource(candidate, mode, workflowId = getActiveWorkflowId(), { imageUrl, isCurrentDraft, withinCanvasBatch = false, mediaAssetKeys = [], videoAssetKey, audioAssetKey } = {}) {
            const canApply = () => canChange(workflowId) && (!isCurrentDraft || isCurrentDraft());
            if (!canApply() || changing) return false;
            changing = true;
            try {
                const nextPorts = audioAssetKey ? [{ name: 'audio', type: 'audio', label: '音频输出' }]
                    : videoAssetKey ? [{ name: 'video', type: 'video', label: '视频输出' }]
                    : candidate ? fileImportOutputs(candidate) : nodeConfigs[IMPORT_NODE_TYPE].outputs;
                const [nextPort] = nextPorts;
                const keepsOutput = edge => nextPorts.some(port => port.name === edge.from.port && port.type === edge.type);
                const sourceNode = { ...nodeData, fileImport: candidate, importMode: mode };
                const findConflicts = () => state.connections.filter(edge => {
                    if (edge.from.nodeId !== id) return false;
                    const targetNode = state.nodes.get(edge.to.nodeId);
                    if (mode === 'url' && isUniversalInputNode(targetNode)) {
                        return Boolean(resolveUniversalInput({ state, sourceNode, sourcePort: nextPort.name, sourceType: nextPort.type,
                            targetNode, role: edge.to.port, ignoreConnectionId: edge.id }).error);
                    }
                    if (keepsOutput(edge)) return false;
                    const input = targetNode?.el?.querySelector(`.node-port.input[data-port="${CSS.escape(edge.to.port)}"]`);
                    if (edge.from.port === 'file' && input?.dataset.type === 'file') return true;
                    return input?.dataset.type !== 'any' && input?.dataset.type !== nextPort.type;
                });
                let conflicts = findConflicts();
                if (conflicts.length) {
                    pendingConflictIds = new Set(conflicts.map(edge => edge.id));
                    const paths = conflicts.flatMap(edge => {
                        const path = edge.id && documentRef.querySelector(`[data-conn-id="${CSS.escape(edge.id)}"]`);
                        path?.classList.add('file-import-connection-warning');
                        return path ? [path] : [];
                    });
                    const targets = conflicts.map(({ to }) => {
                        const target = state.nodes.get(to.nodeId);
                        return `${target?.customTitle || nodeConfigs[target?.type]?.title || to.nodeId} · ${to.port}`;
                    });
                    let confirmed;
                    try {
                        confirmed = await confirmAction({
                            documentRef, title: '更换导入来源', confirmLabel: '更换并断开连线',
                            message: `新的${nextPort.label}与以下输入类型冲突，确认后将断开这些连线：\n${targets.join('\n')}`,
                            danger: true
                        });
                    } finally {
                        pendingConflictIds.clear();
                        paths.forEach(path => path.classList.remove('file-import-connection-warning'));
                    }
                    if (!confirmed || !canApply()) return false;
                    const currentConflicts = findConflicts();
                    if (currentConflicts.some(edge => !conflicts.includes(edge))) return false;
                    conflicts = currentConflicts;
                }
                if (!withinCanvasBatch) pushHistory();
                if (candidate || videoAssetKey || audioAssetKey) nodeData.prepareOriginalFileImport?.();
                if (audioAssetKey) nodeData.data.audioAssetKey = audioAssetKey;
                else delete nodeData.data.audioAssetKey;
                if (videoAssetKey) nodeData.data.videoAssetKey = videoAssetKey;
                else delete nodeData.data.videoAssetKey;
                nodeData.fileImport = candidate;
                if (mediaAssetKeys.length) nodeData.data.mediaAssetKeys = mediaAssetKeys.slice();
                nodeData.importMode = mode;
                if (mode === 'url' && imageUrl) nodeData.imageUrl = imageUrl;
                nodeData.syncImportMode?.();
                el.classList.toggle('node-file-import', mode === 'original' || !!videoAssetKey || !!audioAssetKey);
                el.querySelector('.node-outputs-section').outerHTML = renderPorts(id, nextPorts, 'output');
                bindPorts(el.querySelector('.node-outputs-section'));
                const conflictsSet = new Set(conflicts);
                state.connections = state.connections.filter(edge => !conflictsSet.has(edge)).map(edge => {
                    if (edge.from.nodeId !== id || keepsOutput(edge)) return edge;
                    return { ...edge, from: { ...edge.from, port: nextPort.name }, type: nextPort.type };
                });
                if (conflicts.length) {
                    showToast(`已断开 ${conflicts.length} 条类型冲突连线，可撤销。`, 'warning');
                }
                invalidateNodePortCache?.(id);
                onConnectionsChanged();
                connectionProjection?.nodeGeometryChanged(id);
                scheduleSave();
                void nodeData.refreshFileImport();
                return true;
            } finally {
                changing = false;
            }
        }
        nodeData.replaceOriginalFile = (candidate, workflowId, options) => changeSource(candidate, 'original', workflowId, options);
        nodeData.changeFromOriginalFile = (mode, options) => changeSource(null, mode, undefined, options);
        bindFileImportNode({ node: nodeData, getWorkflowId: getActiveWorkflowId, windowRef, isCurrent, getImageAssetBlob,
            onImageChanged: () => onOriginalImageChanged(id),
            onPreviewChanged() {
                windowRef.requestAnimationFrame(() => {
                    if (!isCurrent()) return;
                    fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize', save: false });
                });
            },
            onStatus(status) {
                const edges = state.connections.filter(edge => edge.from.nodeId === id);
                const warnings = [];
                for (const edge of edges) {
                    const reason = checkModel(edge);
                    const target = state.nodes.get(edge.to.nodeId);
                    if (reason) warnings.push(`${target?.customTitle || nodeConfigs[target?.type]?.title || edge.to.nodeId} · ${edge.to.port}：${reason}`);
                    const path = edge.id && documentRef.querySelector(`[data-conn-id="${CSS.escape(edge.id)}"]`);
                    path?.classList.toggle('file-import-connection-warning',
                        pendingConflictIds.has(edge.id) || Boolean(reason) || !['ready', 'loading'].includes(status));
                }
                return warnings.join('；');
            },
            async onReplace() {
                const choose = originalPicker(windowRef);
                if (!choose) { showToast('请在 CainFlow 桌面选择原文件。', 'warning'); return; }
                const workflowId = getActiveWorkflowId();
                if ((!workflowId && !isWebPage(windowRef)) || !canChange(workflowId) || replacing) return;
                replacing = true;
                try {
                    const candidate = normalizeFileImport(await choose(workflowId, id));
                    if (candidate?.id) await nodeData.replaceOriginalFile(candidate, workflowId);
                } catch {
                    if (canChange(workflowId)) showToast('无法关联选中的原文件。', 'warning');
                } finally {
                    replacing = false;
                }
            }
        });
    }

    function unavailableConfig(type, id, connections) {
        function ports(side) {
            const result = new Map();
            for (const edge of connections) {
                const endpoint = edge?.[side];
                if (endpoint?.nodeId !== id || !/^[\p{L}\p{N}_:.-]+$/u.test(endpoint.port)) continue;
                const portType = /^[a-z]+$/i.test(edge.type) ? edge.type : 'text';
                result.set(endpoint.port, { name: endpoint.port, label: endpoint.port, type: portType });
            }
            return [...result.values()];
        }
        return { ...nodeConfigs.Text, cssClass: 'node-unavailable', title: type + '（不可运行）',
            inputs: ports('to'), outputs: ports('from') };
    }

    function addNode(type, x, y, restoreData, silent = false, connections) {
        if (type === 'ImageSave' && !restoreData?.id) {
            showToast('保存节点已弃用，生成的图片和视频会自动保存', 'info');
            return null;
        }
        if (!silent) pushHistory();
        const normalizedType = normalizeNodeType(type);
        // Only editor restores pass the graph. Execution and new-node creation still reject unknown types.
        const registered = Object.hasOwn(nodeConfigs, normalizedType);
        const config = registered ? nodeConfigs[normalizedType]
            : restoreData?.id && Array.isArray(connections) ? unavailableConfig(normalizedType, restoreData.id, connections) : null;
        if (!config) {
            if (!silent) showToast(`未注册的节点类型：${normalizedType}`, 'error', 5000);
            return null;
        }
        let effectiveRestoreData = restoreData || getNodeDefaultRestoreData(normalizedType);
        effectiveRestoreData = restoreTextDraft(effectiveRestoreData, state.models);
        const originalFile = isOriginalFileImport({ ...effectiveRestoreData, type });
        if (originalFile) effectiveRestoreData = {
            ...effectiveRestoreData,
            importMode: 'original',
            fileImport: normalizeFileImport(effectiveRestoreData?.fileImport ?? effectiveRestoreData?.data?.fileImport)
        };
        const restoreLayoutOptions = silent ? { save: false } : {};
        const id = effectiveRestoreData?.id ? effectiveRestoreData.id : generateId();
        const isChat = normalizedType === 'TextChat';
        const usesImageCard = isImageFirstCardNode(normalizedType);
        const { data: restored, restoredUserResized, initialUserResized } = normalizeRestoredNodeSize(effectiveRestoreData, {
            type: normalizedType, usesImageCard
        });
        effectiveRestoreData = restored;
        const el = documentRef.createElement('div');
        el.className = `node ${config.cssClass}`;
        const audioCopy = normalizedType === IMPORT_NODE_TYPE && !originalFile && effectiveRestoreData?.audioAssetKey;
        const videoCopy = normalizedType === IMPORT_NODE_TYPE && !originalFile && effectiveRestoreData?.videoAssetKey;
        el.classList.toggle('node-file-import', originalFile || !!videoCopy || !!audioCopy);
        // TextChat shares the card chrome while keeping text-based sizing.
        if (usesImageCard || isChat) el.classList.add('image-first-card');
        el.id = id;
        if (effectiveRestoreData?.isClone === true && effectiveRestoreData?.cloneSourceId) {
            el.classList.add('node-clone');
            el.dataset.cloneSourceId = effectiveRestoreData.cloneSourceId;
        }
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        const restoredManualWidth = usesImageCard && restoredUserResized
            && Number.isFinite(Number(effectiveRestoreData.width)) && Number(effectiveRestoreData.width) > 0;
        const initialWidth = restoredManualWidth ? Number(effectiveRestoreData.width) : clampNodeWidthToDefault(effectiveRestoreData?.width, config, {
            userResized: restoredUserResized || (usesImageCard && Number(effectiveRestoreData?.width) > 0)
        });
        el.style.width = initialWidth + 'px';

        const restoredHeight = Number(effectiveRestoreData?.height);
        const hasRestoredHeight = Number.isFinite(restoredHeight) && restoredHeight > 0;
        const preservesRestoredHeight = hasRestoredHeight && usesImageCard && restoredUserResized;
        const initialHeightSource = preservesRestoredHeight
            ? restoredHeight
            : Math.max(hasRestoredHeight ? restoredHeight : 0, getDefaultNodeHeight(config));
        const clampedInitialHeight = clampNodeHeight(
            initialHeightSource,
            config,
            { isRestore: hasRestoredHeight }
        );
        const initialHeight = preservesRestoredHeight
            ? Math.max(clampedInitialHeight || 0, 1)
            : Math.max(clampedInitialHeight || 0, getDefaultNodeHeight(config));
        if (initialHeight) el.style.height = initialHeight + 'px';

        try {
            el.innerHTML = createNodeMarkup({ type: normalizedType, id, config, restoreData: effectiveRestoreData, state });
        } catch (error) {
            if (!silent) showToast(`创建节点失败：${error.message || error}`, 'error', 5000);
            return null;
        }
        nodesLayer.appendChild(el);

        if (effectiveRestoreData && effectiveRestoreData.height) {
            el.querySelectorAll('.preview-container, .save-preview-container, .file-drop-zone').forEach((container) => {
                container.style.maxHeight = 'none';
            });
        }

        const initialExecutionMode = normalizeNodeExecutionMode({ ...effectiveRestoreData, type: normalizedType });
        const nodeData = {
            id,
            type: normalizedType,
            x,
            y,
            el,
            data: {
                ...(effectiveRestoreData?.thinking && { thinking: clonePlainValue(effectiveRestoreData.thinking) }),
                ...(effectiveRestoreData?.modelDrafts && { modelDrafts: clonePlainValue(effectiveRestoreData.modelDrafts) }),
                ...(effectiveRestoreData?.mediaResult && { mediaResult: clonePlainValue(effectiveRestoreData.mediaResult) }),
                ...(effectiveRestoreData?.interruptedMediaResult && { interruptedMediaResult: clonePlainValue(effectiveRestoreData.interruptedMediaResult) }),
                ...(effectiveRestoreData?.mediaTaskBinding && { mediaTaskBinding: clonePlainValue(effectiveRestoreData.mediaTaskBinding) })
            },
            imageData: null,
            compareImageA: null,
            compareImageB: null,
            importMode: effectiveRestoreData?.importMode === 'url' ? 'url' : 'upload',
            imageUrl: effectiveRestoreData?.imageUrl || '',
            imageImportAssetKey: effectiveRestoreData?.imageImportAssetKey || '',
            previewZoom: normalizedType === 'ImagePreview' ? Math.max(0.2, Math.min(10, Number(effectiveRestoreData?.previewZoom) || 1)) : 1,
            resizePreviewData: null,
            resizePreviewMeta: null,
            resizePreviewToken: 0,
            colorResetPreviewData: null,
            colorResetPreviewMeta: null,
            colorResetPreviewToken: 0,
            whiteBalanceGains: effectiveRestoreData?.whiteBalanceGains || { r: 1, g: 1, b: 1 },
            customWhiteBalanceGains: effectiveRestoreData?.customWhiteBalanceGains || effectiveRestoreData?.whiteBalanceGains || { r: 1, g: 1, b: 1 },
            autoWhiteBalanceGains: effectiveRestoreData?.autoWhiteBalanceGains || { r: 1, g: 1, b: 1 },
            whiteBalanceSamplePoint: effectiveRestoreData?.whiteBalanceSamplePoint || null,
            whiteBalanceStatus: effectiveRestoreData?.whiteBalanceStatus || 'idle',
            whiteBalanceMessage: effectiveRestoreData?.whiteBalanceMessage || '',
            providerId: effectiveRestoreData?.providerId || '',
            width: initialWidth,
            height: initialHeight,
            defaultWidth: getDefaultNodeWidth(config),
            defaultHeight: getDefaultNodeHeight(config),
            userResized: initialUserResized,
            maxHeight: config.maxHeight || null,
            maxWidth: config.maxWidth || null,
            dirHandle: null,
            executionMode: initialExecutionMode,
            enabled: initialExecutionMode !== NODE_EXECUTION_MODES.DISABLED,
            autoAddedForGeneration: normalizedType === 'ImageSave' && effectiveRestoreData?.autoAddedForGeneration === true,
            isSucceeded: effectiveRestoreData?.isSucceeded || false,
            isFailed: false,
            lastDuration: effectiveRestoreData?.lastDuration || null,
            lastResponse: effectiveRestoreData?.lastResponse || '',
            originalWidth: effectiveRestoreData?.originalWidth || 0,
            originalHeight: effectiveRestoreData?.originalHeight || 0,
            outputWidth: effectiveRestoreData?.outputWidth || 0,
            outputHeight: effectiveRestoreData?.outputHeight || 0,
            outputFormat: effectiveRestoreData?.outputFormat || '',
            outputQuality: effectiveRestoreData?.outputQuality || null,
            estimatedBytes: effectiveRestoreData?.estimatedBytes || null,
            defaultTitle: config.title,
            customTitle: normalizeCustomNodeTitle(effectiveRestoreData?.customTitle || ''),
            agentReferenceSource: normalizedType === 'ImageImport' && effectiveRestoreData?.agentReferenceSource
                ? { historyId: String(effectiveRestoreData.agentReferenceSource.historyId || ''), assetKey: String(effectiveRestoreData.agentReferenceSource.assetKey || ''),
                    ...(effectiveRestoreData.agentReferenceSource.historyVersion ? { historyVersion: String(effectiveRestoreData.agentReferenceSource.historyVersion) } : {}) } : null,
            isClone: effectiveRestoreData?.isClone === true && typeof effectiveRestoreData?.cloneSourceId === 'string' && !!effectiveRestoreData.cloneSourceId,
            cloneSourceId: typeof effectiveRestoreData?.cloneSourceId === 'string' ? effectiveRestoreData.cloneSourceId : ''
        };
        if (['ECommerceImageSet', 'ProductRetouch', 'ImageImport'].includes(normalizedType) && effectiveRestoreData?.data?.mediaOwnershipTemporaryOwners) {
            // Operation owners stay with their original workflow and node when copied.
            const { mediaOwnershipTemporaryOwners, ...otherFields } = effectiveRestoreData.data;
            const workflowId = getActiveWorkflowId();
            const owners = Array.isArray(mediaOwnershipTemporaryOwners) ? mediaOwnershipTemporaryOwners.filter(owner => {
                if (!Array.isArray(owner?.assetKeys) || typeof owner.ownerId !== 'string') return false;
                try {
                    const identity = JSON.parse(owner.ownerId);
                    return Array.isArray(identity) && identity.length === 3 && identity[0] === workflowId && identity[1] === id;
                } catch { return false; }
            }) : [];
            if (owners.length) nodeData.data.mediaOwnershipTemporaryOwners = clonePlainValue(owners);
            captureNodePersistenceExtensions(nodeData, { ...effectiveRestoreData, data: otherFields });
        } else {
            captureNodePersistenceExtensions(nodeData, effectiveRestoreData);
        }
        const restoredSize = rememberImageFirstRestoredSize(nodeData, effectiveRestoreData);
        if (restoredSize?.width) el.style.minWidth = `${Math.min(restoredSize.width, Number(config.minWidth) || getDefaultNodeWidth(config))}px`;
        if (restoredSize?.height) el.style.minHeight = `${Math.min(restoredSize.height, normalizedType === 'ImageGenerate' ? IMAGE_GENERATE_MIN_RESIZE_HEIGHT : 200)}px`;
        if (typeof effectiveRestoreData?.imageDescription === 'string') {
            nodeData.data.imageDescription = effectiveRestoreData.imageDescription.trim().slice(0, 2000);
        }
        if (Array.isArray(effectiveRestoreData?.imageDescriptions)) {
            nodeData.data.imageDescriptions = effectiveRestoreData.imageDescriptions.map(value => String(value || '').trim().slice(0, 2000));
        }
        // Persisted workflow documents keep the complete Media asset sequence at
        // the node level.  Keep it on the live node as well: `imageAssetKey` is
        // only a compatibility pointer to the first asset and cannot represent
        // a batch (nor support releasing every owner on deletion).
        const restoredMediaAssetKeys = Array.isArray(effectiveRestoreData?.mediaAssetKeys)
            ? effectiveRestoreData.mediaAssetKeys.filter((key) => typeof key === 'string' && key.startsWith('media:'))
            : [];
        if (restoredMediaAssetKeys.length > 0) {
            nodeData.data.mediaAssetKeys = restoredMediaAssetKeys.slice();
            nodeData.data.imageAssetKey = restoredMediaAssetKeys[0];
            if (effectiveRestoreData.imageOutputEdited === true) nodeData.editedImageOutput = restoredMediaAssetKeys.join('|');
            if (normalizedType === 'ImageImport') {
                nodeData.imageImportAssetKey = restoredMediaAssetKeys[0];
                nodeData.data.imageImportAssetKey = restoredMediaAssetKeys[0];
            }
        }
        if (effectiveRestoreData?.mediaIntegrity?.state === 'missing') {
            nodeData.data.mediaIntegrity = JSON.parse(JSON.stringify(effectiveRestoreData.mediaIntegrity));
        }
        if (effectiveRestoreData?.protocolParams) {
            nodeData.data.protocolParams = clonePlainValue(effectiveRestoreData.protocolParams);
        }
        const imagePromptMentions = normalizePromptImageMentions(effectiveRestoreData?.imagePromptMentions);
        if (imagePromptMentions.length) nodeData.data.imagePromptMentions = imagePromptMentions;
        if (normalizedType === 'ECommerceImageSet') {
            if (typeof effectiveRestoreData?.commerceProductInfoOpen === 'boolean') nodeData.data.commerceProductInfoOpen = effectiveRestoreData.commerceProductInfoOpen;
            nodeData.data.commerceImageSet = normalizeCommerceImageSetState(effectiveRestoreData?.commerceImageSet);
        }
        if (normalizedType === 'ProductRetouch') {
            nodeData.data.productRetouch = normalizeProductRetouchSettings(effectiveRestoreData?.productRetouch);
            const analysis = readProductRetouchAnalysis({ ...effectiveRestoreData, type: normalizedType });
            if (analysis) nodeData.data.productRetouchAnalysis = analysis;
            const comparison = readProductRetouchComparison({ ...effectiveRestoreData, type: normalizedType });
            if (comparison) nodeData.data.productRetouchComparison = comparison;
        }
        if (normalizedType === 'ImageGenerate') {
            // The initial <select> cannot represent a choice retired by a protocol upgrade.
            for (const key of ['resolution', 'aspect', 'quality', 'moderation', 'background']) {
                if (effectiveRestoreData?.[key] !== undefined) nodeData.data[key] = effectiveRestoreData[key];
            }
            if (effectiveRestoreData?.seedreamLastFailure) nodeData.data.seedreamLastFailure = clonePlainValue(effectiveRestoreData.seedreamLastFailure);
            if (Array.isArray(effectiveRestoreData?.seedreamResults)) nodeData.data.seedreamResults = clonePlainValue(effectiveRestoreData.seedreamResults);
            const revision = readGenerationRevision(effectiveRestoreData?.generationRevision);
            if (revision) {
                nodeData.data.generationRevision = revision;
                nodeData.generationDirty = revision.dirty;
            }
        }
        if (normalizedType === 'ImageGenerate' && typeof effectiveRestoreData?.advancedExpanded === 'boolean') {
            nodeData.data.advancedExpanded = effectiveRestoreData.advancedExpanded;
        }
        if (effectiveRestoreData?.imageSizeDrafts) nodeData.data.imageSizeDrafts = clonePlainValue(effectiveRestoreData.imageSizeDrafts);
        if (effectiveRestoreData?.protocolVariantDrafts) {
            nodeData.data.protocolVariantDrafts = clonePlainValue(effectiveRestoreData.protocolVariantDrafts);
        }
        if (typeof effectiveRestoreData?.protocolVariantKey === 'string') {
            nodeData.data.protocolVariantKey = effectiveRestoreData.protocolVariantKey;
        }
        if (normalizedType === 'ImageCompare') {
            const savedPosition = Number(effectiveRestoreData?.comparePosition ?? 50);
            nodeData.comparePosition = Number.isFinite(savedPosition) ? Math.max(0, Math.min(100, savedPosition)) : 50;
            nodeData.data.comparePosition = nodeData.comparePosition;
            const restoredCompareA = typeof effectiveRestoreData?.compareImageA === 'string' && effectiveRestoreData.compareImageA.trim()
                ? effectiveRestoreData.compareImageA
                : '';
            const restoredCompareB = typeof effectiveRestoreData?.compareImageB === 'string' && effectiveRestoreData.compareImageB.trim()
                ? effectiveRestoreData.compareImageB
                : (typeof effectiveRestoreData?.imageData === 'string' && effectiveRestoreData.imageData.trim() ? effectiveRestoreData.imageData : '');
            nodeData.compareImageA = restoredCompareA || null;
            nodeData.compareImageB = restoredCompareB || null;
            if (restoredCompareA) nodeData.data.compareImageA = restoredCompareA;
            if (restoredCompareB) {
                nodeData.data.compareImageB = restoredCompareB;
                nodeData.data.image = restoredCompareB;
                nodeData.imageData = restoredCompareB;
            }
        }
        if (normalizedType === 'ImageGenerate' || normalizedType === 'VideoGenerate' || normalizedType === 'TextChat') {
            nodeData.referenceImageCount = getReferenceImageCount(effectiveRestoreData);
            nodeData.data.referenceImageCount = nodeData.referenceImageCount;
        }
        if (!nodeData.isClone) {
            nodeData.cloneSourceId = '';
        }
        applyNodeTitle(nodeData);
        if (nodeData.lastDuration) {
            const timeBadge = el.querySelector(`#${id}-time`);
            const timeContainer = el.querySelector(`#${id}-time-container`);
            if (timeBadge && timeContainer) {
                timeBadge.textContent = `${nodeData.lastDuration}s`;
                timeContainer.style.display = 'flex';
            }
        }
        if (effectiveRestoreData?.lastText) {
            nodeData.data.text = effectiveRestoreData.lastText;
        }
        if (normalizedType === 'TextMerge' && Array.isArray(effectiveRestoreData?.texts)) {
            nodeData.data.texts = effectiveRestoreData.texts.filter(item => typeof item === 'string');
            nodeData.data.text = nodeData.data.texts.at(-1) || '';
        }
        if (normalizedType === 'Text') {
            if (Array.isArray(effectiveRestoreData?.texts) && effectiveRestoreData.texts.length > 0) {
                nodeData.data.texts = effectiveRestoreData.texts.filter((item) => typeof item === 'string');
                nodeData.textPreviewIndex = Math.max(0, Math.min(
                    nodeData.data.texts.length - 1,
                    parseInt(effectiveRestoreData?.textPreviewIndex || '0', 10) || 0
                ));
                nodeData.data.text = nodeData.data.texts[nodeData.textPreviewIndex] || '';
            } else {
                nodeData.data.text = effectiveRestoreData?.text || effectiveRestoreData?.lastText || '';
                nodeData.textPreviewIndex = 0;
            }
        }
        const restoredImages = normalizeImageList([
            effectiveRestoreData?.imageList,
            effectiveRestoreData?.images,
            isCanonicalImageNodeType(normalizedType) ? effectiveRestoreData?.imageData : null
        ]);
        const hasSavedGeneratedPreviewIndex = normalizedType === 'ImageGenerate'
            && effectiveRestoreData?.imagePreviewIndex !== undefined && effectiveRestoreData?.imagePreviewIndex !== null
            && Number.isInteger(Number(effectiveRestoreData.imagePreviewIndex)) && Number(effectiveRestoreData.imagePreviewIndex) >= 0;
        if (hasSavedGeneratedPreviewIndex) nodeData.imagePreviewIndex = Number(effectiveRestoreData.imagePreviewIndex);
        const restoredPreviewThumbnail = typeof effectiveRestoreData?.imagePreviewThumbnail === 'string'
            ? effectiveRestoreData.imagePreviewThumbnail.trim()
            : '';
        const restoredAssetKey = typeof effectiveRestoreData?.imageAssetKey === 'string' && effectiveRestoreData.imageAssetKey
            ? effectiveRestoreData.imageAssetKey
            : '';
        // Older versions marked generated results as transient and could leave
        // a stale asset key behind. Keep that marker until a new result is saved.
        const isPreviousTransientImageGenerate = normalizedType === 'ImageGenerate'
            && effectiveRestoreData?.imageResultPersistence === 'transient';
        if (isPreviousTransientImageGenerate) {
            nodeData.data.imageResultPersistence = 'transient';
        }
        const hasLegacyImageGenerateAsset = normalizedType === 'ImageGenerate'
            && !!restoredAssetKey
            && !isPreviousTransientImageGenerate;
        if (hasLegacyImageGenerateAsset) {
            nodeData.data.imageResultPersistence = 'legacy-persistent';
        }
        const releasedImageAssetKey = typeof effectiveRestoreData?.imageAssetKey === 'string' && effectiveRestoreData.imageAssetKey
            ? effectiveRestoreData.imageAssetKey
            : (typeof effectiveRestoreData?.imageImportAssetKey === 'string' ? effectiveRestoreData.imageImportAssetKey : '');
        if (restoredImages.length === 0 && effectiveRestoreData?.imageMemoryReleased === true && releasedImageAssetKey) {
            nodeData.data.imageMemoryReleased = true;
            if (normalizedType === 'ImageImport') {
                nodeData.imageImportAssetKey = releasedImageAssetKey;
                nodeData.data.imageImportAssetKey = releasedImageAssetKey;
            } else {
                nodeData.data.imageAssetKey = releasedImageAssetKey;
            }
        }
        if ((isRecoverableImageAssetNodeType(normalizedType) && !isPreviousTransientImageGenerate) || hasLegacyImageGenerateAsset) {
            const restoredImageCount = Math.max(
                restoredImages.length,
                Math.max(0, parseInt(effectiveRestoreData?.imageCount || '0', 10) || 0)
            );
            if (restoredImageCount > 0) {
                nodeData.data.imageCount = restoredImageCount;
            }
            if (restoredAssetKey) {
                nodeData.data.imageAssetKey = restoredAssetKey;
            }
            if (effectiveRestoreData?.imageAssetReady === true) {
                nodeData.data.imageAssetReady = true;
            }
            if (effectiveRestoreData?.imageHydratedAt) {
                nodeData.data.imageHydratedAt = effectiveRestoreData.imageHydratedAt;
            }
            if (restoredPreviewThumbnail) {
                nodeData.data.imagePreviewThumbnail = restoredPreviewThumbnail;
            }
        }
        if (restoredImages.length > 0) {
            if (isCanonicalImageNodeType(normalizedType)) {
                const restoredIndex = isDisplayImageNodeType(normalizedType) || hasSavedGeneratedPreviewIndex
                    ? Math.max(0, Math.min((normalizedType === 'ImageMerge' || hasSavedGeneratedPreviewIndex ? Math.max(restoredImages.length, restoredMediaAssetKeys.length, Number(effectiveRestoreData?.imageCount) || 0) : restoredImages.length) - 1, parseInt(effectiveRestoreData?.imagePreviewIndex || '0', 10) || 0))
                    : restoredImages.length - 1;
                setCanonicalImageOutput(nodeData, restoredImages, {
                    currentIndex: restoredIndex,
                    assetKey: restoredAssetKey || id,
                    imageCount: Math.max(restoredImages.length, Math.max(0, parseInt(effectiveRestoreData?.imageCount || '0', 10) || 0)),
                    assetReady: effectiveRestoreData?.imageAssetReady === true,
                    hydratedAt: effectiveRestoreData?.imageHydratedAt || undefined
                });
                if (normalizedType === 'ImageMerge') nodeData.imagePreviewIndex = restoredIndex;
                if (hasSavedGeneratedPreviewIndex) nodeData.imagePreviewIndex = restoredIndex;
            } else {
                nodeData.data.images = restoredImages.slice();
                nodeData.imageDataList = restoredImages.slice();
                nodeData.data.image = restoredImages[restoredImages.length - 1];
                nodeData.imageData = nodeData.data.image;
            }
        } else if (isDisplayImageNodeType(normalizedType)) {
            nodeData.imagePreviewIndex = Math.max(0, parseInt(effectiveRestoreData?.imagePreviewIndex || '0', 10) || 0);
            if (normalizedType === 'ImageMerge' && restoredMediaAssetKeys.length) {
                // The viewport sweep restores only the current preview slot;
                // complete output reads still use the durable batch references.
                nodeData.data.imageMemoryReleased = true;
            }
        } else if (restoredPreviewThumbnail && definitionHasCapability(nodeConfigs[normalizedType], NODE_CAPABILITIES.PREVIEW_THUMBNAIL_RESTORE)) {
            renderRecoverableNodePreviewThumbnail(normalizedType, id, nodeData, restoredPreviewThumbnail, effectiveRestoreData);
        }
        if (normalizedType === 'ImageGenerate' && restoredImages.length > 0) {
            nodeData.generationCompletedCount = restoredImages.length;
        }
        if (normalizedType === 'ImageSave' && Array.isArray(effectiveRestoreData?.videos)) {
            nodeData.data.videos = effectiveRestoreData.videos.map((video) => ({
                ...video,
                id: video?.id || '',
                url: video?.url || (video?.assetKey ? `/api/storage/assets/${encodeURIComponent(video.assetKey)}` : ''),
                assetKey: video?.assetKey || '',
                status: video?.status || '',
                prompt: video?.prompt || ''
            }));
        }
        if (normalizedType === 'ImageSave') {
            if (effectiveRestoreData?.filename !== undefined) nodeData.filename = nodeData.data.filename = String(effectiveRestoreData.filename);
            if (Number.isInteger(effectiveRestoreData?.videoPreviewIndex) && effectiveRestoreData.videoPreviewIndex >= 0) nodeData.videoPreviewIndex = nodeData.data.videoPreviewIndex = effectiveRestoreData.videoPreviewIndex;
            if (['image', 'video'].includes(effectiveRestoreData?.savePreviewMode)) nodeData.savePreviewMode = nodeData.data.savePreviewMode = effectiveRestoreData.savePreviewMode;
        }
        if (normalizedType === 'ImageSave' && effectiveRestoreData?.video && typeof effectiveRestoreData.video === 'object') {
            nodeData.data.video = {
                ...effectiveRestoreData.video,
                id: effectiveRestoreData.video.id || '',
                url: effectiveRestoreData.video.url || (effectiveRestoreData.video.assetKey
                    ? `/api/storage/assets/${encodeURIComponent(effectiveRestoreData.video.assetKey)}`
                    : ''),
                assetKey: effectiveRestoreData.video.assetKey || '',
                status: effectiveRestoreData.video.status || '',
                prompt: effectiveRestoreData.video.prompt || ''
            };
            if (!nodeData.data.video.url && effectiveRestoreData.video.url) {
                nodeData.data.videoMissingLocalAsset = true;
            }
        }
        if (normalizedType === 'ImageSave' && nodeData.data.videos?.length) nodeData.data.video = { ...nodeData.data.videos.at(-1) };
        if (effectiveRestoreData?.visualStyleSnapshot) nodeData.data.visualStyleSnapshot = structuredClone(effectiveRestoreData.visualStyleSnapshot);
        if (normalizedType === 'VisualStyle') {
            nodeData.data.visualStyle = normalizeVisualStyle(effectiveRestoreData?.visualStyle);
            nodeData.data.styleModelId = effectiveRestoreData?.styleModelId || '';
            nodeData.data.styleProviderId = effectiveRestoreData?.styleProviderId || '';
            nodeData.data.styleDetailLevel = normalizeVisualStyleDetailLevel(effectiveRestoreData?.styleDetailLevel);
        }
        if (normalizedType === 'CameraControl') {
            nodeData.data.pitch = Number.isFinite(Number(effectiveRestoreData?.pitch)) ? Number(effectiveRestoreData.pitch) : 12;
            nodeData.data.yaw = Number.isFinite(Number(effectiveRestoreData?.yaw)) ? Number(effectiveRestoreData.yaw) : 28;
            nodeData.data.distance = Number.isFinite(Number(effectiveRestoreData?.distance)) ? Number(effectiveRestoreData.distance) : 6.5;
            nodeData.data.fov = Number.isFinite(Number(effectiveRestoreData?.fov)) ? Number(effectiveRestoreData.fov) : 50;
            nodeData.data.roll = Number.isFinite(Number(effectiveRestoreData?.roll)) ? Number(effectiveRestoreData.roll) : 0;
            nodeData.data.cameraViewMode = effectiveRestoreData?.cameraViewMode === 'thirdPerson' ? 'thirdPerson' : 'firstPerson';
            nodeData.data.text = effectiveRestoreData?.cameraPrompt || effectiveRestoreData?.text || '';
            nodeData.data.cameraPrompt = nodeData.data.text;
            nodeData.data.cameraPreviewImage = effectiveRestoreData?.cameraPreviewImage || '';
        }
        if (normalizedType === 'VideoGenerate') {
            nodeData.generationCount = Math.max(1, parseInt(effectiveRestoreData?.generationCount || '1', 10) || 1);
            nodeData.data.generationCount = nodeData.generationCount;
            nodeData.data.enhancePrompt = effectiveRestoreData?.enhancePrompt === true;
            nodeData.data.enableUpsample = effectiveRestoreData?.enableUpsample === true;
            nodeData.data.videoId = effectiveRestoreData?.videoId || '';
            nodeData.data.videoUrl = effectiveRestoreData?.videoUrl || '';
            nodeData.data.videoAssetKey = effectiveRestoreData?.videoAssetKey || '';
            nodeData.data.videoStatus = effectiveRestoreData?.videoStatus || '';
            nodeData.data.videoStatusText = effectiveRestoreData?.videoStatusText || '';
            nodeData.data.videoCreateHttpStatus = effectiveRestoreData?.videoCreateHttpStatus || '';
            nodeData.data.videoCreateStatus = effectiveRestoreData?.videoCreateStatus || '';
            nodeData.data.videoStatusUpdateTime = effectiveRestoreData?.videoStatusUpdateTime || '';
            nodeData.data.videoEnhancedPrompt = effectiveRestoreData?.videoEnhancedPrompt || '';
            if (Array.isArray(effectiveRestoreData?.videos)) {
                nodeData.data.videos = effectiveRestoreData.videos.map((video) => ({
                    id: video?.id || '',
                    url: isWebPage(documentRef.defaultView || globalThis) && video?.assetKey ? '' : video?.assetKey ? `/api/storage/assets/${encodeURIComponent(video.assetKey)}` : (video?.url || ''),
                    assetKey: video?.assetKey || '',
                    status: video?.status || '',
                    prompt: video?.prompt || ''
                }));
            }
            if (nodeData.data.videoAssetKey) {
                nodeData.data.video = {
                    id: nodeData.data.videoId,
                    url: isWebPage(documentRef.defaultView || globalThis) ? '' : `/api/storage/assets/${encodeURIComponent(nodeData.data.videoAssetKey)}`,
                    assetKey: nodeData.data.videoAssetKey,
                    status: nodeData.data.videoStatus,
                    prompt: effectiveRestoreData?.prompt || ''
                };
            } else if (nodeData.data.videoUrl) {
                // Legacy remote results are intentionally not preloaded after restart.
                // Recovery is an explicit user action so provider URLs are never fetched silently.
                nodeData.data.videoMissingLocalAsset = true;
            }
        }
        if (normalizedType === 'ImageGenerate') {
            nodeData.generationCount = Math.max(1, parseInt(effectiveRestoreData?.generationCount || '1', 10) || 1);
            nodeData.data.generationCount = nodeData.generationCount;
            nodeData.data.imageTaskId = effectiveRestoreData?.imageTaskId || '';
            nodeData.data.imageTaskStatus = effectiveRestoreData?.imageTaskStatus || '';
            nodeData.data.imageTaskStatusText = effectiveRestoreData?.imageTaskStatusText || '';
            nodeData.data.imageTaskUrl = effectiveRestoreData?.imageTaskUrl || '';
            nodeData.data.imageTaskCreateHttpStatus = effectiveRestoreData?.imageTaskCreateHttpStatus || '';
            nodeData.data.imageTaskCreateStatus = effectiveRestoreData?.imageTaskCreateStatus || '';
            nodeData.data.imageTaskProgress = effectiveRestoreData?.imageTaskProgress || '';
            const concurrentRequestStatus = normalizeConcurrentRequestStatusPayload(effectiveRestoreData?.concurrentRequestStatus || {});
            if (concurrentRequestStatus.total > 0) {
                nodeData.data.concurrentRequestStatus = concurrentRequestStatus;
                renderConcurrentRequestStatusPanel(nodeData, concurrentRequestStatus, { documentRef });
            }
        }
        if (normalizedType === 'TextSplit') {
            if (Number.isSafeInteger(effectiveRestoreData?.fileTextPartCount)) nodeData.fileTextPartCount = effectiveRestoreData.fileTextPartCount;
            nodeData.data.text = effectiveRestoreData?.text || effectiveRestoreData?.lastText || '';
            nodeData.data.delimiter = effectiveRestoreData?.delimiter || '';
            const restoredParts = Array.isArray(effectiveRestoreData?.parts) ? effectiveRestoreData.parts.slice() : [];
            if (effectiveRestoreData?.mergeOutputEnabled === true) {
                nodeData.data.outputCount = 0;
            } else if (effectiveRestoreData?.outputCount !== undefined && effectiveRestoreData.outputCount !== '') {
                const parsedOutputCount = parseInt(effectiveRestoreData.outputCount, 10);
                nodeData.data.outputCount = Number.isFinite(parsedOutputCount) ? Math.max(0, parsedOutputCount) : 0;
            } else {
                nodeData.data.outputCount = 0;
            }
            nodeData.data.removeEmptyLines = effectiveRestoreData?.removeEmptyLines === true;
            nodeData.data.previewEnabled = effectiveRestoreData?.previewEnabled !== false;
            nodeData.data.mergeOutputEnabled = effectiveRestoreData?.mergeOutputEnabled === true;
            nodeData.data.parts = nodeData.data.outputCount === 0
                ? restoredParts
                : restoredParts.slice(0, nodeData.data.outputCount);
            if (nodeData.data.mergeOutputEnabled) {
                nodeData.data.texts = nodeData.data.parts.slice();
            }
            nodeData.data.parts.forEach((part, index) => {
                nodeData.data[`part_${index + 1}`] = part;
            });
        }
        if (normalizedType === 'CustomParams') {
            const restoredParams = Array.isArray(effectiveRestoreData?.params)
                ? effectiveRestoreData.params
                : (Array.isArray(effectiveRestoreData?.customParams) ? effectiveRestoreData.customParams : []);
            nodeData.data.params = restoredParams
                .map((row) => ({
                    key: typeof row?.key === 'string' ? row.key.trim() : '',
                    value: row?.value === undefined || row?.value === null ? '' : String(row.value)
                }))
                .filter((row) => row.key);
        }
        if (normalizedType === 'ImageMerge' || normalizedType === 'TextMerge') {
            nodeData.data.inputCount = Math.max(1, parseInt(effectiveRestoreData?.inputCount || '1', 10) || 1);
        }
        if (nodeData.isSucceeded) el.classList.add('completed');
        if (normalizedType === 'TextChat' && nodeData.executionMode === NODE_EXECUTION_MODES.FREEZE) {
            nodeData.data.fixed = true;
        }
        syncNodeExecutionModeDom(nodeData);
        if (!registered) {
            nodeData.unavailableRecord = structuredClone(restoreData);
            const body = el.querySelector('.node-body');
            body.textContent = '当前版本不能运行此节点。原参数和连线会随工作流导出。';
            const field = ['prompt', 'text'].find(key => typeof restoreData[key] === 'string');
            if (field) {
                const input = documentRef.createElement('textarea');
                input.value = restoreData[field];
                input.setAttribute('aria-label', field === 'prompt' ? '提示词' : '文本');
                input.addEventListener('input', () => {
                    nodeData.unavailableRecord[field] = input.value;
                    scheduleSave();
                });
                body.append(input);
            }
        }
        state.nodes.set(id, nodeData);
        if (audioCopy) nodeData.data.audioAssetKey = audioCopy;
        if (videoCopy) nodeData.data.videoAssetKey = videoCopy;
        if (originalFile) {
            nodeData.importMode = 'original';
            nodeData.fileImport = effectiveRestoreData.fileImport;
        }
        if (observeFileImports) bindVisibleFileImportNode(nodeData);
        el.addEventListener('load', (event) => {
            if (event.target?.tagName === 'IMG' && !isPendingImagePreview(event.target)) {
                if (normalizedType === 'ImageImport' && nodeData.importMode === 'url') return;
                scheduleEnsureNodeContentVisible(id, restoreLayoutOptions);
            }
        }, true);
        bindNodeSizeObserver(nodeData);

        const restoreImages = restoreData && !originalFile && !videoCopy && !audioCopy && definitionHasCapability(config, NODE_CAPABILITIES.IMAGE_RESTORE)
            && !isPreviousTransientImageGenerate;
        if (restoreImages || hasLegacyImageGenerateAsset) {
            enqueueImageRestoreTask(async () => {
                if (!state.nodes.has(id) || state.nodes.get(id) !== nodeData) return;
                const isImportUrlMode = normalizedType === 'ImageImport' && nodeData.importMode === 'url';
                const previewThumbnail = getNodePersistedPreviewThumbnail(nodeData, effectiveRestoreData);
                const canUseThumbnailOnly = Boolean(
                    previewThumbnail
                    && (nodeData.data?.imageAssetReady === true || nodeData.data?.imageMemoryReleased === true)
                    && !hasLegacyImageGenerateAsset
                    && (normalizedType === 'ImageGenerate'
                        || normalizedType === 'ImageResize'
                        || normalizedType === 'ImageCompare'
                        || normalizedType === 'ColorReset'
                        || (normalizedType === 'ImageImport' && !isImportUrlMode))
                );
                console.info('[media-restore]', {
                    nodeId: id,
                    type: normalizedType,
                    hasInitialData: !!(effectiveRestoreData && effectiveRestoreData.imageData),
                    restoredImages: restoredImages.length,
                    hasPreviewThumbnail: !!previewThumbnail,
                    imageAssetReady: nodeData.data?.imageAssetReady === true,
                    imageMemoryReleased: nodeData.data?.imageMemoryReleased === true,
                    canUseThumbnailOnly
                });
                if (canUseThumbnailOnly) {
                    if (canUseThumbnailOnly) {
                        renderRecoverableNodePreviewThumbnail(normalizedType, id, nodeData, previewThumbnail, effectiveRestoreData);
                        onConnectionsChanged();
                    }
                    scheduleNodeContentVisibleChecks(id, restoreLayoutOptions);
                    return;
                }
                if (!hasLegacyImageGenerateAsset && nodeData.data?.imageMemoryReleased === true && nodeData.data?.imageAssetKey) {
                    scheduleNodeContentVisibleChecks(id, restoreLayoutOptions);
                    return;
                }
                const hasInitialData = !!(effectiveRestoreData && effectiveRestoreData.imageData);
                const hasInitialImageList = restoredImages.length > 0;
                const imageImportAssetKey = normalizedType === 'ImageImport' ? (nodeData.imageImportAssetKey || effectiveRestoreData?.imageImportAssetKey || '') : '';
                const recoverableImageAssetKey = (isRecoverableImageAssetNodeType(normalizedType) || hasLegacyImageGenerateAsset)
                    ? (nodeData.data?.imageAssetKey || effectiveRestoreData?.imageAssetKey || effectiveRestoreData?.id || '')
                    : '';
                const canonicalImageAssetKey = isCanonicalImageNodeType(normalizedType) ? recoverableImageAssetKey : '';
                const canonicalImageCount = Math.max(0, parseInt(nodeData.data?.imageCount || effectiveRestoreData?.imageCount || '0', 10) || 0);
                const shouldRestoreCanonicalBatch = isCanonicalImageNodeType(normalizedType)
                    && !hasInitialImageList
                    && (!hasInitialData || canonicalImageCount > 0)
                    && !!canonicalImageAssetKey;
                const shouldRestoreRecoverableAsset = !isCanonicalImageNodeType(normalizedType)
                    && !!recoverableImageAssetKey
                    && !hasInitialImageList
                    && !hasInitialData;
                const storedImageAssetKey = shouldRestoreCanonicalBatch
                    ? canonicalImageAssetKey
                    : (shouldRestoreRecoverableAsset ? recoverableImageAssetKey : '');
                const storedImages = restoredMediaAssetKeys.length > 0
                    ? (await Promise.all(restoredMediaAssetKeys.map((key) => getImageAsset(key)))).filter(Boolean)
                    : (isImportUrlMode || imageImportAssetKey || !storedImageAssetKey
                        ? []
                        : await getImageAssetList(storedImageAssetKey));
                if (!state.nodes.has(id) || state.nodes.get(id) !== nodeData) return;
                const sourceImages = hasInitialImageList ? restoredImages : storedImages;
                if (sourceImages.length > 0) {
                    if (isCanonicalImageNodeType(normalizedType)) {
                        const assetKey = restoredMediaAssetKeys[0] || canonicalImageAssetKey || id;
                        const currentIndex = isDisplayImageNodeType(normalizedType) || hasSavedGeneratedPreviewIndex
                            ? Math.max(0, Math.min(
                                (normalizedType === 'ImageMerge' || hasSavedGeneratedPreviewIndex ? Math.max(sourceImages.length, restoredMediaAssetKeys.length, canonicalImageCount) : sourceImages.length) - 1,
                                Number.isFinite(nodeData.imagePreviewIndex) ? nodeData.imagePreviewIndex : 0
                            ))
                            : sourceImages.length - 1;
                        setCanonicalImageOutput(nodeData, sourceImages, {
                            currentIndex,
                            assetKey,
                            imageCount: Math.max(sourceImages.length, canonicalImageCount),
                            assetReady: storedImages.length > 0 || effectiveRestoreData?.imageAssetReady === true ? true : undefined,
                            hydratedAt: storedImages.length > 0 ? Date.now() : (effectiveRestoreData?.imageHydratedAt || undefined)
                        });
                        if (normalizedType === 'ImageMerge') nodeData.imagePreviewIndex = currentIndex;
                        if (hasSavedGeneratedPreviewIndex) nodeData.imagePreviewIndex = currentIndex;
                    } else {
                        nodeData.data.images = sourceImages.slice();
                        nodeData.imageDataList = sourceImages.slice();
                        nodeData.data.image = sourceImages[sourceImages.length - 1];
                        nodeData.imageData = nodeData.data.image;
                    }
                }
                if (normalizedType === 'ImageGenerate' && sourceImages.length > 0) {
                    nodeData.generationCompletedCount = sourceImages.length;
                }
                // Older workflows used their persisted node ID as an asset key.
                // An Agent-created node may have initial parameters but has no such ID yet.
                const fallbackAssetKey = recoverableImageAssetKey || effectiveRestoreData?.id;
                const data = isImportUrlMode
                    ? null
                        : (imageImportAssetKey
                            ? await getImageAsset(imageImportAssetKey)
                            : (hasInitialData
                                ? effectiveRestoreData.imageData
                                : (sourceImages[0] || (fallbackAssetKey ? await getImageAsset(fallbackAssetKey) : null))));

                if (!state.nodes.has(id) || state.nodes.get(id) !== nodeData) return;

                if (isImportUrlMode && nodeData.imageUrl) {
                    nodeData.imageData = null;
                    nodeData.data.image = nodeData.imageUrl;
                    const urlInput = el.querySelector(`#${id}-url-input`);
                    if (urlInput) urlInput.value = nodeData.imageUrl;
                    onConnectionsChanged();
                    scheduleNodeContentVisibleChecks(id, restoreLayoutOptions);
                    return;
                }

                if (data) {
                    if (normalizedType === 'ImageImport' && hasInitialData && !imageImportAssetKey && persistInlineImageImport) {
                        await persistInlineImageImport(id, data);
                        if (state.nodes.get(id) !== nodeData) return;
                    }
                    console.info('[media-restore-render]', {
                        nodeId: id,
                        type: normalizedType,
                        dataLength: typeof data === 'string' ? data.length : 0,
                        sourceImages: sourceImages.length,
                        imageImportAssetKey: !!imageImportAssetKey,
                        recoverableImageAssetKey: recoverableImageAssetKey || '',
                        canonicalImageAssetKey: canonicalImageAssetKey || ''
                    });
                    if (!isCanonicalImageNodeType(normalizedType)) {
                        nodeData.imageData = data;
                        nodeData.data.image = data;
                    }

                    if (normalizedType === 'ImageImport') {
                        const dropZone = el.querySelector(`#${id}-drop`);
                        if (typeof renderImageImportUploadState === 'function') {
                            renderImageImportUploadState(id, data);
                        } else if (dropZone) {
                            dropZone.classList.add('has-image');
                            dropZone.innerHTML = `<img src="${data}" alt="已导入图片" draggable="false" style="pointer-events: none;" />`;
                        }
                        updateResolutionBadgeSoon(id, data);
                        onConnectionsChanged();
                    } else if (normalizedType === 'ImageMerge') {
                        renderImageMergePreview?.(id, getCanonicalImageList(nodeData));
                        onConnectionsChanged();
                    } else if (normalizedType === 'ImagePreview') {
                        if (typeof renderImagePreviewImage === 'function') {
                            const previewImages = getCanonicalImageList(nodeData, { includeResizePreview: false });
                            renderImagePreviewImage(id, previewImages.length > 0 ? previewImages : data);
                        }
                        const controls = nodeData.parameterRoot?.querySelector('.image-preview-tools') || el.querySelector(`#${id}-controls`);
                        if (controls) controls.style.display = 'flex';
                        updateResolutionBadgeSoon(id, data);
                        onConnectionsChanged();
                    } else if (normalizedType === 'ImageSave' && nodeData.data.video?.url && !data) {
                        const savePreview = el.querySelector(`#${id}-save-preview`);
                        if (typeof renderImageSavePreview === 'function') renderImageSavePreview(id, getCanonicalImageList(nodeData));
                        else if (savePreview) {
                            savePreview.classList.remove('has-multiple-images');
                            savePreview.dataset.saveMode = 'video';
                            savePreview.innerHTML = `<video src="${nodeData.data.video.url}" controls preload="metadata" playsinline style="width:100%;height:100%;object-fit:contain;border-radius:12px;background:rgba(0,0,0,0.08);"></video>`;
                        }
                        const manualSaveBtn = el.querySelector(`#${id}-manual-save`) || nodeData.parameterRoot?.querySelector(`#${id}-manual-save`);
                        const viewFullBtn = el.querySelector(`#${id}-view-full`) || nodeData.parameterRoot?.querySelector(`#${id}-view-full`);
                        if (manualSaveBtn) manualSaveBtn.disabled = false;
                        if (viewFullBtn) viewFullBtn.disabled = false;
                        onConnectionsChanged();
                    } else if (normalizedType === 'ImageSave') {
                        if (typeof renderImageSavePreview === 'function') {
                            const saveImages = getCanonicalImageList(nodeData, { includeResizePreview: false });
                            renderImageSavePreview(id, saveImages.length > 0 ? saveImages : data);
                        }
                        const manualSaveBtn = el.querySelector(`#${id}-manual-save`) || nodeData.parameterRoot?.querySelector(`#${id}-manual-save`);
                        const viewFullBtn = el.querySelector(`#${id}-view-full`) || nodeData.parameterRoot?.querySelector(`#${id}-view-full`);
                        if (manualSaveBtn) manualSaveBtn.disabled = false;
                        if (viewFullBtn) viewFullBtn.disabled = false;
                        updateResolutionBadgeSoon(id, data);
                        onConnectionsChanged();
                    } else if (normalizedType === 'ImageResize') {
                        restoreImageResizePreview(id, data, {
                            outputWidth: effectiveRestoreData?.outputWidth || 0,
                            outputHeight: effectiveRestoreData?.outputHeight || 0,
                            outputQuality: effectiveRestoreData?.outputQuality || null,
                            estimatedBytes: effectiveRestoreData?.estimatedBytes || null
                        });
                        if (nodeData.data?.imagePreviewThumbnail !== data) {
                            nodeData.data.imagePreviewThumbnail = data;
                        }
                        onConnectionsChanged();
                    } else if (normalizedType === 'ColorReset') {
                        restoreColorResetPreview(id, data, effectiveRestoreData || {});
                        nodeData.data.imagePreviewThumbnail = data;
                        onConnectionsChanged();
                    } else if (normalizedType === 'ImageCompare') {
                        const restoredCompareA = nodeData.compareImageA || null;
                        const restoredCompareB = nodeData.compareImageB || data;
                        nodeData.compareImageB = restoredCompareB;
                        nodeData.data.compareImageB = restoredCompareB;
                        if (restoredCompareA) nodeData.data.compareImageA = restoredCompareA;
                        if (nodeData.data?.imagePreviewThumbnail !== restoredCompareB) {
                            nodeData.data.imagePreviewThumbnail = restoredCompareB;
                        }
                        const compareContainer = el.querySelector(`#${id}-compare`);
                        if (typeof renderImageComparePreview === 'function') {
                            renderImageComparePreview(id, restoredCompareA, restoredCompareB);
                        } else if (compareContainer) {
                            compareContainer.classList.add('has-images');
                            compareContainer.innerHTML = `<img class="image-compare-img image-compare-b" src="${restoredCompareB}" alt="B 输入图片" draggable="false" />`;
                        }
                        updateResolutionBadgeSoon(id, restoredCompareB);
                        onConnectionsChanged();
                    }
                    scheduleNodeContentVisibleChecks(id, restoreLayoutOptions);
                }
                syncNodeFreezeButton(nodeData);
            }, { nodeId: id });
        }

        try {
            bindNodeInteractions({ id, type: normalizedType, el });
        } catch (error) {
            el.remove();
            state.nodes.delete(id);
            if (!silent) showToast(`初始化节点失败：${error.message || error}`, 'error', 5000);
            return null;
        }
        scheduleNodeContentVisibleChecks(id, restoreLayoutOptions);

        if (!restoreData && !silent) showToast(`已添加「${config.title}」节点`, 'success');
        if (!restoreData) scheduleSave();
        return id;
    }

    function createConnectionId() {
        return 'c_' + Math.random().toString(36).substr(2, 9);
    }

    function getPortDataType(nodeId, portName, direction) {
        const node = state.nodes.get(nodeId);
        const port = node?.el?.querySelector(`.node-port[data-port="${portName}"][data-direction="${direction}"]`);
        return port?.dataset?.type || '';
    }

    function getConnectionDataType(connection) {
        return connection.type ||
            getPortDataType(connection.from.nodeId, connection.from.port, 'output') ||
            getPortDataType(connection.to.nodeId, connection.to.port, 'input') ||
            '';
    }

    function buildPreservedConnections(idsToRemove) {
        const removeSet = new Set(idsToRemove);
        const candidates = [];
        const original = state.connections.slice();
        const incoming = new Map();
        for (const id of idsToRemove) {
            const node = state.nodes.get(id);
            const ports = Array.from(node?.el?.querySelectorAll('.node-port[data-direction="input"]') || []).map(port => port.dataset.port);
            const links = orderInputConnections(node?.type, original.filter(link => link.to.nodeId === id));
            incoming.set(id, links.sort((left, right) => ports.indexOf(left.to.port) - ports.indexOf(right.to.port)));
        }
        function sources(id, type, visited = new Set()) {
            if (visited.has(id)) return [];
            const nextVisited = new Set([...visited, id]);
            return (incoming.get(id) || []).flatMap(link => {
                if (getConnectionDataType(link) !== type) return [];
                return removeSet.has(link.from.nodeId)
                    ? sources(link.from.nodeId, type, nextVisited)
                    : [{ ...link.from }];
            });
        }
        original.filter(link => removeSet.has(link.from.nodeId) && !removeSet.has(link.to.nodeId)).forEach(link => {
            const type = getConnectionDataType(link);
            if (!type) return;
            sources(link.from.nodeId, type).forEach(from => {
                if (from.nodeId === link.to.nodeId) return;
                candidates.push({ from, to: { ...link.to }, type, order: link.order, replaces: link.id,
                    ...(link.to.port === 'mask' ? { maskConsumption: link.maskConsumption === 'single' ? 'single' : 'legacy-first' } : {}) });
            });
        });
        return { candidates, original };
    }

    function appendPreservedConnections(plan) {
        if (!plan) return 0;
        const beforeIds = new Set(state.connections.map(link => link.id));
        const result = appendMappedConnectionSnapshots({
            state, idMap: new Map([...state.nodes.keys()].map(id => [id, id])), internalConnections: plan.candidates
        });
        const added = state.connections.filter(link => !beforeIds.has(link.id));
        const affected = new Map();
        added.forEach(link => {
            const node = state.nodes.get(link.to.nodeId);
            const multiple = getGenerationNodeInputConnectionPolicy(node, link.to.port)?.multiple ?? isMultiConnectionInput(node?.type, link.to.port);
            if (multiple) affected.set(`${link.to.nodeId}\0${link.to.port}`, link.to);
        });
        affected.forEach(to => {
            const original = orderInputConnections(state.nodes.get(to.nodeId)?.type, plan.original.filter(link => link.to.nodeId === to.nodeId && link.to.port === to.port));
            const sequence = [];
            const seen = new Set();
            original.forEach(link => {
                const surviving = state.connections.find(current => current.id === link.id);
                const replacements = surviving ? [surviving] : plan.candidates.filter(candidate => candidate.replaces === link.id).flatMap(candidate => (
                    added.filter(current => current.from.nodeId === candidate.from.nodeId && current.from.port === candidate.from.port && current.to.nodeId === candidate.to.nodeId && current.to.port === candidate.to.port)
                ));
                replacements.forEach(current => {
                    if (!seen.has(current.id)) { seen.add(current.id); sequence.push(current); }
                });
            });
            sequence.forEach((link, order) => { link.order = order; });
        });
        return result.added;
    }

    function canPreserveConnections(plan, removedIds) {
        const removed = new Set(removedIds);
        const projected = { ...state, connections: state.connections.filter(link => !removed.has(link.from.nodeId) && !removed.has(link.to.nodeId)) };
        const keyOf = link => JSON.stringify([link.from.nodeId, link.from.port, link.to.nodeId, link.to.port]);
        const seen = new Set(projected.connections.map(keyOf));
        const candidates = plan.candidates.filter(link => {
            const key = keyOf(link);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        return appendMappedConnectionSnapshots({
            state: projected, idMap: new Map([...state.nodes.keys()].map(id => [id, id])), internalConnections: candidates,
            validateUniversalInputs: true
        }).skipped === 0;
    }

    function detachNodesFromConnections(idsToDetach, options = {}) {
        const ids = Array.from(new Set(Array.isArray(idsToDetach) ? idsToDetach : [idsToDetach]))
            .filter((nid) => state.nodes.has(nid));
        if (!ids.length) return { changed: false, removedConnectionCount: 0, preservedConnectionCount: 0 };
        if (ids.some((nid) => hasRunningConnectionEndpoint(nid))) {
            if (options.showToast !== false) {
                showToast('节点正在运行，暂不能修改连线', 'warning');
            }
            return { changed: false, removedConnectionCount: 0, preservedConnectionCount: 0 };
        }

        const detachSet = new Set(ids);
        const preservedConnectionCandidates = buildPreservedConnections(ids);
        if (!canPreserveConnections(preservedConnectionCandidates, ids)) {
            if (options.showToast !== false) showToast('无法完整保留连线，端口不兼容或连接数已满，未摘取节点', 'warning');
            return { changed: false, removedConnectionCount: 0, preservedConnectionCount: 0 };
        }
        const before = state.connections.length;
        state.connections = state.connections.filter((connection) => (
            !detachSet.has(connection.from.nodeId) &&
            !detachSet.has(connection.to.nodeId)
        ));

        const removedConnectionCount = before - state.connections.length;
        const preservedConnectionCount = appendPreservedConnections(preservedConnectionCandidates);
        const changed = removedConnectionCount > 0 || preservedConnectionCount > 0;

        if (!changed) return { changed: false, removedConnectionCount, preservedConnectionCount };

        updateAllConnections();
        updatePortStyles();
        onConnectionsChanged();
        if (options.save !== false) scheduleSave();
        if (options.showToast !== false) {
            showToast(preservedConnectionCount > 0
                ? `节点已摘取，已保留 ${preservedConnectionCount} 条连线`
                : '节点已从连线中摘取', 'info');
        }

        return { changed, removedConnectionCount, preservedConnectionCount };
    }

    async function removeNode(id, options = {}) {
        const selectedIds = !options.onlyId && state.selectedNodes.has(id) ? Array.from(state.selectedNodes) : [id];
        const lockedIds = selectedIds.filter((nid) => hasRunningConnectionEndpoint(nid));
        const idsToRemove = selectedIds.filter((nid) => !hasRunningConnectionEndpoint(nid));
        if (lockedIds.length > 0) {
            showToast(lockedIds.length > 1 ? `有 ${lockedIds.length} 个节点正在运行，暂不能删除` : '节点正在运行，暂不能删除', 'warning');
        }
        if (idsToRemove.length === 0) return;
        const preservedConnectionCandidates = options.preserveConnections
            ? buildPreservedConnections(idsToRemove)
            : null;
        if (preservedConnectionCandidates && !canPreserveConnections(preservedConnectionCandidates, idsToRemove)) {
            showToast('无法完整保留连线，端口不兼容或连接数已满，未删除节点', 'warning');
            return;
        }
        if (!options.skipHistory) pushHistory();
        let removedConnections = false;
        const removedIds = [];
        idsToRemove.forEach((nid) => {
            const node = state.nodes.get(nid);
            if (!node) return;
            const before = state.connections.length;
            state.connections = state.connections.filter((connection) => connection.from.nodeId !== nid && connection.to.nodeId !== nid);
            if (state.connections.length !== before) removedConnections = true;
            rememberRemovedNodeMedia(node);
            cleanupElementResources(node.el);
            disconnectNodeSizeObserver(node);
            node.el.dispatchEvent?.(new Event('canvas-node-removing', { bubbles: true }));
            node.el.remove();
            state.nodes.delete(nid);
            removedIds.push(nid);
            selectionApi.removeFromSelection(nid, { notify: false });
        });
        const preservedConnectionCount = appendPreservedConnections(preservedConnectionCandidates);
        // An atomic Agent batch publishes reference removal only after its save
        // commits, so a failed batch can restore the graph without pruning chat.
        if (removedIds.length && options.notifyReferences !== false) onNodesRemoved(removedIds);
        if (preservedConnectionCount > 0) removedConnections = true;
        updateAllConnections();
        updatePortStyles();
        if (removedConnections) onConnectionsChanged();
        if (options.showToast !== false) {
            if (preservedConnectionCount > 0) {
                showToast(idsToRemove.length > 1
                    ? `已删除 ${idsToRemove.length} 个节点，已保留 ${preservedConnectionCount} 条连线`
                    : '节点已删除，连线已保留', 'info');
            } else {
                showToast(idsToRemove.length > 1 ? `已删除 ${idsToRemove.length} 个节点` : '节点已删除', 'info');
            }
        }
        scheduleSave();
        if (getCacheSidebarActive()) {
            updateCacheUsage();
        }
        if (state.activeNodeId && !state.nodes.has(state.activeNodeId)) {
            state.activeNodeId = state.selectedNodes.size === 1
                ? Array.from(state.selectedNodes)[0]
                : null;
        }
        refreshNodeRelationCache();
    }

    function selectNode(id, isMulti) {
        const el = state.nodes.get(id)?.el;
        const willSelect = !isMulti || !state.selectedNodes.has(id);
        // Move first so Chromium invalidates descendant styles for .selected in the final DOM position.
        if (willSelect && el && el.parentElement === nodesLayer && el !== nodesLayer.lastElementChild) {
            if (nodesLayer.moveBefore) {
                nodesLayer.moveBefore(el, null);
            } else {
                const views = Array.from(el.querySelectorAll(`textarea, ${NODE_SCROLLABLE_RESULT_SELECTOR}`),
                    element => ({ element, top: element.scrollTop, left: element.scrollLeft }));
                const focused = el.contains(documentRef.activeElement) ? documentRef.activeElement : null;
                nodesLayer.appendChild(el);
                focused?.focus({ preventScroll: true });
                for (const { element, top, left } of views) {
                    element.scrollTop = top;
                    element.scrollLeft = left;
                }
            }
        }
        const result = selectionApi.selectNode(id, { isMulti });
        if (result.added) {
            state.activeNodeId = id;
            scheduleSave({ dirty: false });
        }
        refreshNodeRelationCache();
        return result;
    }

    function getRelationAnchorNodeId() {
        if (state.selectedNodes.size === 1) {
            const selectedNodeId = Array.from(state.selectedNodes)[0];
            if (state.nodes.has(selectedNodeId)) return selectedNodeId;
        }
        if (state.activeNodeId && state.nodes.has(state.activeNodeId)) {
            return state.activeNodeId;
        }
        return null;
    }

    function refreshNodeRelationCache() {
        const anchorNodeId = getRelationAnchorNodeId();
        if (!anchorNodeId) {
            state.activeNodeRelationCache = {
                anchorNodeId: null,
                incomingNodeIds: [],
                outgoingNodeIds: [],
                incomingConnectionIds: [],
                outgoingConnectionIds: [],
                updatedAt: Date.now()
            };
            return state.activeNodeRelationCache;
        }

        const incomingNodeIds = [];
        const outgoingNodeIds = [];
        const incomingConnectionIds = [];
        const outgoingConnectionIds = [];

        state.connections.forEach((connection) => {
            if (connection?.to?.nodeId === anchorNodeId) {
                incomingNodeIds.push(connection.from.nodeId);
                incomingConnectionIds.push(connection.id);
            }
            if (connection?.from?.nodeId === anchorNodeId) {
                outgoingNodeIds.push(connection.to.nodeId);
                outgoingConnectionIds.push(connection.id);
            }
        });

        state.activeNodeId = anchorNodeId;
        state.activeNodeRelationCache = {
            anchorNodeId,
            incomingNodeIds,
            outgoingNodeIds,
            incomingConnectionIds,
            outgoingConnectionIds,
            updatedAt: Date.now()
        };
        return state.activeNodeRelationCache;
    }

    function syncNodeExecutionModeDom(node) {
        if (!node?.el) return;
        const mode = getNodeExecutionMode(node);
        node.executionMode = mode;
        node.enabled = mode !== NODE_EXECUTION_MODES.DISABLED;
        node.el.dataset.executionMode = mode;
        node.el.classList.toggle('disabled', mode === NODE_EXECUTION_MODES.DISABLED);
        node.el.classList.toggle('bypassed', mode === NODE_EXECUTION_MODES.BYPASS);
        node.el.classList.toggle('frozen', mode === NODE_EXECUTION_MODES.FREEZE);

        const disableBtn = node.el.querySelector('.node-bypass-btn');
        if (disableBtn) {
            const isDisabled = mode === NODE_EXECUTION_MODES.DISABLED;
            disableBtn.classList.toggle('is-active', isDisabled);
            disableBtn.setAttribute('aria-pressed', String(isDisabled));
            disableBtn.title = isDisabled ? '启用节点 (M/D)' : '停用节点 (M/D)';
        }
        const bypassBtn = node.el.querySelector('.node-mode-bypass-btn');
        if (bypassBtn) {
            const supported = supportsNodeBypass(node.type);
            const isBypassed = mode === NODE_EXECUTION_MODES.BYPASS;
            bypassBtn.disabled = !supported;
            bypassBtn.classList.toggle('is-active', isBypassed);
            bypassBtn.setAttribute('aria-pressed', String(isBypassed));
            bypassBtn.title = supported
                ? (isBypassed ? '取消跳过 (B)' : '跳过节点 (B)')
                : '该节点不支持跳过，请改用「停用」';
        }
        syncNodeFreezeButton(node);
        if (node.type === 'TextChat' && mode === NODE_EXECUTION_MODES.FREEZE) {
            node.data = node.data || {};
            node.data.fixed = true;
            const fixedToggle = documentRef.getElementById(`${node.id}-fixed`);
            if (fixedToggle && !fixedToggle.checked) {
                fixedToggle.checked = true;
            }
        }
    }

    function setNodesExecutionMode(nodeIds, targetMode, { inBatch = false, silent = false } = {}) {
        if (!nodeIds || nodeIds.length === 0) return { updated: 0, skipped: 0 };
        const uniqueIds = Array.from(new Set(nodeIds));
        const runningIds = uniqueIds.filter(nid => isNodeRunning(nid));
        const candidates = uniqueIds
            .filter(nid => !isNodeRunning(nid))
            .map(nid => state.nodes.get(nid))
            .filter(Boolean);

        if (runningIds.length > 0 && !silent) {
            showToast(runningIds.length > 1
                ? `有 ${runningIds.length} 个节点正在运行，暂不能切换执行状态`
                : '节点正在运行，暂不能切换执行状态', 'warning');
        }
        if (!candidates.length) return { updated: 0, skipped: runningIds.length };

        const eligible = [];
        const skippedReasons = [];
        for (const node of candidates) {
            const currentMode = getNodeExecutionMode(node);
            if (currentMode === targetMode) {
                eligible.push(node);
                continue;
            }
            if (targetMode === NODE_EXECUTION_MODES.BYPASS) {
                const check = canEnableNodeBypass(node);
                if (!check.ok) {
                    skippedReasons.push(check.reason);
                    continue;
                }
            } else if (targetMode === NODE_EXECUTION_MODES.FREEZE) {
                const check = canEnableNodeFreeze(node);
                if (!check.ok) {
                    skippedReasons.push(check.reason);
                    continue;
                }
            }
            eligible.push(node);
        }

        const skippedCount = skippedReasons.length + runningIds.length;
        if (!eligible.length) {
            if (!silent && skippedReasons.length > 0) {
                showToast(candidates.length === 1 ? skippedReasons[0] : `无可切换的节点（${skippedReasons[0]}）`, 'warning');
            }
            return { updated: 0, skipped: skippedCount };
        }

        const changed = eligible.filter(node => getNodeExecutionMode(node) !== targetMode);
        if (changed.length > 0 && !inBatch) {
            pushHistory();
        }

        for (const node of eligible) {
            applyNodeExecutionModeToObject(node, targetMode);
            syncNodeExecutionModeDom(node);
            if (targetMode === NODE_EXECUTION_MODES.ACTIVE) {
                node.el?.classList.remove('error', 'running');
                const timeBadge = documentRef.getElementById(`${node.id}-time`);
                if (timeBadge?.textContent === 'Skip') timeBadge.textContent = '';
            }
        }

        if (!inBatch) {
            if (!silent) {
                const labelMap = {
                    [NODE_EXECUTION_MODES.ACTIVE]: '已恢复正常',
                    [NODE_EXECUTION_MODES.DISABLED]: '已停用',
                    [NODE_EXECUTION_MODES.BYPASS]: '已跳过',
                    [NODE_EXECUTION_MODES.FREEZE]: '已锁定结果'
                };
                const actionText = labelMap[targetMode] || '已更新';
                const suffix = skippedReasons.length > 0 ? `（跳过 ${skippedReasons.length} 个不满足条件的节点）` : '';
                showToast(`${actionText} ${eligible.length} 个节点${suffix}`, skippedReasons.length > 0 ? 'warning' : 'info');
            }
            updateAllConnections();
            updatePortStyles();
            onConnectionsChanged();
            scheduleSave();
        }
        return { updated: eligible.length, skipped: skippedCount };
    }

    function toggleNodesExecutionMode(nodeIds, targetMode, referenceNodeId = null) {
        if (!nodeIds || nodeIds.length === 0) return { updated: 0, skipped: 0 };
        const editableIds = nodeIds.filter(nid => !isNodeRunning(nid) && state.nodes.has(nid));
        if (!editableIds.length) {
            showToast(nodeIds.length > 1 ? `有 ${nodeIds.length} 个节点正在运行，暂不能切换执行状态` : '节点正在运行，暂不能切换执行状态', 'warning');
            return { updated: 0, skipped: nodeIds.length };
        }
        const refId = (referenceNodeId && editableIds.includes(referenceNodeId)) ? referenceNodeId : editableIds[0];
        const refNode = state.nodes.get(refId);
        const refMode = getNodeExecutionMode(refNode);
        const nextMode = refMode === targetMode ? NODE_EXECUTION_MODES.ACTIVE : targetMode;
        return setNodesExecutionMode(nodeIds, nextMode);
    }

    function toggleNodesEnabled(nodeIds, referenceNodeId = null) {
        if (!nodeIds || nodeIds.length === 0) return;

        const lockedIds = nodeIds.filter((nid) => isNodeRunning(nid));
        const editableIds = nodeIds.filter((nid) => !isNodeRunning(nid));
        if (lockedIds.length > 0) {
            showToast(lockedIds.length > 1 ? `有 ${lockedIds.length} 个节点正在运行，暂不能启用或禁用` : '节点正在运行，暂不能启用或禁用', 'warning');
        }
        if (editableIds.length === 0) return;

        const refId = (referenceNodeId && !isNodeRunning(referenceNodeId)) ? referenceNodeId : editableIds[0];
        const refNode = state.nodes.get(refId);
        if (!refNode) return;

        const isCurrentlyDisabled = getNodeExecutionMode(refNode) === NODE_EXECUTION_MODES.DISABLED;
        setNodesExecutionMode(editableIds, isCurrentlyDisabled ? NODE_EXECUTION_MODES.ACTIVE : NODE_EXECUTION_MODES.DISABLED);
    }

    function setNodesEnabled(nodeIds, enabled, { inBatch = false } = {}) {
        const result = setNodesExecutionMode(
            nodeIds,
            enabled ? NODE_EXECUTION_MODES.ACTIVE : NODE_EXECUTION_MODES.DISABLED,
            { inBatch }
        );
        return result.updated > 0;
    }

    function renameNode(nodeId, nextTitle, { inBatch = false } = {}) {
        const nodeData = state.nodes.get(nodeId);
        if (!nodeData) return false;
        if (nodeData.isClone) {
            showToast('克隆节点的参数与标题由源节点同步，请先独立化后再重命名', 'warning');
            return false;
        }
        if (isNodeRunning(nodeId)) {
            showToast('节点正在运行，暂不能重命名', 'warning');
            return false;
        }

        const customTitle = normalizeCustomNodeTitle(nextTitle);
        if (customTitle === (nodeData.customTitle || '')) return false;

        if (!inBatch) pushHistory();
        if (customTitle) {
            nodeData.customTitle = customTitle;
            nodeData.data.customTitle = customTitle;
        } else {
            delete nodeData.customTitle;
            delete nodeData.data.customTitle;
        }
        applyNodeTitle(nodeData);
        state.nodes.forEach((candidate) => {
            if (candidate?.isClone === true && candidate.cloneSourceId === nodeId) {
                candidate.customTitle = nodeData.customTitle || '';
                applyNodeTitle(candidate);
            }
        });
        scheduleEnsureNodeContentVisible(nodeId, { save: false });
        connectionProjection?.nodeGeometryChanged(nodeId);
        if (!inBatch) {
            scheduleSave();
            showToast(customTitle ? `节点已重命名为「${customTitle}」` : '节点名称已还原', 'success');
        }
        return true;
    }

    function appendIncomingConnectionsToClone(sourceNodeId, cloneNodeId) {
        const incomingConnections = state.connections.filter((connection) => (
            connection?.to?.nodeId === sourceNodeId &&
            connection?.from?.nodeId &&
            connection?.from?.port &&
            connection?.to?.port
        ));

        const workflowId = getActiveWorkflowId();
        return appendMappedConnectionSnapshots({
            state,
            idMap: new Map([[sourceNodeId, cloneNodeId]]),
            externalConnections: incomingConnections,
            includeExternalConnections: true,
            remapPromptMentions: { fromWorkflowId: workflowId, toWorkflowId: workflowId }
        }).added;
    }

    function cloneNode(sourceNodeId, count = 1, options = {}) {
        const sourceNode = state.nodes.get(sourceNodeId);
        if (!sourceNode) return null;
        if (sourceNode.isClone) {
            showToast('请从源节点创建克隆，或先独立化这个克隆节点', 'warning');
            return null;
        }
        if (typeof serializeOneNode !== 'function') {
            showToast('当前无法读取节点参数，克隆失败', 'error');
            return null;
        }

        const cloneCount = Math.max(1, Math.min(64, parseInt(count, 10) || 1));
        const includeUpstreamConnections = options?.includeUpstreamConnections === true;
        if (includeUpstreamConnections && state.connections.some(link => link.to.nodeId === sourceNodeId && isNodeRunning(link.from.nodeId))) {
            showToast('上游节点正在运行，暂不能携带上游连线克隆', 'warning');
            return null;
        }
        const snapshot = serializeOneNode(sourceNodeId);
        if (!snapshot) return null;
        if (sourceNode.type === 'ProductRetouch') delete snapshot.productRetouchAnalysis;
        const clonedExecutionMode = getExecutionModeForCopy(snapshot);
        snapshot.executionMode = clonedExecutionMode;
        snapshot.enabled = clonedExecutionMode !== NODE_EXECUTION_MODES.DISABLED;
        if (snapshot.type === 'TextChat') snapshot.fixed = clonedExecutionMode === NODE_EXECUTION_MODES.FREEZE;
        pushHistory();
        const newIds = [];
        let addedConnectionCount = 0;
        for (let index = 0; index < cloneCount; index += 1) {
            const offset = 36 * (index + 1);
            const newId = addNode(sourceNode.type, sourceNode.x + offset, sourceNode.y + offset, {
                ...snapshot,
                id: null,
                x: sourceNode.x + offset,
                y: sourceNode.y + offset,
                isClone: true,
                cloneSourceId: sourceNodeId
            }, true);
            if (newId) {
                newIds.push(newId);
                if (includeUpstreamConnections) {
                    addedConnectionCount += appendIncomingConnectionsToClone(sourceNodeId, newId);
                }
            }
        }
        if (!newIds.length) return null;

        selectionApi.setSelection(newIds);
        updateAllConnections();
        updatePortStyles();
        if (addedConnectionCount > 0) onConnectionsChanged();
        scheduleSave();
        showToast(cloneCount > 1 ? `已创建 ${newIds.length} 个克隆节点` : '已创建克隆节点', 'success');
        return cloneCount > 1 ? newIds : newIds[0];
    }

    function detachCloneNode(nodeId) {
        const nodeData = state.nodes.get(nodeId);
        if (!nodeData?.isClone) return false;
        if (isNodeRunning(nodeId)) {
            showToast('节点正在运行，暂不能独立化', 'warning');
            return false;
        }

        pushHistory();
        nodeData.isClone = false;
        nodeData.cloneSourceId = '';
        nodeData.data = clonePlainValue(nodeData.data || {});
        nodeData.el.classList.remove('node-clone');
        nodeData.el.removeAttribute('data-clone-source-id');
        nodeData.el.querySelector('.node-clone-badge')?.remove();
        const cloneLockedControls = new Set(nodeData.el.querySelectorAll('[data-clone-locked="1"], .clone-locked-control'));
        nodeData.parameterRoot?.querySelectorAll('[data-clone-locked="1"], .clone-locked-control').forEach(control => cloneLockedControls.add(control));
        cloneLockedControls.forEach((control) => {
            control.removeAttribute('data-clone-locked');
            if (control.tagName === 'TEXTAREA' || control.tagName === 'INPUT') control.readOnly = false;
            if (control.tagName === 'INPUT' || control.tagName === 'TEXTAREA' || control.tagName === 'SELECT' || control.tagName === 'BUTTON') control.disabled = false;
            control.classList.remove('clone-locked-control');
        });
        scheduleSave();
        showToast('克隆节点已独立化', 'success');
        return true;
    }

    documentRef.addEventListener?.(CANVAS_GEOMETRY_SETTLED_EVENT, scheduleDeferredGeometryFlush);

    return {
        fitNodeToContent,
        bindVisibleFileImportNode,
        getNodeMinimumSize,
        enforceNodeContentMinimum,
        flushDeferredGeometryWork,
        addNode,
        removeNode,
        detachNodesFromConnections,
        selectNode,
        refreshNodeRelationCache,
        toggleNodesEnabled,
        setNodesEnabled,
        setNodesExecutionMode,
        toggleNodesExecutionMode,
        syncNodeExecutionModeDom,
        renameNode,
        cloneNode,
        detachCloneNode,
        waitForImageRestores,
        cancelPendingImageRestores
    };
}
