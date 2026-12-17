/**
 * 节点参数“样式刷”与跨节点同步（覆盖 11 类有参节点，支持两步复制粘贴与连续点刷）。
 * 剪贴板仅存于应用内存会话级（支持跨工作流，不污染系统剪贴板、不持久化）。
 */
import { getNodeExecutionMode } from '../../nodes/execution-mode.js';

export const PARAMETER_STYLE_SUPPORTED_TYPES = Object.freeze(new Set([
    'ImageGenerate',
    'VideoGenerate',
    'TextChat',
    'ArkInference',
    'ProductRetouch',
    'VisualStyle',
    'ColorReset',
    'ImageResize',
    'CameraControl',
    'TextSplit',
    'CustomParams'
]));

const MODEL_TASK_TYPE_BY_NODE = Object.freeze({
    ImageGenerate: 'image',
    VideoGenerate: 'video',
    TextChat: 'chat',
    ArkInference: 'chat',
    ProductRetouch: 'image'
});

const CONTROL_WHITELIST_BY_TYPE = Object.freeze({
    ImageGenerate: Object.freeze([
        { suffix: 'aspect', label: '画幅比例' },
        { suffix: 'resolution', label: '分辨率' },
        { suffix: 'custom-resolution-width', label: '自定义宽度' },
        { suffix: 'custom-resolution-height', label: '自定义高度' },
        { suffix: 'quality', label: '画质' },
        { suffix: 'moderation', label: '审核级别' },
        { suffix: 'background', label: '背景' },
        { suffix: 'generation-count', label: '生成数量' }
    ]),
    VideoGenerate: Object.freeze([
        { suffix: 'aspect', label: '画幅比例' },
        { suffix: 'resolution', label: '分辨率' },
        { suffix: 'doubao-duration', label: '时长' },
        { suffix: 'generation-count', label: '生成数量' },
        { suffix: 'use-size-param', label: '尺寸参数', kind: 'checkbox' },
        { suffix: 'doubao-camera-fixed', label: '固定镜头', kind: 'checkbox' }
    ]),
    TextChat: Object.freeze([
        { suffix: 'search', label: '联网搜索', kind: 'checkbox' }
    ]),
    ArkInference: Object.freeze([
        { suffix: 'ark-params', label: '推理参数' }
    ]),
    ProductRetouch: Object.freeze([
        { suffix: 'retouch-notes', label: '精修备注' }
    ]),
    VisualStyle: Object.freeze([
        { suffix: 'style-detail', label: '风格精细度' },
        { suffix: 'style-category', label: '风格分类' },
        { suffix: 'style-model', label: '提取模型' },
        { suffix: 'style-provider', label: '提取供应商' }
    ]),
    ColorReset: Object.freeze([
        { suffix: 'white-balance', label: '白平衡模式' },
        { suffix: 'temperature', label: '色温' },
        { suffix: 'tint', label: '色调' },
        { suffix: 'vibrance', label: '自然饱和度' },
        { suffix: 'saturation', label: '饱和度' }
    ]),
    ImageResize: Object.freeze([
        { suffix: 'resize-mode', label: '缩放模式' },
        { suffix: 'scale-percent', label: '缩放比例' },
        { suffix: 'target-width', label: '目标宽度' },
        { suffix: 'target-height', label: '目标高度' },
        { suffix: 'keep-aspect', label: '锁定比例', kind: 'checkbox' },
        { suffix: 'format', label: '输出格式' },
        { suffix: 'quality', label: '输出质量' }
    ]),
    CameraControl: Object.freeze([
        { suffix: 'yaw', label: '水平角度' },
        { suffix: 'pitch', label: '俯仰角度' },
        { suffix: 'roll', label: '滚转角度' },
        { suffix: 'distance', label: '景别距离' },
        { suffix: 'fov', label: '焦距视角' }
    ]),
    TextSplit: Object.freeze([
        { suffix: 'delimiter-preset', label: '分隔符预设' },
        { suffix: 'delimiter', label: '分隔符' },
        { suffix: 'output-count', label: '输出数量' },
        { suffix: 'remove-empty-lines', label: '移除空行', kind: 'checkbox' },
        { suffix: 'preview-enabled', label: '预览开关', kind: 'checkbox' },
        { suffix: 'merge-output-enabled', label: '合并输出', kind: 'checkbox' }
    ]),
    CustomParams: Object.freeze([])
});

