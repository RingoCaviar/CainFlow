import { mountProviderPicker } from './provider-picker.js';
import { readImageGenerationSettings, switchImageGenerationDraft } from './image-generation-settings.js';
import { imageParameterConflicts } from '../features/execution/media-input-plan.js';
import { protocolCatalog, videoTemplate } from '../features/model-api/index.js';
import { imageVariantId } from '../features/execution/seedream.js';
import { bindVisualStyleNode } from './visual-style-view.js';
import { formatSystemPromptPreview } from './types/text-chat.js';
import { createThinkingControl } from '../features/execution/thinking-control.js';
import { bindTextNodeReader } from './text-node-reader.js';
import { bindTextNodeTools } from './text-node-tools.js';
import { createImageReferenceOverview } from './image-reference-overview.js';
import { readImagePromptSource, renderImagePromptSource } from './image-prompt-source.js';
import { createImageNodeResults } from './image-node-results.js';
import { renderImageNodeRunState } from './image-node-run-state.js';
import { bindNodeMediaAspect } from './node-media-aspect.js';
import { clearImageFirstRestoredSize } from './image-first-presentation.js';
import { normalizeProductRetouchSettings } from '../features/product-retouch/product-retouch-settings.js';
import { getThinkingCapability } from '../features/execution/thinking-config.js';
import { createSelectionApi } from '../canvas/selection.js';
import { notifyCanvasGeometrySettled } from '../canvas/canvas-geometry-settled.js';
/**
 * 负责把节点 DOM 与交互行为绑定起来，包括拖拽、输入监听、按钮操作和端口事件。
 */
import {
    VIDEO_ASPECT_OPTIONS,
    DOUBAO_VIDEO_RATIO_OPTIONS,
    DOUBAO_VIDEO_RESOLUTION_OPTIONS,
    getEffectiveProtocol,
    getGenerationInputProtocolId,
    getImageDraftProtocol,
    getImageResolutionOptionsForModel,
    getModelProviders,
    getResolvedProviderForModel,
    getResolvedProviderIdForModel,
    getVideoProtocolOptionMeta,
    validateModelImageSize
} from '../features/execution/provider-request-utils.js';
import { getImageAspectSelectState, imageSizeConflicts, normalizeImageSizeControls, resolveImageRequestSize, usesOpenAiImageSize } from '../features/execution/image-generation-size.js';
import { getOpenAiImageCapabilities } from '../features/execution/openai-image-capabilities.js';
import { getImageGenerateExtraProtocol, getImageParameterValues, isOpenAiImageOutputFieldActive, OPENAI_GIF_FRAME_FIELDS, showRetiredImageValue, supportsImageWebSearch, syncImageParameterControls } from './image-parameter-controls.js';
import { collectConnectionSnapshotsForNodes } from '../canvas/connection-copy-utils.js';
import { normalizeTextSplitDelimiter, splitTextForTextSplitNode } from '../core/common-utils.js';
import { getProtocol } from '../features/execution/protocols/index.js';
import { TtapiProtocol } from '../features/execution/protocols/ttapi.js';
import { TtapiOpenaiProtocol } from '../features/execution/protocols/ttapi-openai.js';
import { getProtocolParameterValues, renderProtocolParameters } from './protocol-ui-renderer.js';
import { resolveProtocolVariant } from '../features/execution/protocols/protocol-variant-resolver.js';
import { ARK_VIDEO_PROTOCOL_ID } from '../features/execution/protocols/video-protocol-compiler.js';
import { resolveDeclarativeProtocolVariant } from '../features/execution/protocols/declarative-protocol-schema.js';
import { bindProtocolNumberStepControls } from './protocol-event-binder.js';
import { bindMouseNodeRunCancelHold } from './node-run-cancel-hold.js';
import { isMultiConnectionInput, REFERENCE_IMAGE_NODE_TYPES } from './reference-image-ports.js';
import { describeVideoProtocolCard } from './video-protocol-card.js';
import {
    applyGenerationInputProjection,
    getProjectedInputValidationReason,
    resolveGenerationInputProjection
} from './generation-input-projection.js';
import { activateProtocolVariantDraft, getProtocolVariantDraftKey, saveProtocolVariantDraft } from './protocol-variant-drafts.js';
import { getPrimaryImageImportMediaAssetReference } from '../features/execution/execution-data-utils.js';
import { getSurfaceCoordinator } from '../features/ui/surface-coordinator.js';
import { getImageEditGuideLabel, isUniversalInputNode, resolveImageGenerationInputContract } from './universal-input-policy.js';
import { readImageSaveFilename } from './image-save-settings.js';
import { bindImageMentionPicker } from '../features/ui/image-mention-picker.js';
import {
    findPromptImageMentionUpstream, normalizePromptImageMentions, registerPromptImageMention, remapCopiedPromptImageMentions
} from './prompt-image-mentions.js';

const builtInImageProtocols = new Map([[TtapiProtocol.id, TtapiProtocol], [TtapiOpenaiProtocol.id, TtapiOpenaiProtocol]]);
const imageProtocolOutputFields = new Set(['background', 'output_format', 'output_compression', 'response_format', ...OPENAI_GIF_FRAME_FIELDS]);
const videoProtocolOutputFields = new Set(['duration', 'ratio', 'aspect_ratio', 'resolution', 'size', 'generate_audio', 'watermark', 'response_format', 'output_format', 'omni_reference_task_type']);

