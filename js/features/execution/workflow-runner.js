import { interruptTask, publishTask, submittedTasks } from './media-task-runtime.js';
import { isUncertainDelivery, wasGenerationSent } from './provider-access.js';
import {
    canvasImageSaveError, describeImageFailure, generationRisk, imageFailureReceipt, imageGenerationDecision,
    imageRecoveryMessage, imageTarget, imageTargetLabel, isImageReasonCode, needsNewGeneration
} from './image-recovery.js';
import { confirmAction } from '../ui/app-dialogs.js';
import { aggregateMediaResult, protocolCatalog, videoParameterHint, videoRejectionDetails } from '../model-api/index.js';
import { recordModelDelivery } from './model-runtime.js';
import { resetImageDeliveries, retainImageSave, resumeImageDelivery } from './image-delivery.js';
import { setNodeRunningLock } from '../../nodes/node-controls.js';
import { isSeedreamMultiResult } from './seedream-groups.js';
import { runReadyWorkflowNodes } from './workflow-node-scheduler.js';
import {
    hasNodeMissingFrozenAsset,
    isNodeBypassed,
    isNodeDisabled,
    isNodeFrozen,
    resolveBypassUpstreamEdge
} from '../../nodes/execution-mode.js';
import { createFileImportRunReader, fileImportOutput, findImageFileSource, getFileDerivedInputConnection, hasOriginalFileInput, isOriginalFileImport } from '../workflow/file-import.js';
import { FILE_ATTACHMENTS_PORT } from './model-file-attachments.js';
import { splitTextForTextSplitNode } from '../../core/common-utils.js';
import { readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { getNodeModelConfigurationIssue } from './model-configuration-readiness.js';
import { getCommerceRunBlocker, getRunInputConnections, usesCommerceRunReferences } from './commerce-run-preflight.js';
import { getRunnableCommerceImageSetShots, getUnfinishedCommerceImageSetShots } from '../ecommerce-image-set/commerce-image-set-plan.js';
import {
    COMMERCE_REFERENCE_CHANGED_MESSAGE, canReuseCommerceOutput
} from '../ecommerce-image-set/commerce-reference-revision.js';
import { readImageResizeSettings } from '../../nodes/image-resize-settings.js';
import { readImageSaveFilename } from '../../nodes/image-save-settings.js';
import { readColorResetConfig } from '../media/color-reset-config.js';
import { projectImageOutput, readPrimaryImageOutput } from '../../nodes/image-output-projection.js';
import { validateUniversalImageInputs } from '../../nodes/universal-input-policy.js';
import { getNodeRunTimeoutSeconds } from './async-media-execution.js';
import {
    appendReferenceImages,
    clearCanonicalImageOutput,
    getFirstNonEmptyImageList,
    getCanonicalImageList,
    getPrimaryImageImportMediaAssetReference,
    getImageImportMediaAssetReferences,
    setCanonicalImageOutput,
    normalizeImageList,
    normalizeTextList
} from './execution-data-utils.js';
import {
    bindConcurrentRequestStatusPanelInteractions,
    normalizeConcurrentRequestStatusPayload,
    removeConcurrentRequestStatusPanel
} from './concurrent-request-status-ui.js';
import { escapeHtml } from '../../core/common-utils.js';
import { isMultiConnectionInput, MAX_REFERENCE_IMAGE_COUNT, orderInputConnections } from '../../nodes/reference-image-ports.js';
import { getProtocolSnapshot } from './protocols/index.js';
import { getGenerationInputProtocolId, getResolvedProviderForModel } from './provider-request-utils.js';
import { resolveVideoExecutionInputRecord } from '../../nodes/video-execution-input-record.js';
import { getNodeImageResultPersistence, IMAGE_RESULT_PERSISTENCE } from '../../nodes/registry.js';
import { appendReferenceDescriptions } from './reference-image-description.js';
import { queryImageNodeRunControl, renderImageNodeRunState } from '../../nodes/image-node-run-state.js';
import { orderImageReferenceConnections } from '../../nodes/image-reference-projection.js';
import { findPromptImageMentions } from '../../nodes/prompt-image-mentions.js';

export function clearNodeExecutionFailure(node) {
    if (!node) return;
    node.isFailed = false;
    delete node.executionFailure;
    node.el?.classList.remove('error');
    node.el?.querySelectorAll?.('.node-port.execution-error').forEach((port) => {
        port.classList.remove('execution-error');
        port.removeAttribute?.('aria-invalid');
        port.removeAttribute?.('title');
    });
    const indicator = node.el?.querySelector?.('.node-failure-indicator');
    indicator?.classList.add('hidden');
    if (indicator) indicator.title = '查看执行错误';
    const summary = queryImageNodeRunControl(node, '.node-failure-summary');
    summary?.classList.add('hidden');
    if (summary) summary.textContent = '';
    const errorBody = node.parameterRoot?.querySelector?.('.node-error-msg') || node.el?.querySelector?.('.node-error-msg');
    if (errorBody) {
        errorBody.textContent = '';
        errorBody.style.display = 'none';
    }
    renderImageNodeRunState(node);
}

function originalVideoFailure(error, status) {
    if (error?.deliveryStage === 'acquire') return '视频已生成，下载失败。请恢复原任务重试下载。';
    if (error?.deliveryStage === 'save') return '视频已生成，保存失败。请检查存储空间后恢复原任务。';
    if (error?.failureCategory === 'timeout') return '视频进度查询超时，请恢复原任务。';
    if (error?.videoPollFailed) return '视频进度查询失败，请检查供应商连接和权限后恢复原任务。';
    if (isUncertainDelivery(error)) return '任务提交结果未知，远程可能已开始计费。请先在原供应商处核实，避免重复提交。';
    if (error?.delivery === 'not_sent') return '视频请求未发出，请检查网络和供应商连接。';
    if (status === 401 || status === 403) return '供应商拒绝访问，请检查密钥和模型权限。';
    if (status === 429) return '供应商限制了请求，请检查额度和请求频率。';
    const hint = videoParameterHint(error);
    if (hint) return hint;
    if (error?.videoTaskFailed) return '供应商未能完成视频生成，请查看原任务的失败原因。';
    if (status === 400 || status === 422) return `供应商返回 HTTP ${status}，没有可显示的错误说明。`;
    if (status) return `视频请求失败（HTTP ${status}），请检查供应商连接和任务状态。`;
    return '视频生成失败，未收到具体原因。请检查模型参数和供应商连接。';
}

export function showNodeExecutionFailure(node, error, message = error?.message || '未知错误') {
    if (!node) return;
    const inputPort = typeof error?.inputPort === 'string' ? error.inputPort : '';
    node.isFailed = true;
    const category = inputPort ? 'input' : error?.failureCategory || error?.userFacing?.category;
    node.executionFailure = { message, inputPort, ...(typeof category === 'string' && { category }) };
    node.el?.classList.add('error');
    const indicator = node.el?.querySelector?.('.node-failure-indicator');
    indicator?.classList.remove('hidden');
    if (indicator) indicator.title = `执行错误：${message}`;
    const summary = queryImageNodeRunControl(node, '.node-failure-summary');
    summary?.classList.remove('hidden');
    if (summary) summary.textContent = message;
    if (inputPort) {
        const port = node.el?.querySelector?.(`.node-port.input[data-port="${inputPort}"]`);
        port?.classList.add('execution-error');
        port?.setAttribute?.('aria-invalid', 'true');
        if (port) port.title = message;
    }
    renderImageNodeRunState(node);
}

function isCommerceImageGeneration(node, plan) {
    if (node?.type !== 'ECommerceImageSet') return false;
    return plan?.commerceNodeId !== node.id || !['analyze', 'plan', 'replan-shot', 'revise-detail-page'].includes(plan.commerceAction);
}

function getCommercePartialResult(node, plan) {
    if (!node.generationAttemptIncomplete || !isCommerceImageGeneration(node, plan)
        || plan.commerceAction === 'select-candidate') return null;
    const settings = node.data.commerceImageSet;
    const total = getRunnableCommerceImageSetShots(settings).length;
    const remaining = getUnfinishedCommerceImageSetShots(settings).length;
    return { total, remaining };
}

function describeCommercePartialResult({ total, remaining }) {
    return remaining ? `套图部分完成 · ${total - remaining}/${total} 个图位，${remaining} 个待补齐。`
        : '套图部分完成，已保留成图，请检查候选和图位状态。';
}

function commercePartialCompletionNotice(results) {
    if (results.length === 0) return null;
    const message = results.length === 1 ? describeCommercePartialResult(results[0])
        : `${results.length} 个电商套图节点部分完成，请检查图位。`;
    return {
        toastMessage: message,
        toastType: 'warning',
        notificationTitle: 'CainFlow 套图部分完成',
        notificationBody: message,
        playSound: true
    };
}

function isUnbatchedImageInput(node, portName) {
    return (node?.type === 'VideoGenerate' && ['video', 'audio'].includes(portName))
        || isMultiConnectionInput(node?.type, portName) || (node?.type === 'ImageGenerate' && portName === 'mask')
        || (['ImageResize', 'ColorReset', 'CameraControl', 'ProductRetouch'].includes(node?.type) && portName === 'image')
        || (node?.type === 'ImageCompare' && ['imageA', 'imageB'].includes(portName));
}

export function shouldRunNodeForEachInput(node, inputs) {
    if (!node) return false;
    if (node.type === 'ImageMerge' || node.type === 'TextMerge' || node.type === 'ImagePreview' || node.type === 'ImageSave' || node.type === 'Text') return false;
    return Object.entries(inputs || {}).some(([portName, value]) => (
        Array.isArray(value) && value.length > 0 && !isUnbatchedImageInput(node, portName)
    ));
}

const videoFrameBatchPositions = new WeakMap();

export function buildInputBatches(node, inputs) {
    const entries = Object.entries(inputs || {});
    if (entries.length === 0) return [{}];

    return entries.reduce((batches, [key, value]) => {
        const split = Array.isArray(value) && value.length > 0 && !isUnbatchedImageInput(node, key);
        const values = split ? value : [value];
        const trackFrame = node.type === 'VideoGenerate' && /^image_\d+$/.test(key) && split;
        const nextBatches = [];
        batches.forEach((batch) => {
            const positions = videoFrameBatchPositions.get(batch);
            values.forEach((item, index) => {
                const nextBatch = { ...batch, [key]: item };
                if (trackFrame) videoFrameBatchPositions.set(nextBatch, { ...positions, [key]: index });
                else if (positions) videoFrameBatchPositions.set(nextBatch, positions);
                nextBatches.push(nextBatch);
            });
        });
        return nextBatches;
    }, [{}]);
}

export function getNodePromptValue(node, documentRef = document) {
    if (!node?.id) return '';

    const values = node.type === 'VideoGenerate'
        ? [
            documentRef.querySelector?.(`#${node.id} [data-protocol-prompt="true"]`)?.value,
            documentRef.getElementById(`${node.id}-param-prompt`)?.value,
            node.data?.protocolParams?.prompt,
            node.data?.prompt,
            documentRef.getElementById(`${node.id}-prompt`)?.value
        ]
        : [
            documentRef.getElementById(`${node.id}-prompt`)?.value,
            node.data?.prompt
        ];
    return values.find((value) => typeof value === 'string' && value.trim()) || '';
}

export function getNodePromptPortIds(node, documentRef = document) {
    const portIds = new Set(['prompt']);
    if (node?.type !== 'VideoGenerate' || !node.id) return Array.from(portIds);

    (node.generationInputProjection?.promptPortIds || []).forEach((portId) => portIds.add(portId));

    documentRef.querySelectorAll?.(`#${node.id} [data-protocol-prompt="true"]`).forEach((element) => {
        const prefix = `${node.id}-param-`;
        const parameterId = typeof element?.id === 'string' && element.id.startsWith(prefix)
            ? element.id.slice(prefix.length)
            : '';
        if (parameterId && !parameterId.endsWith('-custom')) portIds.add(parameterId);
    });
    return Array.from(portIds);
}

export function getVideoInputDiagnosticMessage(diagnostic = {}) {
    const details = diagnostic.details || {};
    if (diagnostic.code === 'projection-blocked') return '当前视频输入不可执行。';
    if (diagnostic.code === 'inactive-connection') return `当前模型不支持已连接的输入：${(details.inactivePorts || []).join('、')}。请断开连接或切换回兼容模型。`;
    if (diagnostic.code === 'excess-connection') {
        const violation = details.violations?.[0] || {};
        return `输入 ${violation.portId || ''} 最多允许 ${violation.maxCount || 0} 条连接，当前有 ${violation.actualCount || 0} 条。请断开多余连接。`;
    }
    if (diagnostic.code === 'missing-prompt') return '提示词内容缺失（连线或文本框均无内容）';
    if (diagnostic.code === 'unloaded-reference-image') return '已连接参考图输入，但未读取到图片数据。请确认图片已加载完成。';
    return '当前视频输入无效。';
}

const stoppedGenerationMessage = '已停止等待。请求已经发出，供应商仍可能继续生成并扣费。';

/**
 * 负责整条工作流的运行编排，包括前置校验、逐节点执行、重试与状态收尾。
 */
export function createWorkflowRunnerApi({
    state,
    nodeConfigs,
    documentRef = document,
    confirmRef = confirmAction,
    // Use the app dialog's visible document, not the detached workflow document.
    confirmImageGeneration = confirmAction,
    notificationRef = typeof Notification !== 'undefined' ? Notification : null,
    systemNotificationApi = null,
    audioFactory = () => new Audio(),
    resolveExecutionPlan,
    normalizeRunOptions,
    getCachedOutputValue,
    executeNode,
    resumeVideoGeneration = async () => {},
    resumeAsyncImageGeneration = async () => {},
    showToast,
    addLog,
    scheduleSave,
    connectionProjection = null,
    updatePortStyles,
    getImageAsset = async () => null,
    getImageAssetList = async () => [],
    deleteImageAsset = async () => false,
    saveWorkflowNodeMediaAssets = async () => [],
    cancelWorkflowNodeMediaOperation = async () => false,
    releaseWorkflowNodeMediaAssets = async () => false,
    getActiveWorkflowId = () => '',
    syncImagePreviewNode = async () => {},
    syncImageSaveNode = async () => {},
    refreshDependentImageResizePreviews = () => {},
    getAbortMessage,
    playNotificationSound,
    onNodeRunStateChange = () => {},
    onRunStateChanged = () => {},
    generationRevisionApi = null,
    commitMediaAttempt,
    waitForPendingImageAssetSaves = async () => {},
    focusCanvasNode = () => {},
    onWorkflowFailures = () => {}
}) {
    const mediaOperationNodeTypes = new Set(['ImageGenerate', 'VideoGenerate', 'ECommerceImageSet', 'ProductRetouch']);
    const recipeSourcesByInputs = new WeakMap();
    function isAbortLikeError(err) {
        if (!err) return false;
        if (err.name === 'AbortError' || (err.name === 'TransportError' && err.code === 'cancelled')) return true;
        if (typeof err.message === 'string' && err.message.toLowerCase().includes('aborted')) return true;
        return false;
    }

    function clearAbortedNodeFeedback(nodeId) {
        const errorEl = documentRef.getElementById(`${nodeId}-error`);
        if (errorEl) {
            errorEl.innerHTML = '';
            errorEl.style.display = 'none';
        }

        const responseArea = documentRef.getElementById(`${nodeId}-response`);
        if (responseArea) {
            responseArea.innerHTML = '<div class="chat-response-placeholder">\u5DF2\u505C\u6B62\u751F\u6210</div>';
        }
    }

    function getRunningNodeIds() {
        if (!(state.runningNodeIds instanceof Set)) {
            state.runningNodeIds = new Set();
        }
        return state.runningNodeIds;
    }

    function getRunAbortControllers() {
        if (!(state.runAbortControllers instanceof Set)) {
            state.runAbortControllers = new Set();
        }
        return state.runAbortControllers;
    }

    function getRunningNodeCancelHandlers() {
        if (!(state.runningNodeCancelHandlers instanceof Map)) {
            state.runningNodeCancelHandlers = new Map();
        }
        return state.runningNodeCancelHandlers;
    }

    function getNodeDisplayTitle(node) {
        if (!node) return '节点';
        return node.customTitle || nodeConfigs[node.type]?.title || node.type;
    }

    function getNodeFailureLog(node, error) {
        const original = !error?.fileImportFailure && hasOriginalFileInput(node, state);
        const rejection = node.type === 'VideoGenerate' && (videoRejectionDetails(error) || videoRejectionDetails(error?.cause));
        if (rejection || original) {
            const code = error?.serverResponse?.status ?? error?.status ?? error?.cause?.status;
            const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
            return {
                message: rejection ? error.message : node.type === 'VideoGenerate'
                    ? originalVideoFailure(error, status) : '处理原文件输入失败，请检查下游节点配置。',
                details: { nodeId: node.id, ...(original && { inputSource: '文件导入' }), status, ...rejection },
                userFacing: null
            };
        }
        return {
            message: error?.message || String(error || '未知错误'),
            details: error?.recovery ? { nodeId: node.id, error: error.message }
                : error?.serverResponse || { nodeId: node.id, error: error?.stack || error },
            userFacing: error?.userFacing || null
        };
    }

    function emitNodeRunState(payload) {
        const node = state.nodes.get(payload.nodeId);
        if (['waiting', 'running', 'completed', 'error', 'aborted'].includes(payload.status) && node) {
            node.runStatus = payload.status;
            renderImageNodeRunState(node);
        }
        try {
            onNodeRunStateChange(payload);
        } catch (err) {
            console.warn('Node run state callback failed:', err);
        }
    }

    function formatApproxBytes(bytes) {
        const value = Number(bytes || 0);
        if (!Number.isFinite(value) || value <= 0) return '未知大小';
        if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MB`;
        if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
        return `${Math.round(value)} B`;
    }

    function estimateDataUrlBytes(value = '') {
        const text = String(value || '');
        const commaIndex = text.indexOf(',');
        const payload = (commaIndex >= 0 ? text.slice(commaIndex + 1) : text).replace(/\s+/g, '');
        if (!payload) return 0;
        const padding = payload.endsWith('==') ? 2 : (payload.endsWith('=') ? 1 : 0);
        return Math.max(0, Math.floor(payload.length * 3 / 4) - padding);
    }

    function isDataUrl(value) {
        return typeof value === 'string' && /^data:/i.test(value);
    }

    function estimateImageValueBytes(value) {
        if (isDataUrl(value)) return estimateDataUrlBytes(value);
        return 0;
    }

    function summarizeMediaString(value) {
        if (typeof value !== 'string') return null;
        const dataUrlMatch = value.match(/^data:([^;,]+)?/i);
        if (dataUrlMatch) {
            const mimeType = dataUrlMatch[1] || 'application/octet-stream';
            const label = mimeType.toLowerCase().startsWith('video/') ? '视频' : '图片';
            return {
                kind: label,
                mimeType,
                approxBytes: estimateDataUrlBytes(value),
                summary: `${label}数据（${mimeType}, ${formatApproxBytes(estimateDataUrlBytes(value))}）`
            };
        }
        if (/^https?:\/\//i.test(value.trim())) {
            return {
                kind: '链接',
                url: value.trim()
            };
        }
        return null;
    }

    function summarizeMediaList(values) {
        const items = normalizeImageList(values);
        const totalApproxBytes = items.reduce((sum, item) => sum + estimateDataUrlBytes(item), 0);
        return {
            count: items.length,
            approxBytes: totalApproxBytes,
            approxSize: totalApproxBytes > 0 ? formatApproxBytes(totalApproxBytes) : '',
            items: items.slice(0, 6).map((item, index) => ({
                index: index + 1,
                ...summarizeMediaString(item)
            })),
            omittedItems: Math.max(0, items.length - 6)
        };
    }

    function summarizeValueForCompletionLog(value) {
        if (value === null || value === undefined) return value;
        if (typeof value === 'string') {
            const media = summarizeMediaString(value);
            if (media) return media;
            return value.length > 240 ? `${value.slice(0, 240)}... [文本过长已截断]` : value;
        }
        if (Array.isArray(value)) {
            const imageList = normalizeImageList(value);
            if (imageList.length > 0) return summarizeMediaList(imageList);
            return value.slice(0, 20).map((item) => summarizeValueForCompletionLog(item));
        }
        if (typeof Blob !== 'undefined' && value instanceof Blob) {
            return {
                kind: 'Blob',
                mimeType: value.type || 'application/octet-stream',
                size: formatApproxBytes(value.size || 0)
            };
        }
        if (typeof value === 'object') {
            const output = {};
            Object.entries(value).slice(0, 40).forEach(([key, item]) => {
                output[key] = summarizeValueForCompletionLog(item);
            });
            return output;
        }
        return value;
    }

    function createNodeCompletionLogDetails(node, inputs, extra = {}) {
        if (hasOriginalFileInput(node, state)) return { nodeId: node.id, inputSource: '文件导入', ...extra };
        const data = node?.data && typeof node.data === 'object' ? node.data : {};
        const details = {
            nodeId: node?.id || '',
            inputs: summarizeValueForCompletionLog(inputs || {}),
            data: {}
        };

        const imageList = getCanonicalImageList(node);
        if (imageList.length > 0) {
            details.data.images = summarizeMediaList(imageList);
            details.data.imageAssetKey = node?.id || '';
        }

        if (data.videoUrl || data.video?.url || Array.isArray(data.videos)) {
            details.data.videoId = data.videoId || data.video?.id || '';
            details.data.videoUrl = data.videoUrl || data.video?.url || '';
            details.data.videoStatus = data.videoStatus || data.video?.status || '';
            details.data.videoStatusText = data.videoStatusText || '';
            details.data.videos = Array.isArray(data.videos)
                ? data.videos.map((video) => ({
                    videoId: video?.videoId || video?.id || '',
                    videoUrl: video?.videoUrl || video?.url || '',
                    status: video?.status || '',
                    statusText: video?.statusText || ''
                }))
                : undefined;
        }

        const textValues = normalizeTextList(data.texts || data.text);
        if (textValues.length > 0) {
            details.data.textCount = textValues.length;
            details.data.textPreview = textValues.slice(0, 3).map((text) => summarizeValueForCompletionLog(text));
        }

        [
            'prompt',
            'imageTaskId',
            'imageTaskStatus',
            'imageTaskStatusText',
            'imageTaskUrl',
            'imageTaskCreateHttpStatus',
            'imageTaskCreateStatus',
            'imageTaskProgress',
            'videoCreateHttpStatus',
            'videoCreateStatus',
            'videoStatusUpdateTime',
            'videoEnhancedPrompt'
        ].forEach((key) => {
            if (data[key] !== undefined && data[key] !== null && data[key] !== '') {
                details.data[key] = summarizeValueForCompletionLog(data[key]);
            }
        });

        Object.entries(extra || {}).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== '') {
                details[key] = value;
            }
        });

        return details;
    }

    async function sendSystemNotification(title, options = {}) {
        if (!state.notificationsEnabled) return false;
        const notificationApi = systemNotificationApi || {
            isSupported: () => !!notificationRef,
            getPermission: () => notificationRef?.permission || 'unsupported',
            showNotification: async (notificationTitle, notificationOptions) => {
                new notificationRef(notificationTitle, notificationOptions);
                return true;
            }
        };
        if (!notificationApi.isSupported()) {
            addLog('warning', '系统通知不可用', '当前浏览器环境不支持系统通知，已改用页面内提示和声音提醒。');
            return false;
        }
        if (notificationApi.getPermission() !== 'granted') {
            addLog('warning', '系统通知未发送', '通知权限尚未授予，请重新开启运行通知或在浏览器设置中允许此网站发送通知。');
            return false;
        }

        try {
            const sent = await notificationApi.showNotification(title, {
                ...options,
                tag: options.tag || 'cainflow-workflow-run',
                requireInteraction: options.requireInteraction ?? false
            });
            if (!sent) {
                addLog('warning', '系统通知未发送', '浏览器未接受本次系统通知请求。');
            }
            return sent;
        } catch (err) {
            console.warn('System notification failed:', err);
            addLog('warning', '系统通知发送失败', err?.message || String(err));
            return false;
        }
    }

    function dispatchWorkflowCompletionNotice({ toastMessage, toastType, notificationTitle, notificationBody, playSound = false, taskbarStatus = null }) {
        showToast(toastMessage, toastType, 6000);

        if (!state.notificationsEnabled) return;

        if (taskbarStatus) {
            void globalThis.__cainflowDesktop?.setTaskbarStatus(taskbarStatus);
        }

        void sendSystemNotification(notificationTitle, {
            body: notificationBody
        });

        if (playSound && typeof playNotificationSound === 'function') {
            try {
                playNotificationSound();
            } catch (err) {
                console.warn('Notification sound failed:', err);
                addLog('warning', '通知音效播放失败', err?.message || String(err));
            }
        }
    }

    function syncRunToolbarState() {
        const stopBtn = documentRef.getElementById('btn-stop');
        const hasActiveRuns = (state.activeRunCount || 0) > 0;
        const isRunStarting = state.isRunStarting === true;

        if (stopBtn) {
            stopBtn.classList.toggle('running', hasActiveRuns || isRunStarting);
            stopBtn.disabled = !hasActiveRuns && !isRunStarting;
        }
        onRunStateChanged();
    }

    function markNodeRunning(nodeId, node) {
        clearNodeExecutionFailure(node);
        const startedAt = node?.runStartedAt || Date.now();
        if (node && !node.runStartedAt) node.runStartedAt = startedAt;
        getRunningNodeIds().add(nodeId);
        if (node?.el) {
            node.el.classList.add('running');
            node.el.classList.remove('completed', 'error');
        }
        setNodeRunningLock(node, true);
        emitNodeRunState({ nodeId, status: 'running', running: true, startedAt,
            preserveImageBatch: node?.imageGenerationRetryActive === true || node?.preserveImageResult === true });
        connectionProjection?.nodeAppearanceChanged(nodeId);
    }

    function clearNodeRunning(nodeId, node, result = {}) {
        const wasRunning = getRunningNodeIds().delete(nodeId);
        if (node?.el) {
            node.el.classList.remove('running', 'running-locked');
            node.el.querySelector('.node-run-cancel-btn')?.classList.remove('is-holding', 'is-canceling');
        }
        setNodeRunningLock(node, false);
        if (wasRunning || result.status) {
            emitNodeRunState({
                nodeId,
                status: result.status || 'idle',
                running: false,
                failure: node?.executionFailure,
                durationSec: result.durationSec || node?.lastDuration || null
            });
        }
        connectionProjection?.nodeAppearanceChanged(nodeId);
    }

    function hasRunningNodeInPlan(plan) {
        const runningNodeIds = getRunningNodeIds();
        return (plan.executionOrder || plan.nodeIds || []).filter((nodeId) => runningNodeIds.has(nodeId));
    }

    function shouldResetNodeData(plan, nodeId) {
        if (plan.mode === 'all') return true;
        return plan.scopeNodeSet.has(nodeId);
    }

    function getPreservedNodeDataForReset(node) {
        if (node?.type === 'ImageSave') return { ...(node.data || {}), filename: readImageSaveFilename(node) };
        if (['ImageMerge', 'ECommerceImageSet', 'ProductRetouch', 'VisualStyle'].includes(node?.type)) return { ...(node.data || {}) };
        if (node?.type === 'ImageCompare') return { ...(node.data || {}), comparePosition: node.comparePosition ?? node.data?.comparePosition ?? 50 };
        if (node?.type === 'ImageResize') return { ...(node.data || {}), ...readImageResizeSettings(node) };
        if (node?.type === 'ColorReset') {
            const { samplePoint, ...settings } = readColorResetConfig(node, documentRef);
            return { ...(node.data || {}), ...settings, whiteBalanceSamplePoint: samplePoint };
        }
        if (node?.type === 'ImageImport') {
            const data = node.data && typeof node.data === 'object' ? node.data : {};
            if (data.videoAssetKey || data.audioAssetKey) return { ...data };
            const preserved = {};
            if (data.image || node.imageData) preserved.image = data.image || node.imageData;
            const importAssetKey = getPrimaryImageImportMediaAssetReference(node);
            if (importAssetKey) {
                preserved.imageImportAssetKey = importAssetKey;
            }
            if (Array.isArray(data.mediaAssetKeys) && data.mediaAssetKeys.length > 0) {
                preserved.mediaAssetKeys = data.mediaAssetKeys.slice();
            }
            return preserved;
        }

        if (!node?.data || typeof node.data !== 'object') return {};

        if (node.type === 'ImagePreview') {
            return { ...node.data };
        }

        if (node.type === 'CameraControl') {
            return {
                pitch: node.data.pitch,
                yaw: node.data.yaw,
                distance: node.data.distance,
                fov: node.data.fov,
                roll: node.data.roll,
                text: node.data.text,
                cameraPrompt: node.data.cameraPrompt,
                cameraViewMode: node.data.cameraViewMode,
                cameraPreviewImage: node.data.cameraPreviewImage
            };
        }

        if (node.type === 'TextChat') {
            return {
                ...(node.data.thinking && { thinking: { ...node.data.thinking } }),
                ...(node.data.modelDrafts && { modelDrafts: structuredClone(node.data.modelDrafts) })
            };
        }

        if (node.type === 'VideoGenerate' && node.data.mediaTaskBinding) {
            // The next acknowledgement moves this task into history. Keep its durable
            // outputs available until a replacement actually publishes.
            const { mediaTaskBinding, videoId, videoAssetKey, videos } = node.data;
            return { mediaTaskBinding, videoId, videoAssetKey, videos: videos?.filter(video => video.assetKey) };
        }

        if (node.type === 'ImageGenerate') {
            const settings = readImageGenerationSettings(node, documentRef);
            const binding = node.data.mediaTaskBinding;
            const sameProtocol = binding && state.models?.find(model => model.id === settings.apiConfigId)?.protocol === binding.protocol;
            return {
                ...settings,
                ...(binding && { mediaTaskBinding: binding }),
                ...(sameProtocol && { imageTaskId: node.data.imageTaskId }),
                ...(node.data.generationRevision ? { generationRevision: { ...node.data.generationRevision } } : {}),
                ...(node.data.imageSizeDrafts ? { imageSizeDrafts: node.data.imageSizeDrafts } : {}),
                ...(node.data.protocolVariantKey ? { protocolVariantKey: node.data.protocolVariantKey,
                    protocolVariantDrafts: node.data.protocolVariantDrafts } : {}),
                referenceImageCount: node.data.referenceImageCount,
                ...(node.data.thinking ? { thinking: { ...node.data.thinking } } : {})
            };
        }

        return {};
    }

    function resetNodesForPlan(plan, { preserveFixedCache = true, forceResetNodeIds = null } = {}) {
        const runningNodeIds = getRunningNodeIds();
        const changedNodeIds = [];
        const geometryChangedNodeIds = [];
        for (const [nid, node] of state.nodes) {
            if (!shouldResetNodeData(plan, nid)) continue;
            if (node.enabled === false) continue;
            if (runningNodeIds.has(nid)) continue;

            const fixedToggle = documentRef.getElementById(`${nid}-fixed`);
            const isFixed = fixedToggle ? fixedToggle.checked : false;
            const forceReset = forceResetNodeIds?.has(nid) === true;
            changedNodeIds.push(nid);
            if (!forceReset && preserveFixedCache && isFixed && node.isSucceeded && node.data && Object.keys(node.data).length > 0) {
                node.el.classList.add('completed');
                node.el.classList.remove('error', 'running');
                continue;
            }

            clearNodeExecutionFailure(node);
            const imageSettings = node.type === 'ImageGenerate' && node.data?.mediaAssetKeys?.length > 0
                ? readImageGenerationSettings(node, documentRef) : null;
            const imageProtocol = imageSettings && state.models?.find(model => model.id === imageSettings.apiConfigId)?.protocol;
            if (imageSettings && (imageProtocol === 'seedream' ||
                (imageSettings.generationCount > 1 && imageProtocol !== 'newapi-image-async' &&
                    !node.generationAttemptIncomplete && !node.data.mediaResult?.partial)) && plan.imageRetryNodeId !== nid) {
                node.preserveImageResult = true;
                node.isSucceeded = false;
                node.generationCompletedCount = 0;
                node.generationAttemptIncomplete = false;
                delete node.data.concurrentRequestStatus;
                getRunningNodeIds().add(nid);
                setNodeRunningLock(node, true);
                emitNodeRunState({ nodeId: nid, status: 'waiting', preserveImageBatch: true });
                continue;
            }
            delete node.preserveImageResult;
            if (plan.imageRetryNodeId === nid) {
                node.imageGenerationRetryActive = true;
                getRunningNodeIds().add(nid);
                setNodeRunningLock(node, true);
                emitNodeRunState({ nodeId: nid, status: 'waiting', preserveImageBatch: true });
                continue;
            }
            geometryChangedNodeIds.push(nid);
            node.el.classList.remove('completed', 'error', 'running');
            removeConcurrentRequestStatusPanel(node);
            const annotations = node.data || {};
            node.data = {
                ...getPreservedNodeDataForReset(node),
                // User annotations configure references to this output. A new
                // execution clears result pixels, never this persisted draft.
                ...(typeof annotations.imageDescription === 'string' ? { imageDescription: annotations.imageDescription } : {}),
                ...(Array.isArray(annotations.imageDescriptions) ? { imageDescriptions: annotations.imageDescriptions.slice() } : {}),
                ...(Array.isArray(annotations.imagePromptMentions) ? { imagePromptMentions: annotations.imagePromptMentions } : {})
            };
            node.isSucceeded = false;
            if (node.type === 'ImageGenerate') {
                delete node.imageGenerationRequestImages;
                delete node.imageGenerationRetryActive;
                node.imageData = null;
                node.imageDataList = [];
                node.generationCompletedCount = 0;
                node.generatedImages = [];
                node.generationAttemptIncomplete = false;
            }
            if (node.type === 'ImageGenerate' || node.type === 'VideoGenerate' || node.type === 'TextChat' || node.type === 'ECommerceImageSet') {
                delete node.apiGenerationProgress;
            }
            getRunningNodeIds().add(nid);
            setNodeRunningLock(node, true);
            emitNodeRunState({ nodeId: nid, status: 'waiting' });
        }
        connectionProjection?.nodeAppearanceChanged(changedNodeIds);
        connectionProjection?.nodeGeometryChanged(geometryChangedNodeIds);
    }

    function isPromptProducedDuringPlan(plan, nodeId, connection) {
        const fromNode = state.nodes.get(connection.from.nodeId);
        if (!fromNode || fromNode.enabled === false) return false;
        if (!plan.scopeNodeSet.has(connection.from.nodeId)) return false;

        const order = plan.executionOrder || [];
        const fromIndex = order.indexOf(connection.from.nodeId);
        const toIndex = order.indexOf(nodeId);
        if (fromIndex === -1 || toIndex === -1 || fromIndex >= toIndex) return false;

        if (fromNode.el?.querySelector(`.node-port[data-direction="output"][data-port="${connection.from.port}"][data-type="text"]`)) {
            return true;
        }
        const outputs = nodeConfigs[fromNode.type]?.outputs || [];
        return outputs.some((output) => output.name === connection.from.port && output.type === 'text');
    }

    function isDisplayImageNode(node) {
        return node?.type === 'ImagePreview' || node?.type === 'ImageSave';
    }

    function getKnownImageOutputCount(node) {
        const explicitCount = Math.max(0, parseInt(node?.data?.imageCount || '0', 10) || 0);
        const durableCount = Array.isArray(node?.data?.mediaAssetKeys) ? node.data.mediaAssetKeys.length : 0;
        const inMemoryCount = Math.max(
            getCanonicalImageList(node, { includeResizePreview: false }).length,
            normalizeImageList(node?.data?.image).length,
            normalizeImageList(node?.imageData).length
        );
        return Math.max(explicitCount, durableCount, inMemoryCount);
    }

    function getNodeImageOutputList(node) {
        const images = getCanonicalImageList(node);
        return images.length > 0
            ? images
            : getFirstNonEmptyImageList(node?.data?.imageList, node?.data?.images, node?.imageDataList, node?.data?.image, node?.imageData);
    }

    function getRecoverableImageList(node) {
        if (!node) return [];
        if (node.type === 'ImageResize') {
            return getFirstNonEmptyImageList(
                node.data?.imageList,
                node.data?.images,
                node.imageDataList,
                node.generatedImages,
                node.data?.image,
                node.imageData,
                node.resizePreviewData
            );
        }
        if (node.type === 'ImageCompare') {
            return getFirstNonEmptyImageList(
                node.data?.image,
                node.data?.compareImageB,
                node.compareImageB,
                node.imageData
            );
        }
        return getCanonicalImageList(node, { includeResizePreview: false });
    }

    function markRecoverableImageAssetReady(node, assetKey, imageCount = 1) {
        if (!node?.data || !assetKey) return;
        node.data.imageAssetKey = assetKey;
        node.data.imageCount = Math.max(1, parseInt(imageCount, 10) || 1);
        node.data.imageAssetReady = true;
        node.data.imageHydratedAt = Date.now();
        delete node.data.imageMemoryReleased;
    }

    async function ensureRecoverableImageAsset(node, assetKey = node?.id) {
        if (!node?.data || !assetKey) return false;

        if (node.data.imageAssetSaveToken && node.data.imageAssetReady !== true) {
            return false;
        }

        if (node.data.imageAssetReady === true || node.data.imageMemoryReleased === true) {
            return true;
        }

        try {
            const storedImages = typeof getImageAssetList === 'function'
                ? await getImageAssetList(assetKey)
                : [];
            if (storedImages.length > 0) {
                markRecoverableImageAssetReady(node, assetKey, storedImages.length);
                return true;
            }
        } catch {
            // Try saving the in-memory copy below.
        }

        return false;
    }

    async function restoreStoredImageBatch(node) {
        const keys = Array.isArray(node.data?.mediaAssetKeys) ? node.data.mediaAssetKeys : [];
        if (!isDisplayImageNode(node) && !(node.type === 'ECommerceImageSet' && keys.length)) return null;
        if (keys.length) {
            const images = await Promise.all(keys.map(async (key, index) => {
                let image = '';
                try {
                    if (typeof getImageAsset === 'function') image = await getImageAsset(key);
                    if (!image && typeof getImageAssetList === 'function') image = (await getImageAssetList(key))[0] || '';
                } catch { /* Report the original slot below, without compacting the batch. */ }
                if (!image) throw new Error(`节点「${getNodeDisplayTitle(node)}」第 ${index + 1} 张原图缺失，请恢复原图后重试。`);
                return image;
            }));
            if (images.length < getKnownImageOutputCount(node)) throw new Error(`节点「${getNodeDisplayTitle(node)}」原图批次不完整，请恢复后重试。`);
            return images;
        }
        const assetKey = typeof node?.data?.imageAssetKey === 'string' && node.data.imageAssetKey
            ? node.data.imageAssetKey
            : '';
        if (!assetKey) return null;

        let restoredImages = [];
        try {
            if (typeof getImageAssetList === 'function') {
                restoredImages = await getImageAssetList(assetKey);
            }
            if (restoredImages.length === 0 && typeof getImageAsset === 'function') {
                const image = await getImageAsset(assetKey);
                if (image) restoredImages = [image];
            }
        } catch (error) {
            addLog('warning', '显示节点图片恢复失败', `节点「${getNodeDisplayTitle(node)}」尝试恢复图片批次失败。`, {
                nodeId: node.id,
                error: error?.message || String(error)
            });
        }

        return restoredImages.length > 0 ? restoredImages : null;
    }

    function isNodeResultFixed(nodeId) {
        const node = state.nodes.get(nodeId);
        if (node && isNodeFrozen(node)) return true;
        const fixedToggle = documentRef.getElementById(`${nodeId}-fixed`);
        return fixedToggle?.checked === true;
    }

    function createMissingFrozenAssetError(node) {
        return new Error(`「${getNodeDisplayTitle(node)}」已锁定的结果资产缺失，请检查本地文件或解除锁定后重新运行`);
    }

    async function verifyFrozenNodeOutputAvailable(node, plan) {
        if (!node) return;
        if (hasNodeMissingFrozenAsset(node)) {
            throw createMissingFrozenAssetError(node);
        }
        const primaryOutput = (nodeConfigs[node.type]?.outputs || [])[0];
        if (!primaryOutput) return;
        const value = await getEnabledNodeOutputValue(node, null, primaryOutput.name, plan);
        const isEmpty = value === undefined || value === null
            || (typeof value === 'string' && !value.trim())
            || (Array.isArray(value) && value.length === 0);
        if (isEmpty) {
            throw createMissingFrozenAssetError(node);
        }
    }

    function hasImageOutputPort(node) {
        if (!node) return false;
        return (nodeConfigs[node.type]?.outputs || []).some((output) => output?.type === 'image');
    }

    function hasImageResultInMemory(node) {
        if (!node) return false;
        return getCanonicalImageList(node).length > 0;
    }

    function estimateNodeImageMemoryBytes(node) {
        if (!node) return 0;
        const fields = [
            node.data?.imageList,
            node.data?.images,
            node.data?.image,
            node.imageDataList,
            node.imageData,
            node.generatedImages,
            node.resizePreviewData,
            node.compareImageA,
            node.compareImageB
        ];
        const seen = new Set();
        let total = 0;
        fields.forEach((field) => {
            normalizeImageList(field).forEach((image) => {
                if (!image || seen.has(image)) return;
                seen.add(image);
                total += estimateImageValueBytes(image);
            });
        });
        return total;
    }

    function getProtectedImageNodeIds(plan, completedNodes = new Set()) {
        const protectedIds = new Set();
        const completed = completedNodes instanceof Set ? completedNodes : new Set(completedNodes || []);

        for (const nodeId of plan.executionOrder || plan.nodeIds || []) {
            const node = state.nodes.get(nodeId);
            if (!node || node.enabled === false) continue;
            if (!completed.has(nodeId) && plan.scopeNodeSet?.has(nodeId)) continue;

            if (node.type === 'ImagePreview' || node.type === 'ImageSave' || node.type === 'ImageCompare' || node.type === 'ImageMerge') {
                protectedIds.add(nodeId);
            } else if (isNodeResultFixed(nodeId) && hasImageResultInMemory(node)) {
                protectedIds.add(nodeId);
            }
        }

        return protectedIds;
    }

    function clearIntermediateImageResult(node) {
        if (!node) return 0;
        const estimatedBytes = estimateNodeImageMemoryBytes(node);
        if (estimatedBytes <= 0) return 0;

        node.el?.querySelectorAll?.('img[data-original-src]').forEach((img) => {
            if (isDataUrl(img.dataset.originalSrc)) {
                delete img.dataset.originalSrc;
            }
        });
        clearCanonicalImageOutput(node, { clearPromptList: true, preservePreviewIndex: node.type === 'ImageMerge' });
        if (node.data && typeof node.data === 'object') {
            delete node.data.compareImageA;
            delete node.data.compareImageB;
        }
        node.imagePromptList = [];
        node.resizePreviewData = null;
        node.resizePreviewMeta = null;
        node.compareImageA = null;
        node.compareImageB = null;
        return estimatedBytes;
    }

    async function releaseWorkflowIntermediateImageResults(plan, completedNodes = new Set(), options = {}) {
        if (!plan?.executionOrder?.length) return { releasedNodes: 0, releasedBytes: 0 };
        const protectedIds = getProtectedImageNodeIds(plan, completedNodes);
        const released = [];
        let releasedBytes = 0;

        for (const nodeId of plan.executionOrder) {
            if (protectedIds.has(nodeId)) continue;
            if (!completedNodes.has(nodeId)) continue;
            const node = state.nodes.get(nodeId);
            if (!node || node.enabled === false || !hasImageOutputPort(node)) continue;
            if (node.type === 'ImageImport' || node.type === 'ImagePreview' || node.type === 'ImageSave') continue;
            if (isNodeResultFixed(nodeId)) continue;

            if (!(await ensureRecoverableImageAsset(node, nodeId))) continue;
            const imageCount = Math.max(
                getRecoverableImageList(node).length,
                Math.max(0, parseInt(node.data?.imageCount || '0', 10) || 0)
            );
            const retainedAssetKey = node.data?.imageAssetKey || nodeId;
            const bytes = clearIntermediateImageResult(node);
            if (bytes <= 0) continue;
            node.data = node.data || {};
            node.data.imageAssetKey = retainedAssetKey;
            node.data.imageCount = Math.max(1, imageCount || 1);
            node.data.imageAssetReady = true;
            node.data.imageMemoryReleased = true;
            released.push({
                nodeId,
                title: getNodeDisplayTitle(node),
                approxBytes: bytes
            });
            releasedBytes += bytes;
        }

        if (released.length === 0) return { releasedNodes: 0, releasedBytes: 0 };

        if (options.log !== false) {
            addLog('info', '已释放中间图片结果', `清理 ${released.length} 个中间节点，估算释放 ${formatApproxBytes(releasedBytes)}。保存/预览/固定与历史结果已保留。`, {
                releasedNodes: released.map((item) => ({
                    nodeId: item.nodeId,
                    title: item.title,
                    approxSize: formatApproxBytes(item.approxBytes)
                })),
                protectedNodeIds: Array.from(protectedIds)
            });
        }
        scheduleSave();
        return {
            releasedNodes: released.length,
            releasedBytes
        };
    }

    async function restoreReleasedImageOutput(node) {
        const assetKey = typeof node?.data?.imageAssetKey === 'string' && node.data.imageAssetKey
            ? node.data.imageAssetKey
            : '';
        if (!assetKey) {
            return null;
        }
        const inMemoryImages = getRecoverableImageList(node);
        if (inMemoryImages.length > 0 && node.data?.imageMemoryReleased !== true) {
            return null;
        }
        let restoredImages = [];
        try {
            if (typeof getImageAssetList === 'function') {
                restoredImages = await getImageAssetList(assetKey);
            }
            if (restoredImages.length === 0 && typeof getImageAsset === 'function') {
                const image = await getImageAsset(assetKey);
                if (image) restoredImages = [image];
            }
        } catch (error) {
            addLog('warning', '中间图片恢复失败', `节点「${getNodeDisplayTitle(node)}」的中间图片已释放，尝试从缓存恢复时失败。`, {
                nodeId: node.id,
                error: error?.message || String(error)
            });
        }

        if (restoredImages.length === 0) return null;

        setCanonicalImageOutput(node, restoredImages, {
            currentIndex: node.type === 'ImageMerge' ? node.imagePreviewIndex ?? node.data?.imagePreviewIndex ?? restoredImages.length - 1 : restoredImages.length - 1,
            assetKey,
            imageCount: Math.max(
                restoredImages.length,
                Math.max(0, parseInt(node.data?.imageCount || '0', 10) || 0)
            ),
            assetReady: true,
            hydratedAt: Date.now()
        });
        const currentImage = restoredImages[restoredImages.length - 1] || restoredImages[0] || '';
        if (node.type === 'ImageGenerate') {
            node.generationCompletedCount = restoredImages.length;
        } else if (node.type === 'ImageResize') {
            node.data.image = currentImage;
            node.imageData = currentImage;
            node.imageDataList = restoredImages.slice();
            node.resizePreviewData = currentImage;
        } else if (node.type === 'ImageCompare') {
            node.data.image = currentImage;
            node.data.compareImageB = currentImage;
            node.imageData = currentImage;
            node.compareImageB = currentImage;
        }
        delete node.data.imageMemoryReleased;
        node.data.imageAssetReady = true;
        return restoredImages;
    }

    async function restoreImageImportOutput(node) {
        if (!node || node.type !== 'ImageImport') return undefined;

        const cachedValue = getCachedOutputValue(node, 'image');
        const hasPersistedImportAsset = getImageImportMediaAssetReferences(node).length > 0;
        if (cachedValue && !hasPersistedImportAsset) return cachedValue;
        if (node.importMode === 'url') return undefined;

        const candidateKeys = [
            ...getImageImportMediaAssetReferences(node),
            node.id ? `image-import:${node.id}` : '',
            node.id
        ].filter((key, index, arr) => typeof key === 'string' && key && arr.indexOf(key) === index);

        for (const key of candidateKeys) {
            const image = await getImageAsset(key);
            if (!image) continue;

            node.data = node.data || {};
            node.imageData = image;
            node.imageDataList = [image];
            node.data.image = image;
            delete node.data.images;
            node.data.imageCount = 1;
            node.data.imageAssetReady = true;
            delete node.data.imageMemoryReleased;
            node.imageImportAssetKey = key;
            node.data.imageImportAssetKey = key;
            if (key.startsWith('media:')) node.data.mediaAssetKeys = [key];
            delete node.data.imageAssetKey;
            return image;
        }

        return undefined;
    }

    const originalReaders = new WeakMap();
    function originalFileSourceForOutput(node, port) {
        return isOriginalFileImport(node) ? node : port === 'image' ? findImageFileSource(node, state) : null;
    }

    function outputReadsOriginalFile(node, port) {
        if (originalFileSourceForOutput(node, port)) return true;
        if (node?.type === 'Text' && port === 'text'
            || node?.type === 'TextSplit' && (port === 'text' || /^part_\d+$/.test(port))) {
            return Boolean(getFileDerivedInputConnection(node, state, 'text'));
        }
        const forwardingPort = { CustomParams: 'params', ImageMerge: 'image', TextMerge: 'text' }[node?.type];
        return forwardingPort === port && hasOriginalFileInput(node, state);
    }

    async function getEnabledNodeOutputValue(fromNode, toNode, portName, plan) {
        if (!fromNode || isNodeDisabled(fromNode)) return undefined;
        if (isNodeBypassed(fromNode)) {
            const resolved = resolveBypassUpstreamEdge(state, fromNode, portName);
            if (resolved.status === 'resolved') {
                return getEnabledNodeOutputValue(resolved.node, toNode, resolved.port, plan);
            }
            return undefined;
        }
        if (isNodeFrozen(fromNode) && hasNodeMissingFrozenAsset(fromNode)) {
            throw createMissingFrozenAssetError(fromNode);
        }
        if (fromNode.type === 'CustomParams' && portName === 'params' && hasOriginalFileInput(fromNode, state)) {
            const inputs = Object.create(null);
            for (const edge of state.connections.filter(edge => edge.to.nodeId === fromNode.id)) {
                const value = await getEnabledNodeOutputValue(state.nodes.get(edge.from.nodeId), fromNode, edge.from.port, plan);
                if (value !== undefined) inputs[edge.to.port] = value;
            }
            return getCachedOutputValue(fromNode, portName, inputs);
        }
        if (fromNode.type === 'Text' && portName === 'text') {
            const edge = getFileDerivedInputConnection(fromNode, state, 'text');
            if (edge) return getEnabledNodeOutputValue(state.nodes.get(edge.from.nodeId), toNode, edge.from.port, plan);
        }
        if (fromNode.type === 'TextSplit' && (portName === 'text' || /^part_\d+$/.test(portName))) {
            const edge = getFileDerivedInputConnection(fromNode, state, 'text');
            if (edge) {
                const value = await getEnabledNodeOutputValue(state.nodes.get(edge.from.nodeId), fromNode, edge.from.port, plan);
                const text = getTextInputList(value)[0] || '';
                const delimiter = documentRef.getElementById(`${fromNode.id}-delimiter`)?.value ?? fromNode.data?.delimiter ?? '';
                const removed = documentRef.getElementById(`${fromNode.id}-remove-empty-lines`)?.checked ?? fromNode.data?.removeEmptyLines;
                const parts = splitTextForTextSplitNode(text, delimiter, { removeEmptyLines: removed === true });
                const count = parseInt(documentRef.getElementById(`${fromNode.id}-output-count`)?.value ?? fromNode.data?.outputCount, 10);
                if (count > 0) parts.length = Math.min(parts.length, count);
                if (portName !== 'text') return parts[Number(portName.slice(5)) - 1];
                return parts;
            }
        }
        if ((fromNode.type === 'ImageMerge' && portName === 'image' || fromNode.type === 'TextMerge' && portName === 'text')
            && hasOriginalFileInput(fromNode, state)) {
            const prefix = `${portName}_`;
            const connections = state.connections.filter(edge => edge.to.nodeId === fromNode.id && edge.to.port.startsWith(prefix))
                .sort((a, b) => Number(a.to.port.slice(prefix.length)) - Number(b.to.port.slice(prefix.length)));
            const values = await Promise.all(connections.map(edge =>
                getEnabledNodeOutputValue(state.nodes.get(edge.from.nodeId), toNode, edge.from.port, plan)));
            return values.flat().filter(value => value !== undefined && value !== null);
        }
        const original = originalFileSourceForOutput(fromNode, portName);
        if (original) {
            if (!originalReaders.has(plan)) originalReaders.set(plan, createFileImportRunReader(getActiveWorkflowId()));
            return originalReaders.get(plan)(original, portName, toNode);
        }
        if (portName === 'audio' && fromNode.data?.audioAssetKey) return { assetKey: fromNode.data.audioAssetKey };
        if (portName === 'video') {
            const videos = Array.isArray(fromNode.data?.videos) && fromNode.data.videos.length > 0
                ? fromNode.data.videos
                : fromNode.data?.video;
            if (videos) return videos;
            if (fromNode.data?.videoAssetKey) return { assetKey: fromNode.data.videoAssetKey };
        }
        if (portName === 'image') {
            if (fromNode.type === 'ECommerceImageSet') {
                if (!await canReuseCommerceOutput(state, fromNode, getImageAsset)) {
                    throw new Error(`「${getNodeDisplayTitle(fromNode)}」${COMMERCE_REFERENCE_CHANGED_MESSAGE}`);
                }
            }
            if (toNode?.type === 'ProductRetouch') {
                if (fromNode.type === 'ImageImport') {
                    return fromNode.importMode === 'url'
                        ? getCachedOutputValue(fromNode, portName)
                        : await restoreImageImportOutput(fromNode);
                }
                const images = getCanonicalImageList(fromNode, { includeResizePreview: false });
                if (images.length) return images;
                const [assetKey] = fromNode.data?.mediaAssetKeys || [];
                if (assetKey) return await getImageAsset(assetKey);
                if (fromNode.data?.imageAssetKey) return await getImageAssetList(fromNode.data.imageAssetKey);
                return undefined;
            }
            if (['ImageResize', 'ColorReset', 'ImageCompare', 'CameraControl'].includes(toNode?.type)) {
                return await readPrimaryImageOutput(fromNode, getNodeImageOutputList(fromNode), async key => {
                    if (key.startsWith('media:')) return await getImageAsset(key);
                    const legacy = await getImageAssetList(key);
                    return legacy?.[0] || await getImageAsset(key);
                });
            }
            if (fromNode.type === 'ImageImport') {
                const importedImage = await restoreImageImportOutput(fromNode);
                if (importedImage) return importedImage;
            }
            const images = getNodeImageOutputList(fromNode);
            const durableCommerceBatch = fromNode.type === 'ECommerceImageSet' && !!fromNode.data?.mediaAssetKeys?.length;
            const outputCount = getKnownImageOutputCount(fromNode);
            const completeBatch = images.length === outputCount && !fromNode.data?.mediaIntegrity?.missingItems?.length;
            const shouldRestoreBatch = !completeBatch && (durableCommerceBatch || (isDisplayImageNode(fromNode) && outputCount > 1));
            if (!shouldRestoreBatch) {
                if (images?.length > 1) return images;
                if (images?.length === 1) return images[0];
            }
            const restoredBatch = await restoreStoredImageBatch(fromNode);
            if (restoredBatch?.length > 1) return restoredBatch;
            if (restoredBatch?.length === 1) return restoredBatch[0];
            if (images?.length > 1) return images;
            if (images?.length === 1) return images[0];
            const restoredImages = await restoreReleasedImageOutput(fromNode);
            if (restoredImages?.length > 1) return restoredImages;
            if (restoredImages?.length === 1) return restoredImages[0];
            if (isNodeFrozen(fromNode)) {
                throw createMissingFrozenAssetError(fromNode);
            }
        }
        const fallbackValue = getCachedOutputValue(fromNode, portName);
        if (isNodeFrozen(fromNode) && (portName === 'video' || portName === 'image')
            && (fallbackValue === undefined || fallbackValue === null || (Array.isArray(fallbackValue) && fallbackValue.length === 0))) {
            throw createMissingFrozenAssetError(fromNode);
        }
        return fallbackValue;
    }

    function isReferenceImageInputPort(node, portName) {
        const normalizedPort = String(portName || '');
        if (node?.type === 'ECommerceImageSet' && normalizedPort === 'styleReferenceImages') return true;
        if (node?.type === 'ImageGenerate' || node?.type === 'TextChat' || node?.type === 'ECommerceImageSet') {
            return normalizedPort === 'image' || normalizedPort === 'referenceImages' || /^image_\d+$/.test(normalizedPort);
        }
        if (node?.type === 'VideoGenerate') {
            return normalizedPort === 'referenceImages' || /^image_\d+$/.test(normalizedPort);
        }
        return false;
    }

    function describeMissingReferenceImageInput(connection) {
        const fromNode = state.nodes.get(connection.from.nodeId);
        return {
            fromNodeId: connection.from.nodeId,
            fromNodeType: fromNode?.type || '',
            fromPort: connection.from.port,
            fromEnabled: fromNode?.enabled !== false,
            toPort: connection.to.port,
            importMode: fromNode?.type === 'ImageImport' ? (fromNode.importMode || 'upload') : undefined,
            hasImageImportAssetKey: fromNode?.type === 'ImageImport'
                ? !!(fromNode.imageImportAssetKey || fromNode.data?.imageImportAssetKey)
                : undefined,
            hasInlineImageInMemory: normalizeImageList(
                fromNode?.data?.image ||
                fromNode?.imageData ||
                fromNode?.data?.images ||
                fromNode?.imageDataList
            ).length > 0
        };
    }

    function assertProductRetouchSourceLoaded(connections, outputsByConnection) {
        const sources = connections.filter(connection => connection.to.port === 'image'
            && state.nodes.get(connection.from.nodeId)?.enabled !== false);
        if (sources.length === 0) return;
        const inputError = message => Object.assign(new Error(message), { inputPort: 'image' });
        if (sources.length !== 1) throw inputError('产品精修只能连接一个商品参考图来源。');
        const [connection] = sources;
        const source = state.nodes.get(connection.from.nodeId);
        const images = normalizeImageList(outputsByConnection.get(connection));
        const output = projectImageOutput(source, images);
        const raw = [source?.data?.imageList, source?.data?.images, source?.imageDataList, source?.generatedImages]
            .find(list => Array.isArray(list) && list.length > 0);
        if (Math.max(output.count, raw?.length || 0) > 1) {
            throw inputError('产品精修每次只处理一张商品参考图，请连接单图来源。');
        }
        if (images.length !== 1 || output.missingPositions.length > 0 || source?.data?.mediaIntegrity?.state === 'missing' || (raw && !raw[0])) {
            throw inputError('商品参考图的原图不可用，请恢复图片或重新导入。');
        }
    }

    function assertConnectedReferenceImagesLoaded(plan, node, outputsByConnection) {
        if (node?.type === 'ProductRetouch') {
            assertProductRetouchSourceLoaded(plan.inputConnectionsByNode[node.id] || [], outputsByConnection);
            return;
        }
        if (!['ImageGenerate', 'VideoGenerate', 'TextChat', 'ECommerceImageSet'].includes(node?.type)) return;

        const missingConnections = [...outputsByConnection.keys()]
            .filter((connection) => isReferenceImageInputPort(node, connection.to.port) && state.nodes.get(connection.from.nodeId)?.enabled !== false)
            .filter(connection => {
                const images = normalizeImageList(outputsByConnection.get(connection));
                if (!images.length) return true;
                if (node.type !== 'ECommerceImageSet') return false;
                const output = projectImageOutput(state.nodes.get(connection.from.nodeId), images);
                return output.missingPositions.length > 0 || output.count > images.length;
            });

        if (missingConnections.length === 0) return;

        const err = new Error(`已连接 ${missingConnections.length} 个参考图输入，但未读取到图片数据。请确认图片导入节点已加载完成且未被禁用，或重新拖入图片后等待预览出现再运行。`);
        err.serverResponse = {
            nodeId: node.id,
            nodeType: node.type,
            missingReferenceImageInputs: missingConnections.map(describeMissingReferenceImageInput)
        };
        throw err;
    }

    function cloneInputValue(value) {
        if (Array.isArray(value)) return value.map(cloneInputValue);
        if (value && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneInputValue(item)]));
        return value;
    }

    async function captureSelectedOnlyExternalInputs(plan) {
        if (plan?.mode !== 'selected-only') return Object.create(null);

        const externalInputsByNode = Object.create(null);
        plan.externalInputRecipesByNode = Object.create(null);

        for (const nodeId of plan.nodeIds || []) {
            const toNode = state.nodes.get(nodeId);
            if (!usesCommerceRunReferences(toNode, plan)) continue;
            for (const connection of getRunInputConnections(plan, nodeId)) {
                if (plan.scopeNodeSet.has(connection.from.nodeId)) continue;

                const fromNode = state.nodes.get(connection.from.nodeId);
                if (fromNode?.enabled === false) continue;
                // Original-file input failures belong to the consuming branch, not run admission.
                if (outputReadsOriginalFile(fromNode, connection.from.port)) continue;
                const outputValue = await getEnabledNodeOutputValue(fromNode, toNode, connection.from.port, plan);
                if ((plan.agentSequential || plan.imageBatch)
                    && (outputValue === undefined || outputValue === null || outputValue === '' || (Array.isArray(outputValue) && outputValue.length === 0))) {
                    throw new Error('方案引用的外部节点没有可用输出，请先生成或导入素材');
                }
                if (outputValue === undefined) continue;

                if (!externalInputsByNode[nodeId]) {
                    externalInputsByNode[nodeId] = Object.create(null);
                }
                externalInputsByNode[nodeId][connection.id || connection.to.port] = cloneInputValue(outputValue);
                if (generationRevisionApi) {
                    plan.externalInputRecipesByNode[nodeId] ||= Object.create(null);
                    plan.externalInputRecipesByNode[nodeId][connection.id || connection.to.port] = generationRevisionApi.captureInputIdentity(connection, outputValue);
                }
            }
        }

        return externalInputsByNode;
    }

    async function getInputValueForConnection(plan, nodeId, connection) {
        const isSelectedOnlyExternalInput = plan?.mode === 'selected-only' &&
            !plan.scopeNodeSet.has(connection.from.nodeId);
        if (isSelectedOnlyExternalInput) {
            const capturedValue = plan.externalInputsByNode?.[nodeId]?.[connection.id || connection.to.port];
            if (capturedValue !== undefined) {
                return cloneInputValue(capturedValue);
            }
        }

        const fromNode = state.nodes.get(connection.from.nodeId);
        const toNode = state.nodes.get(nodeId);
        return await getEnabledNodeOutputValue(fromNode, toNode, connection.from.port, plan);
    }

    function hasPromptInputValue(plan, nodeId) {
        const node = state.nodes.get(nodeId);
        const promptPortIds = new Set(getNodePromptPortIds(node, documentRef));
        for (const connection of plan.inputConnectionsByNode[nodeId] || []) {
            if (!promptPortIds.has(connection.to.port)) continue;
            const fromNode = state.nodes.get(connection.from.nodeId);
            if (isOriginalFileImport(fromNode) && fromNode.enabled !== false && connection.from.port === 'text'
                && fileImportOutput(fromNode.fileImport ?? fromNode.data?.fileImport).type === 'text') return true;
            if (fromNode?.type === 'Text' && connection.from.port === 'text' && getFileDerivedInputConnection(fromNode, state, 'text')) return true;
            if (['TextSplit', 'TextMerge'].includes(fromNode?.type) && hasOriginalFileInput(fromNode, state)) return true;
            const promptValue = getCachedOutputValue(fromNode, connection.from.port);
            if (typeof promptValue === 'string' && promptValue.trim()) return true;
            if (promptValue !== undefined && promptValue !== null && promptValue !== '') return true;
            if (isPromptProducedDuringPlan(plan, nodeId, connection)) return true;
        }
        return false;
    }

    function getSelectedNodeModel(node) {
        const configId = documentRef.getElementById(`${node?.id}-apiconfig`)?.value || node?.data?.modelId || '';
        return state.models.find((model) => model.id === configId) || null;
    }

    function getCurrentVideoControls(node) {
        const id = node.id;
        const value = (suffix, fallback = '') => documentRef.getElementById(`${id}-${suffix}`)?.value ?? fallback;
        const protocolParams = { ...(node.data?.protocolParams || {}) };
        // The run snapshot may predate the latest edit. Include text and numeric controls
        // as well as selects, even when the editor is mounted outside the node.
        const prefix = id + '-param-';
        const editor = documentRef.getElementById(id + '-protocol-params');
        editor?.querySelectorAll?.(`:is(input, select, textarea)[id^="${prefix}"]`).forEach(element => {
            const key = element.id.slice(prefix.length);
            if (!key || key.endsWith('-custom')) return;
            if (element.type === 'checkbox') protocolParams[key] = element.checked;
            else if (element.type === 'number') protocolParams[key] = element.value === '' ? undefined : element.valueAsNumber;
            else if (element.tagName === 'SELECT' && element.value === 'custom') protocolParams[key] = value('param-' + key + '-custom');
            else protocolParams[key] = element.value;
        });
        return {
            protocolParams,
            generationCount: Math.max(1, parseInt(value('generation-count', node.data?.generationCount || '1'), 10) || 1)
        };
    }

    function prepareVideoExecutionInput(node, inputs, connections = []) {
        const model = getSelectedNodeModel(node);
        const providerId = documentRef.getElementById(`${node.id}-provider`)?.value || node.providerId || '';
        const provider = getResolvedProviderForModel(model, state.providers, providerId);
        const record = resolveVideoExecutionInputRecord({
            protocol: getProtocolSnapshot(getGenerationInputProtocolId(model, provider)),
            modelId: model?.modelId,
            inputs,
            connections,
            prompt: getNodePromptValue(node, documentRef),
            promptSuffix: appendReferenceDescriptions('', state, node.id, connections),
            controls: getCurrentVideoControls(node),
            selection: {
                modelConfigId: model?.id || '',
                providerId
            }
        });
        const framePositions = videoFrameBatchPositions.get(inputs);
        if (framePositions) {
            const mentions = findPromptImageMentions(node, [record.prompt, record.controls.protocolParams?.systemPrompt]);
            for (const { token, source } of mentions) {
                if (!source.connectionId || !Object.hasOwn(framePositions, source.targetPort) || framePositions[source.targetPort] === source.sourceImageIndex) continue;
                const error = new Error(`当前视频批次的帧输入不包含 ${token}（${source.name || '参考图'}）。请使用单图帧输入，或从「场景图片」重新引用。`);
                error.inputPort = source.targetPort;
                throw error;
            }
        }
        return record;
    }

    async function collectInputsForNode(plan, nodeId) {
        const inputs = {};
        const outputsByConnection = new Map();
        const identities = new Map();
        const node = state.nodes.get(nodeId);
        if (!usesCommerceRunReferences(node, plan)) return inputs;
        const connections = orderInputConnections(node?.type, getRunInputConnections(plan, nodeId));

        for (const connection of connections) {
            const outputValue = await getInputValueForConnection(plan, nodeId, connection);
            if (plan?.groupId && plan.mode === 'selected-only' && !plan.scopeNodeSet.has(connection.from.nodeId)) {
                const fromNode = state.nodes.get(connection.from.nodeId);
                const isMissingValue = outputValue === undefined || outputValue === null || outputValue === ''
                    || (Array.isArray(outputValue) && outputValue.length === 0);
                if (fromNode && !isNodeDisabled(fromNode) && isMissingValue) {
                    const bypassResolution = isNodeBypassed(fromNode)
                        ? resolveBypassUpstreamEdge(state, fromNode, connection.from.port)
                        : null;
                    if (bypassResolution?.status !== 'disabled') {
                        const fromTitle = getNodeDisplayTitle(fromNode);
                        throw new Error(`组外上游节点「${fromTitle}」尚无可用结果，请先运行上游节点`);
                    }
                }
            }
            outputsByConnection.set(connection, outputValue);
            if (generationRevisionApi && node?.type === 'ImageGenerate') {
                const captured = plan.externalInputRecipesByNode?.[nodeId];
                const key = connection.id || connection.to.port;
                identities.set(connection, captured && Object.hasOwn(captured, key)
                    ? captured[key] : generationRevisionApi.captureInputIdentity(connection, outputValue));
            }
            if (outputValue !== undefined) {
                if (connection.to.port === FILE_ATTACHMENTS_PORT) {
                    (inputs[FILE_ATTACHMENTS_PORT] ||= []).push(outputValue);
                } else if (isMultiConnectionInput(node?.type, connection.to.port)) {
                    inputs[connection.to.port] = appendReferenceImages(
                        inputs[connection.to.port],
                        outputValue,
                        // Keep all image-generation inputs for protocol validation before execution.
                        node?.type === 'ImageGenerate' ? Infinity : MAX_REFERENCE_IMAGE_COUNT
                    );
                } else {
                    inputs[connection.to.port] = outputValue;
                }
            }
        }

        if (identities.size) {
            const references = orderImageReferenceConnections(connections);
            const remaining = connections.filter(edge => !references.includes(edge)).sort((a, b) => a.to.port.localeCompare(b.to.port));
            recipeSourcesByInputs.set(inputs, [...references, ...remaining].map(edge => identities.get(edge)).filter(Boolean));
        }

        if (node?.type === 'VideoGenerate') {
            for (const edge of connections) {
                const port = edge.to.port;
                if (['video', 'audio'].includes(port) && !inputs[port] && state.nodes.get(edge.from.nodeId)?.enabled !== false) {
                    throw Error(port === 'audio' ? '未读取到已连接的参考音频。' : '未读取到已连接的参考视频。');
                }
            }
            const record = prepareVideoExecutionInput(node, inputs, connections);
            if (record && !record.valid) {
                const primary = record.diagnostics[0];
                const error = new Error(getVideoInputDiagnosticMessage(primary));
                error.videoInputDiagnostic = primary;
                error.inputPort = primary.details?.ports?.[0] || primary.details?.inactivePorts?.[0] || primary.details?.violations?.[0]?.portId || '';
                throw error;
            }
            // Keep the resolved workflow values intact here.  In particular, a
            // text array still represents separate request batches; each batch
            // receives its own immutable video execution input record below.
            return inputs;
        }
        assertConnectedReferenceImagesLoaded(plan, node, outputsByConnection);
        return inputs;
    }

    function isFixedTextChatWithCachedResult(node) {
        if (node?.type !== 'TextChat') return false;
        const fixedToggle = documentRef.getElementById(`${node.id}-fixed`);
        const isFixed = fixedToggle ? fixedToggle.checked : false;
        return isFixed && node.isSucceeded === true && typeof node.data?.text === 'string' && node.data.text.length > 0;
    }

    function isConcurrentRequestModeEnabled() {
        return state.concurrentRequestMode === true;
    }

    async function propagateImagesToDownstreamPreview(sourceNodeId, images = []) {
        const imageList = normalizeImageList(images);
        if (!sourceNodeId || imageList.length === 0) return;
        const targetNodeIds = (state.connections || [])
            .filter((conn) => conn.from?.nodeId === sourceNodeId && conn.from?.port === 'image')
            .map((conn) => conn.to?.nodeId)
            .filter((nodeId, index, list) => nodeId && list.indexOf(nodeId) === index);
        for (const targetNodeId of targetNodeIds) {
            const targetNode = state.nodes.get(targetNodeId);
            if (!targetNode || isNodeDisabled(targetNode) || isNodeBypassed(targetNode) || isNodeFrozen(targetNode)) continue;
            if (targetNode.type === 'ImagePreview') {
                await syncImagePreviewNode(targetNodeId, imageList);
            } else if (targetNode.type === 'ImageSave') {
                await syncImageSaveNode(targetNodeId, imageList);
            }
        }
    }

    async function stageImageResults(node, images, signal) {
        const workflowId = getActiveWorkflowId();
        if (!workflowId || !node?.id || images.length === 0
            || getNodeImageResultPersistence(node.type) !== IMAGE_RESULT_PERSISTENCE.PERSISTENT) return false;
        let assets;
        try {
            assets = await saveWorkflowNodeMediaAssets(images, workflowId, node.id, node.activeMediaOperationId, { requireReceipt: true });
        } catch (cause) {
            throw canvasImageSaveError(cause);
        }
        const keys = assets.map((asset) => asset?.asset_key).filter(Boolean);
        if (keys.length !== images.length || state.nodes.get(node.id) !== node || signal?.aborted) {
            if (assets.length) await releaseWorkflowNodeMediaAssets(assets, workflowId, node.id);
            signal?.throwIfAborted();
            return false;
        }
        node.data = node.data || {};
        rememberWorkflowMediaOperation(node, assets);
        return keys;
    }

    async function persistConcurrentImageResults(node, images, signal) {
        const keys = await stageImageResults(node, images, signal);
        if (!keys) return false;
        node.data.mediaAssetKeys = keys;
        node.data.imageAssetKey = keys[0];
        markRecoverableImageAssetReady(node, keys[0], keys.length);
        delete node.data.imageResultPersistence;
        scheduleSave();
        return true;
    }

    async function commitConcurrentBatchResults(node, results = [], publish = true) {
        if (!node) return;
        if (node.type === 'ImageGenerate') {
            const images = results.flatMap((result) => normalizeImageList(result?.images || result?.image));
            setCanonicalImageOutput(node, images, {
                currentIndex: images.length - 1,
                assetKey: getNodeImageResultPersistence(node.type) === IMAGE_RESULT_PERSISTENCE.PERSISTENT ? node.id : '',
                imageCount: images.length,
                assetReady: false
            });
            node.generationCompletedCount = images.length;
            node.isSucceeded = true;
            if (images.length > 0) {
                node.data.imageResultPersistence = 'transient';
                delete node.data.mediaAssetKeys;
                if (!(await persistConcurrentImageResults(node, images))) {
                    throw Object.assign(new Error('图片已生成，但本地媒体保存失败，请重试。'), { deliveryStage: 'save' });
                }
            }
            else clearCanonicalImageOutput(node);
            if (!publish) return;
            await propagateImagesToDownstreamPreview(node.id, images);
            await refreshDependentImageResizePreviews(node.id);
            connectionProjection?.nodeGeometryChanged(node.id);
            return;
        }

        if (node.type === 'TextChat') {
            const texts = results
                .map((result) => result?.text)
                .filter((value) => typeof value === 'string');
            node.data = node.data || {};
            if (texts.length > 0) {
                node.data.texts = texts.slice();
                node.data.text = texts[texts.length - 1];
            } else {
                delete node.data.texts;
                delete node.data.text;
            }
            node.lastResponse = results
                .map((result, index) => {
                    const text = result?.lastResponse
                        ? result.lastResponse
                        : (typeof result?.text === 'string' ? escapeHtml(result.text).replace(/\n/g, '<br>') : '');
                    return text ? `<div><strong>第 ${index + 1} 次</strong></div><div>${text}</div>` : '';
                })
                .filter(Boolean)
                .join('<hr />');
            const responseArea = documentRef.getElementById(`${node.id}-response`);
            if (responseArea) responseArea.innerHTML = node.lastResponse;
            node.isSucceeded = true;
            connectionProjection?.nodeGeometryChanged(node.id);
            return;
        }

        if (node.type === 'VideoGenerate') {
            // Web publishes each original separately, including results from a
            // request whose later submission failed. Keep those ordered members.
            const delivered = commitMediaAttempt && node.data?.videos;
            const videos = delivered?.length ? delivered : results
                .map((result) => result?.video)
                .filter((video) => video && typeof video === 'object' && video.url);
            node.data = node.data || {};
            if (videos.length === 0) {
                delete node.data.videos;
                delete node.data.video;
                return;
            }
            const lastVideo = videos[videos.length - 1];
            node.data.videos = videos.slice();
            node.data.video = lastVideo;
            node.data.videoId = lastVideo.id || '';
            node.data.videoUrl = lastVideo.url || '';
            node.data.videoAssetKey = lastVideo.assetKey || '';
            node.data.videoStatus = lastVideo.status || '';
            if (delivered?.length) {
                const interrupted = submittedTasks(node).find(member => member.localStatus === 'interrupted');
                if (interrupted) {
                    node.data.videoStatusText = interrupted.remoteTaskId
                        ? `已保存 ${videos.length} 个视频，任务 ${interrupted.remoteTaskId} 中断，可使用原任务恢复。`
                        : `已保存 ${videos.length} 个视频，另有任务提交结果未知，请先在原供应商处核实。`;
                } else {
                    node.data.videoStatusText = `视频生成完成（任务 ${lastVideo.id}）`;
                }
                node.data.prompt = lastVideo.prompt;
            }
            node.isSucceeded = true;
            connectionProjection?.nodeGeometryChanged(node.id);
        }
    }

    function requiresExplicitRetry(node, error) {
        if (error?.modelApiFailure) return true;
        // Creative stages select their own models. Replaying the whole node after
        // parsing or persistence fails can repeat a completed, billable request.
        if (['ProductRetouch', 'ECommerceImageSet', 'VisualStyle', 'VideoGenerate'].includes(node.type)) return true;
        const id = documentRef.getElementById(`${node.id}-apiconfig`)?.value || node.apiConfigId || node.data?.apiConfigId;
        return !!id && state.models?.some(model => model.id === id && model.providerModelId);
    }

    function getConcurrentRequestRetryLimit() {
        if (state.autoRetry !== true) return 0;
        const retries = parseInt(state.maxRetries, 10);
        return Number.isFinite(retries) && retries > 0 ? retries : 0;
    }

    async function executeConcurrentBatchRequest(node, batch, index, batchCount, signal, requestStatusTracker = null, videoExecutionInput = null) {
        const requestsPerBatch = node?.type === 'ImageGenerate'
            ? getConfiguredImageGenerationCount(node)
            : 1;
        const requestOffset = index * requestsPerBatch;
        const markRequestRange = (status, options = {}) => {
            requestStatusTracker?.markRange(requestOffset, requestsPerBatch, status, options);
        };
        const executionContext = {
            concurrentExecution: true,
            batchIndex: index,
            batchCount,
            videoExecutionInput,
            concurrentRequestStatus: createConcurrentRequestStatusContext(
                requestStatusTracker,
                requestOffset,
                requestsPerBatch
            )
        };
        if (node?.type !== 'TextChat') {
            try {
                const result = await executeNode(node, batch, signal, executionContext);
                markRequestRange('success', { onlyRunning: true });
                return result;
            } catch (error) {
                markRequestRange(isAbortLikeError(error) ? 'canceled' : 'failed', { onlyRunning: true, error });
                throw error;
            }
        }

        const maxRetries = getConcurrentRequestRetryLimit();
        let attempt = 0;
        while (true) {
            try {
                const result = await executeNode(node, batch, signal, executionContext);
                markRequestRange('success', { onlyRunning: true });
                return result;
            } catch (error) {
                if (isAbortLikeError(error)) {
                    markRequestRange('failed', { onlyRunning: true, error });
                    throw error;
                }
                const isRetryableRequestError = !!error?.serverResponse ||
                    error?.name === 'TypeError' ||
                    /failed to fetch|networkerror/i.test(String(error?.message || ''));
                if (requiresExplicitRetry(node, error) || node.remoteTaskSubmitted || error?.deliveryStage || !isRetryableRequestError) {
                    markRequestRange('failed', { onlyRunning: true, error });
                    throw error;
                }
                if (attempt >= maxRetries) {
                    markRequestRange('failed', { onlyRunning: true, error });
                    throw error;
                }
                attempt += 1;
                addLog('warning', `并发请求重试: ${getNodeDisplayTitle(node)}`, `正在第 ${attempt} 次重试第 ${index + 1}/${batchCount} 个请求。`, {
                    nodeId: node.id,
                    batchIndex: index,
                    attempt,
                    error: error?.message || String(error)
                });
            }
        }
    }

    function getConfiguredImageGenerationCount(node) {
        const input = documentRef.getElementById(`${node.id}-generation-count`);
        return Math.max(1, parseInt(input?.value || node?.generationCount || node?.data?.generationCount || '1', 10) || 1);
    }

    function getApiNodeRunCount(node, batchCount) {
        if (!node) return 0;
        const safeBatchCount = Math.max(1, parseInt(batchCount, 10) || 1);
        if (node.type === 'ImageGenerate' || node.type === 'VideoGenerate') return safeBatchCount * getConfiguredImageGenerationCount(node);
        if (node.type === 'TextChat') return safeBatchCount;
        return 0;
    }

    function emitConcurrentRequestStatus(node, status, images) {
        if (!node?.id) return;
        const concurrentRequestStatus = { ...status, requests: status.requests.map(request => ({ ...request })) };
        node.data = node.data || {};
        node.data.concurrentRequestStatus = concurrentRequestStatus;
        if (images) node.imageGenerationRequestImages = images.slice();
        emitNodeRunState({
            nodeId: node.id,
            status: 'concurrent-request-status',
            running: getRunningNodeIds().has(node.id),
            concurrentRequestStatus,
            ...(images ? { imageGenerationRequestImages: node.imageGenerationRequestImages } : {}),
            ...(node.imageGenerationRetryActive && node.apiGenerationProgress
                ? { imageGenerationProgress: node.apiGenerationProgress } : {})
        });
    }

    function createConcurrentRequestStatusTracker(node, total, { recipeFingerprint, previous, retained = [], origin, signal } = {}) {
        const safeTotal = Math.max(1, parseInt(total, 10) || 1);
        removeConcurrentRequestStatusPanel(node);
        const isImage = node.type === 'ImageGenerate';
        const settings = origin && readImageGenerationSettings(node, documentRef);
        const target = origin && imageTarget(state.models.find(model => model.id === origin.modelId),
            state.providers.find(provider => provider.id === origin.providerId),
            [settings.aspect, settings.resolution, settings.quality]);
        const status = previous || {
            total: safeTotal,
            requests: Array.from({ length: safeTotal }, (_, index) => ({ index, status: isImage ? 'queued' : 'running', error: '' })),
            ...(isImage && recipeFingerprint ? { recipeFingerprint, batchId: node.activeMediaOperationId } : {})
        };
        const images = isImage ? [] : null;
        const metadata = [];
        if (images && previous) {
            for (const request of previous.requests) {
                if (request.status === 'success') {
                    images[request.index] = retained[request.resultIndex];
                    metadata[request.index] = node.data.seedreamResults?.[request.resultIndex];
                }
            }
        }
        const dots = [];
        if (node.el && safeTotal > 1) {
            const panel = documentRef.createElement('div');
            panel.className = 'node-concurrent-status-panel';
            panel.dataset.total = String(safeTotal);
            panel.setAttribute('aria-label', 'Concurrent request status');
            const grid = documentRef.createElement('div');
            grid.className = 'node-concurrent-status-grid';
            panel.appendChild(grid);
            for (let index = 0; index < safeTotal; index += 1) {
                const dot = documentRef.createElement('span');
                dot.className = 'node-concurrent-status-dot';
                grid.appendChild(dot);
                dots.push(dot);
            }
            bindConcurrentRequestStatusPanelInteractions(panel, grid, {
                documentRef,
                getErrorMessage: dot => dot.dataset.error || '请求失败，但没有返回具体错误信息。'
            });
            node.el.appendChild(panel);
            node.el.classList.add('has-concurrent-status');
        }
        const formatErrorMessage = (error) => {
            if (!error) return '请求失败，但没有返回具体错误信息。';
            if (typeof error === 'string') return error;
            if (error?.serverResponse?.body) return String(error.serverResponse.body);
            if (error?.message) return String(error.message);
            return String(error);
        };

        const paintDot = ({ index, status: value, error }) => {
            const dot = dots[index];
            if (!dot) return;
            dot.dataset.status = value;
            if (value === 'failed') {
                dot.dataset.error = error;
                dot.title = `Request ${index + 1}: failed (click to view details)`;
                dot.setAttribute('role', 'button');
                dot.tabIndex = 0;
            } else {
                delete dot.dataset.error;
                dot.title = `Request ${index + 1}: ${value}`;
                dot.removeAttribute('role');
                dot.removeAttribute('tabindex');
            }
        };
        const operationId = node.activeMediaOperationId;
        const current = () => !isImage || (state.nodes.get(node.id) === node && node.activeMediaOperationId === operationId);
        const publish = () => {
            if (current()) emitConcurrentRequestStatus(node, status, images);
        };
        const setStatus = (index, value, error, image, imageMetadata) => {
            const request = status.requests[index];
            if (!request || !current()) return;
            if (isImage && (value === 'failed' || value === 'canceled')) {
                if (value === 'canceled' && request.status === 'running' && !request.deliveryStage) {
                    const beforeSend = signal?.aborted && !wasGenerationSent(signal);
                    error = Object.assign(new Error('cancelled'), { delivery: error?.delivery || (beforeSend ? 'not_sent' : 'possibly_sent') });
                }
                const task = submittedTasks(node).find(item => item.executionId === node.activeMediaOperationId &&
                    item.index === index && item.remoteTaskId);
                describeImageFailure(error, target, task);
                if (error?.recovery) request.recovery = error.recovery;
                if (isImageReasonCode(error?.reasonCode)) request.reasonCode = error.reasonCode;
                else delete request.reasonCode;
            } else if (value === 'success') {
                delete request.recovery;
                delete request.reasonCode;
            }
            request.status = value;
            if (isUncertainDelivery(error)) request.uncertain = true;
            else delete request.uncertain;
            request.error = error?.recovery ? error.message : value === 'failed' ? formatErrorMessage(error) : '';
            if (error?.deliveryStage) request.deliveryStage = error.deliveryStage;
            if (value === 'success') delete request.deliveryStage;
            if (value !== 'success') delete request.resultIndex;
            if (images && image) {
                images[index] = image;
                metadata[index] = imageMetadata;
            }
            paintDot(request);
        };
        status.requests.forEach(paintDot);
        publish();

        return {
            total: safeTotal,
            images,
            mark(index, value, error, image, imageMetadata) {
                setStatus(index, value, error, image, imageMetadata);
                publish();
            },
            markRange(start, count, value, { onlyRunning = false, error = null } = {}) {
                const safeStart = Math.max(0, parseInt(start, 10) || 0);
                const safeCount = Math.max(0, parseInt(count, 10) || 0);
                for (let offset = 0; offset < safeCount; offset += 1) {
                    const index = safeStart + offset;
                    if (onlyRunning && status.requests[index]?.status !== 'running') continue;
                    setStatus(index, value, error);
                }
                publish();
            },
            finish({ mapResults = true, interruptedKeys } = {}) {
                if (!current()) return;
                let resultIndex = 0;
                for (const request of status.requests) {
                    if (request.status === 'queued' || request.status === 'running') {
                        setStatus(request.index, 'canceled');
                    } else if (request.status === 'success' && mapResults) {
                        request.resultIndex = resultIndex++;
                    }
                }
                if (images && resultIndex && (metadata.some(Boolean) || node.data.seedreamResults)) {
                    node.data.seedreamResults = status.requests.filter(item => item.status === 'success')
                        .map(item => metadata[item.index] ?? null);
                    if (!metadata.some(Boolean)) delete node.data.seedreamResults;
                }
                if (images) {
                    const terminal = status.requests.some(item => item.uncertain) ? 'interrupted' :
                        status.requests.some(item => item.status === 'canceled') ? 'cancelled' :
                        mapResults ? 'completed' : 'failed';
                    const keepPrior = node.preserveImageResult && !mapResults;
                    const result = aggregateMediaResult({
                        requestId: status.batchId || node.activeMediaOperationId || crypto.randomUUID(), terminal, policy: 'allowPartial',
                        members: status.requests.map(item => ({
                            index: item.index, status: item.uncertain ? 'unknown' : item.status === 'canceled' ? 'cancelled' : item.status,
                            assetId: mapResults && item.status === 'success'
                                ? node.data.mediaAssetKeys?.[item.resultIndex] : interruptedKeys?.[item.index],
                            error: item.deliveryStage || (item.status === 'failed' && !item.uncertain ? 'generation_failed' : undefined)
                        }))
                    });
                    const receipt = origin ? { ...result, origin } : result;
                    if (node.activeMediaOperationId && node.data.mediaTaskBinding?.executionId === node.activeMediaOperationId) {
                        for (const task of submittedTasks(node)) {
                            if (task.persistence !== 'completed' || task.publication === 'completed') continue;
                            const item = result.items[task.index];
                            if (mapResults && item?.status === 'success' && item.assetId) publishTask(node, item.assetId, task);
                            else interruptTask(node, task);
                        }
                    }
                    if (keepPrior) node.data.interruptedMediaResult = receipt;
                    else {
                        node.data.mediaResult = receipt;
                        delete node.data.interruptedMediaResult;
                    }
                }
                if (!mapResults) delete status.recipeFingerprint;
                publish();
            }
        };
    }

    function createConcurrentRequestStatusContext(requestStatusTracker, requestOffset = 0, requestsPerBatch = 1) {
        return {
            requestOffset,
            requestsPerBatch,
            total: requestStatusTracker?.total,
            markRequestStatus(relativeIndex, status, error = null, image = '', imageMetadata) {
                const safeIndex = Math.max(0, parseInt(relativeIndex, 10) || 0);
                if (safeIndex >= requestsPerBatch) return;
                requestStatusTracker?.mark(requestOffset + safeIndex, status, error, image, imageMetadata);
            }
        };
    }

    async function executeImageGenerateWithRequestStatus(node, inputs, signal, requestStatusTracker, batchIndex = 0) {
        const requestsPerBatch = getConfiguredImageGenerationCount(node);
        const requestOffset = batchIndex * requestsPerBatch;
        try {
            const result = await executeNode(node, inputs, signal, {
                concurrentRequestStatus: createConcurrentRequestStatusContext(
                    requestStatusTracker,
                    requestOffset,
                    requestsPerBatch
                )
            });
            requestStatusTracker?.markRange(requestOffset, requestsPerBatch, 'success', { onlyRunning: true });
            return result;
        } catch (error) {
            requestStatusTracker?.markRange(requestOffset, requestsPerBatch, isAbortLikeError(error) ? 'canceled' : 'failed', { onlyRunning: true, error });
            throw error;
        }
    }

    async function executeTrackedImageBatches(node, batches, signal, recipe, origin) {
        node.deliveryBatchId = node.data?.concurrentRequestStatus?.batchId;
        resetImageDeliveries(node);
        node.deliveryBatchId = node.activeMediaOperationId;
        const tracker = createConcurrentRequestStatusTracker(node, getApiNodeRunCount(node, batches.length), {
            recipeFingerprint: recipe?.ready ? recipe.fingerprint : '', origin, signal
        });
        const completed = [];
        const concurrentBatches = isConcurrentRequestModeEnabled() && batches.length > 1;
        let interruptedKeys;
        let firstError;
        let mapResults = false;
        try {
            if (concurrentBatches) {
                const settled = await Promise.allSettled(batches.map((batch, index) =>
                    executeConcurrentBatchRequest(node, batch, index, batches.length, signal, tracker)));
                for (const result of settled) {
                    if (result.status === 'fulfilled') completed.push(result.value);
                    else if (isAbortLikeError(result.reason)) throw result.reason;
                    else if (!firstError || isUncertainDelivery(result.reason)) firstError = result.reason;
                }
            } else {
                for (const [index, batch] of batches.entries()) {
                    signal?.throwIfAborted();
                    if (batches.length > 1) resetNodeImageOutputsForBatch(node);
                    try {
                        await executeImageGenerateWithRequestStatus(node, batch, signal, tracker, index);
                        completed.push({ images: getCanonicalImageList(node, { includeResizePreview: false }) });
                    } catch (error) {
                        if (isAbortLikeError(error)) throw error;
                        firstError = error;
                        break;
                    }
                }
            }
            const results = tracker.images.filter(Boolean);
            if (isUncertainDelivery(firstError) && node.preserveImageResult) {
                // Retain this attempt separately. Never replace the last published output on an unknown response.
                if (results.length) {
                    const keys = await stageImageResults(node, results, signal);
                    if (keys) {
                        let next = 0;
                        interruptedKeys = tracker.images.map(image => image ? keys[next++] : undefined);
                    }
                }
                throw firstError;
            }
            const images = results.length ? results : completed.flatMap(result => normalizeImageList(result?.images || result?.image));
            if (images.length === 0 && firstError) throw firstError;
            const current = getCanonicalImageList(node, { includeResizePreview: false });
            if (images.length && (batches.length > 1 || images.length !== current.length
                || images.some((image, index) => image !== current[index]))) {
                await commitConcurrentBatchResults(node, [{ images }], !isUncertainDelivery(firstError));
            }
            mapResults = true;
            node.generationAttemptIncomplete ||= !!firstError;
            if (firstError && (!concurrentBatches || isUncertainDelivery(firstError))) throw firstError;
            return batches[batches.length - 1];
        } catch (error) {
            // An all-failed batch has no prior image positions to associate.
            // It is safe to retry a failed position after its request failed.
            mapResults ||= !!firstError && !node.preserveImageResult && !tracker.images.some(Boolean);
            throw error;
        } finally {
            tracker.finish({ mapResults, interruptedKeys });
        }
    }

    async function retryImageBatchSlot(node, batches, signal, plan, recipe, origin) {
        const status = normalizeConcurrentRequestStatusPayload(node.data?.concurrentRequestStatus);
        const index = plan.imageRetryIndex;
        const requestsPerBatch = getConfiguredImageGenerationCount(node);
        const request = status.requests[index];
        if (status.batchId !== plan.imageRetryBatchId || !['failed', 'canceled'].includes(request?.status)
            || status.total !== requestsPerBatch * batches.length) {
            throw new Error('这张图片已不属于当前批次，请刷新结果后重试。');
        }
        const original = node.data.mediaResult?.origin;
        if (needsNewGeneration(request)) throw new Error(request.error);
        if (!recipe?.ready || status.recipeFingerprint !== recipe.fingerprint || (origin && !original) ||
            (original && Object.keys(original).some(key => original[key] !== origin?.[key]))) {
            throw new Error('生图参数或输入已变更，请重新生成当前批次。');
        }

        const successful = status.requests.filter(item => item.status === 'success');
        const current = getCanonicalImageList(node, { includeResizePreview: false });
        const savedKeys = node.data.mediaAssetKeys || [];
        const retained = savedKeys.length > 0 ? await Promise.all(savedKeys.map(key => getImageAsset(key)))
            : request.deliveryStage && !successful.length ? [] : current;
        if (retained.length !== successful.length || retained.some(image => !image)
            || successful.some((item, resultIndex) => item.resultIndex !== resultIndex)) {
            throw new Error('这批图片的已有结果无法读取，请恢复原图后重试。');
        }
        signal?.throwIfAborted();
        const { status: priorStatus, error: priorError } = request;
        if (request.recovery && priorError) request.priorFailure ??= priorError;
        node.apiGenerationProgress = { completed: successful.length, total: status.total };
        const tracker = createConcurrentRequestStatusTracker(node, status.total, { previous: status, retained, origin, signal });
        tracker.mark(index, 'running');
        try {
            node.deliveryBatchId = status.batchId;
            const result = request.deliveryStage ? await resumeImageDelivery(node, index, signal)
                : await executeNode(node, batches[Math.floor(index / requestsPerBatch)], signal, {
                    imageRetry: true, retrySlot: index, concurrentRequestStatus: { requestOffset: index }
                });
            signal?.throwIfAborted();
            if (state.nodes.get(node.id) !== node || node.data.concurrentRequestStatus?.batchId !== status.batchId) {
                throw new DOMException('原批次已结束', 'AbortError');
            }
            const image = normalizeImageList(result?.images || result?.image)[0];
            if (!image) throw new Error('供应商未返回图片，请重试。');
            const resultIndex = successful.filter(item => item.index < index).length;
            const images = retained.slice();
            images.splice(resultIndex, 0, image);
            const prompts = successful.map(item => node.data.imagePromptList?.[item.resultIndex] || '');
            prompts.splice(resultIndex, 0, result.prompt || '');
            try {
                if (!(await persistConcurrentImageResults(node, images, signal))) throw Error('图片已生成，但本地媒体保存失败，请重试。');
            } catch (error) {
                retainImageSave(node, index, result);
                throw Object.assign(error, { deliveryStage: 'save' });
            }
            setCanonicalImageOutput(node, images, { currentIndex: resultIndex, assetKey: node.data.mediaAssetKeys[0],
                imageCount: images.length, imagePromptList: prompts, assetReady: true });
            node.imagePromptList = prompts;
            node.generationCompletedCount = images.length;
            node.generationAttemptIncomplete = images.length !== status.total;
            node.apiGenerationProgress = { completed: images.length, total: status.total };
            tracker.mark(index, 'success', null, image, result.metadata);
            await propagateImagesToDownstreamPreview(node.id, images);
            await refreshDependentImageResizePreviews(node.id);
            connectionProjection?.nodeGeometryChanged(node.id);
        } catch (error) {
            if (node.data.concurrentRequestStatus?.batchId === status.batchId && status.requests[index].status !== 'success') {
                if (isAbortLikeError(error) && request.deliveryStage) tracker.mark(index, priorStatus, priorError);
                else tracker.mark(index, isAbortLikeError(error) ? 'canceled' : 'failed', error);
            }
            throw error;
        } finally {
            tracker.finish();
        }
        return batches[Math.floor(index / requestsPerBatch)];
    }

    function prepareApiNodeGenerationProgress(node, batchCount) {
        const total = getApiNodeRunCount(node, batchCount);
        if (total <= 0) return;
        const existingProgress = node.apiGenerationProgress;
        const shouldPreserveCompleted = existingProgress &&
            Math.max(1, parseInt(existingProgress.total, 10) || 1) === total &&
            node.isSucceeded !== true;
        const completed = shouldPreserveCompleted
            ? Math.max(0, Math.min(total, parseInt(existingProgress.completed, 10) || 0))
            : 0;
        node.apiGenerationProgress = { total, completed };
    }

    function getNodeOutputPortNames(node, dataType) {
        const names = new Set();
        node?.el?.querySelectorAll(`.node-port[data-direction="output"][data-type="${dataType}"]`).forEach((portEl) => {
            if (portEl.dataset.port) names.add(portEl.dataset.port);
        });
        (nodeConfigs[node?.type]?.outputs || []).forEach((output) => {
            if (output.type === dataType && output.name) names.add(output.name);
        });
        return Array.from(names);
    }

    function resetNodeImageOutputsForBatch(node) {
        if (!node) return;
        if (!node.preserveImageResult) clearCanonicalImageOutput(node);
        if (node.type === 'ImageGenerate') {
            node.generationCompletedCount = 0;
        }
    }

    function resetNodeTextOutputsForBatch(node) {
        if (!node) return;
        node.data = node.data || {};
        delete node.data.texts;
        delete node.data.text;
        if (node.type === 'TextChat') {
            node.isSucceeded = false;
            node.lastResponse = '';
        }
    }

    async function executeSeedreamGroups(node, batches, signal, target) {
        prepareApiNodeGenerationProgress(node, batches.length);
        const seedreamRun = {};
        const operation = node.activeMediaOperationId;
        const isCurrent = () => state.nodes.get(node.id) === node && node.activeMediaOperationId === operation;
        try {
            for (const batch of batches) await executeNode(node, batch, signal, { seedreamRun });
            if (isCurrent()) delete node.data.concurrentRequestStatus;
            return batches.at(-1);
        } catch (error) {
            if (node.seedreamRequestSubmitted && !error.delivery) {
                error.delivery = error.seedreamReport ? 'response_received' : 'possibly_sent';
            }
            describeImageFailure(error, target);
            const receipt = imageFailureReceipt(error);
            if (receipt && isCurrent()) {
                emitConcurrentRequestStatus(node, receipt);
                scheduleSave();
            }
            throw error;
        }
    }

    async function executeNodeWithInputBatches(node, inputs, signal, connections = [], plan, recipe) {
        if (node?.type === 'TextChat') delete node.modelUsage;
        if (node?.type === 'VisualStyle') {
            await executeNode(node, inputs, signal, { visualStyleFields: plan?.targetNodeId === node.id ? plan.visualStyleFields : undefined });
            return inputs;
        }
        if (node?.type === 'ECommerceImageSet') {
            const action = plan?.commerceNodeId === node.id
                ? { commerceAction: plan.commerceAction, commerceShotId: plan.commerceShotId,
                    commerceCandidateKey: plan.commerceCandidateKey, commerceCandidateCount: plan.commerceCandidateCount,
                    commerceDetailDirection: plan.commerceDetailDirection,
                    commerceConfirmOnExecution: true } : {};
            await executeNode(node, inputs, signal, action);
            return inputs;
        }
        if (node?.type === 'ImageMerge') {
            const reason = validateUniversalImageInputs({ state, node, inputs });
            if (reason) throw new Error(reason);
        }
        if (node?.type === 'ImageGenerate') {
            const settings = readImageGenerationSettings(node, documentRef);
            const reason = validateUniversalImageInputs({ state, node: { ...node, apiConfigId: settings.apiConfigId }, inputs });
            if (reason) throw new Error(reason);
        }
        const shouldRunBatches = !isFixedTextChatWithCachedResult(node) && shouldRunNodeForEachInput(node, inputs);
        const batches = shouldRunBatches ? buildInputBatches(node, inputs) : [inputs || {}];
        // Check all video batches before any provider request. A reference to
        // one frame slot must not name a different frame in a later batch.
        const videoInputs = node.type === 'VideoGenerate' ? batches.map(batch => prepareVideoExecutionInput(node, batch, connections)) : [];
        if (node.type === 'ImageGenerate') {
            const settings = readImageGenerationSettings(node, documentRef);
            const model = state.models?.find(candidate => candidate.id === settings.apiConfigId);
            const provider = getResolvedProviderForModel(model, state.providers, settings.providerId);
            if (getGenerationInputProtocolId(model, provider) === 'seedream' && isSeedreamMultiResult(settings.protocolParams)) {
                const target = imageTarget(model, provider, [settings.aspect, settings.resolution]);
                return executeSeedreamGroups(node, batches, signal, target);
            }
            // Freeze only public identities so a later settings change cannot reassign this batch.
            const origin = model?.providerModelId && provider ? {
                providerId: provider.id, connectionVersion: provider.connectionVersion,
                modelId: model.id, providerModelId: model.providerModelId, upstreamModelId: model.modelId,
                protocolId: model.protocolId, protocolVersion: protocolCatalog.get(model.protocolId)?.version
            } : undefined;
            if (plan?.imageRetryNodeId === node.id) return retryImageBatchSlot(node, batches, signal, plan, recipe, origin);
            prepareApiNodeGenerationProgress(node, batches.length);
            return executeTrackedImageBatches(node, batches, signal, recipe, origin);
        }
        prepareApiNodeGenerationProgress(node, batches.length);

        if (!shouldRunBatches) {
            await executeNode(node, inputs, signal, {
                videoExecutionInput: videoInputs[0] || null
            });
            return inputs;
        }

        const shouldRunConcurrentBatches = isConcurrentRequestModeEnabled() &&
            (node?.type === 'VideoGenerate' || node?.type === 'TextChat') &&
            batches.length > 1;
        if (shouldRunConcurrentBatches) {
            if (node.type === 'VideoGenerate') {
                node.data = node.data || {};
                delete node.data.video;
                delete node.data.videoUrl;
                delete node.data.videoStatus;
                delete node.data.videoStatusText;
                if (!node.data.mediaTaskBinding) delete node.data.videos;
            }
            if (node.type === 'TextChat') resetNodeTextOutputsForBatch(node);
            delete node.apiGenerationProgress;
            prepareApiNodeGenerationProgress(node, batches.length);
            const retryEnabled = state.autoRetry === true && getConcurrentRequestRetryLimit() > 0;

            const requestStatusTracker = createConcurrentRequestStatusTracker(
                node,
                getApiNodeRunCount(node, batches.length)
            );
            const settled = await Promise.allSettled(batches.map((batch, index) => (
                executeConcurrentBatchRequest(
                    node, batch, index, batches.length, signal, requestStatusTracker,
                    videoInputs[index] || null
                )
            )));
            const rejected = settled.filter((result) => result.status === 'rejected');
            const abortRejection = rejected.find((result) => isAbortLikeError(result.reason));
            if (abortRejection) {
                throw abortRejection.reason;
            }
            const batchResults = settled
                .filter((result) => result.status === 'fulfilled')
                .map((result) => result.value || {});
            if (rejected.length > 0) {
                addLog(batchResults.length > 0 ? 'warning' : 'error', `并发请求部分失败: ${getNodeDisplayTitle(node)}`, `${settled.length} 个请求中 ${rejected.length} 个失败，${batchResults.length} 个成功。${batchResults.length > 0 ? '将仅把成功结果传递到下游。' : '没有可传递的成功结果。'}`, {
                    nodeId: node.id,
                    batchCount: settled.length,
                    successCount: batchResults.length,
                    failedCount: rejected.length,
                    errors: rejected.map(result => getNodeFailureLog(node, result.reason).message)
                });
            }
            if (batchResults.length === 0 && rejected.length > 0) {
                throw rejected[0].reason;
            }
            await commitConcurrentBatchResults(node, batchResults);
            return batches[batches.length - 1] || inputs;
        }

        const aggregatedImages = [];
        const textOutputPorts = getNodeOutputPortNames(node, 'text');
        const aggregatedTextsByPort = new Map(textOutputPorts.map((portName) => [portName, []]));
        const shouldAggregateImages = getNodeOutputPortNames(node, 'image').length > 0;
        const shouldAggregateTexts = textOutputPorts.length > 0;

        for (let index = 0; index < batches.length; index += 1) {
            if (signal?.aborted) {
                const abortError = new Error('Node run aborted');
                abortError.name = 'AbortError';
                throw abortError;
            }

            if (shouldAggregateImages) resetNodeImageOutputsForBatch(node);
            if (shouldAggregateTexts) resetNodeTextOutputsForBatch(node);
            await executeNode(node, batches[index], signal, {
                videoExecutionInput: videoInputs[index] || null
            });

            if (shouldAggregateImages) {
                const imageOutputs = getCanonicalImageList(node);
                aggregatedImages.push(...imageOutputs);
            }
            if (shouldAggregateTexts) {
                textOutputPorts.forEach((portName) => {
                    const values = normalizeTextList(getCachedOutputValue(node, portName));
                    if (values.length > 0) {
                        aggregatedTextsByPort.get(portName).push(...values);
                    }
                });
            }
        }

        if (shouldAggregateImages && aggregatedImages.length > 0) {
            setCanonicalImageOutput(node, aggregatedImages, {
                currentIndex: aggregatedImages.length - 1,
                assetKey: getNodeImageResultPersistence(node.type) === IMAGE_RESULT_PERSISTENCE.PERSISTENT ? node.id : '',
                imageCount: aggregatedImages.length,
                assetReady: false
            });
            await persistConcurrentImageResults(node, aggregatedImages);
            await propagateImagesToDownstreamPreview(node.id, aggregatedImages);
            await refreshDependentImageResizePreviews(node.id);
            connectionProjection?.nodeGeometryChanged(node.id);
        }

        if (shouldAggregateTexts) {
            node.data = node.data || {};
            aggregatedTextsByPort.forEach((values, portName) => {
                if (values.length === 0) return;
                node.data[portName] = values.length > 1 ? values.slice() : values[0];
                if (portName === 'text') {
                    node.data.texts = values.slice();
                    node.data.text = values[values.length - 1];
                }
            });
            if (node.type === 'TextChat') {
                const aggregatedTexts = aggregatedTextsByPort.get('text') || [];
                node.lastResponse = aggregatedTexts
                    .map((text, index) => `<div><strong>第 ${index + 1} 次</strong></div><div>${escapeHtml(text).replace(/\n/g, '<br>')}</div>`)
                    .join('<hr />');
                const responseArea = documentRef.getElementById(`${node.id}-response`);
                if (responseArea) responseArea.innerHTML = node.lastResponse;
            }
        }

        return batches[batches.length - 1] || inputs;
    }

    async function executeNodeAttempt(node, inputs, signal, connections, plan) {
        if (isOriginalFileImport(node)) {
            const usedAsAttachment = plan.fileAttachmentSourceIds.has(node.id);
            const port = usedAsAttachment ? 'file' : fileImportOutput(node.fileImport ?? node.data?.fileImport).name;
            await getEnabledNodeOutputValue(node, { type: 'ImagePreview' }, port, plan);
            signal?.throwIfAborted();
            return {};
        }
        node.generationAttemptIncomplete = false;
        const token = generationRevisionApi?.beginAttempt(node, inputs, {
            sources: recipeSourcesByInputs.get(inputs), runToken: node.activeMediaOperationId
        });
        const batchId = plan?.imageRetryNodeId === node.id ? plan.imageRetryBatchId : node.activeMediaOperationId;
        const currentImageReceipt = () => node.type === 'ImageGenerate' && node.data.mediaResult?.requestId === batchId
            ? node.data.mediaResult : null;
        try {
            const result = await executeNodeWithInputBatches(node, inputs, signal, connections, plan, token?.recipe);
            // Durable source identities must settle before a downstream recipe is captured.
            try {
                await waitForPendingImageAssetSaves({ nodeId: node.id, requireSuccess: true });
            } catch (error) {
                const receipt = currentImageReceipt();
                if (receipt?.origin) node.data.mediaResult = { ...receipt, publish: false, terminal: 'failed' };
                const batch = node.data.concurrentRequestStatus;
                if (receipt?.origin && batch?.batchId === batchId && !signal?.aborted) {
                    const { modelId, providerId } = receipt.origin;
                    const target = imageTarget(state.models.find(model => model.id === modelId),
                        state.providers.find(provider => provider.id === providerId));
                    describeImageFailure(Object.assign(error, { deliveryStage: 'save' }), target);
                    node.deliveryBatchId = batchId;
                    for (const member of batch.requests) {
                        if (member.status !== 'success') continue;
                        const image = node.imageGenerationRequestImages?.[member.index];
                        if (!image) continue;
                        retainImageSave(node, member.index, { image, prompt: node.data.imagePromptList?.[member.resultIndex] });
                        Object.assign(member, { status: 'failed', deliveryStage: 'save', recovery: 'save', error: error.message });
                        if (isImageReasonCode(error.reasonCode)) member.reasonCode = error.reasonCode;
                        delete member.resultIndex;
                    }
                    emitConcurrentRequestStatus(node, batch, node.imageGenerationRequestImages);
                }
                throw error;
            }
            if (signal?.aborted && !node.productRetouchResultCommitted) {
                const error = new Error('Node run aborted'); error.name = 'AbortError'; throw error;
            }
            generationRevisionApi?.completeAttempt(token, { succeeded: true, partial: node.generationAttemptIncomplete === true });
            const receipt = currentImageReceipt();
            if (receipt?.origin && receipt.publish && !receipt.partial && !node.generationAttemptIncomplete &&
                receipt.items.every(item => item.assetId && item.persistence === 'saved')) {
                const { modelId, providerModelId, protocolId, providerId, connectionVersion } = receipt.origin;
                recordModelDelivery({ id: modelId, providerModelId, protocolId }, { id: providerId, connectionVersion });
            }
            return result;
        } catch (error) {
            generationRevisionApi?.completeAttempt(token, { succeeded: false });
            throw error;
        } finally {
            if (commitMediaAttempt && (node.type === 'ImageGenerate' ||
                (node.type === 'VideoGenerate' && submittedTasks(node).length > 1))) {
                await commitMediaAttempt(node.id);
            }
        }
    }

    function collectDownstreamNodeIds(plan, sourceNodeId) {
        const downstream = new Set();
        const queue = [sourceNodeId];

        while (queue.length > 0) {
            const currentId = queue.shift();
            if (downstream.has(currentId)) continue;
            downstream.add(currentId);

            state.connections
                .filter((connection) => (
                    connection.from.nodeId === currentId &&
                    plan.scopeNodeSet.has(connection.to.nodeId)
                ))
                .forEach((connection) => {
                    if (!downstream.has(connection.to.nodeId)) {
                        queue.push(connection.to.nodeId);
                    }
                });
        }

        return downstream;
    }

    function createLinkedAbortSignal(signals) {
        const controller = new AbortController();
        const validSignals = signals.filter(Boolean);
        const abort = () => {
            if (!controller.signal.aborted) {
                controller.abort();
            }
        };

        for (const signal of validSignals) {
            if (signal.aborted) {
                abort();
                break;
            }
            signal.addEventListener('abort', abort, { once: true });
        }

        return {
            signal: controller.signal,
            cleanup() {
                validSignals.forEach((signal) => {
                    signal.removeEventListener('abort', abort);
                });
            }
        };
    }

    function startNodeRunTimeout(node, controller) {
        const timeoutSeconds = getNodeRunTimeoutSeconds(node, state);
        let timedOut = false;
        const timeoutId = timeoutSeconds > 0 ? setTimeout(() => {
            timedOut = true;
            if (!controller.signal.aborted) controller.abort();
        }, timeoutSeconds * 1000) : null;
        return {
            didTimeout: () => timedOut,
            clear: () => {
                if (timeoutId) clearTimeout(timeoutId);
            }
        };
    }

    function normalizeNodeRunError(error, nodeTimeout, node) {
        if (!nodeTimeout.didTimeout()) return error;
        return new Error(`节点运行超时（${getNodeRunTimeoutSeconds(node, state)} 秒）`);
    }

    function unregisterNodeCancelHandler(session, nodeId) {
        getRunningNodeCancelHandlers().delete(nodeId);
        session.nodeAbortControllers?.delete(nodeId);
    }

    function cancelRunningNode(nodeId) {
        const handler = getRunningNodeCancelHandlers().get(nodeId);
        if (typeof handler !== 'function') return false;
        handler();
        return true;
    }

    async function resumeMediaNodeBranch(nodeId, expectedType, resumeTaskFn, taskKind, { signal } = {}) {
        const stoppedBeforeStart = { started: false, executed: false, reason: 'stopped-before-start', outcome: 'stopped' };
        if (signal?.aborted) return stoppedBeforeStart;
        const node = state.nodes.get(nodeId);
        if (!node || node.type !== expectedType) {
            throw new Error(`未找到可恢复的${taskKind}生成节点`);
        }

        const runOptions = normalizeRunOptions({
            mode: 'target-node',
            targetNodeId: nodeId,
            selectedNodeIds: []
        });
        const plan = resolveExecutionPlan(runOptions);
        if (!plan) {
            throw new Error('无法建立恢复执行计划');
        }

        const alreadyRunningNodeIds = hasRunningNodeInPlan(plan);
        if (alreadyRunningNodeIds.length > 0) {
            throw new Error('当前恢复范围内仍有节点在运行，请等待完成后再试');
        }

        plan.externalInputsByNode = await captureSelectedOnlyExternalInputs(plan);
        if (signal?.aborted) return stoppedBeforeStart;
        const order = (plan.executionOrder || []).filter((nid) => plan.scopeNodeSet.has(nid));
        if (!order.includes(nodeId)) {
            throw new Error('当前恢复节点不在执行计划内');
        }

        const session = {
            controller: new AbortController(),
            nodeAbortControllers: new Map(),
            canceledBranchNodeIds: new Set(),
            stopped: false,
            timeoutId: null,
            finalized: false,
            abortReason: null
        };
        const abort = () => {
            session.abortReason = typeof signal?.reason === 'string' ? signal.reason : 'manual';
            state.abortReason = session.abortReason;
            session.controller.abort();
        };
        signal?.addEventListener('abort', abort, { once: true });
        const controllers = getRunAbortControllers();
        controllers.add(session.controller);
        state.activeRunCount = (state.activeRunCount || 0) + 1;
        state.isRunning = true;
        state.abortController = session.controller;
        syncRunToolbarState();

        function finalizeResumeRun() {
            if (session.finalized) return;
            session.finalized = true;
            signal?.removeEventListener('abort', abort);
            if (session.timeoutId) {
                clearTimeout(session.timeoutId);
                session.timeoutId = null;
            }
            controllers.delete(session.controller);
            for (const currentNodeId of Array.from(session.nodeAbortControllers.keys())) {
                unregisterNodeCancelHandler(session, currentNodeId);
            }
            state.activeRunCount = Math.max(0, (state.activeRunCount || 0) - 1);
            state.isRunning = state.activeRunCount > 0;
            state.abortController = Array.from(controllers).at(-1) || null;
            if (!state.isRunning) {
                state.abortReason = null;
            }
            syncRunToolbarState();
        }

        const completedNodes = new Set();
        const partialCommerceResults = [];
        const runningNodes = new Set();
        const downstreamNodes = collectDownstreamNodeIds(plan, nodeId);
        order.forEach((nid) => {
            if (!downstreamNodes.has(nid)) {
                completedNodes.add(nid);
            }
        });
        completedNodes.add(nodeId);

        const executeSingleNodeForResume = async (nid, signal) => {
            const currentNode = state.nodes.get(nid);
            if (!currentNode) {
                completedNodes.add(nid);
                return;
            }
            if (currentNode.enabled === false) {
                completedNodes.add(nid);
                return;
            }

            const nodeTitle = getNodeDisplayTitle(currentNode);
            const nodeController = new AbortController();
            const linkedAbort = createLinkedAbortSignal([
                signal,
                nodeController.signal
            ]);
            const nodeTimeout = startNodeRunTimeout(currentNode, nodeController);
            session.nodeAbortControllers.set(nid, nodeController);
            getRunningNodeCancelHandlers().set(nid, () => {
                session.canceledBranchNodeIds.add(nid);
                session.controller.abort();
                if (!nodeController.signal.aborted) nodeController.abort();
            });

            runningNodes.add(nid);
            markNodeRunning(nid, currentNode);
            const timeBadge = documentRef.getElementById(`${nid}-time`);
            const timeContainer = documentRef.getElementById(`${nid}-time-container`);
            const startTime = Date.now();
            currentNode.runStartedAt = startTime;
            let timerId = null;
            if (timeBadge) {
                if (timeContainer) timeContainer.style.display = 'flex';
                timerId = setInterval(() => {
                    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                    timeBadge.textContent = `${elapsed}s`;
                    if (elapsed > 60) timeBadge.style.color = 'var(--node-time-overrun-text, var(--accent-red))';
                    else timeBadge.style.color = '';
                }, 100);
            }

            try {
                const inputs = await collectInputsForNode(plan, nid);
                const loggedInputs = await executeNodeAttempt(currentNode, inputs, linkedAbort.signal, plan.inputConnectionsByNode[nid], plan);
                if (linkedAbort.signal?.aborted) {
                    const abortError = new Error('Node run aborted');
                    abortError.name = 'AbortError';
                    throw abortError;
                }
                if (timerId) clearInterval(timerId);
                const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
                currentNode.isSucceeded = true;
                clearNodeExecutionFailure(currentNode);
                currentNode.lastDuration = durationSec;
                currentNode.runStartedAt = null;
                clearNodeRunning(nid, currentNode, { status: 'completed', durationSec });
                currentNode.el.classList.add('completed');
                if (timeBadge) {
                    timeBadge.textContent = `${durationSec}s`;
                    timeBadge.style.color = '';
                }
                const partialResult = getCommercePartialResult(currentNode, plan);
                if (partialResult) partialCommerceResults.push(partialResult);
                addLog(partialResult ? 'warning' : 'success', `${partialResult ? '节点部分完成' : '节点已完成'}: ${nodeTitle}`,
                    partialResult ? describeCommercePartialResult(partialResult) : `耗时 ${durationSec}s`, createNodeCompletionLogDetails(currentNode, loggedInputs, {
                    resumedFromVideoTask: nid === nodeId && expectedType === 'VideoGenerate' ? String(node.data?.videoId || '') : undefined,
                    resumedFromImageTask: nid === nodeId && expectedType === 'ImageGenerate' ? String(node.data?.imageTaskId || '') : undefined
                }));
                scheduleSave();
                completedNodes.add(nid);
            } catch (caughtError) {
                const err = normalizeNodeRunError(caughtError, nodeTimeout, currentNode);
                if (isAbortLikeError(err)) {
                    const warning = interruptTask(currentNode);
                    if (warning) showToast(warning, 'warning', 5000);
                    else if (wasGenerationSent(linkedAbort.signal)) showToast(stoppedGenerationMessage, 'warning', 6000);
                    currentNode.runStartedAt = null;
                    clearNodeRunning(nid, currentNode, { status: 'aborted' });
                    clearAbortedNodeFeedback(nid);
                    if (session.abortReason) state.abortReason = session.abortReason;
                    throw err;
                }
                currentNode.runStartedAt = null;
                currentNode.isSucceeded = false;
                const { message: errorMsg, details: errorDetails, userFacing } = getNodeFailureLog(currentNode, err);
                showNodeExecutionFailure(currentNode, err, currentNode.type === 'VideoGenerate' ? errorMsg : undefined);
                clearNodeRunning(nid, currentNode, { status: 'error' });
                if (timeBadge) timeBadge.textContent = 'Err';
                const suppressErrorModal = isCommerceImageGeneration(currentNode, plan);
                addLog('error', `节点失败: ${nodeTitle}`, errorMsg, errorDetails, {
                    userFacing,
                    nodeId: nid,
                    nodeTitle,
                    suppressErrorModal
                });
                if (suppressErrorModal) {
                    throw Object.assign(new Error(errorMsg, { cause: err }), { suppressErrorModal });
                }
                throw err;
            } finally {
                if (timerId) clearInterval(timerId);
                nodeTimeout.clear();
                linkedAbort.cleanup();
                clearNodeRunning(nid, currentNode);
                currentNode.runStartedAt = null;
                unregisterNodeCancelHandler(session, nid);
                runningNodes.delete(nid);
            }
        };

        try {
            const nodeTitle = getNodeDisplayTitle(node);
            const taskId = expectedType === 'VideoGenerate'
                ? String(node.data?.videoId || '').trim()
                : String(node.data?.imageTaskId || '').trim();
            addLog('info', `恢复${taskKind}任务`, `开始恢复「${nodeTitle}」并续跑下游节点`, {
                nodeId,
                taskId,
                downstreamNodeCount: Math.max(0, downstreamNodes.size - 1)
            });

            const mediaNodeController = new AbortController();
            const linkedResumeAbort = createLinkedAbortSignal([
                session.controller.signal,
                mediaNodeController.signal
            ]);
            const mediaNodeTimeout = startNodeRunTimeout(node, mediaNodeController);
            session.nodeAbortControllers.set(nodeId, mediaNodeController);
            getRunningNodeCancelHandlers().set(nodeId, () => {
                session.canceledBranchNodeIds.add(nodeId);
                session.controller.abort();
            });

            runningNodes.add(nodeId);
            markNodeRunning(nodeId, node);
            try {
                try {
                    const result = await resumeTaskFn(nodeId, linkedResumeAbort.signal);
                    if (result?.alreadyDelivered) {
                        node.isSucceeded = true;
                        showToast(`${taskKind}已保存，未重复运行下游节点`, 'info');
                        return { started: true, executed: false, reason: 'already-delivered', outcome: 'completed' };
                    }
                } catch (caughtError) {
                    throw normalizeNodeRunError(caughtError, mediaNodeTimeout, node);
                }
                node.isSucceeded = true;
                clearNodeExecutionFailure(node);
                node.el.classList.add('completed');
                scheduleSave();
            } finally {
                mediaNodeTimeout.clear();
                linkedResumeAbort.cleanup();
                clearNodeRunning(nodeId, node, { status: node.isSucceeded ? 'completed' : 'aborted' });
                runningNodes.delete(nodeId);
                unregisterNodeCancelHandler(session, nodeId);
            }

            for (const nid of order) {
                if (nid === nodeId) continue;
                if (!downstreamNodes.has(nid)) continue;
                if (session.controller.signal.aborted) {
                    const abortError = new Error('Node run aborted');
                    abortError.name = 'AbortError';
                    throw abortError;
                }
                const deps = (plan.incomingConnectionsByNode[nid] || []).map((c) => c.from.nodeId);
                if (!deps.every((depNodeId) => completedNodes.has(depNodeId))) {
                    continue;
                }
                await executeSingleNodeForResume(nid, session.controller.signal);
            }

            await releaseWorkflowIntermediateImageResults(plan, completedNodes);
            connectionProjection?.nodeGeometryChanged(Array.from(completedNodes));
            updatePortStyles();
            dispatchWorkflowCompletionNotice(commercePartialCompletionNotice(partialCommerceResults) || {
                toastMessage: `${taskKind}任务恢复完成，后续节点已继续执行`,
                toastType: 'success',
                notificationTitle: 'CainFlow 恢复完成',
                notificationBody: `${taskKind}节点及其下游已继续执行完成`
            });
            return { started: true, executed: true, reason: 'finished', outcome: 'completed' };
        } catch (error) {
            if (isAbortLikeError(error)) {
                if (session.abortReason) state.abortReason = session.abortReason;
                addLog('info', '恢复执行已停止', getAbortMessage(state));
                return { started: true, executed: true, reason: 'finished', outcome: 'stopped' };
            }
            throw error;
        } finally {
            finalizeResumeRun();
        }
    }

    async function resumeVideoNodeBranch(nodeId, options) {
        return resumeMediaNodeBranch(nodeId, 'VideoGenerate', resumeVideoGeneration, '视频', options);
    }

    async function resumeImageNodeBranch(nodeId, options) {
        return resumeMediaNodeBranch(nodeId, 'ImageGenerate', resumeAsyncImageGeneration, '图片', options);
    }

    async function runCommerceShot(plan, { signal } = {}) {
        const node = state.nodes.get(plan.commerceNodeId);
        if (node?.type !== 'ECommerceImageSet' || node.enabled === false || node.isClone
            || !plan.commerceShotId || !['retry', 'generate-candidates', 'replan-shot'].includes(plan.commerceAction)) {
            return { started: false, executed: false, reason: 'no-plan' };
        }
        if (signal?.aborted) return { started: false, executed: false, outcome: 'stopped' };
        const controller = new AbortController();
        const linkedAbort = createLinkedAbortSignal([signal, controller.signal]);
        const timeout = startNodeRunTimeout(node, controller);
        try {
            const inputs = await collectInputsForNode(plan, node.id);
            await executeNodeWithInputBatches(node, inputs, linkedAbort.signal, plan.inputConnectionsByNode[node.id], plan);
            return { started: true, executed: true, outcome: 'completed' };
        } catch (error) {
            if (isAbortLikeError(error) && !timeout.didTimeout()) return { started: true, executed: true, outcome: 'stopped' };
            return { started: true, executed: true, outcome: 'failed', error: normalizeNodeRunError(error, timeout, node).message };
        } finally {
            timeout.clear();
            linkedAbort.cleanup();
        }
    }

    async function runWorkflow(runInput = null, { signal } = {}) {
        void globalThis.__cainflowDesktop?.clearTaskbarStatus();
        const stoppedBeforeStart = { started: false, executed: false, reason: 'stopped-before-start', outcome: 'stopped' };
        if (signal?.aborted) return stoppedBeforeStart;
        if (state.isRunStarting) {
            return { started: false, executed: false, reason: 'starting' };
        }
        state.isRunStarting = true;
        syncRunToolbarState();
        let startSucceeded = false;
        let started = false;
        let executed = false;
        let removeExternalAbortListener = null;
        try {
            await new Promise((resolve) => {
                const requestFrame = documentRef.defaultView?.requestAnimationFrame;
                if (typeof requestFrame === 'function') {
                    requestFrame(() => resolve());
                } else {
                    setTimeout(resolve, 16);
                }
            });

            if (signal?.aborted) return stoppedBeforeStart;
            if (state.nodes.size === 0) {
                showToast('当前画布没有任何节点，请先添加节点或加载工作流', 'warning');
                return { started: false, executed: false, reason: 'empty-canvas' };
            }
            const runOptions = normalizeRunOptions(runInput);
            if (runOptions.mode === 'target-node') {
                const targets = runOptions.targetNodeIds ?? [runOptions.targetNodeId];
                const frozenId = targets.find(id => isNodeFrozen(state.nodes.get(id)));
                if (frozenId) {
                    showToast(`「${getNodeDisplayTitle(state.nodes.get(frozenId))}」已锁定结果，请先解除锁定后再运行到该节点`, 'warning');
                    return { started: false, executed: false, reason: 'frozen-target-node', nodeId: frozenId };
                }
            }
            const plan = resolveExecutionPlan(runOptions);
            if (!plan) {
                return { started: false, executed: false, reason: 'no-plan' };
            }
            const runnableNodeIds = (plan.executionOrder || plan.nodeIds || [])
                .filter((nid) => !isNodeDisabled(state.nodes.get(nid)));
            if (runnableNodeIds.length === 0) {
                showToast('当前运行范围内没有启用的可运行节点', 'warning');
                return { started: false, executed: false, reason: 'no-enabled-nodes' };
            }
            if (runOptions.mode === 'selected-only' && runnableNodeIds.every((nid) => isNodeFrozen(state.nodes.get(nid)))) {
                showToast('所选节点均已锁定结果，请先解除锁定后再单独运行', 'warning');
                return { started: false, executed: false, reason: 'frozen-target-node' };
            }
            const commerceBlocker = getCommerceRunBlocker({ state, plan });
            if (commerceBlocker) {
                showToast(commerceBlocker.error, 'warning', 8000);
                return commerceBlocker;
            }
            for (const nodeId of runnableNodeIds) {
                const node = state.nodes.get(nodeId);
                if (isNodeBypassed(node) || isNodeFrozen(node)) continue;
                if (!plan.forceRunNodeIds?.has(nodeId) && isFixedTextChatWithCachedResult(node)) continue;
                const issue = getNodeModelConfigurationIssue({ state, node, documentRef });
                if (issue) {
                    showToast(`「${node.title || node.type}」：${issue.message}`, 'warning', 8000);
                    return { started: false, executed: false, reason: 'incomplete-model-configuration', nodeId };
                }
            }
            plan.externalInputsByNode = await captureSelectedOnlyExternalInputs(plan);
            if (signal?.aborted) return stoppedBeforeStart;

            const alreadyRunningNodeIds = hasRunningNodeInPlan(plan);
            if (alreadyRunningNodeIds.length > 0) {
                showToast(`当前运行范围内有 ${alreadyRunningNodeIds.length} 个节点仍在运行，请等待这些节点完成后再运行`, 'warning');
                return { started: false, executed: false, reason: 'already-running' };
            }

            for (const id of runnableNodeIds) {
                const node = state.nodes.get(id);
                if (node?.type !== 'ImageGenerate' || isNodeFrozen(node) || isNodeBypassed(node)) continue;
                const batch = node.data?.concurrentRequestStatus;
                const retry = plan.imageRetryNodeId === id;
                const request = retry ? batch?.requests?.[plan.imageRetryIndex] : generationRisk(batch);
                if (retry && (batch?.batchId !== plan.imageRetryBatchId ||
                    !['failed', 'canceled'].includes(request?.status))) {
                    return { started: false, executed: false, reason: 'stale-image-slot',
                        error: '这张图片已不属于当前批次，请刷新结果。' };
                }
                if (retry && (needsNewGeneration(request) || (request.recovery && !batch?.batchId))) {
                    showToast(imageRecoveryMessage(request), 'warning');
                    return { started: false, executed: false, reason: 'check-original-request' };
                }
                if (!request || (retry && request.deliveryStage)) continue;
                if (runOptions.requestSource === 'agent' || runOptions.agentSequential || runOptions.imageBatch) {
                    if (!needsNewGeneration(request)) continue;
                    return { started: false, executed: false, reason: 'image-recovery-required',
                        error: '请在画布核对原任务，确认是否需要新生成。' };
                }
                const settings = readImageGenerationSettings(node, documentRef);
                const model = state.models.find(item => item.id === settings.apiConfigId);
                if (!model) return stoppedBeforeStart;
                const provider = getResolvedProviderForModel(model, state.providers, settings.providerId);
                const batchCount = retry ? 1 : buildInputBatches(node, await collectInputsForNode(plan, id)).length;
                const count = getApiNodeRunCount(node, batchCount);
                const grouped = getGenerationInputProtocolId(model, provider) === 'seedream' && isSeedreamMultiResult(settings.protocolParams);
                const origin = [node.data.interruptedMediaResult, node.data.mediaResult]
                    .find(result => batch.batchId && result?.requestId === batch.batchId)?.origin;
                const previousTarget = origin && imageTargetLabel(state.models.find(item => item.id === origin.modelId),
                    state.providers.find(item => item.id === origin.providerId));
                const decision = imageGenerationDecision(request, {
                    retry, quantity: `${count} ${grouped ? '组' : '张'}`, previousTarget,
                    target: imageTargetLabel(model, provider), completed: batch.requests.filter(item => item.status === 'success').length,
                    canRestore: Boolean(batch.batchId && batch.recipeFingerprint && request.deliveryStage)
                });
                if (!await confirmImageGeneration({ ...decision, signal }) || signal?.aborted) return stoppedBeforeStart;
            }

            const missingKeysProviders = new Set();
            for (const id of plan.nodeIds) {
                const node = state.nodes.get(id);
                if (!node || isNodeDisabled(node) || isNodeBypassed(node) || isNodeFrozen(node)) continue;
                if (['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference'].includes(node.type)) {
                    const configSelect = documentRef.getElementById(`${id}-apiconfig`);
                    if (configSelect) {
                        const modelCfg = state.models.find((model) => model.id === configSelect.value);
                        if (modelCfg) {
                            const selectedProviderId = documentRef.getElementById(`${id}-provider`)?.value || state.nodes.get(id)?.providerId || '';
                            const apiCfg = getResolvedProviderForModel(modelCfg, state.providers, selectedProviderId);
                            if (apiCfg && node.type !== 'TextChat' && apiCfg.modelAccess === undefined && !apiCfg.apikey?.trim()) {
                                missingKeysProviders.add(apiCfg.name);
                            }
                        }
                    }
                }
            }

            if (missingKeysProviders.size > 0) {
                const names = Array.from(missingKeysProviders).join(', ');
                if (!await confirmRef({
                    title: '缺少 API 密钥', message: `以下供应商未配置 API 密钥：${names}。继续运行可能会报错。`,
                    confirmLabel: '继续运行', signal
                })) {
                    return { started: false, executed: false, reason: 'missing-api-key-confirm-cancelled' };
                }
            }

            if (signal?.aborted) return stoppedBeforeStart;
            const session = {
                controller: new AbortController(),
                timeoutId: null,
                stopped: false,
                abortReason: null,
                finalized: false,
                canceledBranchNodeIds: new Set(),
                nodeAbortControllers: new Map()
            };
            getRunAbortControllers().add(session.controller);
            state.activeRunCount = (state.activeRunCount || 0) + 1;
            state.isRunning = true;
            state.isRunStarting = false;
            state.abortReason = null;
            state.abortController = session.controller;
            if (signal) {
                const abort = () => {
                    state.abortReason = typeof signal.reason === 'string' ? signal.reason : 'manual';
                    session.abortReason = state.abortReason;
                    session.controller.abort();
                };
                signal.addEventListener('abort', abort, { once: true });
                removeExternalAbortListener = () => signal.removeEventListener('abort', abort);
            }
            syncRunToolbarState();
            startSucceeded = true;
            started = true;

            if (state.notificationsEnabled) {
                if (!state.notificationAudio) {
                    state.notificationAudio = audioFactory();
                    state.notificationAudio.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAAA==';
                    state.notificationAudio.loop = true;
                }
                state.notificationAudio.muted = false;
                state.notificationAudio.volume = 0.001;
                state.notificationAudio.play().catch((e) => {
                    console.warn('Audio warm-up blocked:', e);
                    addLog('warning', '音频保活受限', '浏览器禁用了后台音频，通知音效可能在非活动状态下失效，请确保已与页面交互。');
                });
            }

            resetNodesForPlan(plan, { forceResetNodeIds: plan.forceRunNodeIds });

            const order = plan.executionOrder.slice();

        const emptyImageNodes = [];
        for (const nid of order) {
            const node = state.nodes.get(nid);
            if (node?.enabled !== false && node?.type === 'ImageImport' && !node.data?.audioAssetKey && !node.data?.videoAssetKey
                && !isOriginalFileImport(node) && !(await restoreImageImportOutput(node))) {
                emptyImageNodes.push(nid);
            }
        }

        if (emptyImageNodes.length > 0) {
            showToast(`执行中止：当前路径中有 ${emptyImageNodes.length} 个导入节点未加载图片`, 'error', 5000);
            emptyImageNodes.forEach((nid) => {
                const node = state.nodes.get(nid);
                if (node) {
                    const error = new Error('未载入素材图片');
                    showNodeExecutionFailure(node, error);
                    addLog('error', '前置检查未通过', `节点「导入」(${nid}) 未载入素材图片`, null, { nodeId: nid, nodeTitle: getNodeDisplayTitle(node) });
                }
            });
            connectionProjection?.nodeAppearanceChanged(emptyImageNodes);
            finalizeWorkflow();
            return { started: true, executed: false, reason: 'missing-image-input' };
        }

        const emptyPromptNodes = [];
        for (const nid of order) {
            const node = state.nodes.get(nid);
            if (node && node.enabled !== false && node.type === 'TextChat') {
                const fixedToggle = documentRef.getElementById(`${nid}-fixed`);
                if (node.type === 'TextChat' && fixedToggle && fixedToggle.checked && node.isSucceeded) continue;

                const promptValue = getNodePromptValue(node, documentRef);
                const hasPromptInput = hasPromptInputValue(plan, nid);
                if (!hasPromptInput && !promptValue.trim()) {
                    emptyPromptNodes.push(nid);
                }
            }
        }

        if (emptyPromptNodes.length > 0) {
            showToast(`执行中止：当前路径中有 ${emptyPromptNodes.length} 个节点提示词为空`, 'error', 5000);
            emptyPromptNodes.forEach((nid) => {
                const node = state.nodes.get(nid);
                if (node) {
                    const error = new Error('提示词内容缺失（连线或文本框均无内容）');
                    showNodeExecutionFailure(node, error);
                    const title = nodeConfigs[node.type]?.title || node.type;
                    addLog('error', '前置检查未通过', `节点「${title}」(${nid}) ${error.message}`, null, { nodeId: nid, nodeTitle: title });
                }
            });
            connectionProjection?.nodeAppearanceChanged(emptyPromptNodes);
            finalizeWorkflow();
            return { started: true, executed: false, reason: 'missing-prompt-input' };
        }

        if (state.globalSaveDirHandle) {
            const hasSaveNode = order.some((nid) => state.nodes.get(nid)?.type === 'ImageSave');
            if (hasSaveNode) {
                try {
                    const status = await state.globalSaveDirHandle.queryPermission({ mode: 'readwrite' });
                    if (status !== 'granted') {
                        addLog('info', '目录授权请求', '尝试获取保存目录的写入权限...');
                        const req = await state.globalSaveDirHandle.requestPermission({ mode: 'readwrite' });
                        if (req !== 'granted') {
                            showToast('自动保存未授权：工作流将继续，但图片无法自动落盘', 'warning', 4000);
                            addLog('warning', '目录授权失败', '用户拒绝了目录访问请求，图片将仅保存在节点内');
                        } else {
                            addLog('success', '目录授权成功', '自动保存功能已就绪');
                        }
                    }
                } catch (e) {
                    console.warn('Directory permission verify failed:', e);
                }
            }
        }

        function finalizeWorkflow() {
            if (session.finalized) return;
            session.finalized = true;
            for (const nodeId of plan.executionOrder) {
                const node = state.nodes.get(nodeId);
                if (node?.runStatus === 'waiting') clearNodeRunning(nodeId, node, { status: node.isFailed ? 'error' : 'aborted' });
            }
            if (session.timeoutId) {
                clearTimeout(session.timeoutId);
                session.timeoutId = null;
            }
            const controllers = getRunAbortControllers();
            controllers.delete(session.controller);
            for (const nodeId of Array.from(session.nodeAbortControllers.keys())) {
                unregisterNodeCancelHandler(session, nodeId);
            }
            state.activeRunCount = Math.max(0, (state.activeRunCount || 0) - 1);
            state.isRunning = state.activeRunCount > 0;
            state.isRunStarting = false;
            state.abortController = Array.from(controllers).at(-1) || null;
            if (!state.isRunning) {
                state.abortReason = null;
            }
            syncRunToolbarState();
        }

        const totalWorkflowStartTime = Date.now();
        executed = order.length > 0;

        let retryAttempt = 0;
        const maxRetries = state.maxRetries || 15;
        const completedNodes = new Set();
        const partialCommerceResults = [];
        const failedNodes = new Set();
        const getDialogFailureIds = () => Array.from(failedNodes)
            .filter(nodeId => !isCommerceImageGeneration(state.nodes.get(nodeId), plan));
        const runningNodes = new Set();
        const originalFailures = new Set();
        const blockedByOriginal = new Set();
        let terminatedByError = false;
        const isRunActive = () => !session.stopped && !session.controller.signal.aborted;

        let stoppedAfterDispatch = false;
        const markNodeBranchCanceled = (nodeId, nodeSignal) => {
            const nodeController = session.nodeAbortControllers.get(nodeId);
            const isNodeMarkedRunning = runningNodes.has(nodeId) || getRunningNodeIds().has(nodeId);
            if (!isNodeMarkedRunning && !nodeController) return false;

            const activeNode = state.nodes.get(nodeId);
            if (activeNode?.productRetouchResultCommitted) return false;
            const branchNodeIds = collectDownstreamNodeIds(plan, nodeId);
            const operationIds = new Set([
                activeNode?.activeMediaOperationId,
                ...(activeNode?.activeMediaOperationIds || [])
            ].filter(Boolean));
            for (const operationId of operationIds) {
                void cancelWorkflowNodeMediaOperation(
                    getActiveWorkflowId(), nodeId, operationId
                ).catch((error) => console.warn('Persisting Media operation cancellation failed:', error));
            }
            let newlyCanceledCount = 0;
            branchNodeIds.forEach((branchNodeId) => {
                if (!session.canceledBranchNodeIds.has(branchNodeId)) {
                    session.canceledBranchNodeIds.add(branchNodeId);
                    failedNodes.delete(branchNodeId);
                    newlyCanceledCount += 1;
                }
            });

            if (nodeController && !nodeController.signal.aborted) {
                nodeController.abort();
            }

            const node = state.nodes.get(nodeId);
            const nodeTitle = node ? getNodeDisplayTitle(node) : nodeId;
            const downstreamCount = Math.max(0, branchNodeIds.size - 1);
            addLog('warning', `节点已取消: ${nodeTitle}`, downstreamCount > 0
                ? `已取消当前节点，并跳过 ${downstreamCount} 个下游节点`
                : '已取消当前节点');
            const sent = wasGenerationSent(nodeSignal);
            const message = sent ? stoppedGenerationMessage : '已取消当前节点运行。';
            const downstream = downstreamCount > 0 ? `下游 ${downstreamCount} 个节点不会继续运行。` : '';
            if (newlyCanceledCount) showToast(message + downstream, sent ? 'warning' : 'info', sent ? 6000 : 4000);
            return newlyCanceledCount > 0;
        };

        try {
            while (true) {
                await runReadyWorkflowNodes({
                    order, plan,
                    isActive: isRunActive,
                    canStart: id => {
                        const node = state.nodes.get(id);
                        if (!node || node.enabled === false) completedNodes.add(id);
                        return !session.canceledBranchNodeIds.has(id) && !completedNodes.has(id) && !failedNodes.has(id);
                    },
                    dependencySettled: id => completedNodes.has(id),
                    runNode: async nid => {
                        if (session.canceledBranchNodeIds.has(nid) || runningNodes.has(nid) || completedNodes.has(nid)) return;
                        runningNodes.add(nid);
                        const node = state.nodes.get(nid);
                        if (!node || isNodeDisabled(node)) {
                            runningNodes.delete(nid);
                            completedNodes.add(nid);
                            return;
                        }
                        if (isNodeBypassed(node)) {
                            runningNodes.delete(nid);
                            completedNodes.add(nid);
                            return;
                        }
                        if (isNodeFrozen(node)) {
                            try {
                                await verifyFrozenNodeOutputAvailable(node, plan);
                                runningNodes.delete(nid);
                                completedNodes.add(nid);
                            } catch (frozenError) {
                                runningNodes.delete(nid);
                                failedNodes.add(nid);
                                const message = frozenError?.message || createMissingFrozenAssetError(node).message;
                                showNodeExecutionFailure(node, message);
                                showToast(message, 'error', 6000);
                                addLog('error', `锁定节点资产缺失: ${getNodeDisplayTitle(node)}`, message);
                            }
                            return;
                        }
                        const nodeTitle = getNodeDisplayTitle(node);
                        const nodeController = new AbortController();
                        if (mediaOperationNodeTypes.has(node.type)) {
                            node.activeMediaOperationId = globalThis.crypto?.randomUUID?.()
                                || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
                            node.activeMediaOperationIds = new Set();
                        }
                        const linkedAbort = createLinkedAbortSignal([
                            session.controller.signal,
                            nodeController.signal
                        ]);
                        const nodeTimeout = startNodeRunTimeout(node, nodeController);
                        session.nodeAbortControllers.set(nid, nodeController);
                        getRunningNodeCancelHandlers().set(nid, () => markNodeBranchCanceled(nid, linkedAbort.signal));

                        markNodeRunning(nid, node);
                        const timeBadge = documentRef.getElementById(`${nid}-time`);
                        const timeContainer = documentRef.getElementById(`${nid}-time-container`);
                        const startTime = Date.now();
                        node.runStartedAt = startTime;
                        let timerId = null;
                        if (timeBadge) {
                            if (timeContainer) timeContainer.style.display = 'flex';
                            timerId = setInterval(() => {
                                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                                timeBadge.textContent = `${elapsed}s`;
                                if (elapsed > 60) timeBadge.style.color = 'var(--node-time-overrun-text, var(--accent-red))';
                                else timeBadge.style.color = '';
                            }, 100);
                        }

                        try {
                            const inputs = await collectInputsForNode(plan, nid);
                            const loggedInputs = await executeNodeAttempt(node, inputs, linkedAbort.signal, plan.inputConnectionsByNode[nid], plan);

                            if (!node.productRetouchResultCommitted && (session.canceledBranchNodeIds.has(nid) || nodeController.signal.aborted)) {
                                const abortError = new Error('Node run aborted');
                                abortError.name = 'AbortError';
                                throw abortError;
                            }

                            if (timerId) clearInterval(timerId);
                            const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
                            node.isSucceeded = true;
                            clearNodeExecutionFailure(node);
                            node.lastDuration = durationSec;
                            node.runStartedAt = null;
                            clearNodeRunning(nid, node, { status: 'completed', durationSec });
                            node.el.classList.add('completed');
                            if (timeBadge) {
                                timeBadge.textContent = `${durationSec}s`;
                                timeBadge.style.color = '';
                            }
                            const partialResult = getCommercePartialResult(node, plan);
                            if (partialResult) partialCommerceResults.push(partialResult);
                            addLog(partialResult ? 'warning' : 'success', `${partialResult ? '节点部分完成' : '节点已完成'}: ${nodeTitle}`,
                                partialResult ? describeCommercePartialResult(partialResult) : `耗时 ${durationSec}s`, createNodeCompletionLogDetails(node, loggedInputs));
                            scheduleSave();
                            completedNodes.add(nid);
                        } catch (caughtError) {
                            const err = normalizeNodeRunError(caughtError, nodeTimeout, node);
                            if (isAbortLikeError(err)) {
                                if (plan.commerceNodeId === nid && node.commerceShotTasks?.[plan.commerceShotId] === 'canceled') {
                                    session.abortReason = 'manual';
                                    session.controller.abort();
                                }
                                if (runInput?.agentSequential) session.stopped = true;
                                node.runStartedAt = null;
                                clearNodeRunning(nid, node, { status: 'aborted' });
                                clearAbortedNodeFeedback(nid);
                                if (session.abortReason) state.abortReason = session.abortReason;
                                if (!session.canceledBranchNodeIds.has(nid)) {
                                    const warning = interruptTask(node);
                                    if (warning && !wasGenerationSent(linkedAbort.signal)) showToast(warning, 'warning', 5000);
                                    addLog('warning', `节点已中止: ${nodeTitle}`, getAbortMessage(state));
                                }
                                return;
                            }
                            node.runStartedAt = null;
                            node.isSucceeded = false;
                            const { message: errorMsg, details: errorDetails, userFacing } = getNodeFailureLog(node, err);
                            showNodeExecutionFailure(node, err, node.type === 'VideoGenerate' ? errorMsg : undefined);
                            clearNodeRunning(nid, node, { status: 'error' });
                            if (timeBadge) timeBadge.textContent = 'Err';
                            addLog('error', `节点失败: ${nodeTitle}`, errorMsg, errorDetails, {
                                userFacing,
                                nodeId: nid,
                                nodeTitle,
                                suppressErrorModal: isCommerceImageGeneration(node, plan)
                            });

                            failedNodes.add(nid);

                            if (err.fileImportFailure) {
                                originalFailures.add(nid);
                                collectDownstreamNodeIds(plan, nid).forEach(id => blockedByOriginal.add(id));
                            }
                            if (requiresExplicitRetry(node, err) || node.remoteTaskSubmitted || err.deliveryStage || isUncertainDelivery(err) || node.seedreamRequestSubmitted || err.fileImportFailure || plan.imageBatch || !state.autoRetry || plan.agentSequential || plan.imageRetryNodeId) {
                                showToast(`「${nodeTitle}」出错: ${errorMsg}`, 'error', 5000);
                                terminatedByError = true;
                                if (!plan.imageBatch && !err.fileImportFailure) session.stopped = true;
                            }
                        } finally {
                            if (session.controller.signal.aborted && !session.canceledBranchNodeIds.has(nid)) {
                                stoppedAfterDispatch ||= wasGenerationSent(linkedAbort.signal);
                            }
                            if (timerId) clearInterval(timerId);
                            nodeTimeout.clear();
                            linkedAbort.cleanup();
                            clearNodeRunning(nid, node);
                            unregisterNodeCancelHandler(session, nid);
                            delete node.activeMediaOperationId;
                            delete node.activeMediaOperationIds;
                            delete node.seedreamRequestSubmitted;
                    delete node.remoteTaskSubmitted;
                            delete node.productRetouchResultCommitted;
                            delete node.imageGenerationRetryActive;
                            runningNodes.delete(nid);
                        }
                    }
                });

                if (!isRunActive()) break;

                const actualFailures = order.filter((id) => {
                    if (session.canceledBranchNodeIds.has(id) || blockedByOriginal.has(id)) return false;
                    const node = state.nodes.get(id);
                    return node && node.enabled !== false && !completedNodes.has(id);
                });

                if (actualFailures.length === 0) {
                    if (retryAttempt > 0 && !terminatedByError) {
                        addLog('success', '工作流并行重试完成', `经过 ${retryAttempt} 次重试后，所有节点已成功执行。`);
                    }
                    break;
                }

                if (plan.imageBatch || !state.autoRetry || plan.agentSequential || plan.imageRetryNodeId) break;

                retryAttempt++;
                if (retryAttempt > maxRetries) {
                    showToast(`已达到最大重试次数 (${maxRetries})，停止运行`, 'error');
                    addLog('error', '并行工作流强制终止', `已超过设定的最大自动重试次数 (${maxRetries} 轮)，执行已停止。请检查网络稳定性或节点配置。`,
                        null, { suppressErrorModal: failedNodes.size > 0 && getDialogFailureIds().length === 0 });
                    terminatedByError = true;
                    break;
                }

                addLog('warning', `自动重试开始（第 ${retryAttempt} 轮）`, `${actualFailures.length} 个节点未成功，正在准备重新执行相关分支...`);
                showToast(`正在启动第 ${retryAttempt} 轮自动重试（${actualFailures.length} 个节点）...`, 'warning', 4000);
                failedNodes.clear();
                originalFailures.forEach(id => failedNodes.add(id));
                // Give the failed attempt a visible interval before the next attempt enters waiting.
                await new Promise((resolve) => setTimeout(resolve, 500));
                if (!isRunActive()) break;
                resetNodesForPlan({ ...plan, mode: 'selected-only', scopeNodeSet: new Set(actualFailures) }, { preserveFixedCache: false });
                await new Promise((resolve) => setTimeout(resolve, 1000));
                if (!isRunActive()) break;
            }
        } finally {
            if (session.timeoutId) {
                clearTimeout(session.timeoutId);
                session.timeoutId = null;
            }
            const abortReason = session.abortReason || state.abortReason;
            const wasManuallyStopped = abortReason === 'manual';
            const wasTimedOut = abortReason === 'timeout';
            if (!isRunActive()) {
                if (session.abortReason) state.abortReason = session.abortReason;
                if (wasManuallyStopped) {
                    addLog('info', '工作流停止', getAbortMessage({ ...state, abortReason }));
                }
                for (const nid of runningNodes) {
                    const node = state.nodes.get(nid);
                    if (node) clearNodeRunning(nid, node);
                }
            }

            for (const [id, node] of state.nodes) {
                if (node.type === 'ImageSave' && (getCanonicalImageList(node, { includeResizePreview: false }).length > 0 || node.data.video?.url)) {
                    const btnSave = queryImageNodeRunControl(node, `#${id}-manual-save`);
                    const btnView = queryImageNodeRunControl(node, `#${id}-view-full`);
                    if (btnSave) btnSave.disabled = false;
                    if (btnView) btnView.disabled = getCanonicalImageList(node, { includeResizePreview: false }).length === 0;
                }
            }

            const hasNodeBranchCancellation = session.canceledBranchNodeIds.size > 0;
            const completedRun = !terminatedByError && isRunActive() && !hasNodeBranchCancellation;
            finalizeWorkflow();

            const totalDuration = ((Date.now() - totalWorkflowStartTime) / 1000).toFixed(2);

            if (terminatedByError) {
                onWorkflowFailures(getDialogFailureIds().map((failedNodeId) => {
                    const failedNode = state.nodes.get(failedNodeId);
                    return {
                        nodeId: failedNodeId,
                        nodeTitle: getNodeDisplayTitle(failedNode),
                        message: failedNode?.executionFailure?.message || '未知错误'
                    };
                }));
                dispatchWorkflowCompletionNotice({
                    toastMessage: plan.imageBatch ? `批处理结束，部分分支失败，耗时 ${totalDuration}s` : `工作流运行停止，耗时 ${totalDuration}s`,
                    toastType: 'error',
                    notificationTitle: 'CainFlow 运行出错',
                    notificationBody: plan.imageBatch ? `批处理已结束，部分分支执行失败。耗时 ${totalDuration}s` : `工作流已停止，部分节点执行失败。耗时 ${totalDuration}s`,
                    playSound: true,
                    taskbarStatus: 'failed'
                });
            } else if (completedRun) {
                await releaseWorkflowIntermediateImageResults(plan, completedNodes);
                const completedCommercePlan = plan.commerceAction === 'plan';
                dispatchWorkflowCompletionNotice(commercePartialCompletionNotice(partialCommerceResults) || {
                    toastMessage: completedCommercePlan ? '方案已生成，请检查图位。' : `工作流运行完成，总耗时 ${totalDuration}s`,
                    toastType: 'success',
                    notificationTitle: completedCommercePlan ? 'CainFlow 套图方案已生成' : 'CainFlow 运行完毕',
                    notificationBody: completedCommercePlan ? '请检查图位后确认生成。' : `所有节点执行成功，总耗时 ${totalDuration}s`,
                    playSound: true,
                    taskbarStatus: 'completed'
                });
            } else if (hasNodeBranchCancellation && isRunActive()) {
                await releaseWorkflowIntermediateImageResults(plan, completedNodes);
                dispatchWorkflowCompletionNotice({
                    toastMessage: `已跳过被取消节点的下游，其余节点已结束，耗时 ${totalDuration}s`,
                    toastType: 'info',
                    notificationTitle: 'CainFlow 分支已取消',
                    notificationBody: `已跳过被取消节点的下游，其余节点已结束。耗时 ${totalDuration}s`,
                    playSound: true
                });
            } else if (wasTimedOut) {
                dispatchWorkflowCompletionNotice({
                    toastMessage: '请求超时，生成失败',
                    toastType: 'error',
                    notificationTitle: 'CainFlow 请求超时',
                    notificationBody: `工作流因请求超时停止，耗时 ${totalDuration}s`
                });
            } else if (wasManuallyStopped) {
                dispatchWorkflowCompletionNotice({
                    toastMessage: stoppedAfterDispatch ? stoppedGenerationMessage : '已手动停止运行',
                    toastType: stoppedAfterDispatch ? 'warning' : 'info',
                    notificationTitle: 'CainFlow 已停止',
                    notificationBody: stoppedAfterDispatch ? stoppedGenerationMessage : `工作流已手动停止，耗时 ${totalDuration}s`
                });
            }
            return {
                started,
                executed,
                reason: terminatedByError
                    ? 'error'
                    : (completedRun || hasNodeBranchCancellation || wasTimedOut || wasManuallyStopped ? 'finished' : 'no-execution'),
                outcome: terminatedByError
                    ? 'failed'
                    : (wasTimedOut
                        ? 'timeout'
                        : (wasManuallyStopped
                            ? 'stopped'
                            : (hasNodeBranchCancellation ? 'cancelled' : (completedRun ? 'completed' : 'no-execution'))))
            };
        }
        } finally {
            removeExternalAbortListener?.();
            if (!startSucceeded) {
                state.isRunStarting = false;
                syncRunToolbarState();
            }
        }
    }

    return {
        runWorkflow,
        cancelRunningNode,
        runCommerceShot,
        resumeVideoNodeBranch,
        resumeImageNodeBranch,
        focusNode: (nodeId) => focusCanvasNode(nodeId)
    };
}
import { rememberWorkflowMediaOperation } from '../media/workflow-media-operation.js';