const EXCLUDED_PROTOCOL_PARAM_KEYS = new Set(['prompt', 'systemPrompt', 'sysprompt', 'negativePrompt']);

export function supportsParameterStyle(type) {
    return PARAMETER_STYLE_SUPPORTED_TYPES.has(type);
}

function clonePlain(value) {
    if (value === undefined || value === null) return value;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
}

export function extractNodeParameterStyle(node, documentRef = document) {
    if (!node || !supportsParameterStyle(node.type)) return null;
    const id = node.id;
    const style = {
        nodeType: node.type,
        sourceNodeId: id,
        sourceTitle: node.customTitle || node.defaultTitle || node.type,
        controls: {}
    };

    if (MODEL_TASK_TYPE_BY_NODE[node.type]) {
        const modelEl = documentRef?.getElementById?.(`${id}-apiconfig`);
        const providerEl = documentRef?.getElementById?.(`${id}-provider`);
        style.apiConfigId = modelEl ? modelEl.value : (node.apiConfigId || node.data?.apiConfigId || '');
        style.providerId = providerEl ? providerEl.value : (node.providerId || node.data?.providerId || '');
        if (node.data?.thinking) style.thinking = clonePlain(node.data.thinking);
        if (node.data?.protocolVariantKey) style.protocolVariantKey = node.data.protocolVariantKey;
        if (node.data?.protocolParams && typeof node.data.protocolParams === 'object') {
            const filtered = {};
            for (const [k, v] of Object.entries(node.data.protocolParams)) {
                if (!EXCLUDED_PROTOCOL_PARAM_KEYS.has(k)) filtered[k] = clonePlain(v);
            }
            style.protocolParams = filtered;
        }
    }

    const specs = CONTROL_WHITELIST_BY_TYPE[node.type] || [];
    for (const spec of specs) {
        const el = documentRef?.getElementById?.(`${id}-${spec.suffix}`);
        if (!el) continue;
        style.controls[spec.suffix] = spec.kind === 'checkbox' ? Boolean(el.checked) : el.value;
    }

    if (node.type === 'ProductRetouch' && node.data?.productRetouch) {
        style.productRetouch = clonePlain(node.data.productRetouch);
    }
    if (node.type === 'VisualStyle' && node.data?.visualStyle) {
        style.visualStyle = clonePlain(node.data.visualStyle);
        if (node.data?.styleDetailLevel) style.styleDetailLevel = node.data.styleDetailLevel;
    }
    if (node.type === 'ColorReset') {
        style.whiteBalanceMode = node.whiteBalanceMode || node.data?.whiteBalanceMode || 'original';
        if (node.customWhiteBalanceGains || node.data?.customWhiteBalanceGains) {
            style.customWhiteBalanceGains = clonePlain(node.customWhiteBalanceGains || node.data?.customWhiteBalanceGains);
        }
    }
    if (node.type === 'CustomParams' && Array.isArray(node.data?.params)) {
        style.customParams = clonePlain(node.data.params.map(item => ({ key: item?.key || '', value: item?.value ?? '' })));
    }

    return style;
}

function setControlValueSafely(el, value, spec, skippedFields) {
    if (!el || value === undefined) return false;
    if (spec?.kind === 'checkbox' || el.type === 'checkbox') {
        const next = Boolean(value);
        if (el.checked !== next) {
            el.checked = next;
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }
        return false;
    }
    if (el.tagName === 'SELECT') {
        const valid = Array.from(el.options || []).some(opt => opt.value === String(value));
        if (!valid) {
            skippedFields.push(spec?.label || spec?.suffix || '选项');
            return false;
        }
    }
    const nextStr = String(value);
    if (el.value !== nextStr) {
        el.value = nextStr;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }
    return false;
}