export function createNodeDomBindingsApi({
    state,
    selectionApi = createSelectionApi({ state }),
    canvasContainer,
    connectionsGroup,
    tempConnection,
    viewportApi,
    getPortPosition,
    getCachedOutputValue = (node, port) => node?.data?.[port],
    referenceImageCatalog = null,
    createReferenceThumbnail,
    readReferenceSourceImages,
    openReferencePreview,
    focusReferenceSource,
    getWorkflowId,
    moveReferenceSource,
    disconnectReferenceSource,
    prepareNodeContext = () => {},
    runToNode = () => {},
    openVideoRunScope = () => {},
    openNodeLog = () => {},
    createImageResultActions,
    extractResultImage,
    readResultAsset,
    createResultThumbnail,
    rememberResultThumbnail,
    pushHistory,
    pushNodeMoveHistory = () => { pushHistory(); return () => {}; },
    removeNode,
    selectNode,
    toggleNodesEnabled,
    toggleNodesExecutionMode = null,
    setNodesExecutionMode = null,
    cancelRunningNode = null,
    handleBatchConnectionNodeMouseDown = null,
    finishConnection,
    updateConnectionTargetFeedback = () => {},
    clearConnectionTargetFeedback = () => {},
    openKeyboardConnection = null,
    resumeVideoGeneration = async () => {},
    resumeImageGeneration = async () => {},
    setupImageImport,
    setupImageResize,
    setupColorReset,
    setupImageSave,
    setupImagePreview,
    setupImageCompare,
    setupImageMerge = () => {},
    setupCameraControlNode,
    copyToClipboard,
    showToast,
    scheduleSave,
    debounce,
    fitNodeToContent = () => {},
    enforceNodeContentMinimum = () => null,
    getNodeMinimumSizeFromLifecycle = null,
    updateAllConnections = () => {},
    updateDirtyConnections = null,
    scheduleConnectionRefresh = null,
    connectionProjection = null,
    invalidateNodePortCache = null,
    markNodeConnectionsDirty = null,
    updatePortStyles = () => {},
    onConnectionsChanged = () => {},
    onNodeBound = () => {},
    documentRef = document
}) {
    const surfaces = getSurfaceCoordinator(documentRef);
    const NODE_RESIZABLE_MEDIA_SELECTOR = '.file-drop-zone, .preview-container, .save-preview-container, .image-compare-container';
    const ZOOM_SETTLE_GUARD_MS = 220;
    const pendingConnectedInputLayoutFrames = new Map();
    const referencePromptBindings = new WeakMap();

    function bindReferencePrompt(node, input) {
        if (!referenceImageCatalog || !node || !input || node.isClone || referencePromptBindings.has(input)) return;
        const oldPlaceholder = input.getAttribute('placeholder');
        input.placeholder = oldPlaceholder ? `${oldPlaceholder} · @ 引用图片` : '@ 引用图片';
        const owner = () => input.closest('#image-parameter-panel, .node') || node.el;
        const picker = bindImageMentionPicker({
            input, surfaces, owner,
            getUpstream: () => referenceImageCatalog.getUpstream(node.id),
            getScene: () => referenceImageCatalog.getScene(),
            readThumbnail: candidate => referenceImageCatalog.readThumbnail(candidate),
            getMention(token) {
                const source = node.data?.imagePromptMentions?.find(record => record.token === token)?.source;
                if (source) return { ...source, mode: source.connectionId ? 'upstream' : 'scene' };
            },
            readMentionThumbnail(source) {
                if (state.nodes.get(node.id) !== node || (source.workflowId && source.workflowId !== getWorkflowId?.())) return '';
                const candidate = source.connectionId
                    ? findPromptImageMentionUpstream(source, referenceImageCatalog.getUpstream(node.id))
                    : source;
                return candidate ? referenceImageCatalog.readThumbnail(candidate) : '';
            },
            onSelect(candidate, range) {
                if (state.nodes.get(node.id) !== node || !range.isCurrent()) return null;
                const upstream = referenceImageCatalog.getUpstream(node.id);
                const current = range.mode === 'upstream' ? findPromptImageMentionUpstream(candidate, upstream) : candidate;
                if (!current) throw new Error('上游参考图已变化，请重新选择。');
                const source = current.sourceNodeId ? { ...current, workflowId: getWorkflowId?.() || '' } : current;
                const token = registerPromptImageMention(node, source, input.value, range, {
                    maxLength: input.maxLength, lastReferenceNumber: upstream.at(-1)?.referenceNumber
                });
                if (!token) showToast('提示词已达到长度上限。', 'warning');
                else queueMicrotask(() => { if (state.nodes.get(node.id) === node) scheduleSave(); });
                return token;
            }
        });
        referencePromptBindings.set(input, picker);
        return () => {
            picker.destroy();
            if (oldPlaceholder === null) input.removeAttribute('placeholder');
            else input.placeholder = oldPlaceholder;
            referencePromptBindings.delete(input);
        };
    }

    function bindProtocolReferencePrompts(id, container) {
        const node = state.nodes.get(id);
        container._referencePromptCleanup?.();
        const controls = container.querySelectorAll(`[data-protocol-prompt], [id="${id}-param-systemPrompt"]`);
        const cleanups = Array.from(controls, input => bindReferencePrompt(node, input)).filter(Boolean);
        container._referencePromptCleanup = () => cleanups.forEach(cleanup => cleanup());
    }
    const referenceOverview = createImageReferenceOverview({ state, documentRef, getCachedOutputValue,
        createThumbnail: createReferenceThumbnail, readSourceImages: readReferenceSourceImages,
        readAsset: readResultAsset,
        openPreview: openReferencePreview, focusNode: focusReferenceSource, getWorkflowId, showToast,
        moveSource: moveReferenceSource, disconnectSource: disconnectReferenceSource,
        toggleSourceEnabled: sourceId => {
            const source = state.nodes.get(sourceId);
            const endpoints = [sourceId, ...state.connections.filter(edge => edge.from.nodeId === sourceId).map(edge => edge.to.nodeId)];
            if (!source || state.canvasPlanApplying || state.historyTransitionInProgress || endpoints.some(isNodeRunning)) {
                showToast('来源或下游正在运行或修改，暂不能启停来源', 'warning'); return false;
            }
            pushHistory(); toggleNodesEnabled([sourceId], sourceId); return true;
        },
        onLayout: nodeId => {
            if (state.nodes.get(nodeId)?.type !== 'ECommerceImageSet') scheduleConnectedInputFieldLayout(nodeId);
        } });
    const nodeResults = createImageNodeResults({ state, documentRef, createActions: createImageResultActions, extractResultImage,
        readAsset: readResultAsset, readSourceImages: readReferenceSourceImages, createThumbnail: createResultThumbnail,
        rememberThumbnail: rememberResultThumbnail, scheduleSave, onLayout: scheduleConnectedInputFieldLayout, showToast });
    function getNodeParameterRoot(root) {
        const node = root?.id ? state.nodes.get(root.id) : null;
        return node?.el === root && node.parameterRoot !== root ? node.parameterRoot : null;
    }

    function queryNodeControl(root, selector) {
        const found = root.querySelector(selector);
        if (found) return found;
        const parameterRoot = getNodeParameterRoot(root);
        if (!parameterRoot) return null;
        return parameterRoot.matches?.(selector) ? parameterRoot : parameterRoot.querySelector(selector);
    }

    function queryNodeControls(root, selector) {
        const found = root.querySelectorAll(selector);
        const parameterRoot = getNodeParameterRoot(root);
        if (!parameterRoot) return found;
        const parameters = parameterRoot.querySelectorAll(selector);
        const roots = parameterRoot.matches?.(selector) ? [parameterRoot] : [];
        return [...new Set([...found, ...roots, ...parameters])];
    }

    function postponeZoomSettle() {
        state.zoomSettleBlockedUntil = Date.now() + ZOOM_SETTLE_GUARD_MS;
    }

    function lockZoomSettleForControl(control) {
        postponeZoomSettle();
        if (control?.tagName === 'SELECT') {
            state.zoomSettleControlLock = true;
        }
    }

    function flushPendingZoomVisualRefresh() {
        state.zoomSettleControlLock = false;
        if (!state.pendingZoomVisualRefresh) return;
        state.pendingZoomVisualRefresh = false;
        state.isInteracting = false;
        canvasContainer.classList.remove('is-zooming');
        documentRef.body.classList.remove('is-interacting');
        documentRef.getElementById('connections-group').classList.remove('is-interacting');
        notifyCanvasGeometrySettled(state, documentRef);
        viewportApi.updateCanvasTransform();
        const requestFrame = documentRef.defaultView?.requestAnimationFrame;
        if (typeof requestFrame === 'function') {
            requestFrame(() => viewportApi.refreshNodeTextRendering());
        } else {
            viewportApi.refreshNodeTextRendering();
        }
    }

    function hasPortConnection(nodeId, portName, direction) {
        if (!nodeId || !portName || !direction) return false;
        if (direction === 'input') {
            return state.connections.some((connection) => (
                connection.to.nodeId === nodeId &&
                connection.to.port === portName
            ));
        }
        if (direction === 'output') {
            return state.connections.some((connection) => (
                connection.from.nodeId === nodeId &&
                connection.from.port === portName
            ));
        }
        return false;
    }

    function refreshNodePortGeometry(nodeId, { force = false } = {}) {
        if (!force && connectionProjection) {
            connectionProjection.nodeGeometryChanged(nodeId);
            return;
        }
        if (typeof scheduleConnectionRefresh === 'function') {
            scheduleConnectionRefresh({
                nodeIds: nodeId,
                force,
                immediate: force,
                reason: 'node-topology-port-geometry'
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

    function refreshNodesPortGeometry(nodeIds = [], { force = false } = {}) {
        const ids = Array.from(new Set((Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(Boolean)));
        if (!force && connectionProjection) {
            connectionProjection.nodeGeometryChanged(ids);
            return;
        }
        if (typeof scheduleConnectionRefresh === 'function') {
            scheduleConnectionRefresh({
                nodeIds: ids,
                force,
                immediate: force,
                reason: 'nodes-topology-port-geometry'
            });
            return;
        }
        ids.forEach((nodeId) => {
            if (typeof invalidateNodePortCache === 'function') {
                invalidateNodePortCache(nodeId);
            } else if (typeof markNodeConnectionsDirty === 'function') {
                markNodeConnectionsDirty(nodeId);
            }
        });
        if (!force && typeof updateDirtyConnections === 'function') {
            updateDirtyConnections();
            return;
        }
        updateAllConnections();
    }

    function hasIncomingConnection(nodeId, portName) {
        if (!nodeId || !portName) return false;
        return state.connections.some((connection) => (
            connection.to.nodeId === nodeId &&
            connection.to.port === portName
        ));
    }

    function syncImagePromptSource(nodeId) {
        const node = state.nodes.get(nodeId);
        const field = node?.el ? queryNodeControl(node.el, `#${nodeId}-prompt-field`) : null;
        return field ? renderImagePromptSource(field, readImagePromptSource(state, nodeId, getCachedOutputValue)) : false;
    }

    function syncDependentPromptSources(sourceNodeId) {
        const targets = new Set(state.connections.filter(c => c.from.nodeId === sourceNodeId && c.to.port === 'prompt').map(c => c.to.nodeId));
        targets.forEach(syncConnectedInputFieldVisibility);
    }

    function scheduleConnectedInputFieldLayout(nodeId) {
        const view = documentRef.defaultView || window;
        if (pendingConnectedInputLayoutFrames.has(nodeId)) {
            return;
        }
        const requestFrame = view.requestAnimationFrame || ((callback) => view.setTimeout(callback, 16));
        const frameId = requestFrame(() => {
            pendingConnectedInputLayoutFrames.delete(nodeId);
            fitNodeToContent(nodeId, {
                allowShrink: true,
                preserveCurrentWidth: true,
                reason: 'element-resize'
            });
            connectionProjection?.nodeGeometryChanged(nodeId);
        });
        pendingConnectedInputLayoutFrames.set(nodeId, frameId);
    }

    function syncConnectedInputFieldVisibility(nodeId) {
        const node = state.nodes.get(nodeId);
        if (!node?.el) return false;
        let changed = false;
        if (REFERENCE_IMAGE_NODE_TYPES.has(node.type)) referenceOverview.render(nodeId);
        if (node.type === 'ImageGenerate') {
            updateImageGenerateMaskPortVisibility(nodeId);
            changed = syncImagePromptSource(nodeId) || changed;
            nodeResults.render(nodeId);
            renderImageNodeRunState(node);
        }
        if (changed) {
            scheduleConnectedInputFieldLayout(nodeId);
        }
        return changed;
    }

    function syncAllConnectedInputFieldVisibility() {
        state.nodes.forEach((_, nodeId) => syncConnectedInputFieldVisibility(nodeId));
    }

    function syncTextNodeData(id) {
        const node = state.nodes.get(id);
        const textarea = documentRef.getElementById(`${id}-text`);
        if (!node || !textarea) return;
        node.data = node.data || {};
        if (Array.isArray(node.data.texts) && node.data.texts.length > 0) {
            const index = Math.max(0, Math.min(node.data.texts.length - 1, parseInt(node.textPreviewIndex || '0', 10) || 0));
            node.textPreviewIndex = index;
            node.data.texts[index] = textarea.value;
            node.data.text = textarea.value;
            node.el?._refreshTextReader?.();
            return;
        }
        node.data.text = textarea.value;
        node.el?._refreshTextReader?.();
    }

    function normalizeTextList(value) {
        if (Array.isArray(value)) {
            return value.filter((item) => typeof item === 'string');
        }
        return typeof value === 'string' ? [value] : [];
    }

    function getTextPreviewIndex(node, texts) {
        if (!texts.length) return 0;
        const rawIndex = Number.isFinite(node?.textPreviewIndex) ? node.textPreviewIndex : 0;
        return Math.max(0, Math.min(texts.length - 1, rawIndex));
    }

    function renderTextMultiPreview(id) {
        const node = state.nodes.get(id);
        const textarea = documentRef.getElementById(`${id}-text`);
        const nav = documentRef.getElementById(`${id}-text-nav`);
        const counter = documentRef.getElementById(`${id}-text-counter`);
        if (!node || !textarea) return;

        const texts = normalizeTextList(node.data?.texts);
        if (texts.length <= 1) {
            nav?.classList.add('hidden');
            if (counter) counter.textContent = '';
            if (texts.length === 1 && textarea.value !== texts[0]) textarea.value = texts[0];
            node.el?._refreshTextReader?.();
            return;
        }

        const index = getTextPreviewIndex(node, texts);
        node.textPreviewIndex = index;
        if (textarea.value !== texts[index]) textarea.value = texts[index];
        nav?.classList.remove('hidden');
        if (counter) counter.textContent = `${index + 1}/${texts.length}`;
        node.el?._refreshTextReader?.();
    }

    function stepTextPreview(id, delta) {
        const node = state.nodes.get(id);
        if (!node) return;
        const texts = normalizeTextList(node.data?.texts);
        if (texts.length <= 1) return;
        node.textPreviewIndex = (getTextPreviewIndex(node, texts) + delta + texts.length) % texts.length;
        renderTextMultiPreview(id);
        scheduleSave();
    }

    function escapeHtml(value) {
        return String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function renderImageImportUrlPreviewContent(imageUrl, message = '') {
        if (imageUrl) {
            return `
                <img src="${escapeHtml(imageUrl)}" alt="URL 图片预览" draggable="false" style="pointer-events: none;" loading="eager" decoding="async" fetchpriority="high" referrerpolicy="no-referrer" />
                <button type="button" class="image-import-url-refresh" title="重新加载预览" aria-label="重新加载 URL 图片预览">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
                </button>
            `;
        }
        return `<div class="drop-text">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
            ${escapeHtml(message || '输入 URL 后自动显示预览')}
        </div>`;
    }

    function normalizeTextSplitOutputCountValue(value) {
        const parsed = parseInt(value ?? '0', 10);
        return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    }

    function sanitizeTextSplitOutputCountValue(value) {
        return String(value ?? '').replace(/\D/g, '');
    }

    function isTextSplitMergeOutputEnabled(id) {
        const mergeOutputInput = documentRef.getElementById(`${id}-merge-output-enabled`);
        const node = state.nodes.get(id);
        return mergeOutputInput ? mergeOutputInput.checked === true : node?.data?.mergeOutputEnabled === true;
    }

    function syncTextSplitOutputCountControlState(id, mergeOutputEnabled = isTextSplitMergeOutputEnabled(id)) {
        const outputCountInput = documentRef.getElementById(`${id}-output-count`);
        if (!outputCountInput) return;

        if (mergeOutputEnabled) {
            outputCountInput.value = '0';
        }
        outputCountInput.disabled = mergeOutputEnabled;
        outputCountInput.closest('.node-field').hidden = mergeOutputEnabled;
        outputCountInput.closest('section').querySelector('.text-split-merged-hint').hidden = !mergeOutputEnabled;
        const container = outputCountInput.closest('.text-split-output-count-control');
        container?.querySelectorAll('.text-split-output-count-btn').forEach((button) => {
            button.disabled = mergeOutputEnabled;
        });
    }

    function limitTextSplitParts(parts, outputCount) {
        return outputCount === 0 ? parts : parts.slice(0, Math.max(1, outputCount));
    }

    function getTextSplitRenderedOutputCount(parts, outputCount) {
        return outputCount === 0 ? Math.max(1, parts.length) : Math.max(1, outputCount);
    }

    function getTextSplitUiState(id) {
        const node = state.nodes.get(id);
        const delimiterInput = documentRef.getElementById(`${id}-delimiter`);
        const outputCountInput = documentRef.getElementById(`${id}-output-count`);
        const removeEmptyLinesInput = documentRef.getElementById(`${id}-remove-empty-lines`);
        const previewEnabledInput = documentRef.getElementById(`${id}-preview-enabled`);
        const mergeOutputEnabledInput = documentRef.getElementById(`${id}-merge-output-enabled`);
        if (!node || !delimiterInput) return null;

        const mergeOutputEnabled = mergeOutputEnabledInput
            ? mergeOutputEnabledInput.checked === true
            : node.data?.mergeOutputEnabled === true;
        const configuredOutputCount = normalizeTextSplitOutputCountValue(outputCountInput?.value ?? node.data?.outputCount ?? 0);
        const outputCount = mergeOutputEnabled ? 0 : configuredOutputCount;
        const removeEmptyLines = removeEmptyLinesInput
            ? removeEmptyLinesInput.checked === true
            : node.data?.removeEmptyLines === true;
        const previewEnabled = previewEnabledInput
            ? previewEnabledInput.checked === true
            : node.data?.previewEnabled !== false;
        const rawParts = splitTextForTextSplitNode(node.data?.text || '', delimiterInput.value, { removeEmptyLines });
        const parts = limitTextSplitParts(rawParts, outputCount);
        const renderedOutputCount = mergeOutputEnabled
            ? 1
            : outputCount === 0 && !node.fileDerivedText && Number.isSafeInteger(node.fileTextPartCount)
                ? Math.max(1, node.fileTextPartCount) : getTextSplitRenderedOutputCount(parts, outputCount);

        return {
            delimiter: delimiterInput.value,
            outputCount,
            removeEmptyLines,
            previewEnabled,
            mergeOutputEnabled,
            parts,
            renderedOutputCount
        };
    }

    function getCurrentTextSplitRenderedOutputCount(id) {
        const uiState = getTextSplitUiState(id);
        if (uiState) return uiState.renderedOutputCount;
        const node = state.nodes.get(id);
        const outputCount = normalizeTextSplitOutputCountValue(node?.data?.outputCount ?? 0);
        if (node?.data?.mergeOutputEnabled === true) return 1;
        if (outputCount > 0) return outputCount;
        const parts = Array.isArray(node?.data?.parts) ? node.data.parts : [];
        return Math.max(1, parts.length);
    }

    function renderTextSplitOutputPort(id, index) {
        const portName = `part_${index + 1}`;
        return `<div class="node-port output" data-node-id="${id}" data-port="${portName}" data-type="text" data-direction="output">
                <span class="port-label">片段 ${index + 1}</span>
                <div class="port-dot type-text"></div>
            </div>`;
    }

    function renderTextSplitMergedOutputPort(id) {
        return `<div class="node-port output" data-node-id="${id}" data-port="text" data-type="text" data-direction="output">
                <span class="port-label">多文本输出</span>
                <div class="port-dot type-text"></div>
            </div>`;
    }

    function renderImageMergeInputPort(id, index, hidden = false) {
        const portName = `image_${index + 1}`;
        return `<div class="node-port input${hidden ? ' image-first-canonical-input' : ''}" ${hidden ? 'hidden' : ''} data-node-id="${id}" data-port="${portName}" data-type="image" data-direction="input">
                <div class="port-dot type-image"></div>
                <span class="port-label">图片 ${index + 1}</span>
            </div>`;
    }

    function renderTextMergeInputPort(id, index) {
        const portName = `text_${index + 1}`;
        return `<div class="node-port input" data-node-id="${id}" data-port="${portName}" data-type="text" data-direction="input">
                <div class="port-dot type-text"></div>
                <span class="port-label">文本 ${index + 1}</span>
            </div>`;
    }

    function readPortConnectionSource(portEl, clientX, clientY) {
        const { nodeId, port: portName, type: dataType, direction } = portEl.dataset;
        const existingInputConnection = direction === 'input'
            ? state.connections.find(connection => connection.to.nodeId === nodeId && connection.to.port === portName)
            : null;
        const supportsMultiple = isMultiConnectionInput(state.nodes.get(nodeId)?.type, portName);
        if (existingInputConnection && !supportsMultiple) {
            if (isNodeRunning(existingInputConnection.from.nodeId)) {
                showToast('节点正在运行，暂不能修改连线', 'warning');
                return null;
            }
            const { from, type } = existingInputConnection;
            const position = getPortPosition(from.nodeId, from.port, 'output');
            return { nodeId: from.nodeId, portName: from.port, dataType: type || dataType, isOutput: true,
                startX: position.x, startY: position.y, screenX: clientX, screenY: clientY, dragged: false,
                rewiredFromConnection: existingInputConnection };
        }
        const position = getPortPosition(nodeId, portName, direction);
        return { nodeId, portName, dataType, isOutput: direction === 'output', startX: position.x, startY: position.y,
            screenX: clientX, screenY: clientY, dragged: false };
    }

    function bindPortInteraction(portEl) {
        if (!portEl || portEl.dataset.bound === '1') return;
        portEl.dataset.bound = '1';
        const dot = portEl.querySelector('.port-dot');
        if (!dot) return;
        if (portEl.closest('.image-first-card')) {
            const label = portEl.querySelector('.port-label')?.textContent?.trim() || portEl.dataset.port;
            portEl.setAttribute('aria-label', label);
            if (!portEl.title) portEl.title = label;
            portEl.addEventListener('pointerenter', () => {
                if (!portEl.title) portEl.title = portEl.getAttribute('aria-label');
            });
        }
        if (openKeyboardConnection) {
            const label = portEl.querySelector('.port-label')?.textContent?.trim() || portEl.dataset.port;
            const direction = portEl.dataset.direction === 'input' ? '输入' : '输出';
            portEl.setAttribute('role', 'button');
            portEl.setAttribute('aria-label', `连接${direction}端口：${label}`);
            portEl.setAttribute('aria-haspopup', 'menu');
            portEl.setAttribute('aria-expanded', 'false');
            portEl.tabIndex = 0;
            const activate = event => {
                event.stopPropagation();
                event.preventDefault();
                if (blockRunningNodeMutation(portEl.dataset.nodeId, event, '节点正在运行，暂不能修改连线')) return;
                openKeyboardConnection(portEl, readPortConnectionSource(portEl));
            };
            portEl.addEventListener('keydown', event => {
                if (!event.repeat && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey
                    && (event.key === 'Enter' || event.key === ' ')) activate(event);
            });
            portEl.addEventListener('click', event => { if (event.detail === 0) activate(event); });
        }

        dot.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            const isPanAction = e.button === 1 || (e.button === 0 && e.altKey);
            if (isPanAction) return;
            e.stopPropagation();
            e.preventDefault();
            const nodeId = portEl.dataset.nodeId;
            if (handleBatchConnectionNodeMouseDown?.(e, nodeId)) return;
            if (blockRunningNodeMutation(nodeId, e, '节点正在运行，暂不能修改连线')) return;

            const tgt = {
                nodeId: portEl.dataset.nodeId,
                port: portEl.dataset.port,
                type: portEl.dataset.type,
                dir: portEl.dataset.direction
            };

            if (state.connecting) {
                state.connecting.lastAttemptedTarget = `${tgt.nodeId}:${tgt.port}:${tgt.dir}`;
                if (finishConnection(state.connecting, tgt)) {
                    state.connecting = null;
                    tempConnection.setAttribute('d', '');
                    clearConnectionTargetFeedback();
                }
                return;
            }

            const source = readPortConnectionSource(portEl, e.clientX, e.clientY);
            if (!source) return;
            // Keep the old topology until a valid replacement is committed.
            if (source.rewiredFromConnection) documentRef.getElementById('connections-group').classList.add('is-interacting');
            if (portEl.dataset.direction === 'output') {
                const selectedNodeIds = selectionApi.getSelectedNodeIds();
                if (selectedNodeIds.length > 1 && selectedNodeIds.includes(nodeId)) source.selectedNodeIds = selectedNodeIds;
            }
            state.connecting = source;
            documentRef.body.classList.add('is-interacting');
            updateConnectionTargetFeedback(state.connecting);
        });

        dot.addEventListener('mouseup', (e) => {
            if (!state.connecting) return;
            e.stopPropagation();
            const nodeId = portEl.dataset.nodeId;
            if (blockRunningNodeMutation(nodeId, e, '节点正在运行，暂不能修改连线')) {
                tempConnection.setAttribute('d', '');
                state.connecting = null;
                clearConnectionTargetFeedback();
                return;
            }

            const src = state.connecting;
            const tgt = {
                nodeId: portEl.dataset.nodeId,
                port: portEl.dataset.port,
                type: portEl.dataset.type,
                dir: portEl.dataset.direction
            };
            const attemptedTarget = `${tgt.nodeId}:${tgt.port}:${tgt.dir}`;

            if (src.lastAttemptedTarget === attemptedTarget) {
                delete src.lastAttemptedTarget;
                return;
            }

            if (src.nodeId !== tgt.nodeId || src.portName !== tgt.port) {
                if (finishConnection(src, tgt)) {
                    state.connecting = null;
                    tempConnection.setAttribute('d', '');
                    clearConnectionTargetFeedback();
                }
            } else if (src.dragged) {
                state.connecting = null;
                tempConnection.setAttribute('d', '');
                clearConnectionTargetFeedback();
            }
        });
    }

    function syncVideoGenerateProtocolFields(id) {
        const node = state.nodes.get(id);
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        const providerSelect = documentRef.getElementById(`${id}-provider`);
        const aspectSelect = documentRef.getElementById(`${id}-aspect`);
        const sizeParamToggle = documentRef.getElementById(`${id}-use-size-param-toggle`);
        const enhanceField = documentRef.getElementById(`${id}-enhance-prompt-field`);
        const upsampleField = documentRef.getElementById(`${id}-enable-upsample-field`);
        const enhanceInput = documentRef.getElementById(`${id}-enhance-prompt`);
        const upsampleInput = documentRef.getElementById(`${id}-enable-upsample`);
        const doubaoResolutionField = documentRef.getElementById(`${id}-doubao-resolution-field`);
        const doubaoResolutionHint = documentRef.getElementById(`${id}-doubao-resolution-hint`);
        const doubaoDurationField = documentRef.getElementById(`${id}-doubao-duration-field`);
        const doubaoCameraFixedField = documentRef.getElementById(`${id}-doubao-camera-fixed-field`);
        const doubaoGenerateAudioField = documentRef.getElementById(`${id}-doubao-generate-audio-field`);
        const doubaoWatermarkField = documentRef.getElementById(`${id}-doubao-watermark-field`);
        const doubaoSeedField = documentRef.getElementById(`${id}-doubao-seed-field`);
        const doubaoNoteField = documentRef.getElementById(`${id}-doubao-note-field`);
        const doubaoResolutionInput = documentRef.getElementById(`${id}-doubao-resolution`);
        const doubaoDurationInput = documentRef.getElementById(`${id}-doubao-duration`);
        const doubaoDurationHint = documentRef.getElementById(`${id}-doubao-duration-hint`);
        const doubaoCameraFixedInput = documentRef.getElementById(`${id}-doubao-camera-fixed`);
        const doubaoGenerateAudioInput = documentRef.getElementById(`${id}-doubao-generate-audio`);
        const doubaoWatermarkInput = documentRef.getElementById(`${id}-doubao-watermark`);
        const doubaoSeedInput = documentRef.getElementById(`${id}-doubao-seed`);
        if (!modelSelect) return;
        const model = state.models.find((item) => item.id === modelSelect.value);
        const provider = model ? getResolvedProviderForModel(model, state.providers, providerSelect?.value || '') : null;
        const protocol = getEffectiveProtocol(model, provider);
        const declaredProtocol = getVideoGenerateSelectedProtocol(id);
        const inputProjection = resolveGenerationInputProjection({ protocol: declaredProtocol, modelId: model?.modelId, taskType: 'video' });
        const projectedConnections = state.connections.filter((connection) => connection.to.nodeId === id);
        const connectedInputReason = getProjectedInputValidationReason(inputProjection, projectedConnections);
        const promptField = documentRef.getElementById(`${id}-prompt-field`);
        const aspectField = documentRef.getElementById(`${id}-aspect-field`);
        const protocolSummary = documentRef.getElementById(`${id}-protocol-summary`);
        const cardContract = describeVideoProtocolCard(declaredProtocol, model?.modelId);
        const meta = getVideoProtocolOptionMeta(protocol);
        const isDoubaoProtocol = protocol === 'doubao-video';
        const supportsSizeParamToggle = protocol === 'veo-unified' || protocol === 'veo-openai';
        const modelId = String(model?.modelId || '').toLowerCase();
        const supportsGenerateAudio = modelId.includes('seedance-1-5-pro');
        const referenceImageCount = state.connections.filter((item) => (
            item.to.nodeId === id && (item.to.port === 'referenceImages' || /^image_\d+$/.test(item.to.port))
        )).length;
        const isReferenceMode = referenceImageCount >= 1 || /^image_/i.test(modelId) || modelId.includes('i2v');
        const durationMin = modelId.includes('seedance-1-5-pro') ? 4 : 2;
        const durationMax = 12;

        if (sizeParamToggle) sizeParamToggle.classList.toggle('hidden', cardContract.isDeclared || !supportsSizeParamToggle);
        const hasSafeCardError = inputProjection.isUnmatched || inputProjection.isIncomplete || !!inputProjection.blockedReason || !!connectedInputReason;
        if (promptField) promptField.classList.toggle('hidden', hasSafeCardError || cardContract.isDeclared);
        if (aspectField) aspectField.classList.toggle('hidden', hasSafeCardError || cardContract.isDeclared);
        if (protocolSummary) {
            protocolSummary.textContent = [cardContract.summary, connectedInputReason].filter(Boolean).join(' · ');
            protocolSummary.classList.toggle('hidden', !protocolSummary.textContent);
        }
        if (enhanceField) enhanceField.classList.toggle('hidden', cardContract.isDeclared || !meta.supportsEnhancePrompt);
        if (upsampleField) upsampleField.classList.toggle('hidden', cardContract.isDeclared || !meta.supportsUpsample);
        if (doubaoResolutionField) doubaoResolutionField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (doubaoDurationField) doubaoDurationField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (doubaoCameraFixedField) doubaoCameraFixedField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (doubaoGenerateAudioField) doubaoGenerateAudioField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (doubaoWatermarkField) doubaoWatermarkField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (doubaoSeedField) doubaoSeedField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (doubaoNoteField) doubaoNoteField.classList.toggle('hidden', cardContract.isDeclared || !isDoubaoProtocol);
        if (!meta.supportsEnhancePrompt && enhanceInput) enhanceInput.checked = false;
        if (!meta.supportsUpsample && upsampleInput) upsampleInput.checked = false;
        if (isDoubaoProtocol && aspectSelect) {
            const ratioOptions = DOUBAO_VIDEO_RATIO_OPTIONS.map((option) => `<option value="${option.value}">${option.label}</option>`).join('');
            const currentAspect = aspectSelect.value;
            aspectSelect.innerHTML = ratioOptions;
            aspectSelect.value = DOUBAO_VIDEO_RATIO_OPTIONS.some((option) => option.value === currentAspect) ? currentAspect : '16:9';
        } else if (aspectSelect) {
            const defaultOptions = VIDEO_ASPECT_OPTIONS.map((option) => `<option value="${option.value}">${option.label}</option>`).join('');
            const currentAspect = aspectSelect.value;
            aspectSelect.innerHTML = defaultOptions;
            aspectSelect.value = VIDEO_ASPECT_OPTIONS.some((option) => option.value === currentAspect) ? currentAspect : '16:9';
        }
        if (isDoubaoProtocol && doubaoResolutionInput) {
            doubaoResolutionInput.innerHTML = DOUBAO_VIDEO_RESOLUTION_OPTIONS
                .map((option) => `<option value="${option.value}">${option.label}</option>`)
                .join('');
            const currentResolution = doubaoResolutionInput.value;
            if (!DOUBAO_VIDEO_RESOLUTION_OPTIONS.some((option) => option.value === currentResolution)) {
                doubaoResolutionInput.value = modelId.includes('seedance-1-0-pro') || modelId.includes('seedance-1-0-pro-fast')
                    ? '1080p'
                    : '720p';
            }
            if (isReferenceMode && doubaoResolutionInput.value === '1080p') {
                doubaoResolutionInput.value = '720p';
            }
            if (doubaoResolutionHint) {
                doubaoResolutionHint.textContent = isReferenceMode
                    ? '当前是参考图场景，1080p 不可用，已限制为 480p / 720p'
                    : '当前模型可选 480p / 720p / 1080p';
            }
        } else if (doubaoResolutionHint) {
            doubaoResolutionHint.textContent = '';
        }
        if (isDoubaoProtocol && doubaoDurationInput) {
            doubaoDurationInput.min = String(durationMin);
            doubaoDurationInput.max = String(durationMax);
            let duration = parseInt(doubaoDurationInput.value || '5', 10);
            if (!Number.isFinite(duration)) duration = 5;
            duration = Math.max(durationMin, Math.min(durationMax, duration));
            doubaoDurationInput.value = String(duration);
            if (doubaoDurationHint) {
                doubaoDurationHint.textContent = `当前模型时长限制：${durationMin}-${durationMax} 秒`;
            }
        } else if (doubaoDurationHint) {
            doubaoDurationHint.textContent = '';
        }
        if (doubaoGenerateAudioInput) {
            doubaoGenerateAudioInput.disabled = !isDoubaoProtocol || !supportsGenerateAudio;
            if (isDoubaoProtocol && supportsGenerateAudio && !doubaoGenerateAudioInput.dataset.userTouched) {
                doubaoGenerateAudioInput.checked = true;
            }
            if (!supportsGenerateAudio) doubaoGenerateAudioInput.checked = false;
        }
        if (!isDoubaoProtocol && doubaoCameraFixedInput) doubaoCameraFixedInput.checked = false;
        if (!isDoubaoProtocol && doubaoGenerateAudioInput) doubaoGenerateAudioInput.checked = false;
        if (!isDoubaoProtocol && doubaoWatermarkInput) doubaoWatermarkInput.checked = false;
        if (!isDoubaoProtocol && doubaoSeedInput) doubaoSeedInput.value = '';
        node.data = node.data || {};
        node.generationInputProjection = inputProjection;
        node.data.videoCardExecutionBlockedReason = inputProjection.blockedReason || connectedInputReason || (hasSafeCardError
            ? '当前视频协议未声明完整的模型变体或可编辑参数；请在供应商与模型设置中检查视频协议。'
            : '');
        refreshVideoGenerateProtocolParams(id);
        syncVideoReferenceImagePorts(id);
        fitNodeToContent(id);
    }

    function syncVideoReferenceImagePorts(id) {
        const node = state.nodes.get(id);
        const root = documentRef.getElementById(id);
        if (!root || !node) return;
        applyGenerationInputProjection(root, node.generationInputProjection);
        referenceOverview.render(id);
    }

    function bindNodePorts(container) {
        container?.querySelectorAll('.node-port').forEach((portEl) => bindPortInteraction(portEl));
    }

    function bindZoomSettleGuard(container) {
        if (!container) return;
        container.querySelectorAll('select, input, textarea, [contenteditable="true"]').forEach((control) => {
            if (!control || control.dataset.zoomSettleGuardBound === '1') return;
            control.dataset.zoomSettleGuardBound = '1';

            ['pointerdown', 'mousedown', 'touchstart', 'focus'].forEach((eventName) => {
                control.addEventListener(eventName, () => lockZoomSettleForControl(control), true);
            });
            ['change', 'blur'].forEach((eventName) => {
                control.addEventListener(eventName, flushPendingZoomVisualRefresh, true);
            });
        });
    }

    let stopSelectPositioning = null;
    function closeNodeSelectDropdowns(exceptWrapper = null) {
        stopSelectPositioning?.();
        stopSelectPositioning = null;
        surfaces?.forgetPopover('node-select');
        documentRef.querySelectorAll('.node-select').forEach((wrapper) => {
            if (exceptWrapper && wrapper === exceptWrapper) return;
            wrapper.classList.remove('open');
            wrapper.querySelector('.node-select-trigger')?.setAttribute('aria-expanded', 'false');
            const panel = wrapper.querySelector('.node-select-panel');
            if (panel?.matches(':popover-open')) panel.hidePopover();
            panel?.classList.add('hidden');
        });
    }

    function renderImageSizeChoices(selectEl, wrapper, trigger, selectedOption, label) {
        const choices = wrapper.querySelector('.image-size-choices');
        const triggerLabel = trigger.querySelector('.node-select-trigger-label');
        const options = Array.from(selectEl.options);
        const simple = options.length <= 5;
        const video = selectEl.closest('.node-video-output');
        const preferred = selectEl.dataset.imageSizeChoices === 'aspect'
            ? ['', '1:1', '16:9', '9:16'] : video ? ['', '720P', '1080P', '4K'] : ['', '1K', '2K', '4K'];
        const quick = selectEl.disabled ? (selectedOption ? [selectedOption] : [])
            : simple ? options : options.filter(option => preferred.includes(option.value.toUpperCase()));
        const previousFocus = choices.contains(documentRef.activeElement) ? documentRef.activeElement.dataset.value : undefined;
        choices.replaceChildren();
        choices.setAttribute('aria-label', label);
        for (const option of quick) {
            const button = documentRef.createElement('button');
            button.type = 'button';
            button.textContent = option.textContent;
            if (video && !option.value && option.textContent === '随模型默认') {
                button.textContent = '默认';
                button.title = option.textContent;
            }
            button.dataset.value = option.value;
            button.disabled = selectEl.disabled || option.disabled;
            button.setAttribute('aria-pressed', String(option.selected));
            button.onclick = () => {
                if (button.disabled || selectEl.disabled || selectEl.value === option.value) return;
                selectEl.value = option.value;
                selectEl.dispatchEvent(new Event('input', { bubbles: true }));
                selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            };
            choices.append(button);
            if (option.value === previousFocus && !button.disabled) button.focus({ preventScroll: true });
        }
        trigger.hidden = (simple || selectEl.disabled) && quick.length > 0;
        if (!trigger.hidden && quick.includes(selectedOption)) triggerLabel.textContent = '更多';
    }

    function renderCustomSelectOptions(selectEl, wrapper) {
        const trigger = wrapper.querySelector('.node-select-trigger');
        const panel = wrapper.querySelector('.node-select-panel');
        if (!trigger || !panel) return;

        trigger.disabled = selectEl.disabled;
        trigger.title = selectEl.title || '';
        wrapper.classList.toggle('disabled', selectEl.disabled);
        if (selectEl.disabled) {
            if (panel.matches(':popover-open')) closeNodeSelectDropdowns();
            wrapper.classList.remove('open');
            trigger.setAttribute('aria-expanded', 'false');
            panel.classList.add('hidden');
        }

        const selectedOption = selectEl.selectedOptions?.[0] || selectEl.options?.[0] || null;
        const selectedLabel = selectedOption?.textContent || selectEl.value || '--';
        const labelledBy = (selectEl.getAttribute('aria-labelledby') || '').split(/\s+/)
            .map(id => documentRef.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ');
        const fieldLabel = labelledBy || selectEl.getAttribute('aria-label')
            || selectEl.labels?.[0]?.textContent?.trim()
            || selectEl.closest('.node-field')?.querySelector(':scope > label')?.textContent?.trim();
        trigger.setAttribute('aria-label', fieldLabel ? `${fieldLabel}：${selectedLabel}` : selectedLabel);
        const triggerLabel = trigger.querySelector('.node-select-trigger-label');
        triggerLabel.textContent = selectedLabel;
        triggerLabel.title = selectedLabel;
        panel.innerHTML = Array.from(selectEl.options || []).map((option) => `
            <button
                type="button"
                role="menuitemradio" aria-checked="${option.selected}"
                class="node-select-option${option.selected ? ' selected' : ''}"
                data-value="${escapeHtml(option.value)}"
                ${selectEl.disabled || option.disabled ? 'disabled' : ''}
            >${escapeHtml(option.textContent || option.value || '')}</button>
        `).join('');

        if (selectEl.hasAttribute('data-image-size-choices')) {
            renderImageSizeChoices(selectEl, wrapper, trigger, selectedOption, fieldLabel || selectedLabel);
        }

        panel.querySelectorAll('.node-select-option').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (selectEl.disabled || button.disabled) return;
                const nextValue = button.dataset.value || '';
                const restoreFocus = panel.contains(documentRef.activeElement);
                closeNodeSelectDropdowns();
                if (restoreFocus) trigger.focus({ preventScroll: true });
                if (selectEl.value !== nextValue) {
                    selectEl.value = nextValue;
                    selectEl.dispatchEvent(new Event('input', { bubbles: true }));
                    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
                }
            });
        });
    }

    function ensureCustomNodeSelect(selectEl) {
        if (!selectEl || selectEl.dataset.customNodeSelectBound === '1') return;
        selectEl.dataset.customNodeSelectBound = '1';
        selectEl.classList.add('node-select-native');
        // The visible trigger owns keyboard navigation for this custom select.
        selectEl.tabIndex = -1;
        selectEl.setAttribute('aria-hidden', 'true');

        const wrapper = documentRef.createElement('div');
        wrapper.className = 'node-select';
        wrapper.innerHTML = `
            <button type="button" class="node-select-trigger" aria-haspopup="menu" aria-expanded="false">
                <span class="node-select-trigger-label"></span>
                <span class="node-select-trigger-caret">▾</span>
            </button>
            <div class="node-select-panel hidden" role="menu"></div>
        `;
        selectEl.insertAdjacentElement('afterend', wrapper);

        const trigger = wrapper.querySelector('.node-select-trigger');
        const panel = wrapper.querySelector('.node-select-panel');

        if (selectEl.hasAttribute('data-image-size-choices')) {
            const choices = documentRef.createElement('div');
            choices.className = 'image-size-choices';
            choices.setAttribute('role', 'group');
            wrapper.prepend(choices);
        }

        wrapper.addEventListener('keydown', event => {
            if (event.target !== trigger && !panel.contains(event.target)) return;
            if (event.key === 'Tab' && wrapper.classList.contains('open')) {
                closeNodeSelectDropdowns();
                trigger.focus({ preventScroll: true });
                return;
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (!wrapper.classList.contains('open')) {
                trigger.click();
                if (event.key.startsWith('Arrow')) return;
            }
            const available = Array.from(panel.querySelectorAll('button:not(:disabled)'));
            const index = available.indexOf(documentRef.activeElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1
                : index < 0 ? Math.max(0, available.findIndex(item => item.classList.contains('selected')))
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + available.length) % available.length;
            available[next]?.focus({ preventScroll: false });
        });

        trigger?.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (selectEl.disabled) return;
            const willOpen = panel?.classList.contains('hidden');
            closeNodeSelectDropdowns(willOpen ? wrapper : null);
            if (!panel) return;
            panel.classList.toggle('hidden', !willOpen);
            wrapper.classList.toggle('open', willOpen);
            trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
            if (willOpen) {
                // Keep the original menu in its DOM/theme context, but render
                // in the top layer so scroll containers cannot clip options.
                panel.setAttribute('popover', 'manual');
                Object.assign(panel.style, { position: 'fixed', inset: 'auto', margin: '0', boxSizing: 'border-box' });
                panel.showPopover();
                panel.setAttribute('aria-label', trigger.getAttribute('aria-label'));
                const view = documentRef.defaultView;
                const position = () => {
                    if (!trigger.isConnected || !trigger.getClientRects().length) { closeNodeSelectDropdowns(); return; }
                    const r = trigger.getBoundingClientRect();
                    const bounds = wrapper.closest('.image-parameter-settings-popup')?.getBoundingClientRect();
                    if (bounds && (r.bottom <= bounds.top || r.top >= bounds.bottom)) {
                        closeNodeSelectDropdowns();
                        return;
                    }
                    const below = Math.max(0, view.innerHeight - r.bottom - 14);
                    const above = Math.max(0, r.top - 14);
                    const up = below < Math.min(220, panel.scrollHeight) && above > below;
                    const placement = up ? 'above' : 'below';
                    if (panel.dataset.placement !== placement) panel.dataset.placement = placement;
                    const width = Math.max(160, r.width);
                    panel.style.width = `${Math.min(width, Math.max(0, view.innerWidth - 16))}px`;
                    panel.style.maxHeight = `${Math.min(220, up ? above : below)}px`;
                    panel.style.left = `${Math.max(8, Math.min(r.right - panel.offsetWidth, view.innerWidth - panel.offsetWidth - 8))}px`;
                    panel.style.top = `${up ? Math.max(8, r.top - panel.offsetHeight - 6) : r.bottom + 6}px`;
                };
                const reposition = event => { if (!panel.contains(event.target)) position(); };
                let positionFrame = null;
                const schedulePosition = () => {
                    if (positionFrame !== null) view.cancelAnimationFrame(positionFrame);
                    positionFrame = view.requestAnimationFrame(() => { positionFrame = null; position(); });
                };
                view.addEventListener('resize', schedulePosition);
                documentRef.addEventListener('scroll', reposition, true);
                stopSelectPositioning = () => {
                    view.removeEventListener('resize', schedulePosition);
                    if (positionFrame !== null) view.cancelAnimationFrame(positionFrame);
                    documentRef.removeEventListener('scroll', reposition, true);
                };
                position();
                if (event.detail === 0) {
                    const first = panel.querySelector('.selected:not(:disabled)') || panel.querySelector('button:not(:disabled)');
                    first?.focus({ preventScroll: true });
                    first?.scrollIntoView({ block: 'nearest' });
                }
                surfaces?.openPopover('node-select', {
                element: panel, trigger,
                parent: wrapper.closest('.image-parameter-settings-popup')?.id || null,
                close: closeNodeSelectDropdowns
                });
            }
        });

        panel?.addEventListener('mousedown', (event) => {
            event.stopPropagation();
        });
        panel?.addEventListener('click', (event) => {
            event.stopPropagation();
        });
        panel?.addEventListener('wheel', (event) => {
            event.stopPropagation();
        }, { passive: true });

        selectEl.addEventListener('change', () => renderCustomSelectOptions(selectEl, wrapper));

        if (typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(() => renderCustomSelectOptions(selectEl, wrapper));
            observer.observe(selectEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['selected', 'disabled', 'label', 'value', 'aria-label', 'aria-labelledby'] });
            if (!Array.isArray(selectEl._cleanupFns)) {
                selectEl._cleanupFns = [];
            }
            selectEl._cleanupFns.push(() => observer.disconnect());
        }

        renderCustomSelectOptions(selectEl, wrapper);
    }

    function bindCustomNodeSelects(container) {
        if (!container) return;
        container.querySelectorAll('.node-field select').forEach((selectEl) => ensureCustomNodeSelect(selectEl));
        if (documentRef.body?.dataset.nodeSelectCloseBound !== '1') {
            documentRef.body.dataset.nodeSelectCloseBound = '1';
            documentRef.addEventListener('click', (event) => {
                if (event.target.closest('.node-select')) return;
                closeNodeSelectDropdowns();
            });
        }
    }

    function clonePlainValue(value) {
        if (value === undefined) return undefined;
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return value;
        }
    }

    function getNodeControlSuffix(control, nodeId) {
        if (!control?.id || !control.id.startsWith(`${nodeId}-`)) return '';
        return control.id.slice(`${nodeId}-`.length);
    }

    function escapeCssIdent(value) {
        const cssRef = documentRef.defaultView?.CSS || globalThis.CSS;
        return cssRef?.escape ? cssRef.escape(String(value)) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
    }

    function syncCloneNodeFromSource(cloneNode, sourceNode) {
        if (!cloneNode?.el || !sourceNode?.el) return;
        if (cloneNode.type === 'ProductRetouch') {
            cloneNode.data.productRetouch = normalizeProductRetouchSettings(sourceNode.data?.productRetouch);
        }
        queryNodeControls(sourceNode.el, 'input[id], select[id], textarea[id]').forEach((sourceControl) => {
            const suffix = getNodeControlSuffix(sourceControl, sourceNode.id);
            if (!suffix) return;
            const cloneControl = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-${escapeCssIdent(suffix)}`);
            if (!cloneControl) return;
            if (sourceControl.type === 'checkbox') {
                cloneControl.checked = sourceControl.checked;
            } else {
                cloneControl.value = sourceControl.value;
            }
            const customWrapper = cloneControl.nextElementSibling?.classList?.contains('node-select')
                ? cloneControl.nextElementSibling
                : null;
            if (customWrapper) renderCustomSelectOptions(cloneControl, customWrapper);
        });

        cloneNode.providerId = sourceNode.providerId || '';
        if (sourceNode.data?.imagePromptMentions || cloneNode.data?.imagePromptMentions) {
            cloneNode.data ||= {};
            const connectionIds = new Map();
            const cloneEdges = (state.connections || []).filter(edge => edge.to.nodeId === cloneNode.id);
            for (const edge of (state.connections || []).filter(edge => edge.to.nodeId === sourceNode.id)) {
                const cloneEdge = cloneEdges.find(candidate => candidate.from.nodeId === edge.from.nodeId
                    && candidate.from.port === edge.from.port && candidate.to.port === edge.to.port);
                if (cloneEdge) connectionIds.set(edge.id, cloneEdge.id);
            }
            const workflowId = getWorkflowId?.() || '';
            cloneNode.data.imagePromptMentions = remapCopiedPromptImageMentions(sourceNode.data?.imagePromptMentions,
                { nodeIds: new Map(), connectionIds, fromWorkflowId: workflowId, toWorkflowId: workflowId });
        }
        cloneNode.customTitle = sourceNode.customTitle || '';
        const cloneTitle = queryNodeControl(cloneNode.el, '.node-title');
        const sourceTitle = queryNodeControl(sourceNode.el, '.node-title');
        if (cloneTitle && sourceTitle) cloneTitle.textContent = sourceTitle.textContent || cloneTitle.textContent;

        if (cloneNode.type === 'ImageImport') {
            cloneNode.importMode = sourceNode.importMode || 'upload';
            cloneNode.imageUrl = sourceNode.imageUrl || '';
            cloneNode.imageData = sourceNode.imageData || null;
            cloneNode.data = clonePlainValue(cloneNode.data || {});
            const sourceAssetKey = getPrimaryImageImportMediaAssetReference(sourceNode);
            if (sourceAssetKey) {
                cloneNode.imageImportAssetKey = sourceAssetKey;
                cloneNode.data.imageImportAssetKey = sourceAssetKey;
                if (sourceAssetKey.startsWith('media:')) {
                    cloneNode.data.mediaAssetKeys = [sourceAssetKey];
                } else {
                    delete cloneNode.data.mediaAssetKeys;
                }
                delete cloneNode.data.imageAssetKey;
            } else {
                delete cloneNode.imageImportAssetKey;
                delete cloneNode.data.imageImportAssetKey;
                delete cloneNode.data.mediaAssetKeys;
                delete cloneNode.data.imageAssetKey;
            }
            if (cloneNode.importMode === 'url') {
                cloneNode.data.image = cloneNode.imageUrl || '';
            } else if (cloneNode.imageData) {
                cloneNode.data.image = cloneNode.imageData;
            } else {
                delete cloneNode.data.image;
            }
        }

        if (cloneNode.type === 'Text') {
            cloneNode.data = clonePlainValue(cloneNode.data || {});
            cloneNode.data.text = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-text`)?.value || '';
        }

        if (cloneNode.type === 'TextSplit') {
            cloneNode.data = clonePlainValue(cloneNode.data || {});
            cloneNode.data.delimiter = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-delimiter`)?.value || '';
            const mergeOutputEnabled = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-merge-output-enabled`)?.checked === true;
            cloneNode.data.outputCount = normalizeTextSplitOutputCountValue(
                mergeOutputEnabled
                    ? 0
                    : (queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-output-count`)?.value ?? cloneNode.data.outputCount ?? 1)
            );
            cloneNode.data.removeEmptyLines = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-remove-empty-lines`)?.checked === true;
            cloneNode.data.previewEnabled = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-preview-enabled`)?.checked === true;
            cloneNode.data.mergeOutputEnabled = mergeOutputEnabled;
        }

        const syncVideoProtocolDraftsToClone = () => {
            if (cloneNode.type !== 'VideoGenerate') return;
            cloneNode.data = {
                ...(cloneNode.data || {}),
                protocolParams: clonePlainValue(sourceNode.data?.protocolParams || {}),
                protocolVariantKey: sourceNode.data?.protocolVariantKey || '',
                protocolVariantDrafts: clonePlainValue(sourceNode.data?.protocolVariantDrafts || {})
            };
        };
        syncVideoProtocolDraftsToClone();

        if (cloneNode.type === 'VisualStyle') {
            cloneNode.data.visualStyle = clonePlainValue(sourceNode.data?.visualStyle || {});
            cloneNode.data.styleModelId = sourceNode.data?.styleModelId || '';
            cloneNode.data.styleProviderId = sourceNode.data?.styleProviderId || '';
            cloneNode.data.styleDetailLevel = sourceNode.data?.styleDetailLevel || 'medium';
            cloneNode.refreshVisualStyle?.();
        }

        if (cloneNode.type === 'CameraControl') {
            cloneNode.data = clonePlainValue(cloneNode.data || {});
            cloneNode.data.pitch = Number(sourceNode.data?.pitch ?? cloneNode.data.pitch ?? 12);
            cloneNode.data.yaw = Number(sourceNode.data?.yaw ?? cloneNode.data.yaw ?? 28);
            cloneNode.data.distance = Number(sourceNode.data?.distance ?? cloneNode.data.distance ?? 6.5);
            cloneNode.data.fov = Number(sourceNode.data?.fov ?? cloneNode.data.fov ?? 50);
            cloneNode.data.roll = Number(sourceNode.data?.roll ?? cloneNode.data.roll ?? 0);
            cloneNode.data.text = String(sourceNode.data?.text ?? cloneNode.data.text ?? '');
            cloneNode.data.cameraPrompt = String(sourceNode.data?.cameraPrompt ?? cloneNode.data.text ?? '');
            cloneNode.data.cameraViewMode = sourceNode.data?.cameraViewMode === 'thirdPerson' ? 'thirdPerson' : 'firstPerson';
        }

        if (cloneNode.type === 'ImageImport') {
            const modeInput = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-import-mode`);
            const mode = cloneNode.importMode === 'url' ? 'url' : 'upload';
            if (modeInput) modeInput.value = mode;
            queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-upload-section`)?.classList.toggle('hidden', mode !== 'upload');
            queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-url-section`)?.classList.toggle('hidden', mode !== 'url');
            const drop = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-drop`);
            if (drop && mode === 'upload' && cloneNode.imageData) {
                drop.classList.add('has-image');
                drop.innerHTML = `<img src="${cloneNode.imageData}" alt="已导入图片" draggable="false" style="pointer-events: none;" />`;
            } else if (drop) {
                drop.classList.remove('has-image');
                drop.innerHTML = `<div class="drop-text">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                    拖拽图片到此处
                </div>`;
            }
            const urlPreview = queryNodeControl(cloneNode.el, `#${escapeCssIdent(cloneNode.id)}-url-preview`);
            if (urlPreview && mode === 'url' && cloneNode.imageUrl) {
                urlPreview.classList.add('has-image');
                urlPreview.innerHTML = renderImageImportUrlPreviewContent(cloneNode.imageUrl);
            } else if (urlPreview) {
                urlPreview.classList.remove('has-image');
                urlPreview.innerHTML = renderImageImportUrlPreviewContent('');
            }
        }
        if (cloneNode.type === 'Text') renderTextMultiPreview(cloneNode.id);
        if (cloneNode.type === 'TextSplit') syncTextSplitNodeData(cloneNode.id);
        syncNodeFormData(cloneNode.id, cloneNode.type);
        // Form synchronization reads the clone's rendered controls and can overwrite its copied Protocol variant draft.
        syncVideoProtocolDraftsToClone();
    }

    function syncClonesFromSource(sourceNodeId, onSync = null) {
        const sourceNode = state.nodes.get(sourceNodeId);
        if (!sourceNode || sourceNode.isClone) return;
        state.nodes.forEach((node) => {
            if (node?.isClone === true && node.cloneSourceId === sourceNodeId && node.type === sourceNode.type) {
                syncCloneNodeFromSource(node, sourceNode);
                onSync?.(node.id);
            }
        });
        updateAllConnections();
    }

    function lockCloneNodeEditing(id, el) {
        const node = state.nodes.get(id);
        if (!node?.isClone) return;
        queryNodeControls(el, '.node-body input, .node-body select, .node-body textarea, .node-body button, .node-select-trigger').forEach((control) => {
            if (control.hasAttribute('data-node-read-action')) return;
            if (REFERENCE_IMAGE_NODE_TYPES.has(node.type) && control.hasAttribute('data-node-connection-action')) return;
            control.dataset.cloneLocked = '1';
            control.classList.add('clone-locked-control');
            if (control.tagName === 'TEXTAREA' || control.tagName === 'INPUT') {
                control.readOnly = true;
            }
            if (control.tagName === 'INPUT' || control.tagName === 'TEXTAREA' || control.tagName === 'SELECT' || control.tagName === 'BUTTON') {
                control.disabled = true;
            }
        });
        queryNodeControls(el, '.node-body .toggle-switch').forEach((control) => {
            control.classList.add('clone-locked-control');
        });
    }

    function scrollToCloneSource(id) {
        const node = state.nodes.get(id);
        const source = node?.cloneSourceId ? state.nodes.get(node.cloneSourceId) : null;
        if (!source?.el) {
            showToast('源节点不存在，右键可将此克隆节点独立化', 'warning');
            return;
        }
        selectionApi.setSelection([source.id]);
        source.el.classList.add('clone-source-highlight');
        const containerRect = canvasContainer.getBoundingClientRect();
        const zoom = state.canvas.zoom || 1;
        const width = source.el.offsetWidth || source.width || 180;
        const height = source.el.offsetHeight || source.height || 120;
        state.canvas.x = (containerRect.width / 2) - ((source.x + width / 2) * zoom);
        state.canvas.y = (containerRect.height / 2) - ((source.y + height / 2) * zoom);
        viewportApi.updateCanvasTransform();
        setTimeout(() => source.el?.classList.remove('clone-source-highlight'), 1200);
        updateAllConnections();
    }

    function refreshTextSplitOutputPorts(nodeId, nextCount = getCurrentTextSplitRenderedOutputCount(nodeId)) {
        const node = state.nodes.get(nodeId);
        if (!node?.el) return;
        const outputsSection = queryNodeControl(node.el, '.node-outputs-section');
        if (!outputsSection) return;

        const currentPorts = Array.from(outputsSection.querySelectorAll('.node-port.output')).map((port) => port.dataset.port);
        const mergeOutputEnabled = isTextSplitMergeOutputEnabled(nodeId);
        const nextPorts = mergeOutputEnabled
            ? ['text']
            : Array.from({ length: nextCount }, (_, index) => `part_${index + 1}`);
        const unchanged = currentPorts.length === nextPorts.length && currentPorts.every((port, index) => port === nextPorts[index]);
        if (unchanged) return;

        outputsSection.innerHTML = mergeOutputEnabled
            ? renderTextSplitMergedOutputPort(nodeId)
            : nextPorts.map((_, index) => renderTextSplitOutputPort(nodeId, index)).join('');
        bindNodePorts(outputsSection);
        bindZoomSettleGuard(outputsSection);

        const validPortSet = new Set(nextPorts);
        const beforeConnectionCount = state.connections.length;
        state.connections = state.connections.filter((connection) => (
            connection.from.nodeId !== nodeId || validPortSet.has(connection.from.port)
        ));
        const removedConnections = beforeConnectionCount !== state.connections.length;
        refreshNodePortGeometry(nodeId, { force: removedConnections });
        updatePortStyles();
        if (removedConnections) onConnectionsChanged();
        scheduleSave();
    }

    function getImageMergeConnectedInputCount(nodeId) {
        const indices = state.connections
            .filter((connection) => connection.to.nodeId === nodeId && /^image_\d+$/.test(connection.to.port))
            .map((connection) => parseInt(connection.to.port.replace('image_', ''), 10))
            .filter((index) => Number.isFinite(index) && index > 0);
        return indices.length > 0 ? Math.max(...indices) : 0;
    }

    function getTextMergeConnectedInputCount(nodeId) {
        const indices = state.connections
            .filter((connection) => connection.to.nodeId === nodeId && /^text_\d+$/.test(connection.to.port))
            .map((connection) => parseInt(connection.to.port.replace('text_', ''), 10))
            .filter((index) => Number.isFinite(index) && index > 0);
        return indices.length > 0 ? Math.max(...indices) : 0;
    }

    function refreshImageMergeInputPorts(nodeId, nextCount = getImageMergeConnectedInputCount(nodeId) + 1) {
        const node = state.nodes.get(nodeId);
        if (!node?.el || node.type !== 'ImageMerge') return;
        const savedCount = Number(node.data?.inputCount);
        if (isUniversalInputNode(node) && Number.isSafeInteger(savedCount) && savedCount > nextCount) nextCount = savedCount;
        const inputsSection = queryNodeControl(node.el, '.node-inputs-section');
        if (!inputsSection) return;

        const nextPorts = Array.from({ length: Math.max(1, nextCount) }, (_, index) => `image_${index + 1}`);
        node.data = node.data || {};
        node.data.inputCount = nextPorts.length;

        const universal = isUniversalInputNode(node);
        const current = Array.from(inputsSection.querySelectorAll('.node-port.input'));
        const canonical = current.filter(port => port.dataset.port !== 'auto');
        const unchanged = canonical.length === nextPorts.length && canonical.every((port, index) => port.dataset.port === nextPorts[index]
            && (!universal || port.hidden && port.classList.contains('image-first-canonical-input')))
            && (!universal || current.filter(port => port.dataset.port === 'auto').length === 1);
        if (unchanged) return;

        inputsSection.innerHTML = nextPorts.map((_, index) => renderImageMergeInputPort(nodeId, index, universal)).join('')
            + (universal ? `<div class="node-port input universal-input" data-node-id="${nodeId}" data-port="auto" data-type="any" data-direction="input"><div class="port-dot type-any"></div><span class="port-label">输入</span></div>` : '');
        bindNodePorts(inputsSection);
        bindZoomSettleGuard(inputsSection);

        const validPortSet = new Set(nextPorts);
        const beforeConnectionCount = state.connections.length;
        state.connections = state.connections.filter((connection) => (
            universal || connection.to.nodeId !== nodeId || validPortSet.has(connection.to.port)
        ));
        const removedConnections = beforeConnectionCount !== state.connections.length;
        refreshNodePortGeometry(nodeId, { force: removedConnections });
        updatePortStyles();
        if (removedConnections) onConnectionsChanged();
        if (!universal || removedConnections) scheduleSave();
    }

    function refreshTextMergeInputPorts(nodeId, nextCount = getTextMergeConnectedInputCount(nodeId) + 1) {
        const node = state.nodes.get(nodeId);
        if (!node?.el || node.type !== 'TextMerge') return;
        const inputsSection = queryNodeControl(node.el, '.node-inputs-section');
        if (!inputsSection) return;

        const nextPorts = Array.from({ length: Math.max(1, nextCount) }, (_, index) => `text_${index + 1}`);
        node.data = node.data || {};
        node.data.inputCount = nextPorts.length;

        const summary = documentRef.getElementById(`${nodeId}-merge-summary`);
        const connectedCount = state.connections.filter((connection) => (
            connection.to.nodeId === nodeId &&
            nextPorts.includes(connection.to.port)
        )).length;
        if (summary) {
            summary.textContent = connectedCount > 0
                ? `已连接 ${connectedCount} 路来源，下游按输入端口顺序接收多条文本。`
                : '连接文本后，下游会按输入端口顺序收到多条文本。';
        }

        const currentPorts = Array.from(inputsSection.querySelectorAll('.node-port.input')).map((port) => port.dataset.port);
        const unchanged = currentPorts.length === nextPorts.length && currentPorts.every((port, index) => port === nextPorts[index]);
        if (unchanged) return;

        inputsSection.innerHTML = nextPorts.map((_, index) => renderTextMergeInputPort(nodeId, index)).join('');
        bindNodePorts(inputsSection);
        bindZoomSettleGuard(inputsSection);

        const validPortSet = new Set(nextPorts);
        const beforeConnectionCount = state.connections.length;
        state.connections = state.connections.filter((connection) => (
            connection.to.nodeId !== nodeId || validPortSet.has(connection.to.port)
        ));
        const removedConnections = beforeConnectionCount !== state.connections.length;
        refreshNodePortGeometry(nodeId, { force: removedConnections });
        updatePortStyles();
        if (removedConnections) onConnectionsChanged();
        scheduleSave();
    }

    function syncImageMergeNodes() {
        state.nodes.forEach((node, nodeId) => {
            if (node.type === 'ImageMerge') refreshImageMergeInputPorts(nodeId);
            if (node.type === 'TextMerge') refreshTextMergeInputPorts(nodeId);
        });
    }

    function syncTextSplitNodeData(id, options = {}) {
        const { refreshPorts = true } = options;
        const node = state.nodes.get(id);
        const outputCountInput = documentRef.getElementById(`${id}-output-count`);
        const splitState = getTextSplitUiState(id);
        if (!node || !splitState) return;

        const separator = normalizeTextSplitDelimiter(splitState.delimiter);
        const presetValue = separator === '\n' ? 'line' : separator === '\n\n' ? 'paragraph' : 'custom';
        const preset = documentRef.getElementById(`${id}-delimiter-preset`);
        // Let a custom separator span multiple keystrokes, even when its prefix is a preset.
        if (preset && !(preset.value === 'custom' && documentRef.activeElement?.id === `${id}-delimiter`)) {
            if (preset.value !== presetValue) {
                preset.value = presetValue;
                const wrapper = preset.nextElementSibling;
                if (wrapper?.matches('.node-select')) renderCustomSelectOptions(preset, wrapper);
            }
            node.el.querySelector('.text-split-delimiter-field').hidden = presetValue !== 'custom';
        }
        if (outputCountInput) outputCountInput.value = String(splitState.outputCount);
        syncTextSplitOutputCountControlState(id, splitState.mergeOutputEnabled);

        node.data.delimiter = splitState.delimiter;
        node.data.outputCount = splitState.outputCount;
        node.data.removeEmptyLines = splitState.removeEmptyLines;
        node.data.previewEnabled = splitState.previewEnabled;
        node.data.mergeOutputEnabled = splitState.mergeOutputEnabled;
        node.data.parts = splitState.parts;
        if (splitState.mergeOutputEnabled) {
            node.data.texts = splitState.parts.slice();
        } else {
            delete node.data.texts;
        }
        Object.keys(node.data).forEach((key) => {
            if (/^part_\d+$/.test(key)) delete node.data[key];
        });
        splitState.parts.forEach((part, index) => {
            node.data[`part_${index + 1}`] = part;
        });

        const summary = documentRef.getElementById(`${id}-split-summary`);
        if (summary) {
            const delimiterText = separator
                ? presetValue === 'line' ? '按行拆分' : presetValue === 'paragraph' ? '按空行拆分' : `按 ${JSON.stringify(splitState.delimiter)} 分割`
                : '未设置分隔字符串，整段作为一个输出';
            const emptyLineText = splitState.removeEmptyLines ? '，已删除空行' : '';
            const outputText = splitState.outputCount === 0
                ? `，自动生成 ${splitState.renderedOutputCount} 个输出端口`
                : `，当前配置 ${splitState.outputCount} 个输出端口`;
            const mergeText = splitState.mergeOutputEnabled ? '，多合一输出为 1 个端口' : outputText;
            summary.textContent = `${delimiterText}${emptyLineText}${mergeText}`;
        }

        const preview = documentRef.getElementById(`${id}-split-preview`);
        if (preview) {
            preview.closest('.text-split-preview-field')?.classList.toggle('hidden', !splitState.previewEnabled);
            // HTML consumes the first newline after <pre>. Keep literal leading newlines in the fragment.
            preview.innerHTML = splitState.parts.length > 0
                ? splitState.parts.map((part, index) => `
                    <div class="text-split-preview-item">
                        <div class="text-split-preview-label">片段 ${index + 1}</div>
                        <pre class="text-split-preview-text">
${escapeHtml(part)}</pre>
                    </div>
                `).join('')
                : '<div class="text-split-preview-empty">运行后显示分割结果</div>';
        }

        if (refreshPorts) {
            refreshTextSplitOutputPorts(id, splitState.renderedOutputCount);
        }

        const requestFrame = documentRef.defaultView?.requestAnimationFrame;
        const scheduleFit = () => {
            if (state.resizing?.nodeId === id) return;
            fitNodeToContent(id);
        };
        if (typeof requestFrame === 'function') {
            requestFrame(() => {
                scheduleFit();
                documentRef.defaultView?.setTimeout(scheduleFit, 80);
            });
        } else {
            scheduleFit();
        }
    }

    function getRememberedNodeDefault(type) {
        if (type !== 'ImageGenerate' && type !== 'VideoGenerate' && type !== 'TextChat' && type !== 'CameraControl') return null;
        if (!state.nodeDefaults || typeof state.nodeDefaults !== 'object') {
            state.nodeDefaults = {};
        }
        if (!state.nodeDefaults[type] || typeof state.nodeDefaults[type] !== 'object') {
            state.nodeDefaults[type] = type === 'CameraControl'
                ? { pitch: 12, yaw: 28, distance: 6.5, fov: 50, roll: 0, cameraViewMode: 'firstPerson' }
                : { apiConfigId: '', providerId: '' };
        }
        return state.nodeDefaults[type];
    }

    function syncNodeProviderOptions(id, type) {
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        const providerSelect = documentRef.getElementById(`${id}-provider`);
        const providerField = documentRef.getElementById(`${id}-provider-field`);
        const node = state.nodes.get(id);
        if (!modelSelect) {
            return { model: null, providerId: '' };
        }

        const selectedModel = state.models.find((candidate) => candidate.id === modelSelect.value) || null;
        const modelProviders = getModelProviders(selectedModel, state.providers);
        if (mountProviderPicker(state, node, { ImageGenerate: 'image', VideoGenerate: 'video',
            TextChat: 'chat', ArkInference: 'inference' }[type], modelSelect, providerSelect)) {
            return { model: selectedModel, providerId: providerSelect.value };
        }
        const currentProviderId = providerSelect?.value || node?.providerId || '';
        const resolvedProviderId = getResolvedProviderIdForModel(selectedModel, state.providers, currentProviderId);
        if (currentProviderId && !resolvedProviderId) {
            if (node) node.providerId = currentProviderId;
            if (providerSelect) {
                providerSelect.replaceChildren(new Option('缺失供应商 · ' + currentProviderId, currentProviderId),
                    ...modelProviders.map(p => new Option(p.name || p.id, p.id)));
                providerSelect.value = currentProviderId;
            }
            providerField?.classList.remove('hidden');
            return { model: selectedModel, providerId: currentProviderId };
        }

        if (providerSelect) {
            providerSelect.innerHTML = modelProviders.length > 0
                ? modelProviders.map((provider) => `<option value="${provider.id}">${provider.name || provider.id}</option>`).join('')
                : '<option value="">-- 暂无可用供应商 --</option>';
            if (!resolvedProviderId && modelProviders.length) providerSelect.prepend(new Option('选择供应商', ''));
            providerSelect.value = resolvedProviderId;
        }
        if (providerField) {
            providerField.classList.toggle('hidden', modelProviders.length === 0);
        }
        if (node) {
            node.providerId = resolvedProviderId;
        }

        return {
            model: selectedModel,
            providerId: resolvedProviderId
        };
    }

    function persistNodeModelSelection(id, type) {
        const defaults = getRememberedNodeDefault(type);
        if (!defaults) return;
        if (type === 'CameraControl') {
            const node = state.nodes.get(id);
            defaults.pitch = Number(node?.data?.pitch ?? defaults.pitch ?? 12);
            defaults.yaw = Number(node?.data?.yaw ?? defaults.yaw ?? 28);
            defaults.distance = Number(node?.data?.distance ?? defaults.distance ?? 6.5);
            defaults.fov = Number(node?.data?.fov ?? defaults.fov ?? 50);
            defaults.roll = Number(node?.data?.roll ?? defaults.roll ?? 0);
            defaults.cameraViewMode = node?.data?.cameraViewMode === 'thirdPerson' ? 'thirdPerson' : 'firstPerson';
            return;
        }
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        const providerSelect = documentRef.getElementById(`${id}-provider`);
        defaults.apiConfigId = modelSelect?.value || '';
        defaults.providerId = providerSelect?.value || state.nodes.get(id)?.providerId || '';
    }

    function getImageGenerateSelectedProtocol(id) {
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        const providerSelect = documentRef.getElementById(`${id}-provider`);
        if (!modelSelect) return null;
        const model = state.models.find((candidate) => candidate.id === modelSelect.value) || null;
        const providerId = providerSelect?.value || state.nodes.get(id)?.providerId || '';
        const provider = getResolvedProviderForModel(model, state.providers, providerId);
        const protocolId = getImageDraftProtocol(model, provider);
        const drafts = state.nodes.get(id)?.data?.protocolParams;
        return getImageGenerateExtraProtocol(getProtocol(protocolId) || builtInImageProtocols.get(protocolId), imageVariantId(model, protocolId), drafts);
    }

    function syncImageGenerateProtocolParams(id) {
        const node = state.nodes.get(id);
        if (!node) return;
        const extraProtocol = getImageGenerateSelectedProtocol(id);
        if (!extraProtocol) return;
        node.data = node.data || {};
        node.data.protocolParams = {
            ...(node.data.protocolParams || {}),
            ...getProtocolParameterValues(id, extraProtocol, 'image', documentRef)
        };
    }

    function syncLayerControls(id) {
        const mode = documentRef.getElementById(`${id}-param-layer_decomposition`);
        if (!mode) return;
        const layers = mode.value === 'true';
        for (const key of ['layer_max_images', 'text_recognition']) {
            const field = documentRef.getElementById(`${id}-${key}-field`);
            if (field) field.classList.toggle('hidden', !layers);
        }
        const sizes = documentRef.getElementById(`${id}-resolution`);
        for (const option of Array.from(sizes?.options || [])) {
            if (option.value === 'auto') option.disabled = !layers;
            if (option.value === 'custom') option.disabled = layers;
        }
    }

    function bindImageGenerateProtocolParamInputs(id, root) {
        syncLayerControls(id);
        const container = root || documentRef.getElementById(`${id}-protocol-params`);
        if (!container) return;
        container.querySelectorAll(`:is(input, select, textarea)[id^="${id}-param-"]`).forEach((input) => {
            if (input.dataset.protocolParamBound === '1') return;
            input.dataset.protocolParamBound = '1';
            const saveProtocolParams = () => {
                syncImageGenerateProtocolParams(id);
                syncLayerControls(id);
                syncImageAdvancedSummary(id);
                if (!state.nodes.get(id)?.isClone) syncClonesFromSource(id);
                scheduleSave();
            };
            input.addEventListener('change', saveProtocolParams);
            input.addEventListener('input', debounce(saveProtocolParams, 500));
        });
    }

    function refreshImageGenerateProtocolParams(id) {
        const container = documentRef.getElementById(`${id}-protocol-params`);
        const node = state.nodes.get(id);
        if (!container || !node) return;
        const extraProtocol = getImageGenerateSelectedProtocol(id);
        const parametersBySection = { output: Object.create(null), rules: Object.create(null) };
        for (const [key, parameter] of Object.entries(extraProtocol?.parameters || {})) {
            const isOutput = imageProtocolOutputFields.has(key) || imageProtocolOutputFields.has(parameter.id);
            const section = isOutput ? 'output' : 'rules';
            parametersBySection[section][key] = parameter;
        }
        const previousRulesOpen = container.querySelector('.image-system-rules')?.open;
        for (const fields of container.querySelectorAll('[data-image-protocol-fields]')) {
            const parameters = parametersBySection[fields.dataset.imageProtocolFields];
            fields.innerHTML = renderProtocolParameters(id, { parameters }, 'image', node.data || {});
        }
        const systemPrompt = documentRef.getElementById(id + '-param-systemPrompt');
        if (systemPrompt && container.contains(systemPrompt)) {
            const field = systemPrompt.closest('.node-field');
            const label = field.querySelector('label');
            const details = documentRef.createElement('details');
            details.className = 'image-system-rules';
            details.open = previousRulesOpen ?? Boolean(systemPrompt.value);
            const summary = documentRef.createElement('summary');
            summary.textContent = label.textContent;
            systemPrompt.setAttribute('aria-label', label.textContent);
            label.replaceWith(details);
            details.append(summary, systemPrompt);
        }
        const markup = container.querySelector(`select[id="${id}-param-edit_guide"] option[value="markup"]`);
        const modelId = state.models.find(model => model.id === documentRef.getElementById(`${id}-apiconfig`)?.value)?.modelId;
        if (markup && !getOpenAiImageCapabilities(modelId)?.supportsMarkup) markup.disabled = true;
        bindZoomSettleGuard(container);
        bindCustomNodeSelects(container);
        bindImageGenerateProtocolParamInputs(id, container);
        bindProtocolReferencePrompts(id, container);
        bindProtocolNumberStepControls(container, documentRef);
    }

    const VIDEO_GENERATE_STANDARD_PROTOCOL_PARAMS = new Set([
        'referenceImages',
        'model'
    ]);

    function getVideoGenerateExtraProtocol(protocol) {
        if (!protocol?.parameters) return null;
        const parameters = Object.entries(protocol.parameters).reduce((acc, [paramId, param]) => {
            const effectiveId = param?.id || paramId;
            if (!VIDEO_GENERATE_STANDARD_PROTOCOL_PARAMS.has(paramId) && !VIDEO_GENERATE_STANDARD_PROTOCOL_PARAMS.has(effectiveId)) {
                acc[paramId] = param;
            }
            return acc;
        }, {});
        return Object.keys(parameters).length > 0 ? { ...protocol, parameters } : null;
    }

    function getVideoGenerateSelectedProtocol(id) {
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        if (!modelSelect) return null;
        const model = state.models.find((candidate) => candidate.id === modelSelect.value) || null;
        const providerId = documentRef.getElementById(`${id}-provider`)?.value || '';
        const provider = getResolvedProviderForModel(model, state.providers, providerId);
        const protocolId = getGenerationInputProtocolId(model, provider);
        const protocol = getProtocol(protocolId) || null;
        if (!protocol) return null;
        if (model?.providerModelId) {
            const spec = videoTemplate(model.protocol, model.modelId);
            if (spec && !spec.matched) return { ...protocol, templateError: spec.error || '模型 ID 与协议不匹配，请检查完整型号和日期后缀。' };
            if (spec?.parameters) return { ...protocol, parameters: spec.parameters };
            if (spec?.family) {
                const parameters = { ...protocol.parameters };
                const choice = (id, label, options = [['true', '开启'], ['false', '关闭']]) => ({
                    id, label, exposed: true, uiControl: 'select', dataType: 'string',
                    options: [{ value: '', label: '随模型默认' }, ...options.map(([value, label]) => ({ value, label }))]
                });
                parameters.duration = choice('duration', '时长', spec.seconds.map(n =>
                    [String(n), n === -1 ? '模型决定' : n + ' 秒']));
                parameters.resolution = choice('resolution', '分辨率', spec.resolutions.map(v => [v, v]));
                parameters.execution_expires_after = { id: 'execution_expires_after', label: '远程任务过期时间（秒）',
                    exposed: true, uiControl: 'number', dataType: 'number', min: 3600, max: 259200, step: 1,
                    placeholder: '留空随服务端默认' };
                parameters.return_last_frame = choice('return_last_frame', '返回尾帧');
                if (spec.draft) parameters.draft = choice('draft', '样片');
                if (spec.family !== 26) parameters.web_search = choice('web_search', '联网搜索');
                if (spec.family !== 25) delete parameters.output_format;
                if (spec.family !== 20) parameters.omni_reference_task_type = choice('omni_reference_task_type', '参考任务',
                    [['auto', '自动'], ['reference', '参考生成'], ['edit', '视频编辑'], ['extend', '视频延长']]);
                delete parameters.camera_fixed;
                for (const id of ['referenceVideoUrls', 'referenceAudioUrls']) {
                    parameters[id] = { ...parameters[id], placeholder: '每行一个媒体 URL' };
                }
                parameters.referenceImages = { ...parameters.referenceImages, portCount: spec.limits?.[0] ?? 9 };
                return { ...protocol, parameters };
            }
            const seconds = spec?.seconds || protocolCatalog.get(model.protocolId)?.parameters?.seconds;
            if (!seconds?.length) return null;
            const options = seconds.map(n => ({ value: n + 's', label: n + '秒' }));
            const previous = state.nodes.get(id)?.data?.protocolParams?.duration;
            if (previous && !options.some(item => item.value === previous)) {
                options.push({ value: previous, label: previous + '（已不可用，请重选）' });
            }
            const parameters = { ...protocol.parameters,
                duration: { ...protocol.parameters.duration, options, defaultValue: options[0].value } };
            if (spec && !spec.video) delete parameters.referenceVideoUrls;
            return { ...protocol, variants: {}, parameters };
        }
        const resolved = resolveDeclarativeProtocolVariant(protocol, model?.modelId);
        if (Object.keys(protocol?.variants || {}).length > 0 && !resolved.matched) return protocol;
        return resolved.configuration;
    }

    function syncVideoGenerateProtocolParams(id) {
        const node = state.nodes.get(id);
        if (!node) return;
        const extraProtocol = getVideoGenerateExtraProtocol(getVideoGenerateSelectedProtocol(id));
        if (!extraProtocol) return;
        node.data = node.data || {};
        node.data = saveProtocolVariantDraft(node.data, getProtocolParameterValues(id, extraProtocol, 'video', documentRef));
    }

    function bindVideoGenerateProtocolParamInputs(id, root) {
        const container = root || documentRef.getElementById(`${id}-protocol-params`);
        if (!container) return;
        container.querySelectorAll(`:is(input, select, textarea)[id^="${id}-param-"]`).forEach((input) => {
            if (input.dataset.protocolParamBound === '1') return;
            input.dataset.protocolParamBound = '1';
            const scheduleProtocolSave = debounce(scheduleSave, 500);
            const updateProtocolDraft = () => {
                syncVideoGenerateProtocolParams(id);
                if (!state.nodes.get(id)?.isClone) syncClonesFromSource(id);
            };
            const saveProtocolParams = () => {
                updateProtocolDraft();
                scheduleProtocolSave();
            };
            input.addEventListener('change', saveProtocolParams);
            input.addEventListener('input', () => {
                updateProtocolDraft();
                scheduleProtocolSave();
            });
        });
    }

    function refreshVideoGenerateProtocolParams(id) {
        const container = documentRef.getElementById(`${id}-protocol-params`);
        const node = state.nodes.get(id);
        if (!container || !node) return;
        container._referencePromptCleanup?.();
        const error = documentRef.getElementById(`${id}-video-protocol-error`);
        const fields = container.querySelectorAll('[data-video-protocol-fields]');

        // 旧数据兼容
        node.data = node.data || {};
        if (node.data.systemPrompt && (!node.data.protocolParams || node.data.protocolParams.systemPrompt === undefined || node.data.protocolParams.systemPrompt === '')) {
            node.data.protocolParams = node.data.protocolParams || {};
            node.data.protocolParams.systemPrompt = node.data.systemPrompt;
            delete node.data.systemPrompt;
        }

        const selectedProtocol = getVideoGenerateSelectedProtocol(id);
        const modelId = documentRef.getElementById(`${id}-apiconfig`)?.value || '';
        const model = state.models.find((candidate) => candidate.id === modelId);
        const hasVariants = Object.keys(selectedProtocol?.variants || {}).length > 0;
        const resolvedVariant = resolveProtocolVariant(selectedProtocol, model?.modelId);
        const hasVariant = Boolean(resolvedVariant.variant);
        const protocolError = selectedProtocol?.templateError || (hasVariants && !hasVariant && selectedProtocol.id !== ARK_VIDEO_PROTOCOL_ID
            ? '当前协议未配置此模型变体；请在供应商与模型设置中检查视频协议。'
            : selectedProtocol && Object.keys(selectedProtocol.parameters || {}).length === 0
                ? '当前协议未声明可编辑视频参数；请在供应商与模型设置中检查视频协议。'
                : '');
        if (error) {
            error.textContent = protocolError;
            error.classList.toggle('hidden', !protocolError);
        }
        if (protocolError) {
            for (const group of fields) group.replaceChildren();
            return;
        }
        const activeVariantId = resolvedVariant.variant ? resolvedVariant.variantId : model?.modelId;
        const draftKey = getProtocolVariantDraftKey(selectedProtocol?.id, activeVariantId);
        if (draftKey && node.data.protocolVariantKey !== draftKey) {
            const legacyKey = getProtocolVariantDraftKey('doubao-video', activeVariantId);
            const fromLegacy = selectedProtocol.id === ARK_VIDEO_PROTOCOL_ID && node.data.protocolVariantKey === legacyKey;
            if (!node.data.protocolVariantDrafts?.[draftKey] && (fromLegacy || !node.data.protocolVariantKey)) {
                const prior = node.data.protocolParams || {};
                node.data.protocolVariantDrafts = { ...node.data.protocolVariantDrafts,
                    [draftKey]: { ...prior, prompt: prior.prompt ?? documentRef.getElementById(`${id}-prompt`)?.value ?? node.data.prompt,
                        ratio: prior.ratio ?? prior.aspect_ratio } };
            }
            node.data = activateProtocolVariantDraft(node.data, {
                protocolId: selectedProtocol.id,
                modelId: activeVariantId,
                parameters: selectedProtocol.parameters
            });
        }
        const extraProtocol = getVideoGenerateExtraProtocol(selectedProtocol);
        const parametersBySection = {
            content: Object.create(null),
            output: Object.create(null),
            advanced: Object.create(null)
        };
        for (const [key, parameter] of Object.entries(extraProtocol?.parameters || {})) {
            const fieldId = parameter.id || key;
            const isPrompt = fieldId === 'prompt'
                || (parameter.required === true && (parameter.uiControl === 'textarea'
                    || (parameter.inputPort === true && parameter.uiControl === 'text')));
            if (isPrompt) parametersBySection.content[key] = parameter;
            else if (videoProtocolOutputFields.has(fieldId) || parameter.required) parametersBySection.output[key] = parameter;
            else parametersBySection.advanced[key] = parameter;
        }
        for (const group of fields) {
            const parameters = parametersBySection[group.dataset.videoProtocolFields];
            group.innerHTML = renderProtocolParameters(id, { parameters }, 'video', node.data);
            if (group.dataset.videoProtocolFields === 'output') {
                for (const select of group.querySelectorAll('select[data-param-id]')) {
                    const key = select.dataset.paramId;
                    if (['ratio', 'aspect_ratio', 'resolution'].includes(key)) {
                        select.dataset.imageSizeChoices = key === 'resolution' ? 'resolution' : 'aspect';
                    }
                }
            }
            if (group.dataset.videoProtocolFields === 'content') {
                group.querySelector('[data-protocol-prompt]')?.closest('.node-field')?.classList.add('image-node-prompt-field', 'node-video-prompt-field');
            }
        }
        bindZoomSettleGuard(container);
        bindCustomNodeSelects(container);
        bindVideoGenerateProtocolParamInputs(id, container);
        bindProtocolReferencePrompts(id, container);
        bindProtocolNumberStepControls(container, documentRef);
    }

    function syncNodeFormData(id, type) {
        const node = state.nodes.get(id);
        if (!node) return;
        node.data = node.data || {};

        if (type === 'ImageSave') node.filename = node.data.filename = readImageSaveFilename(node);

        const readValue = (suffix, fallback = '') => (
            documentRef.getElementById(`${id}-${suffix}`)?.value ?? fallback
        );
        const readChecked = (suffix, fallback = false) => {
            const input = documentRef.getElementById(`${id}-${suffix}`);
            return input ? input.checked === true : fallback;
        };

        if (['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference'].includes(type)) {
            node.apiConfigId = readValue('apiconfig', node.apiConfigId || 'default');
            node.providerId = readValue('provider', node.providerId || '');
            node.data.apiConfigId = node.apiConfigId;
            node.data.providerId = node.providerId;
            node.data.prompt = readValue('prompt', node.data.prompt || '');
            node.data.search = readChecked('search', node.data.search === true);
        }
        if (type === 'ArkInference') node.data.arkParams = readValue('ark-params', node.data.arkParams || '');

        if (type === 'ImageGenerate') {
            node.data.aspect = readValue('aspect', node.data.aspect || '');
            node.data.resolution = readValue('resolution', node.data.resolution || '');
            node.data.customWidth = readValue('custom-resolution-width', node.data.customWidth || '');
            node.data.customHeight = readValue('custom-resolution-height', node.data.customHeight || '');
            node.data.quality = readValue('quality', node.data.quality ?? 'auto');
            node.data.moderation = readValue('moderation', node.data.moderation ?? 'auto');
            node.data.background = readValue('background', node.data.background ?? 'auto');
            node.data.generationCount = Math.max(1, parseInt(readValue('generation-count', node.data.generationCount || '1'), 10) || 1);
            syncImageGenerateProtocolParams(id);
        }

        if (type === 'VideoGenerate') {
            node.data.aspect = readValue('aspect', node.data.aspect || '16:9');
            node.data.useVideoSizeParam = readChecked('use-size-param', node.data.useVideoSizeParam === true);
            node.data.enhancePrompt = readChecked('enhance-prompt', node.data.enhancePrompt === true);
            node.data.enableUpsample = readChecked('enable-upsample', node.data.enableUpsample === true);
            node.data.doubaoResolution = readValue('doubao-resolution', node.data.doubaoResolution || '720p');
            node.data.doubaoDuration = readValue('doubao-duration', node.data.doubaoDuration || '5');
            node.data.doubaoCameraFixed = readChecked('doubao-camera-fixed', node.data.doubaoCameraFixed === true);
            node.data.doubaoGenerateAudio = readChecked('doubao-generate-audio', node.data.doubaoGenerateAudio === true);
            node.data.doubaoWatermark = readChecked('doubao-watermark', node.data.doubaoWatermark === true);
            node.data.doubaoSeed = readValue('doubao-seed', node.data.doubaoSeed || '');
            syncVideoGenerateProtocolParams(id);
        }

        if (type === 'TextChat') {
            node.data.sysprompt = readValue('sysprompt', node.data.sysprompt || '');
            node.data.fixed = readChecked('fixed', node.data.fixed === true);
            const searchInput = documentRef.getElementById(`${id}-search`);
            if (searchInput) searchInput.disabled = node.isClone === true || searchInput.dataset.runningLockApplied === '1';
            const systemSummary = documentRef.getElementById(`${id}-system-summary`);
            if (systemSummary) systemSummary.textContent = formatSystemPromptPreview(node.data.sysprompt);
        }
    }

    function isNodeRunning(id) {
        return state.runningNodeIds?.has(id) || state.nodes.get(id)?.el?.classList.contains('running');
    }

    function blockRunningNodeMutation(id, event, message = '节点正在运行，暂不能修改') {
        if (!isNodeRunning(id)) return false;
        event?.preventDefault?.();
        event?.stopPropagation?.();
        showToast(message, 'warning');
        return true;
    }

    function bindNodeRunCancelButton(id, el) {
        const button = queryNodeControl(el, '.node-run-cancel-btn');
        if (!button || button.dataset.bound === '1') return;
        button.dataset.bound = '1';
        const cleanup = bindMouseNodeRunCancelHold({
            button,
            nodeId: id,
            isNodeRunning,
            cancelRunningNode,
            showToast,
            documentRef
        });
        if (!Array.isArray(el._cleanupFns)) el._cleanupFns = [];
        el._cleanupFns.push(cleanup);
    }

    function bindExpandableElementResize(nodeId, element) {
        if (!element || typeof ResizeObserver === 'undefined') return;
        const node = state.nodes.get(nodeId);
        if (node?.type === 'Text') return;
        if (element.classList?.contains('chat-response-area')) return;

        let frameId = null;
        const scheduleFit = () => {
            if (state.resizing?.nodeId === nodeId) return;
            if (frameId !== null) return;
            frameId = requestAnimationFrame(() => {
                frameId = null;
                if (state.resizing?.nodeId === nodeId) return;
                fitNodeToContent(nodeId, { reason: 'element-resize' });
            });
        };

        const observer = new ResizeObserver(() => scheduleFit());
        observer.observe(element);

        if (!Array.isArray(element._cleanupFns)) {
            element._cleanupFns = [];
        }
        element._cleanupFns.push(() => {
            observer.disconnect();
            if (frameId !== null) cancelAnimationFrame(frameId);
        });

        setTimeout(scheduleFit, 0);
    }

    function syncImageGenerateResolutionOptions(id) {
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        const providerSelect = documentRef.getElementById(`${id}-provider`);
        const resolutionSelect = documentRef.getElementById(`${id}-resolution`);
        const aspectSelect = documentRef.getElementById(`${id}-aspect`);
        if (!modelSelect || !resolutionSelect || !aspectSelect) return;

        const { model, providerId: selectedProviderId } = syncNodeProviderOptions(id, 'ImageGenerate');
        const provider = getResolvedProviderForModel(model, state.providers, selectedProviderId);
        if ((!model || !provider) && resolutionSelect.dataset.boundDraft) {
            updateImageGenerateMaskPortVisibility(id, model?.id || '', selectedProviderId);
            return;
        }
        const protocol = getImageDraftProtocol(model, provider);
        const variantId = imageVariantId(model, protocol);
        const draft = switchImageGenerationDraft(state.nodes.get(id), documentRef, {
            model, providerId: provider?.id, protocol
        });
        const controls = normalizeImageSizeControls(draft, protocol, variantId);
        const conflicts = model?.providerModelId || !provider ? imageSizeConflicts(draft, protocol, variantId) : {};
        const options = getImageResolutionOptionsForModel(model, state.providers, selectedProviderId);
        resolutionSelect.innerHTML = options
            .map((option) => `<option value="${option.value}">${option.label}</option>`)
            .join('');
        resolutionSelect.value = controls.resolution;
        if (conflicts.resolution) showRetiredImageValue(resolutionSelect, draft.resolution);
        for (const [suffix, value] of [['width', controls.customWidth], ['height', controls.customHeight]]) {
            const input = documentRef.getElementById(`${id}-custom-resolution-${suffix}`);
            if (input) input.value = value;
        }
        const search = documentRef.getElementById(`${id}-search`);
        if (search) search.checked = draft.search === true;
        const isNewApiAsyncImage = protocol === 'newapi-image-async';
        updateImageGenerateAspectAvailability(id, protocol, controls.aspect, variantId);
        if (conflicts.aspect) {
            showRetiredImageValue(aspectSelect, draft.aspect);
            aspectSelect.disabled = false;
        }
        syncImageParameterControls(documentRef, id, protocol, variantId, model, draft, provider);
        updateImageGenerateMaskPortVisibility(id, model?.id || '', selectedProviderId);
        updateImageGenerateAsyncFieldsVisibility(id, isNewApiAsyncImage);
        documentRef.getElementById(`${id}-search-field`)?.classList.toggle('hidden', !supportsImageWebSearch(protocol, variantId));
        updateImageGenerateCustomResolutionVisibility(id);
        refreshImageGenerateProtocolParams(id);
        syncImageAdvancedSummary(id);
    }

    function syncImageAdvancedSummary(id) {
        const details = documentRef.getElementById(`${id}-advanced-parameters`);
        const summary = documentRef.getElementById(`${id}-advanced-summary`);
        if (!details || !summary) return;
        const fields = ['moderation', 'background'].map((name) => ({
            field: documentRef.getElementById(`${id}-${name}-field`),
            control: documentRef.getElementById(`${id}-${name}`)
        }));
        const visibleFields = fields.filter(({ field }) => field && !field.classList.contains('hidden'));
        const configured = visibleFields.filter(({ control }) => control?.value).map(({ field, control }) => {
            const label = field.querySelector('label')?.textContent || '';
            const value = control.selectedOptions?.[0]?.textContent || control.value;
            return `${label}：${value}`;
        });
        const node = state.nodes.get(id);
        const model = state.models.find(item => item.id === documentRef.getElementById(`${id}-apiconfig`)?.value) || {};
        const provider = getResolvedProviderForModel(model, state.providers, documentRef.getElementById(`${id}-provider`)?.value) || {};
        const supportsThinking = getThinkingCapability({ model, provider, task: 'image', protocol: model.protocol }).supported;
        const thinking = node?.el ? queryNodeControl(node.el, '.thinking-control') : null;
        const hasThinkingDraft = Boolean(node?.data?.thinking && node.data.thinking.mode !== 'inherit');
        if (thinking) thinking.hidden = !supportsThinking && !hasThinkingDraft;
        if (node?.data?.thinking && node.data.thinking.mode !== 'inherit') configured.push(supportsThinking ? '思考：已自定义' : '思考草稿：当前不适用');
        const search = documentRef.getElementById(`${id}-search-field`);
        const hasSearch = search && !search.classList.contains('hidden');
        if (hasSearch && documentRef.getElementById(`${id}-search`)?.checked) configured.push('搜索：开启');
        const extra = getImageGenerateSelectedProtocol(id);
        const format = documentRef.getElementById(`${id}-param-output_format`)?.value;
        const editGuide = getImageEditGuideLabel(node);
        const editGuidePort = node?.el?.querySelector('.node-port.input[data-port="mask"]');
        const editGuidePortLabel = editGuidePort?.querySelector('.port-label');
        if (editGuidePortLabel && editGuidePortLabel.textContent !== editGuide) {
            editGuidePortLabel.textContent = editGuide;
            editGuidePort.title = editGuide;
            editGuidePort.setAttribute('aria-label', `连接输入端口：${editGuide}`);
            updateImageGenerateMaskPortVisibility(id, model.id, provider.id);
        }
        for (const [key, parameter] of Object.entries(extra?.parameters || {})) {
            const control = documentRef.getElementById(`${id}-param-${parameter.id || key}`);
            if (!control) continue;
            if (extra.id === 'openai' && imageProtocolOutputFields.has(key)) {
                const active = isOpenAiImageOutputFieldActive(key, format);
                control.closest('.node-field')?.classList.toggle('hidden', !active);
                if (!active) continue;
            }
            const value = node?.data?.protocolParams?.[key];
            if (value !== undefined && value !== '' && String(value) !== String(parameter.defaultValue ?? '')) {
                configured.push(`${parameter.label || parameter.name || key}：${String(value)}`);
            }
        }
        details.classList.toggle('hidden', visibleFields.length === 0 && !hasSearch && !supportsThinking && !hasThinkingDraft && !extra);
        summary.textContent = configured.length > 0 ? configured.join(' · ') : '默认设置';
    }

    function updateImageGenerateAspectAvailability(id, protocol, aspect = null, modelId) {
        const aspectSelect = documentRef.getElementById(`${id}-aspect`);
        const resolutionSelect = documentRef.getElementById(`${id}-resolution`);
        if (!aspectSelect || !resolutionSelect) return;
        const control = getImageAspectSelectState(protocol, resolutionSelect.value, aspect ?? aspectSelect.value, modelId);
        aspectSelect.innerHTML = control.options
            .map((option) => `<option value="${option.value}" ${option.disabled ? 'disabled' : ''}>${option.label}</option>`)
            .join('');
        aspectSelect.value = control.value;
        aspectSelect.disabled = control.disabled;
        aspectSelect.title = control.title;
    }

    function updateImageGenerateMaskPortVisibility(id, apiConfigId, providerId) {
        const node = state.nodes.get(id);
        const maskPort = node?.el?.querySelector('.node-port.input[data-port="mask"]');
        if (!maskPort) return;
        // Model controls can change before their selection is copied back into the node.
        const contract = resolveImageGenerationInputContract(state, apiConfigId == null ? node : { apiConfigId, providerId });
        const supported = node.data?.protocolParams?.edit_guide === 'markup' ? contract.supportsMarkup : contract.supportsMask;
        // Keep an existing wire reachable after a model switch so the user can disconnect it.
        const shouldShow = supported || state.connections.some(edge => edge.to.nodeId === id && edge.to.port === 'mask');
        const wasHidden = maskPort.classList.contains('hidden');
        maskPort.classList.toggle('hidden', !shouldShow);
        maskPort.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
        if (wasHidden !== !shouldShow) {
            connectionProjection?.nodeGeometryChanged(id);
            updatePortStyles();
        }
    }

    function updateImageGenerateAsyncFieldsVisibility(id, isNewApiAsyncImage) {
        [
            `${id}-image-async-result-field`,
            `${id}-resume-image-id-field`,
            `${id}-resume-image-field`
        ].forEach((fieldId) => {
            const field = documentRef.getElementById(fieldId);
            if (field) field.classList.toggle('hidden', !isNewApiAsyncImage);
        });
    }

    function updateImageGenerateCustomResolutionVisibility(id) {
        const resolutionSelect = documentRef.getElementById(`${id}-resolution`);
        const customField = documentRef.getElementById(`${id}-custom-resolution-field`);
        if (!resolutionSelect || !customField) return;
        const custom = resolutionSelect.value === 'custom';
        customField.classList.toggle('hidden', !custom);
        documentRef.getElementById(`${id}-requested-resolution`)?.classList.toggle('hidden', custom);
        updateImageGenerateCustomResolutionValidation(id);
        syncImageGenerateRequestResolution(id);
    }

    function syncImageGenerateRequestResolution(id) {
        const modelId = documentRef.getElementById(`${id}-apiconfig`)?.value;
        const model = state.models.find((candidate) => candidate.id === modelId);
        const providerId = documentRef.getElementById(`${id}-provider`)?.value || '';
        const provider = getResolvedProviderForModel(model, state.providers, providerId);
        const protocol = getImageDraftProtocol(model, provider);
        const resolution = documentRef.getElementById(`${id}-resolution`)?.value || '';
        const output = documentRef.getElementById(`${id}-requested-resolution`);
        const aspect = documentRef.getElementById(`${id}-aspect`)?.value || '';
        if (!output) return;
        if (!model || !provider) {
            output.textContent = '请确认模型和供应商';
            return;
        }
        if (model?.providerModelId) {
            const draft = readImageGenerationSettings(state.nodes.get(id), documentRef);
            const conflicts = imageParameterConflicts(draft, protocol, getImageParameterValues(protocol, '', model));
            if (conflicts.length) {
                output.classList.remove('hidden');
                output.textContent = `${conflicts.join('、')} 已不可用，请重新选择。`;
                return;
            }
            output.classList.toggle('hidden', resolution === 'custom');
        }
        try {
            output.textContent = resolveImageRequestSize({
                protocol, modelId: imageVariantId(model, protocol), resolution, aspect,
                customWidth: documentRef.getElementById(`${id}-custom-resolution-width`)?.value || '',
                customHeight: documentRef.getElementById(`${id}-custom-resolution-height`)?.value || ''
            }).display;
        } catch {
            output.textContent = '请输入有效的宽度和高度';
        }
    }

    function updateImageGenerateCustomResolutionValidation(id) {
        const resolutionSelect = documentRef.getElementById(`${id}-resolution`);
        const widthInput = documentRef.getElementById(`${id}-custom-resolution-width`);
        const heightInput = documentRef.getElementById(`${id}-custom-resolution-height`);
        const hint = documentRef.getElementById(`${id}-custom-resolution-hint`);
        if (!resolutionSelect || !widthInput || !heightInput || !hint) return true;

        if (resolutionSelect.value !== 'custom') {
            hint.textContent = '';
            hint.style.display = 'none';
            widthInput.classList.remove('invalid');
            heightInput.classList.remove('invalid');
            return true;
        }

        const model = state.models.find(item => item.id === documentRef.getElementById(`${id}-apiconfig`)?.value);
        const provider = getResolvedProviderForModel(model, state.providers, documentRef.getElementById(`${id}-provider`)?.value);
        const result = validateModelImageSize(model, widthInput.value, heightInput.value, getImageDraftProtocol(model, provider));
        const isValid = result.valid;
        hint.textContent = isValid ? '' : result.errors.join(' ');
        hint.style.display = isValid ? 'none' : 'block';
        widthInput.classList.toggle('invalid', !isValid);
        heightInput.classList.toggle('invalid', !isValid);
        return isValid;
    }

    function normalizeImageGenerateCountValue(value) {
        return Math.max(1, parseInt(value || '1', 10) || 1);
    }

    function syncImageGenerateCount(id) {
        const input = documentRef.getElementById(`${id}-generation-count`);
        if (!input) return;
        const count = normalizeImageGenerateCountValue(input.value);
        input.value = String(count);

        const node = state.nodes.get(id);
        if (node) {
            node.generationCount = count;
            node.data.generationCount = count;
        }
    }

    function getPx(style, name) {
        const value = parseFloat(style.getPropertyValue(name));
        return Number.isFinite(value) ? value : 0;
    }

    function getBoxExtras(style, axis) {
        if (axis === 'x') {
            return getPx(style, 'padding-left') + getPx(style, 'padding-right') +
                getPx(style, 'border-left-width') + getPx(style, 'border-right-width');
        }
        return getPx(style, 'padding-top') + getPx(style, 'padding-bottom') +
            getPx(style, 'border-top-width') + getPx(style, 'border-bottom-width');
    }

    function getOuterExtras(style, axis) {
        if (axis === 'x') {
            return getPx(style, 'margin-left') + getPx(style, 'margin-right');
        }
        return getPx(style, 'margin-top') + getPx(style, 'margin-bottom');
    }

    function getLayoutGap(style, axis) {
        if (axis === 'x') {
            return getPx(style, 'column-gap') || getPx(style, 'gap') || 0;
        }
        return getPx(style, 'row-gap') || getPx(style, 'gap') || 0;
    }

    function isVisibleElement(el) {
        if (!el) return false;
        if (el.checkVisibility && !el.checkVisibility()) return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'collapse' && el.offsetParent !== null;
    }

    function isResizableMediaElement(el) {
        return Boolean(el?.matches?.(NODE_RESIZABLE_MEDIA_SELECTOR));
    }

    function getResizeTargetBaseMetrics(el) {
        const style = getComputedStyle(el);
        const minHeight = getPx(style, 'min-height');
        const measuredHeight = el.offsetHeight ||
            el.getBoundingClientRect?.().height ||
            parseFloat(el.style.height || '0') ||
            minHeight;
        return {
            style,
            minHeight,
            startHeight: Math.max(minHeight, measuredHeight || 0)
        };
    }

    function collectNodeTextareaResizeTargets(el) {
        const body = el?.querySelector?.('.node-body');
        if (!body) return [];
        const isChatNode = el.classList.contains('node-chat');
        const textareaTargets = Array.from(body.querySelectorAll('textarea'))
            .filter(isVisibleElement)
            .filter((textarea) => !textarea.classList.contains('text-split-delimiter'))
            .filter((textarea) => {
                if (!isChatNode) return true;
                return textarea.closest('.node-chat-prompt-field') || textarea.closest('.node-chat-system-field');
            })
            .map((textarea) => {
                const { style, minHeight, startHeight } = getResizeTargetBaseMetrics(textarea);
                const borderY = getPx(style, 'border-top-width') + getPx(style, 'border-bottom-width');
                const contentHeight = Math.max(minHeight, (textarea.scrollHeight || startHeight) + borderY);
                return {
                    el: textarea,
                    resizeRole: 'chat-input',
                    startHeight,
                    minHeight,
                    contentHeight,
                    weight: Math.max(1, startHeight)
                };
            })
            .filter((target) => target.startHeight > 0);

        const chatResponseTargets = isChatNode
            ? Array.from(body.querySelectorAll('.chat-response-area'))
                .filter(isVisibleElement)
                .filter((responseArea) => !responseArea.closest('.node-chat-response-field.is-empty'))
                .map((responseArea) => {
                    const { minHeight, startHeight } = getResizeTargetBaseMetrics(responseArea);
                    return {
                        el: responseArea,
                        resizeRole: 'chat-response',
                        startHeight,
                        minHeight,
                        // Chat responses should only resize with the node, not expand to reveal all content.
                        contentHeight: startHeight,
                        weight: Math.max(1, startHeight)
                    };
                })
                .filter((target) => target.startHeight > 0)
            : [];

        const textSplitPreviewTargets = Array.from(body.querySelectorAll('.text-split-preview-text'))
            .filter(isVisibleElement)
            .map((previewText) => {
                const { style, minHeight, startHeight } = getResizeTargetBaseMetrics(previewText);
                const borderY = getPx(style, 'border-top-width') + getPx(style, 'border-bottom-width');
                const contentHeight = Math.max(minHeight, (previewText.scrollHeight || startHeight) + borderY);
                const growthCapacity = Math.max(0, contentHeight - startHeight);
                return {
                    el: previewText,
                    startHeight,
                    minHeight,
                    contentHeight,
                    weight: Math.max(1, growthCapacity)
                };
            })
            .filter((target) => target.startHeight > 0);

        return textareaTargets.concat(chatResponseTargets, textSplitPreviewTargets);
    }

    function getResizeTargetsMaxNodeHeight(startHeight, targets) {
        if (!Array.isArray(targets) || !targets.length) return null;
        let extraHeight = 0;
        for (const target of targets) {
            const maxHeight = Number(target?.maxHeight);
            if (!Number.isFinite(maxHeight) || maxHeight <= 0) return null;
            const minHeight = Math.max(0, Number(target.minHeight) || 0);
            const startTargetHeight = Math.max(minHeight, Number(target.startHeight) || minHeight);
            extraHeight += Math.max(0, maxHeight - startTargetHeight);
        }
        return Math.max(0, Number(startHeight) || 0) + extraHeight;
    }

    function getResizeTargetsMinNodeHeight(startHeight, targets) {
        if (!Array.isArray(targets) || !targets.length) return Math.max(0, Number(startHeight) || 0);
        let shrinkCapacity = 0;
        for (const target of targets) {
            const minHeight = Math.max(0, Number(target?.minHeight) || 0);
            const startTargetHeight = Math.max(minHeight, Number(target?.startHeight) || minHeight);
            shrinkCapacity += Math.max(0, startTargetHeight - minHeight);
        }
        return Math.max(0, (Number(startHeight) || 0) - shrinkCapacity);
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
        const extraSelectSpace = control.tagName === 'SELECT' ? 14 : 0;
        const minWidth = getPx(style, 'min-width');

        if (control.tagName === 'SELECT') {
            const isModelSelect = control.id.endsWith('-apiconfig');
            const selectedOption = control.selectedOptions?.[0];
            const optionTextWidth = isModelSelect
                ? measureTextWidth(selectedOption?.textContent || control.value || '', font)
                : Array.from(control.options || []).reduce((max, option) => {
                    return Math.max(max, measureTextWidth(option.textContent || option.value || '', font));
                }, 0);
            const maxWidth = 236;
            return Math.ceil(Math.min(optionTextWidth + horizontalPadding + horizontalBorder + extraSelectSpace, maxWidth));
        }

        if (control.tagName === 'BUTTON') {
            const text = String(control.textContent || '').replace(/\s+/g, ' ').trim();
            const textWidth = text ? measureTextWidth(text, font) : 0;
            const children = Array.from(control.children).filter(isVisibleElement);
            const childrenWidth = children.reduce((total, child) => {
                return total + (child.getBoundingClientRect?.().width || child.offsetWidth || 0);
            }, 0);
            const gap = getLayoutGap(style, 'x') * Math.max(0, children.length + (text ? 1 : 0) - 1);
            return Math.ceil(Math.max(minWidth, textWidth + childrenWidth + gap + horizontalPadding + horizontalBorder));
        }

        if (control.tagName === 'TEXTAREA') {
            return Math.ceil(Math.max(minWidth, horizontalPadding + horizontalBorder + 32));
        }

        const text = control.value || control.placeholder || '';
        return Math.ceil(Math.max(minWidth, measureTextWidth(text, font) + horizontalPadding + horizontalBorder));
    }

    function getElementMinimumWidth(el) {
        if (!isVisibleElement(el)) return 0;
        const style = getComputedStyle(el);
        const minWidth = getPx(style, 'min-width');
        const marginX = getOuterExtras(style, 'x');

        if (isResizableMediaElement(el)) {
            return Math.ceil(minWidth + marginX);
        }

        if (el.matches?.('input, select, textarea, button')) {
            return Math.ceil(Math.max(minWidth, getControlContentWidth(el)) + marginX);
        }

        const children = Array.from(el.children).filter(isVisibleElement);
        if (!children.length) {
            return Math.ceil(minWidth + marginX);
        }

        const display = style.display || '';
        const flexDirection = style.flexDirection || 'row';
        const gap = getLayoutGap(style, 'x');
        const childWidths = children.map((child) => getElementMinimumWidth(child));
        const contentWidth = (display.includes('flex') && !flexDirection.startsWith('column')) ||
            display.includes('grid') ||
            el.classList.contains('save-btn-group') ||
            el.classList.contains('image-resize-mode-group')
            ? childWidths.reduce((total, width) => total + width, 0) + Math.max(0, childWidths.length - 1) * gap
            : Math.max(0, ...childWidths);

        return Math.ceil(Math.max(minWidth, contentWidth + getBoxExtras(style, 'x')) + marginX);
    }

    function getElementMinimumHeight(el) {
        if (!isVisibleElement(el)) return 0;
        const style = getComputedStyle(el);
        const minHeight = getPx(style, 'min-height');
        const marginY = getOuterExtras(style, 'y');

        if (el.classList.contains('chat-response-wrapper') || el.classList.contains('chat-response-area')) {
            const explicitHeightValue = String(el.style?.height || '');
            const explicitHeight = /px$/i.test(explicitHeightValue) ? parseFloat(explicitHeightValue) : NaN;
            const computedHeight = parseFloat(style.height || '0');
            const fixedHeight = Number.isFinite(explicitHeight) && explicitHeight > 0
                ? explicitHeight
                : (Number.isFinite(computedHeight) && computedHeight > 0 ? computedHeight : minHeight);
            return Math.ceil(Math.max(minHeight, fixedHeight) + marginY);
        }

        if (isResizableMediaElement(el)) {
            return Math.ceil(minHeight + marginY);
        }

        if (el.matches?.('input, select, textarea, button')) {
            return Math.ceil(Math.max(minHeight, el.offsetHeight || 0) + marginY);
        }

        const children = Array.from(el.children).filter(isVisibleElement);
        if (!children.length) {
            return Math.ceil(Math.max(minHeight, el.offsetHeight || 0) + marginY);
        }

        const display = style.display || '';
        const flexDirection = style.flexDirection || 'row';
        const gap = getLayoutGap(style, 'y');
        const childHeights = children.map((child) => getElementMinimumHeight(child));
        const contentHeight = (display.includes('flex') && !flexDirection.startsWith('column')) ||
            display.includes('grid') ||
            el.classList.contains('save-btn-group') ||
            el.classList.contains('image-resize-mode-group')
            ? Math.max(0, ...childHeights)
            : childHeights.reduce((total, height) => total + height, 0) + Math.max(0, childHeights.length - 1) * gap;

        return Math.ceil(Math.max(minHeight, contentHeight + getBoxExtras(style, 'y')) + marginY);
    }

    function getFlexContentWidth(container) {
        if (!container) return 0;
        const style = getComputedStyle(container);
        const gap = getPx(style, 'column-gap') || getPx(style, 'gap') || 0;
        const children = Array.from(container.children).filter((child) => child.offsetParent !== null);
        const contentWidth = children.reduce((total, child) => {
            const childStyle = getComputedStyle(child);
            const marginX = getPx(childStyle, 'margin-left') + getPx(childStyle, 'margin-right');
            const childWidth = child.classList.contains('node-title')
                ? Math.min(child.scrollWidth || child.offsetWidth || 0, 96)
                : (child.offsetWidth || child.scrollWidth || 0);
            return total + Math.ceil(childWidth + marginX);
        }, 0);
        return contentWidth + Math.max(0, children.length - 1) * gap;
    }

    function getHeaderMinimumWidth(header, fallbackWidth) {
        if (!header) return fallbackWidth;
        const style = getComputedStyle(header);
        const paddingX = getPx(style, 'padding-left') + getPx(style, 'padding-right');
        const leftWidth = getFlexContentWidth(header.querySelector('.header-left'));
        const rightWidth = getFlexContentWidth(header.querySelector('.header-right'));
        const headerGap = getPx(style, 'column-gap') || getPx(style, 'gap') || 12;
        return Math.ceil(paddingX + leftWidth + rightWidth + headerGap);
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

    function bindImageFirstMediaDragGuard(id, type, el) {
        if (type !== 'ImageImport' && type !== 'ImagePreview') return;
        let stopTracking = () => {};
        const nodeAtBind = state.nodes.get(id);
        const start = event => {
            const node = state.nodes.get(id);
            if (event.button !== 0 || node?.el !== el || !node.parameterRoot) return;
            if (event.target.closest('button, input, textarea, select, label, .preview-controls, .image-save-preview-nav, .image-import-url-refresh, [contenteditable="true"]')) return;
            stopTracking();
            node.imageFirstMediaDragged = false;
            const startX = event.clientX, startY = event.clientY;
            const track = move => {
                if (Math.abs(move.clientX - startX) > 2 || Math.abs(move.clientY - startY) > 2) node.imageFirstMediaDragged = true;
            };
            stopTracking = () => {
                documentRef.removeEventListener('mousemove', track, true);
                documentRef.removeEventListener('mouseup', stopTracking, true);
                documentRef.defaultView?.removeEventListener('blur', stopTracking);
            };
            documentRef.addEventListener('mousemove', track, true);
            documentRef.addEventListener('mouseup', stopTracking, true);
            documentRef.defaultView?.addEventListener('blur', stopTracking);
        };
        const media = queryNodeControls(el, '.file-drop-zone, .image-import-url-preview, .preview-container');
        media.forEach(surface => surface.addEventListener('mousedown', start, true));
        (el._cleanupFns ||= []).push(() => {
            stopTracking();
            media.forEach(surface => surface.removeEventListener('mousedown', start, true));
            if (nodeAtBind) delete nodeAtBind.imageFirstMediaDragged;
        });
    }

    function bindNodeInteractions({ id, type, el }) {
        bindNodeMediaAspect(state.nodes.get(id), { fitNode: (nodeId, options) => {
            if (state.nodes.get(nodeId)?.el === el) fitNodeToContent(nodeId, options);
        }, windowRef: documentRef.defaultView });
        const createNodeDraggingState = (nodeIds, pos, isCloneDrag) => {
            const startPositions = new Map();
            const draggedNodeIds = new Set(nodeIds);

            nodeIds.forEach((nid) => {
                const node = state.nodes.get(nid);
                if (node) {
                    startPositions.set(nid, { x: node.x, y: node.y, node });
                }
            });

            const portOffsets = new Map();
            const connectionsToUpdate = [];
            const {
                internalConnections,
                externalConnections
            } = isCloneDrag ? collectConnectionSnapshotsForNodes(state, nodeIds)
                : { internalConnections: [], externalConnections: [] };

            for (const conn of state.connections) {
                const isFromDragged = draggedNodeIds.has(conn.from.nodeId);
                const isToDragged = draggedNodeIds.has(conn.to.nodeId);
                if (isFromDragged || isToDragged) {
                    // The projection already indexes paths and translates internal wires
                    // from their published geometry. Only boundary wires need offsets.
                    if (connectionProjection?.beginInteraction) {
                        if (isFromDragged && isToDragged) continue;
                    } else {
                        const pathEl = connectionsGroup.querySelector(`path[data-conn-id="${conn.id}"]`);
                        connectionsToUpdate.push({ conn, pathEl });
                    }
                    [{ p: conn.from, d: 'output' }, { p: conn.to, d: 'input' }].forEach((item) => {
                        const key = `${item.p.nodeId}-${item.p.port}-${item.d}`;
                        if (!portOffsets.has(key)) {
                            const portPos = getPortPosition(item.p.nodeId, item.p.port, item.d);
                            const node = state.nodes.get(item.p.nodeId);
                            if (node) portOffsets.set(key, { dx: portPos.x - node.x, dy: portPos.y - node.y });
                        }
                    });
                }
            }

            return {
                nodes: nodeIds,
                workflowId: getWorkflowId?.(),
                startX: pos.x,
                startY: pos.y,
                startPositions,
                portOffsets,
                connectionsToUpdate,
                isCloneDrag,
                cloned: false,
                internalConnections,
                externalConnections
            };
        };

        const stopBatchConnectionFollowupClick = (event) => {
            if (!state.batchConnectionMode?.sourceNodeId) return;
            event.preventDefault();
            event.stopPropagation();
        };

        el.addEventListener('click', stopBatchConnectionFollowupClick, true);
        el.addEventListener('dblclick', stopBatchConnectionFollowupClick, true);

        const textEditor = type === 'Text' ? el.querySelector('.text-node-editor') : null;
        const originalTextPreview = type === 'ImageImport' ? el.querySelector('[data-file-import-preview]') : null;
        if (originalTextPreview) {
            originalTextPreview.title = '拖动移动节点，双击选取文字';
            originalTextPreview.addEventListener('dblclick', event => {
                if (event.altKey || event.ctrlKey || event.metaKey || documentRef.activeElement === originalTextPreview) return;
                event.preventDefault();
                originalTextPreview.focus({ preventScroll: true });
            });
            originalTextPreview.addEventListener('keydown', event => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                el.focus({ preventScroll: true });
            });
        }
        const isTextEditingSurface = target => textEditor && (
            target === textEditor || (!target.closest('.node-header, button, input, textarea, select, .port, .node-resize-handle, .text-multi-nav')
                && (target === el || target.closest('.node-body, .node-glass-bg')))
        );
        const beginEditing = () => {
            const node = state.nodes.get(id);
            if (!node || node.isClone || isNodeRunning(id) || textEditor.disabled || textEditor.readOnly || state.batchConnectionMode?.sourceNodeId) return;
            textEditor.focus({ preventScroll: true });
        };
        // Background execution uses a windowless document and needs no interactive text tools.
        if (textEditor && documentRef.defaultView) {
            const title = el.querySelector('.node-title');
            if (title) { title.id = `${id}-text-title`; el.setAttribute('aria-labelledby', title.id); }
            else el.setAttribute('aria-label', '文本节点');
            el.setAttribute('role', 'group');
            const tools = documentRef.createElement('div');
            tools.className = 'text-node-tools';
            const mode = documentRef.createElement('span');
            mode.className = 'text-node-mode';
            mode.id = `${id}-text-help`;
            const updateMode = () => {
                const node = state.nodes.get(id);
                const locked = node?.isClone ? '克隆只读 · 可查看全文'
                    : isNodeRunning(id) ? '运行中 · 暂不可编辑'
                    : textEditor.disabled || textEditor.readOnly ? '只读 · 可查看全文' : '';
                mode.textContent = locked || (documentRef.activeElement === textEditor ? '编辑中 · Esc 结束' : '预览 · 双击正文编辑');
                mode.title = locked || '双击正文或聚焦节点后按 Enter / F2 编辑，Esc 结束';
            };
            updateMode();
            textEditor.addEventListener('focus', updateMode);
            textEditor.addEventListener('blur', updateMode);
            el.addEventListener('pointerenter', updateMode);
            el.addEventListener('focusin', updateMode);
            const modeObserver = new documentRef.defaultView.MutationObserver(updateMode);
            modeObserver.observe(textEditor, { attributes: true, attributeFilter: ['disabled', 'readonly'] });
            modeObserver.observe(el, { attributes: true, attributeFilter: ['class'] });
            (el._cleanupFns ||= []).push(() => modeObserver.disconnect());
            const instructions = documentRef.createElement('span');
            instructions.id = `${id}-text-keys`;
            instructions.hidden = true;
            instructions.textContent = '可编辑时，双击正文或聚焦节点后按 Enter / F2 编辑，Esc 结束。';
            el.append(instructions);
            el.setAttribute('aria-describedby', `${mode.id} ${instructions.id}`);
            textEditor.setAttribute('aria-describedby', `${mode.id} ${instructions.id}`);
            tools.append(mode);
            el.append(tools);
            const disposeReader = bindTextNodeReader({ el, editor: textEditor, id, documentRef,
                getTexts: () => normalizeTextList(state.nodes.get(id)?.data?.texts),
                getIndex: () => state.nodes.get(id)?.textPreviewIndex || 0,
                setIndex: index => { const node = state.nodes.get(id); if (!node) return; node.textPreviewIndex = index; renderTextMultiPreview(id); scheduleSave(); },
                showToast });
            (el._cleanupFns ||= []).push(disposeReader);
            el._cleanupFns.push(bindTextNodeTools({ el, tools, documentRef }));
            el.tabIndex = 0;
            textEditor.tabIndex = -1;
            el.addEventListener('dblclick', event => {
                if (!isTextEditingSurface(event.target) || event.altKey || state.batchConnectionMode?.sourceNodeId) return;
                event.stopPropagation();
                if (documentRef.activeElement === textEditor) return;
                event.preventDefault();
                const caret = textEditor.selectionDirection === 'backward' ? textEditor.selectionStart : textEditor.selectionEnd;
                beginEditing();
                if (documentRef.activeElement === textEditor) {
                    textEditor.setSelectionRange(caret, caret);
                }
            });
            el.addEventListener('click', event => {
                if (documentRef.activeElement === textEditor && isTextEditingSurface(event.target) && !event.altKey) {
                    event.stopPropagation();
                }
            });
            el.addEventListener('keydown', event => {
                if (event.isComposing) return;
                if (event.target === el && (event.key === 'Enter' || event.key === 'F2')) {
                    event.preventDefault();
                    event.stopPropagation();
                    beginEditing();
                } else if (event.target === textEditor && event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    el.focus({ preventScroll: true });
                }
            });
        }

        const interactiveSelector = 'input, textarea, select, button, label, .toggle-switch, .toggle-slider, .node-select, .port, .node-resize-handle, [contenteditable="true"], .node:not(.node-chat.image-first-card) .chat-response-area, .chat-response-area a[href], .preview-controls, .workflow-action-btn';
        function beginNodeDrag(pos, isCloneDrag) {
            if (!state.selectedNodes.has(id)) selectNode(id, isCloneDrag);

            const nodesToDrag = Array.from(state.selectedNodes);
            const dragging = createNodeDraggingState(nodesToDrag, pos, isCloneDrag);
            dragging.prepareHistory = () => {
                if (isCloneDrag) pushHistory();
                else dragging.promoteHistory = pushNodeMoveHistory(nodesToDrag);
            };
            state.dragging = dragging;
            return dragging;
        }

        el.addEventListener('pointerdown', event => {
            if (event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0 || state.dragging
                || state.marquee || state.resizing || state.connecting || state.isCutting || state.canvas.isPanning
                || state.batchConnectionMode?.sourceNodeId) return;
            const target = event.target;
            if (!target.closest('.node-header') || target.closest(interactiveSelector)) return;

            event.preventDefault();
            event.stopPropagation();
            canvasContainer.focus({ preventScroll: true });
            const pos = viewportApi.screenToCanvas(event.clientX, event.clientY);
            const dragging = beginNodeDrag(pos, false);
            // Selection can reparent the node. Capture the original target after selection
            // so a tap still activates its normal header click path.
            target.setPointerCapture(event.pointerId);
            dragging.pointerId = event.pointerId;
            dragging.captureTarget = target;
        });

        el.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || state.dragging?.captureTarget) return;

            if (typeof handleBatchConnectionNodeMouseDown === 'function' &&
                handleBatchConnectionNodeMouseDown(e, id)) {
                return;
            }

            const target = e.target;
            const onOriginalText = target === originalTextPreview;

            // Editing owns the body and its padding; retain native caret/selection gestures.
            if (documentRef.activeElement === textEditor && isTextEditingSurface(target) && !e.altKey) {
                if (target !== textEditor) e.preventDefault();
                e.stopPropagation();
                return;
            }
            if (onOriginalText && documentRef.activeElement === target && !e.altKey) {
                e.stopPropagation();
                return;
            }

            if (target.closest('.node-delete, .node-bypass-btn')) return;

            const mediaSurfaceSelector = '.preview-container, .save-preview-container, .file-drop-zone, .image-import-url-preview, .image-compare-container, .product-retouch-compare-stage';
            const isInteractive = target.closest(interactiveSelector);
            const imageResultSurface = state.nodes.get(id)?.parameterRoot ? target.closest('.image-node-result-preview') : null;
            const mediaSurface = target.closest(mediaSurfaceSelector) || imageResultSurface;

            const dragAreaSelector = '.node-header, .node-glass-bg';
            const isForceDrag = target.matches(dragAreaSelector) || (target.parentElement && target.parentElement.matches(dragAreaSelector));

            if (isInteractive && !isForceDrag && !imageResultSurface && target !== textEditor && !onOriginalText) return;

            const node = state.nodes.get(id);
            if (!(node?.parameterRoot && node.type === 'ImagePreview' && mediaSurface)) canvasContainer.focus();

            const isPanAction = e.button === 1 || (e.button === 0 && e.altKey);
            if (isPanAction) return;

            if (target === textEditor) el.focus({ preventScroll: true });

            e.preventDefault();
            e.stopPropagation();

            const isCloneDrag = e.ctrlKey || e.metaKey;
            const pos = viewportApi.screenToCanvas(e.clientX, e.clientY);
            if (mediaSurface && !state.selectedNodes.has(id)) {
                state.dragging = createNodeDraggingState([id], pos, isCloneDrag);
                state.dragging.deferSelectionOnDrag = true;
                state.dragging.activateSelection = () => {
                    selectNode(id, false);
                    if (isCloneDrag) pushHistory();
                    else state.dragging.promoteHistory = pushNodeMoveHistory([id]);
                    if (state.dragging) state.dragging.selectionActivated = true;
                };
                return;
            }

            const dragging = beginNodeDrag(pos, isCloneDrag);
            const reply = target.closest('.node-chat .chat-response-area');
            if (reply && !isCloneDrag && !e.shiftKey) dragging.onTap = () => reply.focus({ preventScroll: true });
        });

        queryNodeControl(el, '.node-delete').addEventListener('click', (e) => {
            e.stopPropagation();
            if (blockRunningNodeMutation(id, e, '节点正在运行，暂不能删除')) return;
            removeNode(id, { preserveConnections: e.altKey });
        });

        queryNodeControl(el, '.node-bypass-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            if (blockRunningNodeMutation(id, e, '节点正在运行，暂不能启用或禁用')) return;
            const nodesToUpdate = state.selectedNodes.has(id) ? Array.from(state.selectedNodes) : [id];
            toggleNodesEnabled(nodesToUpdate, id);
        });

        queryNodeControl(el, '.node-mode-bypass-btn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (blockRunningNodeMutation(id, e, '节点正在运行，暂不能切换跳过状态')) return;
            const nodesToUpdate = state.selectedNodes.has(id) ? Array.from(state.selectedNodes) : [id];
            toggleNodesExecutionMode?.(nodesToUpdate, 'bypass', id);
        });

        queryNodeControl(el, '.node-mode-freeze-btn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (blockRunningNodeMutation(id, e, '节点正在运行，暂不能切换结果锁定')) return;
            const nodesToUpdate = state.selectedNodes.has(id) ? Array.from(state.selectedNodes) : [id];
            toggleNodesExecutionMode?.(nodesToUpdate, 'freeze', id);
        });

        if (type === 'TextChat') {
            queryNodeControl(el, `#${escapeCssIdent(id)}-fixed`)?.addEventListener('change', (e) => {
                const checked = e.target.checked === true;
                const node = state.nodes.get(id);
                if (!node) return;
                node.data = node.data || {};
                node.data.fixed = checked;
                if (checked) {
                    setNodesExecutionMode?.([id], 'freeze', { silent: true });
                } else if (node.executionMode === 'freeze') {
                    setNodesExecutionMode?.([id], 'active', { silent: true });
                }
            });
        }

        queryNodeControl(el, '.node-clone-badge')?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            scrollToCloneSource(id);
        });

        const resizeHandles = queryNodeControls(el, '.node-resize-handle');
        const resizeHandle = queryNodeControl(el, '.node-resize-handle--bottom-right');
        resizeHandle.title = '拖动调整大小，双击适应内容';
        resizeHandle.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const node = state.nodes.get(id);
            if (!node || blockRunningNodeMutation(id, e, '节点正在运行，暂不能调整大小')) return;
            pushHistory();
            node.userResized = false;
            clearImageFirstRestoredSize(node);
            if (type === 'TextChat') queryNodeControl(el, `#${id}-response`)?.style.removeProperty('height');
            fitNodeToContent(id, {
                allowShrink: true,
                reason: 'element-resize',
                forceConnectionRefresh: true
            });
            connectionProjection?.nodeGeometryChanged(id);
            scheduleSave();
        });

        queryNodeControls(el, '.node-failure-indicator, .node-failure-summary').forEach((failureControl) => {
            failureControl.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                documentRef.dispatchEvent(new CustomEvent('cainflow:node-failure-clicked', { detail: { nodeId: id } }));
            });
        });

        resizeHandles.forEach((handle) => handle.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            const isPanAction = e.button === 1 || (e.button === 0 && e.altKey);
            if (isPanAction) return;
            e.stopPropagation();
            e.preventDefault();
            if (blockRunningNodeMutation(id, e, '节点正在运行，暂不能调整大小')) return;
            const node = state.nodes.get(id);
            const defaultMinimum = typeof getNodeMinimumSizeFromLifecycle === 'function'
                ? getNodeMinimumSizeFromLifecycle(node)
                : {
                    minWidth: Number(node?.defaultWidth) || 180,
                    minHeight: Number(node?.defaultHeight) || 120
                };
            const currentWidth = el.offsetWidth || Number(node?.width) || defaultMinimum.minWidth;
            const currentHeight = el.offsetHeight || Number(node?.height) || defaultMinimum.minHeight;

            const textareaResizeTargets = collectNodeTextareaResizeTargets(el);
            const resizeTargetMinHeight = getResizeTargetsMinNodeHeight(currentHeight, textareaResizeTargets);
            const resizeTargetMaxHeight = getResizeTargetsMaxNodeHeight(currentHeight, textareaResizeTargets);
            const configuredMaxHeight = Number(node?.maxHeight);
            const maxHeight = Number.isFinite(configuredMaxHeight) && configuredMaxHeight > 0
                ? Math.min(configuredMaxHeight, resizeTargetMaxHeight || configuredMaxHeight)
                : resizeTargetMaxHeight;
            const configuredMaxWidth = Number(node?.maxWidth);
            const maxWidth = Number.isFinite(configuredMaxWidth) && configuredMaxWidth > 0
                ? configuredMaxWidth
                : Infinity;

            const edge = handle.dataset.resizeEdge;
            const cursor = edge === 'left' || edge === 'right'
                ? 'horizontal'
                : edge === 'top' || edge === 'bottom' ? 'vertical' : 'diagonal';
            const mediaSurface = el.classList.contains('node-media-aspect') ? el.querySelector('.node-media-aspect-surface') : null;
            state.resizing = {
                nodeId: id,
                node,
                workflowId: getWorkflowId?.(),
                edge,
                cursorClass: `is-node-resizing-${cursor}`,
                startX: e.clientX,
                startY: e.clientY,
                startNodeX: node.x,
                startNodeY: node.y,
                startWidth: currentWidth,
                startHeight: currentHeight,
                ...(mediaSurface?.offsetHeight > 0 ? { mediaAspectRatio: mediaSurface.offsetWidth / mediaSurface.offsetHeight } : {}),
                minWidth: defaultMinimum.minWidth,
                maxWidth,
                minHeight: Math.max(60, Math.min(defaultMinimum.minHeight, resizeTargetMinHeight)),
                maxHeight,
                textareaResizeTargets
            };

            el.classList.add('is-interacting');
            documentRef.body.classList.add('is-interacting');
            documentRef.body.classList.add(state.resizing.cursorClass);
            documentRef.getElementById('connections-group').classList.add('is-interacting');
        }));

        resizeHandles.forEach((handle) => handle.addEventListener('mouseup', () => {
            if (state.resizing?.nodeId === id) return;
            enforceNodeContentMinimum(id, { save: false, updateConnections: true });
        }));

        if (documentRef.defaultView && ['ImageGenerate', 'TextChat'].includes(type) && !queryNodeControl(el, '.thinking-control')) {
            const node = state.nodes.get(id);
            const control = createThinkingControl({ documentRef, parent: queryNodeControl(el, '.node-body') || el,
                enhanceSelect: ensureCustomNodeSelect,
                getOptions: () => { const model = state.models.find(item => item.id === documentRef.getElementById(`${id}-apiconfig`)?.value) || {};
                    return { model, provider: getResolvedProviderForModel(model, state.providers, documentRef.getElementById(`${id}-provider`)?.value) || {}, task: type === 'TextChat' ? 'chat' : 'image', protocol: model.protocol }; },
                getValue: () => node.data?.thinking,
                onChange: value => {
                    if (isNodeRunning(id)) throw new Error('节点正在运行，暂不能修改思考设置');
                    if (value) node.data.thinking = value; else delete node.data.thinking;
                    if (type === 'ImageGenerate') syncImageAdvancedSummary(id);
                    scheduleSave();
                } });
            for (const suffix of ['apiconfig', 'provider']) {
                documentRef.getElementById(`${id}-${suffix}`)?.addEventListener('change', () => queueMicrotask(control.refresh));
            }
            el._thinkingControl = control;
            if (type === 'ImageGenerate') {
                documentRef.getElementById(`${id}-generation-rules`)?.append(queryNodeControl(el, '.thinking-control'));
            } else {
                const guide = queryNodeControl(el, '.node-chat-option-guide');
                const thinking = queryNodeControl(el, '.thinking-control');
                if (thinking) guide?.before(thinking);
            }
            (el._cleanupFns ||= []).push(control.destroy);
        }
        bindNodeRunCancelButton(id, el);
        bindNodePorts(el);
        bindZoomSettleGuard(el);
        if (type !== 'VisualStyle') bindCustomNodeSelects(el);
        lockCloneNodeEditing(id, el);
        syncConnectedInputFieldVisibility(id);

        if (type === 'ImageImport') setupImageImport(id, el);
        else if (type === 'Text') {
            renderTextMultiPreview(id);
            queryNodeControls(el, '.text-multi-nav-btn').forEach((button) => {
                button.addEventListener('click', (event) => {
                    event.stopPropagation();
                    stepTextPreview(id, parseInt(button.dataset.direction || '0', 10) || 0);
                });
            });
        }
        else if (type === 'ImageGenerate') {
            const boundNode = state.nodes.get(id);
            queryNodeControl(el, `#${id}-assistant`)?.addEventListener('click', event => {
                event.stopPropagation();
                if (state.nodes.get(id) !== boundNode || blockRunningNodeMutation(id, event)) return;
                prepareNodeContext({ workflowId: getWorkflowId?.() || '', nodeId: id });
            });
            queryNodeControl(el, `#${id}-prompt-source summary`)?.addEventListener('click', event => {
                blockRunningNodeMutation(id, event, '节点正在运行，暂不能展开文本预览');
            });
            syncImageGenerateResolutionOptions(id);
            const advanced = queryNodeControl(el, `#${id}-advanced-parameters`);
            advanced?.addEventListener('change', () => {
                syncImageAdvancedSummary(id);
                syncImageGenerateRequestResolution(id);
            });
            queryNodeControl(el, `#${id}-quality`)?.addEventListener('change', () => syncImageGenerateRequestResolution(id));
            advanced?.querySelector(':scope > summary')?.addEventListener('click', event => {
                blockRunningNodeMutation(id, event, '节点正在运行，暂不能展开高级设置');
            });
            advanced?.addEventListener('mousedown', (event) => event.stopPropagation());
            advanced?.addEventListener('toggle', () => {
                const node = state.nodes.get(id);
                if (node && node.data.advancedExpanded !== advanced.open) {
                    node.data.advancedExpanded = advanced.open;
                    scheduleSave();
                }
                fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize', forceConnectionRefresh: true });
                connectionProjection?.nodeGeometryChanged(id);
            });
            const modelSelect = queryNodeControl(el, `#${id}-apiconfig`);
            modelSelect?.addEventListener('cainflow:image-model-configuration-changed', () => {
                syncImageGenerateResolutionOptions(id);
                syncNodeFormData(id, type);
                referenceOverview.render(id);
            });
            modelSelect?.addEventListener('change', () => {
                syncImageGenerateResolutionOptions(id);
                persistNodeModelSelection(id, type);
                syncNodeFormData(id, type);
                referenceOverview.render(id);
                fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize' });
            });
            const providerSelect = queryNodeControl(el, `#${id}-provider`);
            providerSelect?.addEventListener('change', () => {
                syncImageGenerateResolutionOptions(id);
                persistNodeModelSelection(id, type);
                syncNodeFormData(id, type);
                fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize' });
            });
            const resolutionSelect = queryNodeControl(el, `#${id}-resolution`);
            resolutionSelect?.addEventListener('change', () => {
                const model = state.models.find((candidate) => candidate.id === modelSelect?.value);
                const provider = getResolvedProviderForModel(model, state.providers, providerSelect?.value || '');
                const protocol = getImageDraftProtocol(model, provider);
                if (usesOpenAiImageSize(protocol) && resolutionSelect.value === 'custom') {
                    const requested = queryNodeControl(el, `#${id}-requested-resolution`)?.textContent || '';
                    const previousSize = requested.match(/(\d+)\s*×\s*(\d+)/);
                    const widthInput = queryNodeControl(el, `#${id}-custom-resolution-width`);
                    const heightInput = queryNodeControl(el, `#${id}-custom-resolution-height`);
                    if (widthInput && !widthInput.value) widthInput.value = previousSize?.[1] || '1024';
                    if (heightInput && !heightInput.value) heightInput.value = previousSize?.[2] || '1024';
                }
                updateImageGenerateAspectAvailability(id, protocol, null, imageVariantId(model, protocol));
                updateImageGenerateCustomResolutionVisibility(id);
                fitNodeToContent(id);
            });
            queryNodeControl(el, `#${id}-aspect`)?.addEventListener('change', () => {
                const aspectSelect = queryNodeControl(el, `#${id}-aspect`);
                const model = state.models.find((candidate) => candidate.id === modelSelect?.value);
                const provider = getResolvedProviderForModel(model, state.providers, providerSelect?.value || '');
                if (usesOpenAiImageSize(getImageDraftProtocol(model, provider)) && resolutionSelect) {
                    if (aspectSelect.value && !resolutionSelect.value) resolutionSelect.value = '1K';
                    updateImageGenerateCustomResolutionVisibility(id);
                }
                syncImageGenerateRequestResolution(id);
            });
            const customWidthInput = queryNodeControl(el, `#${id}-custom-resolution-width`);
            const customHeightInput = queryNodeControl(el, `#${id}-custom-resolution-height`);
            const syncCustomResolutionValidation = () => {
                updateImageGenerateCustomResolutionValidation(id);
                syncImageGenerateRequestResolution(id);
                fitNodeToContent(id);
            };
            customWidthInput?.addEventListener('input', syncCustomResolutionValidation);
            customHeightInput?.addEventListener('input', syncCustomResolutionValidation);
            updateImageGenerateCustomResolutionValidation(id);

            const generationCountInput = queryNodeControl(el, `#${id}-generation-count`);
            const syncGenerationCount = () => syncImageGenerateCount(id);
            generationCountInput?.addEventListener('input', () => {
                if (generationCountInput.value !== '' && normalizeImageGenerateCountValue(generationCountInput.value) !== Number(generationCountInput.value)) {
                    syncImageGenerateCount(id);
                }
            });
            generationCountInput?.addEventListener('change', syncGenerationCount);
            generationCountInput?.addEventListener('blur', syncGenerationCount);
            queryNodeControls(el, '.generation-count-btn').forEach((button) => {
                button.addEventListener('click', () => {
                    if (!generationCountInput) return;
                    const delta = parseInt(button.dataset.delta || '0', 10) || 0;
                    const nextValue = normalizeImageGenerateCountValue(generationCountInput.value) + delta;
                    generationCountInput.value = String(Math.max(1, nextValue));
                    generationCountInput.dispatchEvent(new Event('input', { bubbles: true }));
                    generationCountInput.dispatchEvent(new Event('change', { bubbles: true }));
                });
            });
            const resumeIdInput = queryNodeControl(el, `#${id}-resume-image-id`);
            const resumeBtn = queryNodeControl(el, `#${id}-resume-image`);
            const syncResumeButtonState = () => {
                if (!resumeBtn) return;
                const value = String(resumeIdInput?.value || '').trim();
                resumeBtn.disabled = !value;
            };
            resumeIdInput?.addEventListener('input', () => {
                const node = state.nodes.get(id);
                if (node) {
                    node.data = node.data || {};
                    node.data.imageTaskId = String(resumeIdInput.value || '').trim();
                }
                syncResumeButtonState();
            });
            resumeIdInput?.addEventListener('change', () => {
                const node = state.nodes.get(id);
                if (node) {
                    node.data = node.data || {};
                    node.data.imageTaskId = String(resumeIdInput.value || '').trim();
                }
                syncResumeButtonState();
                scheduleSave();
            });
            resumeBtn?.addEventListener('click', async () => {
                const node = state.nodes.get(id);
                const imageTaskId = String(resumeIdInput?.value || node?.data?.imageTaskId || '').trim();
                if (!imageTaskId) {
                    showToast('当前节点没有可恢复的任务 ID', 'warning');
                    return;
                }
                if (node) {
                    node.data = node.data || {};
                    node.data.imageTaskId = imageTaskId;
                }
                try {
                    resumeBtn.disabled = true;
                    await resumeImageGeneration(id);
                } catch (error) {
                    showToast(error?.message || '恢复图片进度失败', 'error');
                } finally {
                    syncResumeButtonState();
                }
            });
            syncResumeButtonState();
            syncImageGenerateCount(id);
            syncNodeFormData(id, type);
            fitNodeToContent(id);
        }
        else if (type === 'VideoGenerate') {
            const runButton = el.querySelector('[data-video-run-scope]');
            runButton?.addEventListener('click', () => {
                if (state.nodes.get(id)?.el !== el) return;
                selectionApi.setSelection([id]);
                openVideoRunScope(runButton);
            });
            syncNodeProviderOptions(id, type);
            syncVideoGenerateProtocolFields(id);
            const modelSelect = queryNodeControl(el, `#${id}-apiconfig`);
            modelSelect?.addEventListener('change', () => {
                syncNodeProviderOptions(id, type);
                syncVideoGenerateProtocolFields(id);
                persistNodeModelSelection(id, type);
                syncNodeFormData(id, type);
                fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize' });
            });
            const providerSelect = queryNodeControl(el, `#${id}-provider`);
            providerSelect?.addEventListener('change', () => {
                syncNodeProviderOptions(id, type);
                syncVideoGenerateProtocolFields(id);
                persistNodeModelSelection(id, type);
                syncNodeFormData(id, type);
                fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize' });
            });
            const generationCountInput = queryNodeControl(el, `#${id}-generation-count`);
            const doubaoDurationInput = queryNodeControl(el, `#${id}-doubao-duration`);
            const doubaoGenerateAudioInput = queryNodeControl(el, `#${id}-doubao-generate-audio`);
            const doubaoResolutionInput = queryNodeControl(el, `#${id}-doubao-resolution`);
            const syncGenerationCount = () => syncImageGenerateCount(id);
            generationCountInput?.addEventListener('input', () => {
                if (generationCountInput.value !== '' && normalizeImageGenerateCountValue(generationCountInput.value) !== Number(generationCountInput.value)) {
                    syncImageGenerateCount(id);
                }
            });
            generationCountInput?.addEventListener('change', syncGenerationCount);
            generationCountInput?.addEventListener('blur', syncGenerationCount);
            const normalizeDoubaoDuration = () => {
                if (!doubaoDurationInput) return;
                const min = parseInt(doubaoDurationInput.min || '2', 10) || 2;
                const max = parseInt(doubaoDurationInput.max || '12', 10) || 12;
                if (doubaoDurationInput.value === '') {
                    doubaoDurationInput.value = String(min);
                } else {
                    const value = parseInt(doubaoDurationInput.value, 10);
                    const normalizedValue = Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min;
                    doubaoDurationInput.value = String(normalizedValue);
                }
                syncVideoGenerateProtocolFields(id);
                fitNodeToContent(id);
            };
            doubaoDurationInput?.addEventListener('change', normalizeDoubaoDuration);
            doubaoDurationInput?.addEventListener('blur', normalizeDoubaoDuration);
            doubaoGenerateAudioInput?.addEventListener('change', () => {
                doubaoGenerateAudioInput.dataset.userTouched = '1';
            });
            doubaoResolutionInput?.addEventListener('change', () => {
                syncVideoGenerateProtocolFields(id);
                fitNodeToContent(id);
            });
            queryNodeControls(el, '.generation-count-btn').forEach((button) => {
                button.addEventListener('click', () => {
                    if (!generationCountInput) return;
                    const delta = parseInt(button.dataset.delta || '0', 10) || 0;
                    const nextValue = normalizeImageGenerateCountValue(generationCountInput.value) + delta;
                    generationCountInput.value = String(Math.max(1, nextValue));
                    generationCountInput.dispatchEvent(new Event('input', { bubbles: true }));
                    generationCountInput.dispatchEvent(new Event('change', { bubbles: true }));
                });
            });
            const downloadBtn = queryNodeControl(el, `#${id}-download-video`);
            const resumeIdInput = queryNodeControl(el, `#${id}-resume-video-id`);
            const resumeBtn = queryNodeControl(el, `#${id}-resume-video`);
            for (const details of queryNodeControls(el, '.node-video-advanced, .node-video-recovery')) {
                details.addEventListener('toggle', () => fitNodeToContent(id, { reason: 'element-resize' }));
                details.addEventListener('mousedown', event => event.stopPropagation());
            }
            const syncResumeButtonState = () => {
                if (!resumeBtn) return;
                const value = String(resumeIdInput?.value || '').trim();
                resumeBtn.disabled = !value;
            };
            downloadBtn?.addEventListener('click', () => {
                const node = state.nodes.get(id);
                const url = node?.data?.videoUrl || '';
                if (!url) {
                    showToast('当前还没有可下载的视频结果', 'warning');
                    return;
                }
                if (node.data.video?.managedCopy && url.startsWith('blob:')) {
                    const link = documentRef.createElement('a');
                    link.href = url;
                    link.download = 'video';
                    link.click();
                    return;
                }
                documentRef.defaultView?.open(url, '_blank', 'noopener,noreferrer');
            });
            resumeIdInput?.addEventListener('input', () => {
                const node = state.nodes.get(id);
                if (node) {
                    node.data = node.data || {};
                    node.data.videoId = String(resumeIdInput.value || '').trim();
                }
                syncResumeButtonState();
            });
            resumeIdInput?.addEventListener('change', () => {
                const node = state.nodes.get(id);
                if (node) {
                    node.data = node.data || {};
                    node.data.videoId = String(resumeIdInput.value || '').trim();
                }
                syncResumeButtonState();
                scheduleSave();
            });
            resumeBtn?.addEventListener('click', async () => {
                const node = state.nodes.get(id);
                const videoId = String(resumeIdInput?.value || node?.data?.videoId || '').trim();
                if (!videoId) {
                    showToast('当前节点没有可恢复的任务 ID', 'warning');
                    return;
                }
                if (node) {
                    node.data = node.data || {};
                    node.data.videoId = videoId;
                }
                try {
                    resumeBtn.disabled = true;
                    await resumeVideoGeneration(id);
                } catch (error) {
                    showToast(error?.message || '恢复视频进度失败', 'error');
                } finally {
                    syncResumeButtonState();
                }
            });
            syncResumeButtonState();
            syncImageGenerateCount(id);
            syncNodeFormData(id, type);
            fitNodeToContent(id);
        }
        else if (type === 'ImageResize') setupImageResize(id, el);
        else if (type === 'ColorReset') setupColorReset(id, el);
        else if (type === 'ImageSave') setupImageSave(id, el);
        else if (type === 'ImagePreview') setupImagePreview(id, el);
        else if (type === 'ImageMerge') {
            refreshImageMergeInputPorts(id, Math.max(state.nodes.get(id)?.data?.inputCount || 1, getImageMergeConnectedInputCount(id) + 1));
            setupImageMerge(id, el);
            fitNodeToContent(id);
        }
        else if (type === 'TextMerge') {
            refreshTextMergeInputPorts(id, Math.max(state.nodes.get(id)?.data?.inputCount || 1, getTextMergeConnectedInputCount(id) + 1));
            fitNodeToContent(id);
        }
        else if (type === 'ImageCompare') setupImageCompare(id, el);
        else if (type === 'CustomParams') {
            const list = queryNodeControl(el, `#${id}-params-list`);
            const addButton = queryNodeControl(el, `#${id}-add-param`);
            const previousKeys = new Map();
            const renumberRows = () => {
                list?.querySelectorAll('[data-param-row]').forEach((row, index) => {
                    const keyInput = row.querySelector('.custom-param-key');
                    const valueInput = row.querySelector('.custom-param-value');
                    if (keyInput) keyInput.id = `${id}-param-key-${index}`;
                    if (valueInput) valueInput.id = `${id}-param-value-${index}`;
                    const key = keyInput.value.trim();
                    keyInput.setAttribute('aria-label', `第 ${index + 1} 行参数名`);
                    valueInput.setAttribute('aria-label', key ? `${key} 的参数值` : `第 ${index + 1} 行参数值`);
                    row.querySelector('.custom-param-remove').setAttribute('aria-label', key ? `删除参数 ${key}` : `删除第 ${index + 1} 行`);
                });
            };
            const refreshCustomParamsPorts = () => {
                const node = state.nodes.get(id);
                if (!node) return;
                const rows = Array.from(list?.querySelectorAll('[data-param-row]') || []);

                const oldKeys = new Set(previousKeys.values());
                const renames = new Map();
                const survivingKeys = new Map();
                for (const row of rows) {
                    const key = row.querySelector('.custom-param-key').value.trim();
                    const previous = previousKeys.get(row);
                    if (key && previous && previous !== key) renames.set(previous, key);
                    survivingKeys.set(row, key);
                }
                previousKeys.clear();
                for (const [row, key] of survivingKeys) previousKeys.set(row, key);
                renumberRows();

                const params = rows
                    .map((row) => {
                        const key = row.querySelector('.custom-param-key')?.value?.trim() || '';
                        const value = row.querySelector('.custom-param-value')?.value || '';
                        return { key, value };
                    })
                    .filter((row) => row.key);

                node.data = node.data || {};
                node.data.params = params;

                const inputs = params.map((row) => ({
                    name: `param_${row.key}`,
                    type: 'any',
                    label: row.key
                }));

                const currentKeys = new Set(params.map(row => row.key));
                state.connections = state.connections.filter(connection => {
                    if (connection.to.nodeId !== id || !connection.to.port.startsWith('param_')) return true;
                    const key = connection.to.port.slice(6);
                    if (currentKeys.has(key) || !oldKeys.has(key)) return true;
                    if (!renames.has(key)) return false;
                    connection.to.port = `param_${renames.get(key)}`;
                    return true;
                });

                const portsRow = node.el?.querySelector('.node-ports-row');
                if (!portsRow) return;

                // 查找或创建 inputs section
                let inputsSection = portsRow.querySelector('.node-inputs-section');
                if (!inputsSection && inputs.length > 0) {
                    inputsSection = documentRef.createElement('div');
                    inputsSection.className = 'node-inputs-section';
                    // 插入到 outputs section 之前
                    const outputsSection = portsRow.querySelector('.node-outputs-section');
                    if (outputsSection) {
                        portsRow.insertBefore(inputsSection, outputsSection);
                    } else {
                        portsRow.appendChild(inputsSection);
                    }
                }

                if (inputsSection) {
                    inputsSection.innerHTML = inputs.map((port) => `
                        <div class="node-port input" data-node-id="${id}" data-port="${escapeHtml(port.name)}" data-type="${port.type}" data-direction="input">
                            <div class="port-dot type-${port.type}"></div>
                            <span class="port-label">${escapeHtml(port.label)}</span>
                        </div>
                    `).join('');

                    // 为新创建的端口绑定交互事件
                    inputsSection.querySelectorAll('.node-port').forEach((portEl) => {
                        bindPortInteraction(portEl);
                    });

                    // 如果没有端口了，删除 section
                    if (inputs.length === 0) {
                        inputsSection.remove();
                    }
                }

                if (inputs.length > 0) {
                    portsRow.classList.add('has-inputs');
                    portsRow.classList.add('has-outputs');
                } else {
                    portsRow.classList.remove('has-inputs');
                    portsRow.classList.add('has-outputs-only');
                }

                // 清除端口缓存，这样连接系统会重新读取端口
                if (node._portPositionCache) {
                    delete node._portPositionCache;
                }

                // 强制刷新端口几何位置和连接
                if (typeof invalidateNodePortCache === 'function') {
                    invalidateNodePortCache(id);
                }
                refreshNodesPortGeometry([id], { force: true });
                updatePortStyles();
                onConnectionsChanged();
                scheduleSave();
            };
            const bindRow = (row) => {
                const keyInput = row.querySelector('.custom-param-key');
                const valueInput = row.querySelector('.custom-param-value');
                previousKeys.set(row, keyInput.value.trim());
                keyInput.placeholder = '如 seed';
                valueInput.placeholder = '如 42';
                keyInput?.addEventListener('input', debounce(() => {
                    refreshCustomParamsPorts();
                }, 300));
                keyInput?.addEventListener('change', () => {
                    refreshCustomParamsPorts();
                });
                valueInput?.addEventListener('change', () => {
                    scheduleSave();
                });
                row.querySelector('.custom-param-remove')?.addEventListener('click', () => {
                    if (!list) return;
                    pushHistory();
                    const rows = list.querySelectorAll('[data-param-row]');
                    if (rows.length <= 1) {
                        row.querySelector('.custom-param-key').value = '';
                        row.querySelector('.custom-param-value').value = '';
                    } else {
                        row.remove();
                    }
                    renumberRows();
                    refreshCustomParamsPorts();
                    fitNodeToContent(id);
                });
            };
            list?.querySelectorAll('[data-param-row]').forEach(bindRow);
            renumberRows();
            addButton?.addEventListener('click', () => {
                if (!list) return;
                const index = list.querySelectorAll('[data-param-row]').length;
                const row = documentRef.createElement('div');
                row.className = 'custom-param-row';
                row.dataset.paramRow = '';
                row.innerHTML = `
                    <input type="text" class="custom-param-key" id="${id}-param-key-${index}" aria-label="参数名" />
                    <input type="text" class="custom-param-value" id="${id}-param-value-${index}" aria-label="参数值" />
                    <button type="button" class="custom-param-remove" title="删除这一行" aria-label="删除这一行">−</button>
                `;
                list.appendChild(row);
                bindRow(row);
                renumberRows();
                fitNodeToContent(id);
                row.querySelector('.custom-param-key')?.focus();
            });
            fitNodeToContent(id);
        }
        else if (type === 'VisualStyle') {
            bindVisualStyleNode(state.nodes.get(id), { state, runToNode, scheduleSave, pushHistory, fitNodeToContent });
        }
        else if (type === 'CameraControl') {
            setupCameraControlNode?.(id, el);
            persistNodeModelSelection(id, type);
            fitNodeToContent(id);
        }
        else if (type === 'ArkInference') {
            const sync = () => {
                syncNodeProviderOptions(id, type);
                syncNodeFormData(id, type);
            };
            queryNodeControl(el, `#${id}-apiconfig`)?.addEventListener('change', sync);
            queryNodeControl(el, `#${id}-provider`)?.addEventListener('change', sync);
            sync();
        }
        else if (type === 'TextChat') {
            syncNodeProviderOptions(id, type);
            const modelSelect = queryNodeControl(el, `#${id}-apiconfig`);
            modelSelect?.addEventListener('change', () => {
                syncNodeProviderOptions(id, type);
                persistNodeModelSelection(id, type);
                syncNodeFormData(id, type);
                fitNodeToContent(id);
            });
            const providerSelect = queryNodeControl(el, `#${id}-provider`);
            providerSelect?.addEventListener('change', () => {
                syncNodeProviderOptions(id, type);
                persistNodeModelSelection(id, type);
                syncNodeFormData(id, type);
            });
            const copyBtn = queryNodeControl(el, `#${id}-copy-btn`);
            const previewBtn = queryNodeControl(el, `#${id}-preview-btn`);
            const responseArea = queryNodeControl(el, `#${id}-response`);
            const responseField = responseArea?.closest('.node-chat-response-field');
            const getResponseText = () => responseArea && !responseArea.querySelector('.chat-response-placeholder')
                ? responseArea.innerText.trim() : '';
            // The installed card performs the initial fit once its parameter form is out of the card.
            let hadResponse;
            const refreshResponse = () => {
                const hasResponse = Boolean(getResponseText());
                responseField?.classList.toggle('is-empty', !hasResponse);
                if (copyBtn) copyBtn.disabled = !hasResponse;
                if (previewBtn) previewBtn.disabled = !hasResponse;
                if (hadResponse !== undefined && hadResponse !== hasResponse) fitNodeToContent(id, { reason: 'element-resize' });
                hadResponse = hasResponse;
            };
            if (copyBtn) {
                copyBtn.onclick = () => {
                    const text = getResponseText();
                    if (text) copyToClipboard(text);
                };
            }
            previewBtn?.addEventListener('click', () => {
                const text = getResponseText();
                if (!text) return;
                documentRef.getElementById('node-text-response-preview-dialog')?.remove();
                const dialog = documentRef.createElement('div');
                dialog.id = 'node-text-response-preview-dialog';
                dialog.className = 'reference-image-count-dialog';
                dialog.dataset.nodeId = id;
                dialog.innerHTML = `
                    <div class="reference-image-count-backdrop" data-close-text-response></div>
                    <div class="reference-image-count-panel node-text-response-preview-panel" role="dialog" aria-modal="true" aria-labelledby="node-text-response-preview-title">
                        <div class="reference-image-count-header"><h3 id="node-text-response-preview-title">对话回复</h3>
                            <button type="button" class="reference-image-count-close" aria-label="关闭回复预览" data-close-text-response>×</button></div>
                        <div class="reference-image-count-body"><pre class="node-text-response-preview-text" tabindex="0"></pre></div>
                        <div class="reference-image-count-footer"><button type="button" class="btn btn-secondary" data-close-text-response>关闭</button>
                            <button type="button" class="btn btn-primary" data-copy-text-response>复制回复</button></div>
                    </div>`;
                dialog.querySelector('.node-text-response-preview-text').textContent = text;
                dialog.querySelectorAll('[data-close-text-response]').forEach(button => button.addEventListener('click', () => {
                    dialog.remove();
                    surfaces?.refresh();
                }));
                dialog.querySelector('[data-copy-text-response]').addEventListener('click', () => copyToClipboard(text));
                documentRef.body.appendChild(dialog);
                surfaces?.refresh();
            });
            for (const details of queryNodeControls(el, '.node-chat-system-field, .node-chat-option-guide, .node-chat-answer-section .thinking-control')) {
                details.addEventListener('toggle', () => fitNodeToContent(id, { reason: 'element-resize' }), { capture: true });
                details.addEventListener('mousedown', event => event.stopPropagation());
            }
            const Observer = documentRef.defaultView?.MutationObserver;
            if (Observer && responseArea) {
                const observer = new Observer(refreshResponse);
                observer.observe(responseArea, { childList: true, subtree: true, characterData: true });
                (el._cleanupFns ||= []).push(() => observer.disconnect());
            }
            (el._cleanupFns ||= []).push(() => {
                const dialog = documentRef.getElementById('node-text-response-preview-dialog');
                if (dialog?.dataset.nodeId === id) { dialog.remove(); surfaces?.refresh(); }
            });
            refreshResponse();
            syncNodeFormData(id, type);
        } else if (type === 'Text') {
            syncTextNodeData(id);
        } else if (type === 'TextSplit') {
            const outputCountInput = queryNodeControl(el, `#${id}-output-count`);
            outputCountInput?.addEventListener('input', () => {
                const sanitized = sanitizeTextSplitOutputCountValue(outputCountInput.value);
                if (outputCountInput.value !== sanitized) {
                    outputCountInput.value = sanitized;
                }
            });
            outputCountInput?.addEventListener('beforeinput', (event) => {
                if (event.inputType?.startsWith('delete')) return;
                if (event.data && /\D/.test(event.data)) event.preventDefault();
            });
            queryNodeControls(el, '.text-split-output-count-btn').forEach((button) => {
                button.addEventListener('click', () => {
                    if (!outputCountInput) return;
                    if (button.disabled || outputCountInput.disabled) return;
                    const delta = parseInt(button.dataset.delta || '0', 10) || 0;
                    const currentValue = normalizeTextSplitOutputCountValue(outputCountInput.value);
                    outputCountInput.value = String(Math.max(0, currentValue + delta));
                    outputCountInput.dispatchEvent(new Event('input', { bubbles: true }));
                    outputCountInput.dispatchEvent(new Event('change', { bubbles: true }));
                });
            });
            const preset = documentRef.getElementById(`${id}-delimiter-preset`);
            const delimiter = documentRef.getElementById(`${id}-delimiter`);
            const customField = delimiter.closest('.text-split-delimiter-field');
            delimiter.addEventListener('blur', () => syncTextSplitNodeData(id, { refreshPorts: false }));
            preset.addEventListener('change', () => {
                customField.hidden = preset.value !== 'custom';
                if (preset.value === 'custom') {
                    delimiter.focus();
                    delimiter.select();
                    return;
                }
                delimiter.value = preset.value === 'line' ? '\n' : '\n\n';
                delimiter.dispatchEvent(new Event('input', { bubbles: true }));
                delimiter.dispatchEvent(new Event('change', { bubbles: true }));
            });
            syncTextSplitOutputCountControlState(id);
            syncTextSplitNodeData(id);
        }

        el.addEventListener('input', () => syncDependentPromptSources(id));
        el.addEventListener('change', () => syncDependentPromptSources(id));
        if (['ImageGenerate', 'VideoGenerate', 'TextChat'].includes(type)) {
            const node = state.nodes.get(id);
            for (const suffix of type === 'TextChat' ? ['prompt', 'sysprompt'] : ['prompt']) {
                const cleanup = bindReferencePrompt(node, documentRef.getElementById(`${id}-${suffix}`));
                if (cleanup) (el._cleanupFns ||= []).push(cleanup);
            }
            const protocolContainer = documentRef.getElementById(`${id}-protocol-params`);
            if (protocolContainer) (el._cleanupFns ||= []).push(() => protocolContainer._referencePromptCleanup?.());
        }
        queryNodeControls(el, 'input, select, textarea').forEach((input) => {
            if (type === 'ImageGenerate' || type === 'ImageSave') input.addEventListener('input', () => syncNodeFormData(id, type));
            const commitEdit = () => {
                syncNodeFormData(id, type);
                if (!state.nodes.get(id)?.isClone) syncClonesFromSource(id);
                scheduleSave();
            };
            const saveAfterInput = debounce(commitEdit, 500);
            input.addEventListener('input', saveAfterInput);
            input.addEventListener('change', () => {
                saveAfterInput.cancel?.();
                commitEdit();
            });
            if (saveAfterInput.cancel) (el._cleanupFns ||= []).push(saveAfterInput.cancel);

            if (type === 'Text' && input.id === `${id}-text`) {
                input.addEventListener('input', () => syncTextNodeData(id));
                input.addEventListener('change', () => syncTextNodeData(id));
            }
            if (type === 'TextSplit' && (input.id === `${id}-delimiter` || input.id === `${id}-output-count` || input.id === `${id}-remove-empty-lines` || input.id === `${id}-preview-enabled` || input.id === `${id}-merge-output-enabled`)) {
                input.addEventListener('input', () => syncTextSplitNodeData(id));
                input.addEventListener('change', () => syncTextSplitNodeData(id));
            }
            if (type === 'CameraControl' && /^.+-(pitch|yaw|distance|fov|roll)$/.test(input.id)) {
                input.addEventListener('input', () => persistNodeModelSelection(id, type));
                input.addEventListener('change', () => persistNodeModelSelection(id, type));
            }

            const isExpandable = input.closest('.node-field-expand');
            if (input.tagName === 'TEXTAREA' && isExpandable) {
                bindExpandableElementResize(id, input);
            }
        });

        bindImageFirstMediaDragGuard(id, type, el);
        if (state.nodes.get(id)?.isClone) {
            const sourceNode = state.nodes.get(state.nodes.get(id)?.cloneSourceId);
            if (sourceNode) syncCloneNodeFromSource(state.nodes.get(id), sourceNode);
        }
        onNodeBound(id);
    }

    return {
        bindReferencePrompt,
        bindNodeInteractions,
        bindNodePorts,
        syncImageGenerateResolutionOptions,
        syncVideoGenerateProtocolFields,
        syncTextSplitNodeData,
        syncImageMergeNodes,
        syncAllConnectedInputFieldVisibility,
        syncDependentPromptSources,
        refreshDependentReferenceSources: nodeId => { referenceOverview.refreshSource(nodeId); nodeResults.render(nodeId); renderImageNodeRunState(state.nodes.get(nodeId)); },
        syncClonesFromSource
    };
}
