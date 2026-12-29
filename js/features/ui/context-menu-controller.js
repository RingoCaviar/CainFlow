/**
 * 管理画布与节点右键菜单的展示、选择同步和菜单项触发行为。
 */
import { prependMenuIcon } from './context-menu-icons.js';
import { confirmAction } from './app-dialogs.js';
import { hasRunningEndpoint } from '../media/utils/ui-state-helpers.js';
import { downloadPreviewImage } from '../media/preview-image-download.js';
import { createNodePicker } from './node-picker.js';
import { positionMenuAt } from './menu-motion.js';
import {
    canEnableNodeBypass,
    canEnableNodeFreeze,
    getNodeExecutionMode,
    NODE_EXECUTION_MODES,
    supportsNodeFreeze
} from '../../nodes/execution-mode.js';
import { getSurfaceCoordinator } from './surface-coordinator.js';
import { runToNodesLabel } from './canvas-run-scope.js';
import { canUseCanvasShortcuts } from './shortcut-guard.js';
import { createSelectionApi } from '../../canvas/selection.js';
import { sanitizeDetails, sanitizeLogText } from '../../services/api-client.js';

const IMAGE_CONTEXT_TARGET_SELECTOR = '.preview-container, .save-preview-container, .file-drop-zone, .image-compare-container, .color-reset-preview, .image-resize-preview, .camera-control-node-preview';