export function applyNodeParameterStyle(targetNode, style, { state, documentRef = document, syncNodeFormData = null } = {}) {
    if (!targetNode || !style || targetNode.type !== style.nodeType) {
        return { applied: false, skippedFields: [] };
    }
    const id = targetNode.id;
    const skippedFields = [];
    const preservedMode = getNodeExecutionMode(targetNode);

    // 1. Model & Provider (with availability check)
    if (MODEL_TASK_TYPE_BY_NODE[targetNode.type] && style.apiConfigId !== undefined) {
        const modelEl = documentRef?.getElementById?.(`${id}-apiconfig`);
        const providerEl = documentRef?.getElementById?.(`${id}-provider`);
        const availableModels = Array.isArray(state?.models) ? state.models : [];
        const modelExists = !style.apiConfigId || availableModels.some(m => m.id === style.apiConfigId);
        if (!modelExists) {
            skippedFields.push('模型（原模型不可用）');
        } else {
            if (modelEl) {
                const ok = setControlValueSafely(modelEl, style.apiConfigId, { label: '模型' }, skippedFields);
                if (ok) targetNode.apiConfigId = style.apiConfigId;
            } else {
                targetNode.apiConfigId = style.apiConfigId;
            }
            if (style.providerId !== undefined) {
                if (providerEl) {
                    setControlValueSafely(providerEl, style.providerId, { label: '供应商' }, skippedFields);
                }
                targetNode.providerId = style.providerId;
            }
            if (style.thinking !== undefined) {
                targetNode.data = targetNode.data || {};
                targetNode.data.thinking = clonePlain(style.thinking);
            }
            if (style.protocolVariantKey !== undefined) {
                targetNode.data = targetNode.data || {};
                targetNode.data.protocolVariantKey = style.protocolVariantKey;
            }
            if (style.protocolParams && typeof style.protocolParams === 'object') {
                targetNode.data = targetNode.data || {};
                const existing = targetNode.data.protocolParams || {};
                const merged = { ...existing };
                for (const [k, v] of Object.entries(style.protocolParams)) {
                    if (!EXCLUDED_PROTOCOL_PARAM_KEYS.has(k)) merged[k] = clonePlain(v);
                }
                targetNode.data.protocolParams = merged;
            }
        }
    }

    // 2. Whitelisted DOM controls (shared across floating popover, docked editor, and inline form)
    const specs = CONTROL_WHITELIST_BY_TYPE[targetNode.type] || [];
    for (const spec of specs) {
        if (!Object.prototype.hasOwnProperty.call(style.controls || {}, spec.suffix)) continue;
        const el = documentRef?.getElementById?.(`${id}-${spec.suffix}`);
        if (!el) continue;
        setControlValueSafely(el, style.controls[spec.suffix], spec, skippedFields);
    }

    // 3. Structured non-prompt parameter objects (excluding sample points / executionMode)
    if (targetNode.type === 'ProductRetouch' && style.productRetouch) {
        targetNode.data = targetNode.data || {};
        targetNode.data.productRetouch = clonePlain(style.productRetouch);
    }
    if (targetNode.type === 'VisualStyle' && style.visualStyle) {
        targetNode.data = targetNode.data || {};
        targetNode.data.visualStyle = clonePlain(style.visualStyle);
        if (style.styleDetailLevel) targetNode.data.styleDetailLevel = style.styleDetailLevel;
    }
    if (targetNode.type === 'ColorReset') {
        if (style.whiteBalanceMode) {
            targetNode.whiteBalanceMode = style.whiteBalanceMode;
            targetNode.data = targetNode.data || {};
            targetNode.data.whiteBalanceMode = style.whiteBalanceMode;
        }
        if (style.customWhiteBalanceGains) {
            targetNode.customWhiteBalanceGains = clonePlain(style.customWhiteBalanceGains);
            targetNode.data = targetNode.data || {};
            targetNode.data.customWhiteBalanceGains = clonePlain(style.customWhiteBalanceGains);
        }
    }
    if (targetNode.type === 'CustomParams' && Array.isArray(style.customParams)) {
        targetNode.data = targetNode.data || {};
        targetNode.data.params = clonePlain(style.customParams);
    }

    // Preserve executionMode strictly (Freeze stays frozen!)
    targetNode.executionMode = preservedMode;
    targetNode.enabled = preservedMode !== 'disabled';

    syncNodeFormData?.(id, targetNode.type);
    return { applied: true, skippedFields };
}