export function isImageContextTarget(target, { clientX, clientY } = {}) {
    const surface = target?.closest?.(IMAGE_CONTEXT_TARGET_SELECTOR);
    const image = target?.matches?.('img') ? target : surface?.querySelector?.('img');
    if (!image) return false;

    const rect = image.getBoundingClientRect?.();
    if (!rect || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return true;
    const naturalWidth = Number(image.naturalWidth) || 0;
    const naturalHeight = Number(image.naturalHeight) || 0;
    if (!naturalWidth || !naturalHeight || !rect.width || !rect.height) {
        return clientX >= rect.left && clientX <= rect.left + rect.width && clientY >= rect.top && clientY <= rect.top + rect.height;
    }

    const scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
    const width = naturalWidth * scale;
    const height = naturalHeight * scale;
    const left = rect.left + ((rect.width - width) / 2);
    const top = rect.top + ((rect.height - height) / 2);
    return clientX >= left && clientX <= left + width && clientY >= top && clientY <= top + height;
}

function getReferenceConnections(state, nodeId) {
    return state.connections.filter((connection) => (
        connection.to.nodeId === nodeId && connection.to.port === 'referenceImages'
    ));
}

export function disconnectReferenceImageConnections({ state, nodeId, pushHistory = () => {}, expectedConnections }) {
    const referenceConnections = getReferenceConnections(state, nodeId);
    if (expectedConnections && (referenceConnections.length !== expectedConnections.length
        || referenceConnections.some((connection, i) => connection !== expectedConnections[i]))) {
        return { disconnected: 0, changed: true };
    }
    if (referenceConnections.length === 0) return { disconnected: 0, blocked: false };
    const getNodeById = (candidateNodeId) => state.nodes.get(candidateNodeId);
    if (referenceConnections.some((connection) => hasRunningEndpoint(connection, state, getNodeById))) {
        return { disconnected: 0, blocked: true };
    }

    pushHistory();
    state.connections = state.connections.filter((connection) => !(
        connection.to.nodeId === nodeId && connection.to.port === 'referenceImages'
    ));
    return { disconnected: referenceConnections.length, blocked: false };
}

export function createContextMenuControllerApi({
    recentStorage,
    state,
    selectionApi = createSelectionApi({ state }),
    canvasContainer,
    contextMenu,
    connectionCreatePopup,
    viewportApi,
    addNode,
    copySelectedNode = null,
    copyNodeImageToClipboard = null,
    assetKitSource = () => null,
    addToAssetKit = null,
    pasteNode = null,
    removeNode = null,
    cloneNode = null,
    detachCloneNode = null,
    renameNode = null,
    toggleNodesExecutionMode = null,
    parameterBrushApi = null,
    enterBatchConnectionMode = null,
    getBatchConnectionSources = () => [],
    inspectConnectionsFromNode = null,
    runWorkflow,
    getRunConflictInfo = () => ({ blocked: false, count: 0 }),
    buildNodeRequestPreview = null,
    createNodeFromConnectionCandidate,
    fitNodeToContent = null,
    updateAllConnections,
    connectionProjection = null,
    updatePortStyles = () => {},
    pushHistory = () => {},
    scheduleSave = () => {},
    showToast = null,
    getCanvasOrgApi = () => null,
    getBlueprintApi = () => null,
    confirmDisconnect = confirmAction,
    documentRef = document
}) {
    const surfaces = getSurfaceCoordinator(documentRef);
    const nodePicker = createNodePicker({ recentStorage, canvasContainer, viewportApi, addNode, showToast, panel: connectionCreatePopup, documentRef });
    const referenceImageNodeTypes = new Set(['ImageGenerate', 'VideoGenerate', 'TextChat']);
    const imageCopyNodeTypes = new Set(['ImageImport', 'ImageGenerate', 'ImagePreview', 'ImageSave', 'ImageResize', 'ImageCompare', 'ColorReset', 'CameraControl']);
    const requestPreviewNodeTypes = new Set(['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference']);
    const defaultReferenceImageCount = 5;
    const maxReferenceImageCount = 64;
    const defaultCloneNodeCount = 1;
    const maxCloneNodeCount = 64;

    function setElementVisible(element, visible) {
        if (!element) return;
        element.style.display = visible ? 'flex' : 'none';
    }

    function clearSelection() {
        getCanvasOrgApi?.()?.clearSelection?.();
        return selectionApi.clearSelection();
    }

    function ensureNodeSelected(nodeEl) {
        if (state.selectedNodes.has(nodeEl.id)) return;
        selectionApi.selectNode(nodeEl.id);
    }

    function updateBatchConnectionAction(item, hasSelection, hasMultiSelection) {
        if (!item) return;
        setElementVisible(item, hasSelection);
        const sources = hasMultiSelection ? getBatchConnectionSources([...state.selectedNodes]) : [];
        const disabled = hasMultiSelection && sources.length === 0;
        item.setAttribute('aria-disabled', String(disabled));
        const summary = documentRef.getElementById('context-menu-batch-connection-summary');
        if (summary) {
            summary.hidden = !hasMultiSelection;
            summary.textContent = disabled ? '无可用来源' : `可用 ${sources.length} / ${state.selectedNodes.size}`;
        }
    }

    function contextRunToInput() {
        if (state.contextMenuGroupId || state.contextMenuNoteId) return null;
        if (state.selectedNodes.size > 1) return { mode: 'target-node', targetNodeIds: [...state.selectedNodes] };
        return state.contextMenuNodeId ? { mode: 'target-node', targetNodeId: state.contextMenuNodeId } : null;
    }

    function updateNodeActionVisibility({ hasNodeTarget, hasSelection }) {
        const nodeActions = documentRef.getElementById('context-menu-node-actions');
        const runToHereItem = documentRef.getElementById('context-menu-run-to-here');
        const runSelectedItem = documentRef.getElementById('context-menu-run-selected');
        const toggleBypassItem = documentRef.getElementById('context-menu-toggle-bypass');
        const toggleFreezeItem = documentRef.getElementById('context-menu-toggle-freeze');
        const copyParamStyleItem = documentRef.getElementById('context-menu-copy-param-style');
        const pasteParamStyleItem = documentRef.getElementById('context-menu-paste-param-style');
        const startParamBrushItem = documentRef.getElementById('context-menu-start-param-brush');
        const requestBodyItem = documentRef.getElementById('context-menu-preview-request-body');
        const renameNodeItem = documentRef.getElementById('context-menu-rename-node');
        const batchConnectionItem = documentRef.getElementById('context-menu-batch-connection-mode');
        const disconnectReferenceImagesItem = documentRef.getElementById('context-menu-disconnect-reference-images');
        const cloneNodeItem = documentRef.getElementById('context-menu-clone-node');
        const detachCloneNodeItem = documentRef.getElementById('context-menu-detach-clone-node');
        const copyItem = documentRef.getElementById('context-menu-copy-nodes');
        const copyImageItem = documentRef.getElementById('context-menu-copy-image');
        const pasteItem = documentRef.getElementById('context-menu-paste-nodes');
        const deleteItem = documentRef.getElementById('context-menu-delete-nodes');
        const targetNode = state.contextMenuNodeId ? state.nodes.get(state.contextMenuNodeId) : null;
        setElementVisible(documentRef.getElementById('context-menu-add-asset-kit'), Boolean(assetKitSource(targetNode)));
        const isCloneTarget = targetNode?.isClone === true;
        const hasMultiSelection = hasSelection && state.selectedNodes.size > 1;
        const runToInput = contextRunToInput();
        const showRunToHere = Boolean(runToInput);
        const showRunSelected = hasMultiSelection;
        const targetRunConflict = showRunToHere
            ? getRunConflictInfo(runToInput)
            : { blocked: false, count: 0 };
        const selectedRunConflict = showRunSelected
            ? getRunConflictInfo({ mode: 'selected-only', selectedNodeIds: Array.from(state.selectedNodes) })
            : { blocked: false, count: 0 };

        const applyRunActionState = (element, conflict, defaultTitle) => {
            if (!element) return;
            const blocked = conflict?.blocked === true;
            element.classList.toggle('is-disabled', blocked);
            element.setAttribute('aria-disabled', blocked ? 'true' : 'false');
            element.title = blocked
                ? `当前运行线路上有 ${conflict.count || 1} 个节点仍在运行`
                : defaultTitle;
        };

        setElementVisible(runToHereItem, showRunToHere);
        setElementVisible(runSelectedItem, showRunSelected);
        if (toggleBypassItem) {
            const ids = state.selectedNodes.size > 0 ? Array.from(state.selectedNodes) : (targetNode ? [targetNode.id] : []);
            const selectedNodesList = ids.map(id => state.nodes.get(id)).filter(Boolean);
            setElementVisible(toggleBypassItem, selectedNodesList.length > 0);
            if (selectedNodesList.length > 0) {
                const refNode = targetNode || selectedNodesList[0];
                const isBypassed = getNodeExecutionMode(refNode) === NODE_EXECUTION_MODES.BYPASS;
                const anySupported = selectedNodesList.some(n => canEnableNodeBypass(n).ok);
                const disabled = !isBypassed && !anySupported;
                toggleBypassItem.classList.toggle('is-disabled', disabled);
                toggleBypassItem.setAttribute('aria-disabled', disabled ? 'true' : 'false');
                toggleBypassItem.title = disabled ? '该节点不支持跳过，请改用「停用」' : (isBypassed ? '取消跳过 (B)' : '跳过节点 (B)');
                const label = toggleBypassItem.querySelector('.context-menu-item-label');
                if (label) label.textContent = isBypassed ? '取消跳过' : '跳过';
            }
        }
        if (toggleFreezeItem) {
            const ids = state.selectedNodes.size > 0 ? Array.from(state.selectedNodes) : (targetNode ? [targetNode.id] : []);
            const selectedNodesList = ids.map(id => state.nodes.get(id)).filter(Boolean);
            const anyFreezeSupported = selectedNodesList.some(n => supportsNodeFreeze(n.type));
            setElementVisible(toggleFreezeItem, selectedNodesList.length > 0 && anyFreezeSupported);
            if (selectedNodesList.length > 0 && anyFreezeSupported) {
                const refNode = targetNode || selectedNodesList[0];
                const isFrozen = getNodeExecutionMode(refNode) === NODE_EXECUTION_MODES.FREEZE;
                const anyEligible = selectedNodesList.some(n => getNodeExecutionMode(n) === NODE_EXECUTION_MODES.FREEZE || canEnableNodeFreeze(n).ok);
                const disabled = !isFrozen && !anyEligible;
                toggleFreezeItem.classList.toggle('is-disabled', disabled);
                toggleFreezeItem.setAttribute('aria-disabled', disabled ? 'true' : 'false');
                toggleFreezeItem.title = disabled ? '需先运行产出结果' : (isFrozen ? '解除结果锁定 (L)' : '锁定结果 (L)');
                const label = toggleFreezeItem.querySelector('.context-menu-item-label');
                if (label) label.textContent = isFrozen ? '解除锁定' : '锁定结果';
            }
        }
        const traceNodeId = !hasMultiSelection && hasNodeTarget && inspectConnectionsFromNode && targetNode?.id;
        setElementVisible(documentRef.getElementById('context-menu-trace-upstream'), !!traceNodeId
            && state.connections.some(edge => edge.to.nodeId === traceNodeId));
        setElementVisible(documentRef.getElementById('context-menu-trace-downstream'), !!traceNodeId
            && state.connections.some(edge => edge.from.nodeId === traceNodeId));
        const targetLabel = runToNodesLabel(state.selectedNodes.size);
        const labelElement = runToHereItem?.querySelector('[data-run-to-label]');
        if (labelElement) labelElement.textContent = hasMultiSelection ? targetLabel : '运行到此';
        applyRunActionState(runToHereItem, targetRunConflict, targetLabel);
        applyRunActionState(runSelectedItem, showRunSelected ? selectedRunConflict : null, '只运行选中的节点');
        setElementVisible(requestBodyItem, hasNodeTarget && requestPreviewNodeTypes.has(targetNode?.type));
        const canStyleSource = Boolean(
            parameterBrushApi && hasNodeTarget && !hasMultiSelection && targetNode && parameterBrushApi.supportsParameterStyle(targetNode.type)
        );
        const copiedStyle = parameterBrushApi?.getCopiedStyle?.() || null;
        const selectedIdsForStyle = state.selectedNodes.size > 0
            ? Array.from(state.selectedNodes)
            : (targetNode ? [targetNode.id] : []);
        const canPasteStyle = Boolean(
            copiedStyle && selectedIdsForStyle.some(id => {
                const n = state.nodes.get(id);
                return n && n.type === copiedStyle.nodeType && !n.isClone;
            })
        );
        setElementVisible(copyParamStyleItem, canStyleSource);
        setElementVisible(pasteParamStyleItem, canPasteStyle);
        setElementVisible(startParamBrushItem, canStyleSource);
        setElementVisible(renameNodeItem, hasNodeTarget && !isCloneTarget);
        updateBatchConnectionAction(batchConnectionItem, hasSelection, hasMultiSelection);
        const hasReferenceImageConnections = hasNodeTarget && state.connections.some((connection) => (
            connection.to.nodeId === targetNode?.id && connection.to.port === 'referenceImages'
        ));
        setElementVisible(disconnectReferenceImagesItem, hasReferenceImageConnections && !isCloneTarget);
        setElementVisible(cloneNodeItem, hasNodeTarget && !isCloneTarget);
        setElementVisible(detachCloneNodeItem, hasNodeTarget && isCloneTarget);
        setElementVisible(copyItem, hasSelection);
        const imageTarget = hasNodeTarget && state.contextMenuHasImageTarget === true && imageCopyNodeTypes.has(targetNode?.type);
        setElementVisible(copyImageItem, imageTarget && typeof copyNodeImageToClipboard === 'function');
        setElementVisible(documentRef.getElementById('context-menu-save-image'), imageTarget && state.contextMenuImageSource);
        setElementVisible(deleteItem, hasSelection);
        setElementVisible(pasteItem, typeof pasteNode === 'function');

        if (!nodeActions) return;
        const nodeMode = hasNodeTarget || hasSelection;
        nodeActions.hidden = !nodeMode;
        const count = documentRef.getElementById('context-menu-selection-count');
        count.hidden = !hasMultiSelection;
        count.textContent = hasMultiSelection ? `已选择 ${state.selectedNodes.size} 个节点` : '';
        copyItem.querySelector('[data-copy-label]').textContent = imageTarget ? '复制节点' : '复制';
        deleteItem.querySelector('[data-delete-label]').textContent = hasMultiSelection ? '删除选中' : imageTarget ? '删除节点' : '删除';

        // Move the existing actions so pointer, keyboard and disabled state stay in sync.
        const slot = documentRef.getElementById(hasMultiSelection ? 'context-menu-batch-slot' : 'context-menu-links');
        slot.append(batchConnectionItem);
        const edits = documentRef.getElementById(hasMultiSelection ? 'context-menu-more' : 'context-menu-edit');
        edits.append(cloneNodeItem, detachCloneNodeItem, renameNodeItem);
        cloneNodeItem.querySelector('span').textContent = hasMultiSelection ? '克隆此节点' : '克隆';
        detachCloneNodeItem.querySelector('span').textContent = hasMultiSelection ? '解除此节点的克隆' : '解除克隆';
        renameNodeItem.querySelector('span').textContent = hasMultiSelection ? '重命名此节点' : '重命名';
    }

    function layoutContextSections(dedicated, nodeMode) {
        const section = name => documentRef.getElementById(`context-menu-${name}`);
        if (!section('search')) return;
        section('search').hidden = dedicated || nodeMode;
        section('categories').hidden = dedicated || nodeMode;
        section('organization').hidden = nodeMode;
        section('utilities').hidden = dedicated;
        section('danger').hidden = !nodeMode;
        section('add-node').hidden = !nodeMode;
        for (const trigger of contextMenu.querySelectorAll('[data-submenu-target]')) {
            const child = documentRef.getElementById(trigger.dataset.submenuTarget);
            trigger.hidden = !Array.from(child.querySelectorAll('.context-menu-item'))
                .some(item => !item.hidden && item.style.display !== 'none');
        }
        // Sections may lose all their actions when selection or node capabilities change.
        let hasSection = false;
        for (const block of contextMenu.querySelectorAll('.context-menu-section')) {
            block.classList.remove('has-divider');
            if (block.closest('[hidden]')) continue;
            const items = [...block.querySelectorAll('.context-menu-item')].filter(item => !item.hidden && item.style.display !== 'none');
            if (!items.length) continue;
            if (hasSection) block.classList.add('has-divider');
            hasSection = true;
            for (const [index, item] of items.entries()) {
                item.classList.toggle('has-row-divider', index > 0 && !item.closest('.context-menu-palette'));
            }
        }
    }

    let closeSubmenuTimer = null;
    let switchSubmenuTimer = null;
    let previousMenuPoint = null;
    let contextMenuInvoker = null;

    function normalizeReferenceImageCount(value, fallback = defaultReferenceImageCount) {
        const parsed = parseInt(value ?? fallback, 10);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.max(0, Math.min(maxReferenceImageCount, parsed));
    }

    function normalizeCloneNodeCount(value, fallback = defaultCloneNodeCount) {
        const parsed = parseInt(value ?? fallback, 10);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.max(1, Math.min(maxCloneNodeCount, parsed));
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function renderReferenceImagePort(nodeId, index) {
        return `<div class="node-port input" data-node-id="${nodeId}" data-port="image_${index + 1}" data-type="image" data-direction="input">
                <div class="port-dot type-image"></div>
                <span class="port-label">参考图 ${index + 1}</span>
            </div>`;
    }

    function refreshReferenceImagePorts(nodeId, count) {
        const node = state.nodes.get(nodeId);
        if (!node || !referenceImageNodeTypes.has(node.type)) return;
        const inputsSection = node.el?.querySelector('.node-inputs-section');
        if (!inputsSection) return;

        inputsSection.querySelectorAll('.node-port[data-direction="input"][data-type="image"][data-port^="image_"]').forEach((port) => port.remove());
        const paramsPort = inputsSection.querySelector('.node-port[data-direction="input"][data-port="params"]');
        const fragment = documentRef.createDocumentFragment();
        for (let index = 0; index < count; index += 1) {
            const wrapper = documentRef.createElement('div');
            wrapper.innerHTML = renderReferenceImagePort(nodeId, index).trim();
            fragment.appendChild(wrapper.firstElementChild);
        }
        if (paramsPort) {
            inputsSection.insertBefore(fragment, paramsPort);
        } else {
            inputsSection.appendChild(fragment);
        }

        const validPorts = new Set(Array.from({ length: count }, (_, index) => `image_${index + 1}`));
        state.connections = state.connections.filter((connection) => (
            connection.to.nodeId !== nodeId ||
            !/^image_\d+$/.test(String(connection.to.port || '')) ||
            validPorts.has(connection.to.port)
        ));
        node.referenceImageCount = count;
        node.data = node.data || {};
        node.data.referenceImageCount = count;
        if (typeof fitNodeToContent === 'function') {
            fitNodeToContent(nodeId, { reason: 'reference-image-port-count-change' });
        }
        connectionProjection?.nodeGeometryChanged(nodeId);
        updatePortStyles();
        const requestFrame = documentRef.defaultView?.requestAnimationFrame;
        if (typeof requestFrame === 'function') {
            requestFrame(() => {
                connectionProjection?.nodeGeometryChanged(nodeId);
                updatePortStyles();
            });
        }
        scheduleSave();
    }

    function getReferenceImageCountDialog() {
        let dialog = documentRef.getElementById('reference-image-count-dialog');
        if (dialog) return dialog;
        dialog = documentRef.createElement('div');
        dialog.id = 'reference-image-count-dialog';
        dialog.className = 'reference-image-count-dialog hidden';
        (documentRef.body || canvasContainer).appendChild(dialog);
        return dialog;
    }

    function closeReferenceImageCountDialog() {
        getReferenceImageCountDialog().classList.add('hidden');
    }

    function getCloneNodeCountDialog() {
        let dialog = documentRef.getElementById('clone-node-count-dialog');
        if (dialog) return dialog;
        dialog = documentRef.createElement('div');
        dialog.id = 'clone-node-count-dialog';
        dialog.className = 'reference-image-count-dialog clone-node-count-dialog hidden';
        (documentRef.body || canvasContainer).appendChild(dialog);
        return dialog;
    }

    function closeCloneNodeCountDialog() {
        getCloneNodeCountDialog().classList.add('hidden');
    }

    function getNodeRenameDialog() {
        let dialog = documentRef.getElementById('node-rename-dialog');
        if (dialog) return dialog;
        dialog = documentRef.createElement('div');
        dialog.id = 'node-rename-dialog';
        dialog.className = 'reference-image-count-dialog node-rename-dialog hidden';
        (documentRef.body || canvasContainer).appendChild(dialog);
        return dialog;
    }

    function closeNodeRenameDialog() {
        getNodeRenameDialog().classList.add('hidden');
    }

    function getRequestBodyPreviewDialog() {
        let dialog = documentRef.getElementById('node-request-body-preview-dialog');
        if (dialog) return dialog;
        dialog = documentRef.createElement('div');
        dialog.id = 'node-request-body-preview-dialog';
        dialog.className = 'reference-image-count-dialog node-request-body-preview-dialog hidden';
        (documentRef.body || canvasContainer).appendChild(dialog);
        return dialog;
    }

    let previewAttempt = 0;
    function closeRequestBodyPreviewDialog() {
        previewAttempt++;
        const dialog = getRequestBodyPreviewDialog();
        dialog.classList.add('hidden');
        dialog.replaceChildren();
    }

    function redactRequestValue(value, path = '') {
        if (typeof value === 'string') {
            if (/^data:[^,]+,/i.test(value) || /(?:^|\.)(?:b64_json|base64|inline_?data\.data|image_bytes|image_tail|image_list\.\d+\.image_url|(?:reference_images|images?)(?:\.\d+)?)$/i.test(path)) return '[已省略媒体数据]';
            if (/^(?:https?:|blob:|\/api\/storage)/i.test(value) && path !== 'url') return '[已省略资源地址]';
            return value.replace(/https?:\/\/[^\s<>"']+\?[^\s<>"']*/gi, '[已省略带参数的地址]')
                .replace(/(?:file:\/{2,}|\b[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|private|mnt|Volumes)\/)[^\r\n"<>]+/gi, '[已省略本地路径]');
        }
        if (Array.isArray(value)) return value.map((item, index) => redactRequestValue(item, `${path}.${index}`));
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [
                key,
                redactRequestValue(item, path ? `${path}.${key}` : key)
            ]));
        }
        return value;
    }

    async function openRequestBodyPreviewDialog(nodeId) {
        if (typeof buildNodeRequestPreview !== 'function') {
            showToast?.('当前版本未接入请求体预览能力', 'warning');
            return;
        }
        const node = state.nodes.get(nodeId);
        const attempt = ++previewAttempt;
        const dialog = getRequestBodyPreviewDialog();
        const selection = [...state.selectedNodes];
        const current = () => attempt === previewAttempt && state.nodes.get(nodeId) === node
            && selection.length === state.selectedNodes.size && selection.every(id => state.selectedNodes.has(id));
        const bindClose = () => dialog.querySelectorAll('[data-close-request-body-preview="true"]').forEach(element => {
            element.addEventListener('click', closeRequestBodyPreviewDialog);
        });
        const status = (message, retry = false) => {
            const labels = state.connections.filter(edge => edge.to.nodeId === nodeId && edge.type === 'image')
                .map(edge => state.nodes.get(edge.from.nodeId)).filter(source => source && source.enabled !== false)
                .map(source => source.customTitle || source.el?.querySelector?.('.node-title')?.textContent || source.type);
            dialog.innerHTML = `
                <div class="reference-image-count-backdrop" data-close-request-body-preview="true"></div>
                <div class="reference-image-count-panel node-request-body-preview-panel" role="dialog" aria-modal="true" aria-label="查看请求体">
                    <div class="reference-image-count-body" role="status">${escapeHtml(redactRequestValue(message))}
                        ${!retry && labels.length ? escapeHtml(sanitizeLogText(redactRequestValue(' · ' + labels.join('、')))) : ''}
                    </div>
                    <div class="reference-image-count-footer">
                        <button type="button" class="btn btn-secondary" data-close-request-body-preview="true">关闭</button>
                        ${retry ? '<button type="button" class="btn btn-primary" data-retry-request-preview>重新读取</button>' : ''}
                    </div>
                </div>`;
            bindClose();
            dialog.querySelector('[data-retry-request-preview]')?.addEventListener('click', () => openRequestBodyPreviewDialog(nodeId));
            dialog.classList.remove('hidden');
        };
        let preview;
        try {
            const plan = buildNodeRequestPreview(nodeId);
            if (plan instanceof Promise) status(node.type === 'ImageGenerate' ? '正在读取参考原图…' : '正在读取请求参数…');
            const raw = await plan;
            if (!current()) {
                if (attempt === previewAttempt) closeRequestBodyPreviewDialog();
                return;
            }
            // Expand, select and copy the same sanitized object. Never put original bytes in the dialog.
            preview = JSON.parse(sanitizeDetails(redactRequestValue({ ...raw, url: raw.url?.split(/[?#]/)[0] }), { truncate: false }));
        } catch (error) {
            if (current()) status(sanitizeLogText(error.message || '请求参数读取失败。'), true);
            else if (attempt === previewAttempt) closeRequestBodyPreviewDialog();
            return;
        }
        dialog.innerHTML = `
            <div class="reference-image-count-backdrop" data-close-request-body-preview="true"></div>
            <div class="reference-image-count-panel node-request-body-preview-panel" role="dialog" aria-modal="true" aria-labelledby="node-request-body-preview-title">
                <div class="reference-image-count-header">
                    <h3 id="node-request-body-preview-title">当前草稿 · 脱敏请求体</h3>
                    <button type="button" class="reference-image-count-close" data-close-request-body-preview="true" title="关闭">×</button>
                </div>
                <div class="reference-image-count-body node-request-body-preview-body">
                    <div class="node-request-body-preview-meta">
                        <span>${escapeHtml(preview.method || 'POST')}</span>
                        <span>${escapeHtml(preview.protocol || '')}</span>
                        <span>${escapeHtml(preview.contentType || 'application/json')}</span>
                    </div>
                    <div class="node-request-body-preview-url">${escapeHtml(preview.url || '')}</div>
                    <p>按当前参数与连线解析 · ${new Date().toLocaleTimeString('zh-CN')}</p>
                    ${preview.nodeType === 'ImageGenerate' ? `<p>${escapeHtml(preview.model)} · ${preview.referenceCount} 张参考图 · 生成 ${preview.generationCount} 张</p>` : ''}
                    ${preview.referenceSources?.length ? `<ol data-preview-sources>
                        ${preview.referenceSources.map(item => `<li>${escapeHtml(item.source)} · ${item.count} 张</li>`).join('')}
                    </ol>` : ''}
                    ${preview.retainedResult ? `<details>
                        <summary>已保留的结果 · 第 ${preview.retainedResult.position} 张${preview.retainedResult.draftChanged ? ' · 生成后草稿有修改' : ''}</summary>
                        <p>${preview.retainedResult.prompt ? '生成时的提示词 · ' + escapeHtml(preview.retainedResult.prompt) : '这张结果只保留了生成记录和图片。'}</p>
                    </details>` : ''}
                    ${preview.note ? `<p>${escapeHtml(preview.note)}</p>` : ''}
                    <pre class="node-request-body-preview-code"><code></code></pre>
                </div>
                <div class="reference-image-count-footer">
                    <button type="button" class="btn btn-secondary" data-close-request-body-preview="true">关闭</button>
                    <button type="button" class="btn btn-secondary" id="btn-toggle-full-request-body">展开长文本</button>
                    <button type="button" class="btn btn-primary" data-copy-request-preview>复制脱敏预览</button>
                </div>
            </div>
        `;
        const code = dialog.querySelector('.node-request-body-preview-code code');
        const toggle = dialog.querySelector('#btn-toggle-full-request-body');
        let showFull = false;
        const render = () => {
            code.textContent = JSON.stringify(preview, (_key, value) =>
                !showFull && typeof value === 'string' && value.length > 1200 ? value.slice(0, 1200) + '…' : value, 2);
            toggle.textContent = showFull ? '收起长文本' : '展开长文本';
        };
        render();
        dialog.classList.remove('hidden');
        bindClose();
        dialog.querySelector('[data-copy-request-preview]').addEventListener('click', async event => {
            const button = event.currentTarget;
            try {
                await documentRef.defaultView.navigator.clipboard.writeText(JSON.stringify(preview, null, 2));
                button.textContent = '已复制';
            } catch {
                showToast?.('无法访问剪贴板，请选中预览文本手动复制。', 'warning');
            }
        });
        toggle?.addEventListener('click', () => {
            showFull = !showFull;
            render();
        });
    }

    function openNodeRenameDialog(nodeId) {
        const node = state.nodes.get(nodeId);
        if (!node || typeof renameNode !== 'function') return;
        const currentTitle = node.customTitle || node.defaultTitle || node.el?.querySelector('.node-title')?.textContent || '';
        const dialog = getNodeRenameDialog();
        dialog.innerHTML = `
            <div class="reference-image-count-backdrop" data-close-node-rename="true"></div>
            <div class="reference-image-count-panel" role="dialog" aria-modal="true" aria-labelledby="node-rename-title">
                <div class="reference-image-count-header">
                    <h3 id="node-rename-title">重命名节点</h3>
                    <button type="button" class="reference-image-count-close" data-close-node-rename="true" title="关闭">×</button>
                </div>
                <div class="reference-image-count-body">
                    <label for="node-rename-input">节点名称</label>
                    <input id="node-rename-input" type="text" value="${escapeHtml(currentTitle)}" />
                    <p>留空后点击确定，将还原节点原本的名字。</p>
                </div>
                <div class="reference-image-count-footer">
                    <button type="button" class="btn btn-secondary" data-close-node-rename="true">取消</button>
                    <button type="button" class="btn btn-primary" id="btn-confirm-node-rename">确定</button>
                </div>
            </div>
        `;
        dialog.classList.remove('hidden');
        const input = dialog.querySelector('#node-rename-input');
        input?.focus();
        input?.select();
        dialog.querySelectorAll('[data-close-node-rename="true"]').forEach((element) => {
            element.addEventListener('click', closeNodeRenameDialog);
        });
        dialog.querySelector('#btn-confirm-node-rename')?.addEventListener('click', () => {
            renameNode(nodeId, input?.value ?? '');
            closeNodeRenameDialog();
        });
        input?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') dialog.querySelector('#btn-confirm-node-rename')?.click();
        });
    }

    function openCloneNodeCountDialog(nodeId) {
        const node = state.nodes.get(nodeId);
        if (!node || node.isClone === true || typeof cloneNode !== 'function') return;
        const dialog = getCloneNodeCountDialog();
        dialog.innerHTML = `
            <div class="reference-image-count-backdrop" data-close-clone-node-count="true"></div>
            <div class="reference-image-count-panel" role="dialog" aria-modal="true" aria-labelledby="clone-node-count-title">
                <div class="reference-image-count-header">
                    <h3 id="clone-node-count-title">克隆节点</h3>
                    <button type="button" class="reference-image-count-close" data-close-clone-node-count="true" title="关闭">×</button>
                </div>
                <div class="reference-image-count-body">
                    <label for="clone-node-count-input">克隆数量</label>
                    <div class="reference-image-count-stepper">
                        <button type="button" class="reference-image-count-step" data-clone-node-count-delta="-1" title="减少" aria-label="减少克隆节点数量">−</button>
                        <input id="clone-node-count-input" type="number" min="1" max="${maxCloneNodeCount}" step="1" value="${defaultCloneNodeCount}" />
                        <button type="button" class="reference-image-count-step" data-clone-node-count-delta="1" title="增加" aria-label="增加克隆节点数量">+</button>
                    </div>
                    <label class="clone-node-option-row" for="clone-node-include-upstream">
                        <span class="clone-node-option-text">携带上游连接线</span>
                        <span class="toggle-switch">
                            <input id="clone-node-include-upstream" type="checkbox" />
                            <span class="toggle-slider"></span>
                        </span>
                    </label>
                    <p>一次最多创建 ${maxCloneNodeCount} 个克隆节点；克隆节点会继续同步源节点参数，如需单独编辑可右键独立化。</p>
                </div>
                <div class="reference-image-count-footer">
                    <button type="button" class="btn btn-secondary" data-close-clone-node-count="true">取消</button>
                    <button type="button" class="btn btn-primary" id="btn-confirm-clone-node-count">确定</button>
                </div>
            </div>
        `;
        dialog.classList.remove('hidden');
        const input = dialog.querySelector('#clone-node-count-input');
        const includeUpstreamInput = dialog.querySelector('#clone-node-include-upstream');
        input?.focus();
        input?.select();
        dialog.querySelectorAll('[data-close-clone-node-count="true"]').forEach((element) => {
            element.addEventListener('click', closeCloneNodeCountDialog);
        });
        dialog.querySelector('#btn-confirm-clone-node-count')?.addEventListener('click', () => {
            const count = normalizeCloneNodeCount(input?.value);
            cloneNode(nodeId, count, { includeUpstreamConnections: includeUpstreamInput?.checked === true });
            closeCloneNodeCountDialog();
        });
        dialog.querySelectorAll('[data-clone-node-count-delta]').forEach((button) => {
            button.addEventListener('click', () => {
                const delta = parseInt(button.dataset.cloneNodeCountDelta || '0', 10) || 0;
                const nextCount = normalizeCloneNodeCount((parseInt(input?.value || '1', 10) || 1) + delta);
                if (input) input.value = String(nextCount);
            });
        });
        input?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') dialog.querySelector('#btn-confirm-clone-node-count')?.click();
        });
    }

    function openReferenceImageCountDialog(nodeId) {
        const node = state.nodes.get(nodeId);
        if (!node || !referenceImageNodeTypes.has(node.type)) return;
        const currentCount = normalizeReferenceImageCount(node.referenceImageCount ?? node.data?.referenceImageCount);
        const dialog = getReferenceImageCountDialog();
        dialog.innerHTML = `
            <div class="reference-image-count-backdrop" data-close-reference-image-count="true"></div>
            <div class="reference-image-count-panel" role="dialog" aria-modal="true" aria-labelledby="reference-image-count-title">
                <div class="reference-image-count-header">
                    <h3 id="reference-image-count-title">修改参考图数量</h3>
                    <button type="button" class="reference-image-count-close" data-close-reference-image-count="true" title="关闭">×</button>
                </div>
                <div class="reference-image-count-body">
                    <label for="reference-image-count-input">参考图数量</label>
                    <div class="reference-image-count-stepper">
                        <button type="button" class="reference-image-count-step" data-reference-image-count-delta="-1" title="减少" aria-label="减少参考图数量">−</button>
                        <input id="reference-image-count-input" type="number" min="0" max="${maxReferenceImageCount}" step="1" value="${currentCount}" />
                        <button type="button" class="reference-image-count-step" data-reference-image-count-delta="1" title="增加" aria-label="增加参考图数量">+</button>
                    </div>
                    <p>默认数字是 5，不建议设置超过 16 个参考图，参考图太多会导致稳定性下降，具体支持多少参考图需要看 API 供应商，设置过多可能会被忽略</p>
                </div>
                <div class="reference-image-count-footer">
                    <button type="button" class="btn btn-secondary" data-close-reference-image-count="true">取消</button>
                    <button type="button" class="btn btn-primary" id="btn-confirm-reference-image-count">确定</button>
                </div>
            </div>
        `;
        dialog.classList.remove('hidden');
        const input = dialog.querySelector('#reference-image-count-input');
        input?.focus();
        input?.select();
        dialog.querySelectorAll('[data-close-reference-image-count="true"]').forEach((element) => {
            element.addEventListener('click', closeReferenceImageCountDialog);
        });
        dialog.querySelector('#btn-confirm-reference-image-count')?.addEventListener('click', () => {
            const nextCount = normalizeReferenceImageCount(input?.value, currentCount);
            refreshReferenceImagePorts(nodeId, nextCount);
            closeReferenceImageCountDialog();
            showToast?.(`参考图数量已设置为 ${nextCount}`, 'success');
        });
        dialog.querySelectorAll('[data-reference-image-count-delta]').forEach((button) => {
            button.addEventListener('click', () => {
                const delta = parseInt(button.dataset.referenceImageCountDelta || '0', 10) || 0;
                const nextCount = normalizeReferenceImageCount((parseInt(input?.value || '0', 10) || 0) + delta, currentCount);
                if (input) input.value = String(nextCount);
            });
        });
        input?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') dialog.querySelector('#btn-confirm-reference-image-count')?.click();
        });
    }

    function getContextSubmenus() {
        return Array.from(documentRef.querySelectorAll('[data-context-submenu]'));
    }

    function closeConnectionCreatePopup() {
        nodePicker.close();
    }

    function closeContextMenu() {
        const focused = documentRef.activeElement;
        const restoreFocus = contextMenu?.contains(focused) || getContextSubmenus().some((submenu) => submenu.contains(focused));
        surfaces?.forgetPopover('canvas-context');
        contextMenu?.classList.add('hidden');
        closeContextSubmenus();
        if (restoreFocus) {
            contextMenuInvoker?.focus({ preventScroll: true });
            if (documentRef.activeElement !== contextMenuInvoker) canvasContainer?.focus({ preventScroll: true });
        }
        contextMenuInvoker = null;
    }

    function cancelSubmenuClose() {
        if (!closeSubmenuTimer) return;
        clearTimeout(closeSubmenuTimer);
        closeSubmenuTimer = null;
    }

    function cancelSubmenuSwitch() {
        clearTimeout(switchSubmenuTimer);
        switchSubmenuTimer = null;
    }

    function closeContextSubmenus() {
        const submenus = getContextSubmenus();
        const parentTrigger = submenus.some((submenu) => submenu.contains(documentRef.activeElement))
            ? contextMenu?.querySelector('.is-open[data-submenu-target]') : null;
        surfaces?.forgetPopover('canvas-context-child');
        cancelSubmenuClose();
        cancelSubmenuSwitch();
        submenus.forEach((submenu) => submenu.classList.add('hidden'));
        contextMenu?.querySelectorAll('[data-submenu-target]').forEach((trigger) => {
            trigger.classList.remove('is-open');
            trigger.setAttribute('aria-expanded', 'false');
        });
        parentTrigger?.focus({ preventScroll: true });
    }

    function scheduleSubmenuClose() {
        cancelSubmenuClose();
        closeSubmenuTimer = setTimeout(() => {
            closeSubmenuTimer = null;
            if (!getContextSubmenus().some((submenu) => submenu.contains(documentRef.activeElement))) closeContextSubmenus();
        }, 180);
    }

    function renderOrgContextActions({ groupId = null, noteId = null, hasNodeTarget = false, hasSelection = false }) {
        const container = documentRef.getElementById('context-menu-org-actions');
        const orgApi = getCanvasOrgApi?.();
        if (!container) return;
        const groups = documentRef.getElementById('context-menu-groups');
        const selection = documentRef.getElementById('context-menu-selection-actions');
        const fragments = documentRef.getElementById('context-menu-fragments');
        for (const section of [container, groups, selection, fragments]) section.replaceChildren();
        if (!orgApi) return;

        const addItem = ({ label, action, icon = action, targetGroupId, blueprintId, danger, shortcut }, parent = container) => {
            const item = documentRef.createElement('div');
            item.className = `context-menu-item${danger ? ' delete' : ''}`;
            item.setAttribute('role', 'menuitem');
            item.tabIndex = -1;
            item.dataset.orgAction = action;
            if (targetGroupId) item.dataset.orgGroupId = targetGroupId;
            if (blueprintId) item.dataset.blueprintId = blueprintId;
            if (shortcut) {
                item.dataset.shortcut = shortcut;
                item.setAttribute('aria-keyshortcuts', shortcut.replace('Ctrl', 'Control'));
            }
            prependMenuIcon(item, icon);
            const span = documentRef.createElement('span');
            span.textContent = label;
            span.className = 'context-menu-name';
            item.title = label;
            item.appendChild(span);
            parent.appendChild(item);
        };
        const addPalette = (target, action, label) => {
            const palette = documentRef.createElement('div');
            palette.className = 'context-menu-palette';
            palette.setAttribute('role', 'group');
            palette.setAttribute('aria-label', label);
            for (const color of orgApi.COLORS) {
                const item = documentRef.createElement('button');
                item.type = 'button';
                item.tabIndex = -1;
                item.className = 'context-menu-item';
                item.dataset.orgAction = action;
                item.dataset.orgColor = color;
                if (groupId) item.dataset.orgGroupId = groupId;
                item.title = orgApi.COLOR_LABELS[color] || color;
                item.setAttribute('aria-label', item.title);
                item.setAttribute('role', 'menuitemradio');
                item.setAttribute('aria-checked', String(target.color === color));
                item.innerHTML = '<svg class="context-org-color-swatch" aria-hidden="true" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9"/><path d="m5.5 10 3 3 6-6" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
                item.firstElementChild.dataset.orgColor = color;
                palette.append(item);
            }
            container.append(palette);
        };

        if (groupId) {
            const group = orgApi.getGroupById(groupId);
            if (!group) return;
            const title = documentRef.createElement('div');
            title.className = 'context-menu-header context-menu-name';
            title.textContent = group.title;
            title.title = group.title;
            container.append(title);
            addItem({ label: '运行分组', action: 'run-group', targetGroupId: group.id });
            addItem({ label: group.collapsed ? '展开分组' : '折叠分组', action: 'toggle-collapse-group', icon: group.collapsed ? 'expand' : 'collapse', targetGroupId: group.id });
            addItem({ label: '重命名分组', action: 'rename-group', targetGroupId: group.id });
            addItem({ label: '复制分组', action: 'copy-group', targetGroupId: group.id });
            if (getBlueprintApi?.()) {
                addItem({ label: '保存为片段', action: 'save-group-blueprint', targetGroupId: group.id });
            }
            addPalette(group, 'set-group-color', '分组颜色');
            addItem({ label: '解散分组', shortcut: 'Ctrl+Shift+G', action: 'ungroup', targetGroupId: group.id });
            addItem({ label: '删除分组及节点', action: 'delete-group-with-members', targetGroupId: group.id, danger: true });
            return;
        }

        if (noteId) {
            const note = orgApi.getNoteById(noteId);
            if (!note) return;
            addItem({ label: `供 Agent 参考${note.shareWithAgent ? ' ✓' : ''}`, action: 'toggle-note-share-with-agent' });
            addItem({ label: '复制便签', action: 'copy-note' });
            const currentGroup = orgApi.getGroupForNote(note.id);
            if (currentGroup) {
                addItem({ label: `移出分组「${currentGroup.title}」`, action: 'remove-note-from-group' });
            }
            for (const group of orgApi.getAllGroups()) {
                if (group.collapsed || group.id === currentGroup?.id) continue;
                addItem({ label: `加入分组「${group.title}」`, action: 'add-note-to-group', targetGroupId: group.id });
            }
            addPalette(note, 'set-note-color', '便签颜色');
            addItem({ label: '删除便签', action: 'delete-note', danger: true });
            return;
        }

        if (hasNodeTarget || hasSelection) {
            const selectedIds = state.selectedNodes.size > 0
                ? Array.from(state.selectedNodes)
                : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
            if (selectedIds.length > 0) {
                addItem({ label: '创建分组', shortcut: 'Ctrl+G', action: 'create-group-from-selection' },
                    selectedIds.length > 1 ? selection : groups);
                if (getBlueprintApi?.()) {
                    addItem({ label: '保存为片段', action: 'save-selection-blueprint' }, selection);
                }
                const inGroups = selectedIds.some((id) => Boolean(orgApi.getGroupForNode(id)));
                if (inGroups) {
                    addItem({ label: '移出当前分组', action: 'remove-nodes-from-group' }, groups);
                }
                for (const group of orgApi.getAllGroups()) {
                    if (group.collapsed) continue;
                    const alreadyAllIn = selectedIds.every((id) => group.nodeIds.includes(id));
                    if (alreadyAllIn) continue;
                    addItem({ label: `加入分组「${group.title}」`, action: 'add-nodes-to-group', targetGroupId: group.id }, groups);
                }
                return;
            }
        }

        // Blank canvas context menu
        addItem({ label: '注释便签', action: 'create-note' });
        addItem({ label: '新建分组', action: 'create-empty-group' });
        const blueprintApi = getBlueprintApi?.();
        if (blueprintApi) {
            addItem({ label: '打开片段库', action: 'open-blueprint-library' }, fragments);
            const recent = blueprintApi.getRecentBlueprints?.() || blueprintApi.getCachedBlueprints?.() || [];
            for (const bp of recent.slice(0, 5)) {
                addItem({ label: bp.name, action: 'insert-blueprint', blueprintId: bp.id }, fragments);
            }
        }
    }

    async function handleContextMenuItemSelection(item) {
        if (!item) return;
        if (item.dataset.orgAction) {
            const orgApi = getCanvasOrgApi?.();
            const action = item.dataset.orgAction;
            const targetGroupId = item.dataset.orgGroupId || state.contextMenuGroupId || state.selectedGroupId;
            const targetNoteId = state.contextMenuNoteId || state.selectedNoteId;
            const canvasPos = viewportApi.screenToCanvas(state.contextMenu.x, state.contextMenu.y);
            closeContextMenu();
            if (!orgApi) return;
            switch (action) {
                case 'run-group':
                    if (targetGroupId) void orgApi.runGroupOnly(targetGroupId);
                    break;
                case 'toggle-collapse-group':
                    if (targetGroupId) orgApi.toggleGroupCollapsed(targetGroupId);
                    break;
                case 'rename-group':
                    if (targetGroupId) orgApi.startInlineGroupRename(targetGroupId);
                    break;
                case 'copy-group':
                    if (targetGroupId) {
                        orgApi.selectGroup(targetGroupId);
                        copySelectedNode?.();
                    }
                    break;
                case 'set-group-color':
                    if (targetGroupId && item.dataset.orgColor) orgApi.setGroupColor(targetGroupId, item.dataset.orgColor);
                    break;
                case 'ungroup':
                    if (targetGroupId) orgApi.ungroup(targetGroupId);
                    break;
                case 'delete-group-with-members':
                    if (targetGroupId) void orgApi.deleteGroupWithMembers(targetGroupId);
                    break;
                case 'toggle-note-share-with-agent':
                    if (targetNoteId) orgApi.toggleNoteShareWithAgent(targetNoteId);
                    break;
                case 'copy-note':
                    if (targetNoteId) {
                        orgApi.selectNote(targetNoteId);
                        copySelectedNode?.();
                    }
                    break;
                case 'set-note-color':
                    if (targetNoteId && item.dataset.orgColor) orgApi.setNoteColor(targetNoteId, item.dataset.orgColor);
                    break;
                case 'add-note-to-group':
                    if (targetNoteId && targetGroupId) orgApi.addNotesToGroup(targetGroupId, [targetNoteId]);
                    break;
                case 'remove-note-from-group':
                    if (targetNoteId) orgApi.removeNotesFromGroup([targetNoteId]);
                    break;
                case 'delete-note':
                    if (targetNoteId) orgApi.deleteNote(targetNoteId);
                    break;
                case 'create-group-from-selection':
                    orgApi.createGroupFromSelection();
                    break;
                case 'create-empty-group':
                    clearSelection();
                    orgApi.createGroupFromSelection({ allowEmpty: true, position: canvasPos });
                    break;
                case 'add-nodes-to-group': {
                    const ids = state.selectedNodes.size > 0
                        ? Array.from(state.selectedNodes)
                        : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
                    if (targetGroupId && ids.length) orgApi.addNodesToGroup(targetGroupId, ids);
                    break;
                }
                case 'remove-nodes-from-group': {
                    const ids = state.selectedNodes.size > 0
                        ? Array.from(state.selectedNodes)
                        : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
                    if (ids.length) orgApi.removeNodesFromGroup(ids);
                    break;
                }
                case 'create-note':
                    orgApi.createNote({ x: canvasPos.x, y: canvasPos.y });
                    break;
                case 'save-group-blueprint':
                    if (targetGroupId) void getBlueprintApi?.()?.openSaveDialog({ sourceKind: 'group', sourceGroupId: targetGroupId });
                    break;
                case 'save-selection-blueprint': {
                    const ids = state.selectedNodes.size > 0
                        ? Array.from(state.selectedNodes)
                        : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
                    if (ids.length) void getBlueprintApi?.()?.openSaveDialog({ sourceKind: 'selection', selectedNodeIds: ids });
                    break;
                }
                case 'insert-blueprint':
                    if (item.dataset.blueprintId) {
                        void getBlueprintApi?.()?.insertBlueprint(item.dataset.blueprintId, { anchor: canvasPos, exactAnchor: true });
                    }
                    break;
                case 'open-blueprint-library':
                    void getBlueprintApi?.()?.openLibrary();
                    break;
            }
            return;
        }
        if (item.dataset.submenuTarget) {
            openContextSubmenu(item);
            return;
        }
        if (item.classList.contains('is-disabled') || item.getAttribute('aria-disabled') === 'true') {
            if (item.id === 'context-menu-batch-connection-mode') return;
            showToast?.(item.title || '当前运行范围内有节点正在运行，请等待完成后再运行', 'warning');
            closeContextMenu();
            return;
        }

        try {
            if (item.id === 'context-menu-search-nodes' || item.id === 'context-menu-add-node') {
                closeContextMenu();
                nodePicker.open(state.contextMenu, { trigger: canvasContainer });
                return;
            }
            if (item.id === 'context-menu-copy-nodes') {
                copySelectedNode?.();
                return;
            }

            if (item.id === 'context-menu-copy-image') {
                if (state.contextMenuNodeId) void copyNodeImageToClipboard(state.contextMenuNodeId, state.contextMenuImageSource);
                return;
            }
            if (item.id === 'context-menu-save-image') {
                void downloadPreviewImage(state.contextMenuImageSource, { documentRef, windowRef: documentRef.defaultView, showToast });
                return;
            }
            if (item.id === 'context-menu-add-asset-kit') {
                if (state.contextMenuNodeId) void addToAssetKit?.(state.contextMenuNodeId);
                return;
            }

            if (item.id === 'context-menu-paste-nodes') {
                const position = viewportApi.screenToCanvas(state.contextMenu.x, state.contextMenu.y);
                pasteNode?.({ position, includeExternalConnections: true });
                return;
            }

            if (item.id === 'context-menu-delete-nodes') {
                const nodeId = state.contextMenuNodeId || Array.from(state.selectedNodes)[0];
                if (nodeId) removeNode?.(nodeId);
                return;
            }

            if (item.id === 'context-menu-run-to-here') {
                const input = contextRunToInput();
                if (input) runWorkflow(input);
                return;
            }

            if (item.id === 'context-menu-run-selected') {
                if (state.selectedNodes.size > 0) {
                    runWorkflow({
                        mode: 'selected-only',
                        selectedNodeIds: Array.from(state.selectedNodes)
                    });
                }
                return;
            }

            if (item.id === 'context-menu-toggle-bypass') {
                const ids = state.selectedNodes.size > 0
                    ? Array.from(state.selectedNodes)
                    : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
                if (ids.length > 0) toggleNodesExecutionMode?.(ids, NODE_EXECUTION_MODES.BYPASS, state.contextMenuNodeId);
                return;
            }

            if (item.id === 'context-menu-toggle-freeze') {
                const ids = state.selectedNodes.size > 0
                    ? Array.from(state.selectedNodes)
                    : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
                if (ids.length > 0) toggleNodesExecutionMode?.(ids, NODE_EXECUTION_MODES.FREEZE, state.contextMenuNodeId);
                return;
            }

            if (item.id === 'context-menu-copy-param-style') {
                if (state.contextMenuNodeId) parameterBrushApi?.copyParameterStyle(state.contextMenuNodeId);
                return;
            }

            if (item.id === 'context-menu-paste-param-style') {
                const ids = state.selectedNodes.size > 0
                    ? Array.from(state.selectedNodes)
                    : (state.contextMenuNodeId ? [state.contextMenuNodeId] : []);
                if (ids.length > 0) parameterBrushApi?.pasteParameterStyle(ids);
                return;
            }

            if (item.id === 'context-menu-start-param-brush') {
                if (state.contextMenuNodeId) parameterBrushApi?.startBrushMode(state.contextMenuNodeId);
                return;
            }

            const direction = item.dataset.connectionTrace;
            if (direction === 'upstream' || direction === 'downstream') {
                const nodeId = state.contextMenuNodeId;
                const { x, y } = state.contextMenu;
                closeContextMenu();
                if (nodeId) inspectConnectionsFromNode?.(nodeId, direction, x, y);
                return;
            }

            if (item.id === 'context-menu-preview-request-body') {
                const nodeId = state.contextMenuNodeId;
                if (nodeId) openRequestBodyPreviewDialog(nodeId);
                return;
            }

            if (item.id === 'context-menu-rename-node') {
                const nodeId = state.contextMenuNodeId;
                if (nodeId) openNodeRenameDialog(nodeId);
                return;
            }

            if (item.id === 'context-menu-batch-connection-mode') {
                const selectedIds = [...state.selectedNodes];
                if (selectedIds.length) {
                    enterBatchConnectionMode?.(selectedIds.length === 1 ? selectedIds[0] : selectedIds);
                }
                return;
            }

            if (item.id === 'context-menu-disconnect-reference-images') {
                const nodeId = state.contextMenuNodeId;
                const referenceConnections = getReferenceConnections(state, nodeId);
                if (referenceConnections.length === 0) return;
                closeContextMenu();
                const confirmed = await confirmDisconnect({
                    documentRef, title: '断开参考图连接', message: `确认断开 ${referenceConnections.length} 条参考图连接？`,
                    confirmLabel: '断开连接', danger: true
                });
                if (!confirmed) return;
                const result = disconnectReferenceImageConnections({ state, nodeId, pushHistory, expectedConnections: referenceConnections });
                if (result.changed) {
                    showToast?.('参考图连接已变化，请重新确认', 'warning');
                    return;
                }
                if (result.blocked) {
                    showToast?.('节点正在运行，暂不能修改连线', 'warning');
                    return;
                }
                if (result.disconnected === 0) return;
                updatePortStyles();
                connectionProjection?.topologyChanged({
                    nodeIds: [...new Set(referenceConnections.flatMap((connection) => [
                        connection.from?.nodeId,
                        connection.to.nodeId
                    ]).filter(Boolean))],
                    connectionIds: referenceConnections.map((connection) => connection.id).filter(Boolean)
                });
                connectionProjection?.nodeGeometryChanged(nodeId);
                scheduleSave();
                showToast?.('已断开全部参考图', 'success');
                return;
            }

            if (item.id === 'context-menu-clone-node') {
                const nodeId = state.contextMenuNodeId;
                if (nodeId && typeof cloneNode === 'function') {
                    openCloneNodeCountDialog(nodeId);
                }
                return;
            }

            if (item.id === 'context-menu-detach-clone-node') {
                const nodeId = state.contextMenuNodeId;
                if (nodeId && typeof detachCloneNode === 'function') {
                    detachCloneNode(nodeId);
                }
                return;
            }

            if (item.dataset.type) {
                const pos = viewportApi.screenToCanvas(state.contextMenu.x, state.contextMenu.y);
                const nodeId = addNode(item.dataset.type, pos.x, pos.y);
                if (nodeId) nodePicker.record(item.dataset.type);
                if (!nodeId && showToast) {
                    showToast(`创建节点失败：${item.dataset.type}`, 'error');
                }
            }
        } catch (error) {
            if (showToast) {
                showToast(`创建节点失败：${error.message || error}`, 'error', 5000);
            }
            throw error;
        } finally {
            closeContextMenu();
        }
    }

    function positionFloatingMenu(menu, clientX, clientY) {
        if (!menu) return;
        const padding = 8;
        menu.style.left = `${clientX}px`;
        menu.style.top = `${clientY}px`;
        if (menu.classList.contains('hidden')) menu.dataset.menuPositioning = '';
        menu.classList.remove('hidden');

        const rect = menu.getBoundingClientRect();
        const viewportWidth = documentRef.defaultView?.innerWidth || documentRef.documentElement.clientWidth || 0;
        const viewportHeight = documentRef.defaultView?.innerHeight || documentRef.documentElement.clientHeight || 0;
        // The opening animation scales the visual bounds without changing the menu's layout size.
        const nextLeft = Math.max(padding, Math.min(clientX, viewportWidth - (menu.offsetWidth || rect.width) - padding));
        const nextTop = Math.max(padding, Math.min(clientY, viewportHeight - (menu.offsetHeight || rect.height) - padding));
        positionMenuAt(menu, nextLeft, nextTop, nextTop < clientY - padding ? 'above' : 'below');
    }

    function positionSubmenu(submenu, trigger) {
        if (!submenu || !trigger) return;

        const padding = 8;
        const gap = 6;
        // Position a rapidly opened child against the parent's resting bounds.
        trigger.closest('.context-menu')?.getAnimations().find(animation => animation.transitionProperty === 'transform')?.finish();
        const triggerRect = trigger.getBoundingClientRect();
        const viewportWidth = documentRef.defaultView?.innerWidth || documentRef.documentElement.clientWidth || 0;
        const viewportHeight = documentRef.defaultView?.innerHeight || documentRef.documentElement.clientHeight || 0;

        submenu.style.left = `${triggerRect.right + gap}px`;
        submenu.style.top = `${triggerRect.top}px`;
        if (submenu.classList.contains('hidden')) submenu.dataset.menuPositioning = '';
        submenu.classList.remove('hidden');

        const rect = submenu.getBoundingClientRect();
        const width = submenu.offsetWidth || rect.width;
        const height = submenu.offsetHeight || rect.height;
        const hasRoomRight = triggerRect.right + gap + width <= viewportWidth - padding;
        const nextLeft = hasRoomRight
            ? triggerRect.right + gap
            : Math.max(padding, triggerRect.left - width - gap);
        const nextTop = Math.max(padding, Math.min(triggerRect.top, viewportHeight - height - padding));

        positionMenuAt(submenu, nextLeft, nextTop, hasRoomRight ? 'right' : 'left');
    }

    function openContextSubmenu(trigger) {
        const submenuId = trigger?.dataset.submenuTarget;
        const submenu = submenuId ? documentRef.getElementById(submenuId) : null;
        if (!trigger || !submenu || contextMenu?.classList.contains('hidden')) return;

        cancelSubmenuClose();
        cancelSubmenuSwitch();
        // Unregister the previous submenu before hiding it so the coordinator
        // does not run its close callback after the next submenu is visible.
        if (!trigger.classList.contains('is-open')) closeContextSubmenus();
        trigger.classList.add('is-open');
        trigger.setAttribute('aria-expanded', 'true');
        positionSubmenu(submenu, trigger);
        surfaces?.openPopover('canvas-context-child', { element: submenu, trigger, parent: 'canvas-context', close: closeContextSubmenus });
        return submenu;
    }

    function isPointerHeadedToSubmenu(event, openTrigger) {
        if (!previousMenuPoint || !openTrigger) return false;
        const submenu = documentRef.getElementById(openTrigger.dataset.submenuTarget);
        if (!submenu || submenu.classList.contains('hidden')) return false;
        const { clientX: x, clientY: y } = event;
        const { x: previousX, y: previousY } = previousMenuPoint;
        const rect = submenu.getBoundingClientRect();
        const nearEdge = rect.left > previousX ? rect.left : rect.right;
        const dx = x - previousX;
        if (Math.abs(dx) < 1 || dx * (nearEdge - x) <= 0) return false;

        // Project the latest movement onto the edge facing the parent menu.
        const entryY = y + (y - previousY) * (nearEdge - x) / dx;
        return entryY >= rect.top && entryY <= rect.bottom;
    }

    function getVisibleContextItems(menu) {
        return Array.from(menu.querySelectorAll('.context-menu-item')).filter((item) => item.getClientRects().length > 0);
    }

    function focusContextItem(item) {
        item?.focus({ preventScroll: true });
        item?.scrollIntoView({ block: 'nearest' });
    }

    function handleContextMenuKey(e, menu) {
        if (e.isComposing) return;
        const key = e.key === 'Delete' ? 'Del' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
        const shortcut = [e.ctrlKey || e.metaKey ? 'Ctrl' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : '', key]
            .filter(Boolean).join('+');
        const action = getVisibleContextItems(menu).find(row => row.dataset.shortcut === shortcut);
        if (action) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) action.click();
            return;
        }
        const item = e.target.closest('.context-menu-item');
        const parentTrigger = menu === contextMenu ? null : contextMenu.querySelector('.is-open[data-submenu-target]');
        if (item?.getAttribute('role') === 'menuitemradio' && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
            const colors = [...item.parentElement.children];
            const step = e.key === 'ArrowLeft' ? -1 : 1;
            focusContextItem(colors[(colors.indexOf(item) + step + colors.length) % colors.length]);
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (e.key === 'Tab') {
            closeContextMenu();
            return;
        }
        switch (e.key) {
            case 'ArrowDown':
            case 'ArrowUp':
            case 'Home':
            case 'End': {
                const items = getVisibleContextItems(menu);
                const index = items.indexOf(item);
                const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
                    : e.key === 'ArrowUp' ? (index <= 0 ? items.length - 1 : index - 1)
                    : (index + 1) % items.length;
                focusContextItem(items[next]);
                break;
            }
            case 'ArrowRight':
            case 'Enter':
            case ' ':
                if (item?.dataset.submenuTarget) {
                    const submenu = openContextSubmenu(item);
                    if (submenu) focusContextItem(getVisibleContextItems(submenu)[0]);
                } else if (e.key !== 'ArrowRight') {
                    item?.click();
                }
                break;
            case 'ArrowLeft':
            case 'Escape':
                if (parentTrigger) {
                    closeContextSubmenus();
                    focusContextItem(parentTrigger);
                } else if (e.key === 'Escape') {
                    closeContextMenu();
                }
                break;
            default: {
                if (e.ctrlKey || e.metaKey || e.altKey || state.contextMenuGroupId || state.contextMenuNoteId) return;
                const composing = e.key === 'Process' || e.keyCode === 229;
                if (!composing && e.key.length !== 1) return;
                closeContextMenu();
                nodePicker.open(state.contextMenu, { trigger: canvasContainer, query: composing ? '' : e.key });
                e.stopPropagation();
                if (!composing) e.preventDefault();
                return;
            }
        }
        e.preventDefault();
        e.stopPropagation();
    }

    function openConnectionCreatePopup(popupState) {
        if (!connectionCreatePopup) return false;
        nodePicker.open({ x: popupState.screenX, y: popupState.screenY }, {
            trigger: canvasContainer,
            candidates: popupState.candidates,
            canvasPoint: { x: popupState.canvasX, y: popupState.canvasY },
            sourceInfo: popupState.source
                ? { dataType: popupState.source.dataType, isOutput: Boolean(popupState.source.isOutput) }
                : null,
            onClose: popupState.onClose || null,
            create: (candidate, position) => createNodeFromConnectionCandidate?.(popupState.source, candidate, position.x, position.y)
        });
        return true;
    }

    function isPointInsideRect(clientX, clientY, rect) {
        if (!rect) return false;
        return (
            clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom
        );
    }

    function getToolbarOrSidebarHoverZoneTarget(event) {
        const target = event.target;
        const chromeTarget = target?.closest?.('#toolbar, #side-bar');
        if (!chromeTarget) return null;

        const canvasRect = canvasContainer?.getBoundingClientRect?.();
        if (!isPointInsideRect(event.clientX, event.clientY, canvasRect)) return null;

        const chromeRect = chromeTarget.getBoundingClientRect();
        if (isPointInsideRect(event.clientX, event.clientY, chromeRect)) return null;

        return chromeTarget;
    }

    function openCanvasContextMenu(event, target = event.target, { clientX, clientY } = event) {
        event.preventDefault();
        if (state.isCutting || state.justCut) return;

        closeConnectionCreatePopup();
        state.contextMenu = { x: clientX, y: clientY };

        const nodeEl = target?.closest?.('.node');
        const noteEl = !nodeEl ? target?.closest?.('.canvas-note') : null;
        const groupEl = !nodeEl && !noteEl ? target?.closest?.('.canvas-group') : null;
        contextMenuInvoker = target?.closest?.('button, [tabindex], .node') || canvasContainer;
        if (contextMenuInvoker === nodeEl && !nodeEl.hasAttribute('tabindex')) nodeEl.tabIndex = -1;
        const orgApi = getCanvasOrgApi?.();

        state.contextMenuGroupId = null;
        state.contextMenuNoteId = null;

        if (nodeEl) {
            state.contextMenuNodeId = nodeEl.id;
            state.contextMenuHasImageTarget = isImageContextTarget(target, { clientX, clientY });
            const image = target?.matches?.('img') ? target : target?.closest?.(IMAGE_CONTEXT_TARGET_SELECTOR)?.querySelector?.('img');
            state.contextMenuImageSource = state.contextMenuHasImageTarget
                ? (image?.dataset?.originalSrc || image?.currentSrc || image?.src || '')
                : '';
            ensureNodeSelected(nodeEl);
        } else if (noteEl) {
            state.contextMenuNodeId = null;
            state.contextMenuHasImageTarget = false;
            state.contextMenuImageSource = '';
            state.contextMenuNoteId = noteEl.dataset.noteId || noteEl.id;
            orgApi?.selectNote?.(state.contextMenuNoteId);
        } else if (groupEl) {
            state.contextMenuNodeId = null;
            state.contextMenuHasImageTarget = false;
            state.contextMenuImageSource = '';
            state.contextMenuGroupId = groupEl.dataset.groupId || groupEl.id;
            orgApi?.selectGroup?.(state.contextMenuGroupId);
        } else {
            state.contextMenuNodeId = null;
            state.contextMenuHasImageTarget = false;
            state.contextMenuImageSource = '';
        }

        const isDedicatedOrgTarget = Boolean(state.contextMenuGroupId || state.contextMenuNoteId);
        // A pointer on whitespace always offers creation, even if a previous selection remains.
        const hasNodeTarget = Boolean(state.contextMenuNodeId);
        const hasSelection = !isDedicatedOrgTarget && state.selectedNodes.size > 0
            && (hasNodeTarget || event.type === 'keydown');
        updateNodeActionVisibility({ hasNodeTarget, hasSelection });
        renderOrgContextActions({
            groupId: state.contextMenuGroupId,
            noteId: state.contextMenuNoteId,
            hasNodeTarget,
            hasSelection
        });
        layoutContextSections(isDedicatedOrgTarget, hasNodeTarget || hasSelection);
        closeContextSubmenus();

        positionFloatingMenu(contextMenu, clientX, clientY);
        surfaces?.openPopover('canvas-context', { element: contextMenu, trigger: contextMenuInvoker, close: closeContextMenu });
        if (!contextMenu.classList.contains('hidden')) {
            if (event.type === 'contextmenu') contextMenu.focus({ preventScroll: true });
            else focusContextItem(getVisibleContextItems(contextMenu)[0]);
        }
    }

    function initContextMenu() {
        const emptyState = documentRef.getElementById('canvas-empty-state');
        const nodesLayer = documentRef.getElementById('nodes-layer');
        const canvasIsReady = () => (documentRef.documentElement?.dataset.canvasLoadState || 'ready') === 'ready';
        const openFromTrigger = e => {
            const trigger = e.currentTarget;
            if (trigger.getAttribute('aria-expanded') === 'true') nodePicker.close({ restoreFocus: true });
            else nodePicker.open(null, { trigger, anchor: trigger });
        };
        if (emptyState && nodesLayer) {
            const refreshEmptyState = () => {
                const ready = canvasIsReady();
                const hasNodes = nodesLayer.childElementCount > 0;
                emptyState.hidden = !ready || hasNodes;
                if (!ready) nodePicker.close();
            };
            refreshEmptyState();
            new documentRef.defaultView.MutationObserver(refreshEmptyState).observe(nodesLayer, { childList: true });
            new documentRef.defaultView.MutationObserver(refreshEmptyState).observe(documentRef.documentElement, { attributes: true, attributeFilter: ['data-canvas-load-state'] });
            documentRef.getElementById('canvas-add-first-node').addEventListener('click', openFromTrigger);
            documentRef.getElementById('canvas-open-agent').addEventListener('click', () => documentRef.getElementById('btn-prompt-agent').click());
            documentRef.getElementById('canvas-configure-models').addEventListener('click', () => documentRef.getElementById('btn-settings').click());
        }
        documentRef.querySelectorAll('#toolbar, #side-bar').forEach((chromeElement) => {
            chromeElement.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                closeContextMenu();
                closeConnectionCreatePopup();
            });
        });

        canvasContainer.addEventListener('contextmenu', (e) => {
            openCanvasContextMenu(e);
        });

        documentRef.addEventListener('contextmenu', (e) => {
            if (!getToolbarOrSidebarHoverZoneTarget(e)) return;
            e.stopPropagation();
            openCanvasContextMenu(e, canvasContainer);
        });

        let pressedCanvasBackground = false;
        documentRef.addEventListener('pointerdown', event => {
            pressedCanvasBackground = event.target === canvasContainer;
        }, true);
        documentRef.addEventListener('click', (e) => {
            const isInsideSubmenu = getContextSubmenus().some((submenu) => submenu.contains(e.target));
            if (!contextMenu.contains(e.target) && !isInsideSubmenu) closeContextMenu();

            // A run control can disappear during a press and send its release click to the canvas.
            if (e.target === canvasContainer && !state.justDragged && (e.detail === 0 || pressedCanvasBackground)) {
                clearSelection();
            }
            pressedCanvasBackground = false;
        });

        documentRef.addEventListener('keydown', (e) => {
            if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))
                && !e.repeat && canvasIsReady() && canUseCanvasShortcuts({ event: e, state, canvasContainer, documentRef,
                    windowRef: documentRef.defaultView, requireCanvasFocus: true })) {
                const node = e.target.closest('.node');
                const rect = (node || canvasContainer).getBoundingClientRect();
                openCanvasContextMenu(e, e.target, {
                    clientX: node ? rect.left + 16 : rect.left + rect.width / 2,
                    clientY: node ? rect.top + 16 : rect.top + rect.height / 2
                });
                return;
            }
            if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat && e.key.toLowerCase() === 'n'
                && canvasIsReady() && canUseCanvasShortcuts({ event: e, state, canvasContainer, documentRef,
                    windowRef: documentRef.defaultView, requireCanvasFocus: true })) {
                e.preventDefault();
                const rect = canvasContainer.getBoundingClientRect();
                const point = state.isMouseOverCanvas && state.mouseCanvas && state.canvas
                    ? { x: rect.left + state.canvas.x + state.mouseCanvas.x * state.canvas.zoom,
                        y: rect.top + state.canvas.y + state.mouseCanvas.y * state.canvas.zoom }
                    : null;
                nodePicker.open(point, { trigger: canvasContainer });
                return;
            }
            if (e.key === 'Escape') {
                closeContextMenu();
                closeConnectionCreatePopup();
                closeReferenceImageCountDialog();
                closeNodeRenameDialog();
                closeRequestBodyPreviewDialog();
            }
        });

        contextMenu.addEventListener('pointerover', (e) => {
            const item = e.target.closest('.context-menu-item');
            if (!item || e.relatedTarget?.closest?.('.context-menu-item') === item) return;
            const openTrigger = contextMenu.querySelector('.is-open[data-submenu-target]');
            const update = () => item.dataset.submenuTarget ? openContextSubmenu(item) : closeContextSubmenus();
            cancelSubmenuSwitch();
            if (item !== openTrigger && isPointerHeadedToSubmenu(e, openTrigger)) {
                switchSubmenuTimer = setTimeout(update, 300);
            } else update();
        });
        contextMenu.addEventListener('pointermove', (e) => {
            previousMenuPoint = { x: e.clientX, y: e.clientY };
        });

        contextMenu.addEventListener('pointerleave', () => {
            previousMenuPoint = null;
            cancelSubmenuSwitch();
            scheduleSubmenuClose();
        });
        getContextSubmenus().forEach((submenu) => {
            submenu.addEventListener('pointerenter', cancelSubmenuClose);
            submenu.addEventListener('pointerleave', scheduleSubmenuClose);
        });

        contextMenu.tabIndex = -1;
        contextMenu.setAttribute('aria-label', '画布右键菜单');
        for (const menu of [contextMenu, ...getContextSubmenus()]) {
            menu.setAttribute('role', 'menu');
            menu.querySelectorAll('.context-menu-item').forEach((item) => {
                item.setAttribute('role', 'menuitem');
                item.tabIndex = -1;
                if (!item.dataset.submenuTarget) return;
                item.id ||= `${item.dataset.submenuTarget}-trigger`;
                item.setAttribute('aria-controls', item.dataset.submenuTarget);
                item.setAttribute('aria-haspopup', 'menu');
                item.setAttribute('aria-expanded', 'false');
                documentRef.getElementById(item.dataset.submenuTarget)?.setAttribute('aria-labelledby', item.id);
            });
            menu.addEventListener('keydown', (e) => handleContextMenuKey(e, menu));
            menu.addEventListener('contextmenu', (e) => e.preventDefault());
            menu.addEventListener('click', (e) => {
                const item = e.target.closest('.context-menu-item');
                if (e.button !== 0 || !item || !menu.contains(item)) return;
                e.preventDefault();
                e.stopPropagation();
                return handleContextMenuItemSelection(item);
            });
        }
    }

    return {
        initContextMenu,
        openConnectionCreatePopup,
        closeContextMenu,
        closeConnectionCreatePopup,
        promptRenameNode: openNodeRenameDialog
    };
}