export function createParameterStyleBrushApi({
    state,
    canvasContainer,
    pushHistory = () => {},
    scheduleSave = () => {},
    syncNodeFormData = null,
    isNodeRunning = () => false,
    floatingNoticesApi = null,
    showToast = () => {},
    documentRef = document
}) {
    const windowRef = documentRef.defaultView;
    const noticeId = 'parameter-style-brush-mode';
    let copiedStyle = null;
    let brushSession = null;

    function flashNode(node) {
        if (!node?.el) return;
        node.el.classList.remove('parameter-brush-applied-highlight');
        void node.el.offsetWidth;
        node.el.classList.add('parameter-brush-applied-highlight');
        setTimeout(() => node.el?.classList?.remove('parameter-brush-applied-highlight'), 900);
    }

    function updateBrushBanner() {
        if (!brushSession) {
            floatingNoticesApi?.removeNotice?.(noticeId);
            return;
        }
        const countText = brushSession.appliedCount > 0 ? ` · 已应用 ${brushSession.appliedCount} 个` : '';
        floatingNoticesApi?.upsertNotice?.({
            id: noticeId,
            className: 'batch-connection-mode-notice parameter-brush-mode-notice',
            priority: 5,
            title: `参数样式刷 · ${brushSession.style.sourceTitle}${countText}`,
            meta: '点击同类型节点应用参数，点空白 / 右键 / Esc 退出',
            actions: [{ label: '退出', onClick: () => exitBrushMode() }],
            visible: true
        });
    }

    function exitBrushMode() {
        if (!brushSession) return;
        brushSession = null;
        canvasContainer?.classList.remove('parameter-brush-mode-active');
        documentRef.body?.classList.remove('parameter-brush-mode-active');
        updateBrushBanner();
    }

    function copyParameterStyle(nodeId) {
        const node = state.nodes.get(nodeId);
        if (!node) return false;
        if (!supportsParameterStyle(node.type)) {
            showToast('该节点类型不支持参数样式同步', 'warning');
            return false;
        }
        const style = extractNodeParameterStyle(node, documentRef);
        if (!style) return false;
        copiedStyle = style;
        showToast(`已复制「${style.sourceTitle}」的参数样式`, 'success');
        return true;
    }

    function pasteParameterStyle(nodeIds) {
        if (!copiedStyle) {
            showToast('尚未复制任何节点参数样式', 'warning');
            return { applied: 0, skipped: 0 };
        }
        const targets = (nodeIds || []).map(id => state.nodes.get(id)).filter(Boolean);
        if (!targets.length) return { applied: 0, skipped: 0 };

        const eligible = [];
        let skippedCount = 0;
        for (const node of targets) {
            if (node.type !== copiedStyle.nodeType || node.isClone === true || isNodeRunning(node.id)) {
                skippedCount += 1;
                continue;
            }
            eligible.push(node);
        }

        if (!eligible.length) {
            showToast('目标节点类型不匹配、为克隆节点或正在运行，已全部跳过', 'warning');
            return { applied: 0, skipped: skippedCount };
        }

        pushHistory();
        const allSkippedFields = new Set();
        for (const node of eligible) {
            const res = applyNodeParameterStyle(node, copiedStyle, { state, documentRef, syncNodeFormData });
            res.skippedFields.forEach(f => allSkippedFields.add(f));
            flashNode(node);
        }
        scheduleSave();

        const skippedFieldNote = allSkippedFields.size > 0
            ? `（已跳过不兼容项：${Array.from(allSkippedFields).join('、')}）`
            : '';
        const skippedNodeNote = skippedCount > 0 ? `，跳过 ${skippedCount} 个不可用节点` : '';
        showToast(
            `已应用参数样式到 ${eligible.length} 个节点${skippedNodeNote}${skippedFieldNote}`,
            allSkippedFields.size > 0 || skippedCount > 0 ? 'warning' : 'success'
        );
        return { applied: eligible.length, skipped: skippedCount, skippedFields: Array.from(allSkippedFields) };
    }

    function startBrushMode(sourceNodeId) {
        const node = state.nodes.get(sourceNodeId);
        if (!node || !supportsParameterStyle(node.type)) {
            showToast('该节点类型不支持参数样式刷', 'warning');
            return false;
        }
        const style = extractNodeParameterStyle(node, documentRef);
        if (!style) return false;
        copiedStyle = style;
        brushSession = { sourceNodeId, style, appliedCount: 0 };
        canvasContainer?.classList.add('parameter-brush-mode-active');
        documentRef.body?.classList.add('parameter-brush-mode-active');
        updateBrushBanner();
        return true;
    }

    function handleCanvasMouseDown(event) {
        if (!brushSession) return false;
        if (event.target?.closest?.('.parameter-brush-mode-notice')) return false;
        if (event.button === 2) {
            event.preventDefault();
            event.stopPropagation();
            exitBrushMode();
            const suppressOnce = (ctxEvent) => {
                ctxEvent.preventDefault();
                ctxEvent.stopPropagation();
            };
            canvasContainer?.addEventListener('contextmenu', suppressOnce, { capture: true, once: true });
            return true;
        }
        if (event.button !== 0) return false;

        const nodeEl = event.target?.closest?.('.node');
        if (!nodeEl) {
            exitBrushMode();
            return true;
        }
        event.preventDefault();
        event.stopPropagation();

        const targetId = nodeEl.id;
        if (targetId === brushSession.sourceNodeId) {
            return true;
        }
        const targetNode = state.nodes.get(targetId);
        if (!targetNode || targetNode.type !== brushSession.style.nodeType) {
            showToast('仅可应用到同类型节点，点击空白或按 Esc 退出样式刷', 'warning');
            return true;
        }
        if (targetNode.isClone === true) {
            showToast('克隆节点由源节点同步，已跳过', 'warning');
            return true;
        }
        if (isNodeRunning(targetId)) {
            showToast('节点正在运行，已跳过', 'warning');
            return true;
        }

        pushHistory();
        const res = applyNodeParameterStyle(targetNode, brushSession.style, { state, documentRef, syncNodeFormData });
        flashNode(targetNode);
        scheduleSave();
        brushSession.appliedCount += 1;
        updateBrushBanner();
        if (res.skippedFields.length > 0) {
            showToast(`已应用参数（跳过不兼容项：${res.skippedFields.join('、')}）`, 'warning');
        }
        return true;
    }

    function handleKeyDown(event) {
        if (brushSession && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            exitBrushMode();
        }
    }

    canvasContainer?.addEventListener('mousedown', handleCanvasMouseDown, true);
    windowRef?.addEventListener('keydown', handleKeyDown, true);

    function getCommandPaletteActions(selectedNodes = []) {
        if (!selectedNodes.length) return [];
        const actions = [];
        if (selectedNodes.length === 1 && supportsParameterStyle(selectedNodes[0].type)) {
            const node = selectedNodes[0];
            actions.push({
                id: 'ctx:param-style-copy',
                title: '复制参数样式',
                aliases: ['复制参数', '样式刷', 'copy style'],
                shortcut: 'Ctrl+Alt+C',
                run: () => copyParameterStyle(node.id)
            });
            actions.push({
                id: 'ctx:param-style-brush',
                title: '启动参数样式刷',
                aliases: ['样式刷', '点刷', 'brush'],
                run: () => startBrushMode(node.id)
            });
        }
        if (copiedStyle && selectedNodes.some(n => n.type === copiedStyle.nodeType && !n.isClone)) {
            actions.push({
                id: 'ctx:param-style-paste',
                title: selectedNodes.length > 1
                    ? `批量粘贴参数样式（${copiedStyle.sourceTitle}）`
                    : `粘贴参数样式（${copiedStyle.sourceTitle}）`,
                aliases: ['粘贴参数', '应用样式', 'paste style'],
                shortcut: 'Ctrl+Alt+V',
                run: () => pasteParameterStyle(selectedNodes.map(n => n.id))
            });
        }
        return actions;
    }

    return {
        supportsParameterStyle,
        copyParameterStyle,
        pasteParameterStyle,
        startBrushMode,
        exitBrushMode,
        isBrushActive: () => Boolean(brushSession),
        hasCopiedStyle: () => Boolean(copiedStyle),
        getCopiedStyle: () => copiedStyle,
        getCommandPaletteActions,
        destroy() {
            exitBrushMode();
            canvasContainer?.removeEventListener('mousedown', handleCanvasMouseDown, true);
            windowRef?.removeEventListener('keydown', handleKeyDown, true);
        }
    };
}
