import { recordModelDelivery } from './model-runtime.js';
import { videoParameters } from './media-input-plan.js';
import { requestMedia, checkMediaRejection, isUncertainDelivery } from './provider-access.js';
/**
 * 图片/视频异步任务执行模块。
 *
 * 这里集中处理“创建任务 -> 轮询任务 -> 恢复任务 -> 写回节点状态”的链路，
 * 避免把各供应商的异步细节继续堆在 execution-core.js 里。
 */
import { hasOriginalFileInput, originalFileRequestHeaders } from '../workflow/file-import.js';
import {
    buildDoubaoVideoRequest,
    buildOpenAiVideoRequest,
    buildUnifiedVideoRequest,
    extractAsyncImageResult,
    extractAsyncImageStatus,
    extractAsyncImageTaskId,
    extractVideoResult,
    extractVideoStatus,
    extractVideoTaskId,
    getEffectiveProtocol,
    getResolvedProviderForModel,
    getResolvedProviderIdForModel,
    resolveProviderUrl
} from './provider-request-utils.js';
import { getProtocolSnapshot } from './protocols/index.js';
import { ARK_VIDEO_PROTOCOL_ID, compileVideoProtocol, isDeclaredVideoProtocol } from './protocols/video-protocol-compiler.js';
import { buildMultipartFormData } from './protocols/multipart-transport-adapter.js';
import { getPrimaryTextInput } from './execution-data-utils.js';
import { escapeHtml } from '../../core/common-utils.js';
import { getVideoResultSource, hasDeliveredVideo } from '../media/video/video-result-persistence.js';

import { rememberMediaTask, resolveMediaTask, taskSession, taskStatus, taskDownload, saveTaskMedia, publishTask,
    submittedTasks, pendingDelivery, interruptTask } from './media-task-runtime.js';
export { rememberMediaTask, resolveMediaTask };

export function getVideoRequestTimeoutSeconds(state = {}) {
    if (state.videoRequestTimeoutEnabled !== true) return 0;
    const configuredSeconds = parseInt(state.videoRequestTimeoutSeconds, 10);
    return Number.isFinite(configuredSeconds) && configuredSeconds >= 1 ? configuredSeconds : 1800;
}

export function getNodeRunTimeoutSeconds(node = {}, state = {}) {
    if (node.type === 'VideoGenerate') return getVideoRequestTimeoutSeconds(state);
    if (node.type === 'ArkInference') {
        const modelId = node.apiConfigId || node.data?.apiConfigId;
        const model = state.models?.find((item) => item.id === modelId);
        if (model?.protocol === 'ark-audio' || model?.protocol === 'ark-3d') return getVideoRequestTimeoutSeconds(state);
    }
    if (state.requestTimeoutEnabled !== true) return 0;
    const configuredSeconds = parseInt(state.requestTimeoutSeconds, 10);
    return Number.isFinite(configuredSeconds) && configuredSeconds >= 1 ? configuredSeconds : 60;
}

export function getVideoPollingBudget({
    timeoutSeconds,
    nodeStartedAt,
    now = Date.now(),
    intervalMs
} = {}) {
    const seconds = Number(timeoutSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return { remainingMs: Infinity, maxAttempts: Infinity };
    }

    const startedAt = Number(nodeStartedAt);
    const effectiveStartedAt = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : now;
    const remainingMs = Math.max(0, (effectiveStartedAt + seconds * 1000) - now);
    return {
        remainingMs,
        maxAttempts: remainingMs > 0 ? Math.ceil(remainingMs / Math.max(1, Number(intervalMs) || 10000)) : 0
    };
}

export function videoTimeoutMinutesToSeconds(value) {
    const minutes = parseInt(value, 10);
    return Number.isFinite(minutes) && minutes >= 1 ? minutes * 60 : 0;
}

export function formatVideoPollingStatus({
    videoId = '', supplierStatus = '', attempt = 0, maxAttempts = 0, elapsedMs = 0
} = {}) {
    const normalizedStatus = String(supplierStatus || '').trim().toLowerCase();
    const statusLabel = normalizedStatus === 'queued'
        ? '排队中'
        : (normalizedStatus === 'processing' || normalizedStatus === 'running' ? '生成中' : (normalizedStatus || '等待供应商更新'));
    const elapsedSeconds = Math.max(0, Math.floor(Number(elapsedMs || 0) / 1000));
    const minutes = Math.floor(elapsedSeconds / 60);
    const seconds = elapsedSeconds % 60;
    const elapsedLabel = minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`;
    const attemptLimit = Number.isFinite(maxAttempts) ? maxAttempts : '∞';
    return `轮询中：任务 ${videoId}，供应商状态：${statusLabel}；已查询 ${attempt}/${attemptLimit} 次，已等待 ${elapsedLabel}`;
}

export function createAsyncMediaExecutionApi({
    state,
    documentRef = document,
    windowRef = window,
    fetchRef = fetch,
    addLog,
    recordNodeRequest = () => {},
    getProxyHeaders,
    classifyProviderError,
    logRequestToPanel,
    formatProxyErrorMessage,
    parseJsonResponseOrThrow,
    recoverImageResultFromFailedResponse = async () => null,
    buildProviderErrorContext,
    applyUserFacingError,
    downloadGeneratedImage,
    downloadGeneratedVideo,
    blobToDataUrl,
    commitImageGenerateOutputs,
    renderNodeApiGenerationProgress,
    incrementNodeApiGenerationProgress,
    completeNodeApiGenerationProgress,
    saveImageGenerationHistoryEntry,
    saveVideoGenerationHistoryEntry = async () => {},
    persistVideoGenerationResults = async () => [],
    getNodeGenerationDurationSeconds,
    getImageHistorySidebarActive = () => false,
    renderHistoryList,
    refreshDependentImageResizePreviews,
    connectionProjection = null,
    scheduleSave = () => {},
    onNodeResultUpdated = () => {},
    requestNodeFit = () => {}
}) {
    function recordProviderNodeRequest(node, apiCfg, modelCfg, url, responseOrOptions = {}, options = {}) {
        const response = responseOrOptions && typeof responseOrOptions === 'object' && 'ok' in responseOrOptions
            ? responseOrOptions
            : null;
        const finalOptions = response ? options : responseOrOptions;
        recordNodeRequest({
            nodeId: node?.id || '',
            nodeType: node?.type || finalOptions?.nodeType || '',
            providerId: apiCfg?.id || '',
            providerName: apiCfg?.name || apiCfg?.id || '',
            modelName: modelCfg?.name || modelCfg?.modelId || '',
            modelId: modelCfg?.id || '',
            url,
            status: response ? response.status : finalOptions?.status,
            success: response ? response.ok : finalOptions?.success === true
        });
    }

    function createProviderRequestOutcomeRecorder(node, apiCfg, modelCfg, url, options = {}) {
        let recorded = false;
        return (success, extra = {}) => {
            if (recorded) return;
            recorded = true;
            recordProviderNodeRequest(node, apiCfg, modelCfg, url, {
                ...options,
                ...extra,
                success: success === true
            });
        };
    }

    async function runTrackedProviderRequest(node, apiCfg, modelCfg, url, requestFn, options = {}) {
        const recordOutcome = createProviderRequestOutcomeRecorder(node, apiCfg, modelCfg, url, options);
        try {
            const result = await requestFn();
            recordOutcome(true);
            return result;
        } catch (error) {
            const status = Number(error?.serverResponse?.status);
            recordOutcome(false, {
                status: Number.isFinite(status) ? status : undefined
            });
            throw error;
        }
    }

    function updateVideoGenerationStatus(nodeId, text, stateName = 'progress') {
        const statusEl = documentRef.getElementById(`${nodeId}-video-status`);
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.className = `video-generation-status video-generation-status-${stateName}`;
        requestNodeFit(nodeId);
    }

    function updateAsyncImageGenerationStatus(nodeId, text, stateName = 'progress') {
        const statusEl = documentRef.getElementById(`${nodeId}-image-async-status`);
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.className = `video-generation-status video-generation-status-${stateName}`;
        requestNodeFit(nodeId);
    }

    function classifyVideoUrlForLog(videoUrl = '') {
        const value = String(videoUrl || '').trim();
        if (!value) return { kind: 'empty', label: '空链接' };
        try {
            const parsed = new URL(value, windowRef.location?.href || 'http://localhost');
            const host = String(parsed.hostname || '').toLowerCase();
            const query = String(parsed.search || '');
            const isSigned = query.includes('Signature=') || query.includes('Expires=')
                || query.includes('response-content-disposition=')
                || host.includes('flow-content.google')
                || host.includes('storage.googleapis.com');
            return {
                kind: isSigned ? 'signed-video-direct' : 'normal-video-url',
                label: isSigned ? '签名视频直链' : '普通视频链接'
            };
        } catch (_) {
            return { kind: 'unknown-video-url', label: '未知视频链接' };
        }
    }

    function commitVideoGenerateOutputs(node, payload = {}) {
        node.data = node.data || {};
        const previousRecoverableTask = node.data.videoUrl ? '' : node.data.videoId;
        if (Object.prototype.hasOwnProperty.call(payload, 'videoId')) node.data.videoId = payload.videoId || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'videoUrl')) node.data.videoUrl = payload.videoUrl || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'videoAssetKey')) node.data.videoAssetKey = payload.videoAssetKey || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'status')) node.data.videoStatus = payload.status || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'statusText')) node.data.videoStatusText = payload.statusText || '';
        if (Object.hasOwn(payload, 'prompt') && !hasOriginalFileInput(node, state)) node.data.prompt = payload.prompt || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'createHttpStatus')) node.data.videoCreateHttpStatus = payload.createHttpStatus || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'createStatus')) node.data.videoCreateStatus = payload.createStatus || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'statusUpdateTime')) node.data.videoStatusUpdateTime = payload.statusUpdateTime || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'enhancedPrompt')) node.data.videoEnhancedPrompt = payload.enhancedPrompt || '';

        const videoId = node.data.videoId || '';
        const videoUrl = node.data.videoUrl || '';
        const status = node.data.videoStatus || '';
        const prompt = node.data.prompt || '';
        if (videoUrl) {
            node.data.video = {
                id: videoId,
                url: videoUrl,
                assetKey: node.data.videoAssetKey || '',
                status,
                prompt
            };
        } else {
            delete node.data.video;
        }

        const resumeIdInput = documentRef.getElementById(`${node.id}-resume-video-id`);
        if (resumeIdInput) resumeIdInput.value = videoId;
        const resumeBtn = documentRef.getElementById(`${node.id}-resume-video`);
        if (resumeBtn) resumeBtn.disabled = !String(videoId || '').trim();
        if (videoId && !videoUrl && videoId !== previousRecoverableTask) {
            const recovery = documentRef.getElementById(`${node.id}-video-recovery`);
            if (recovery) recovery.open = true;
        }
    }

    function stripVideoHistoryPayload(result = {}) {
        const { videoBlob, ...safeResult } = result || {};
        return safeResult;
    }

    function downloadTaskVideo(node, url, apiCfg, modelCfg, signal) {
        return downloadGeneratedVideo(url, {
            signal, provider: apiCfg, executionId: node.data?.mediaTaskBinding?.executionId,
            selectedProtocol: modelCfg?.providerModelId ? modelCfg.protocolId : undefined
        });
    }

    async function saveVideoGenerationToHistory(node, result, modelCfg, signal, apiCfg) {
        if (!result?.videoUrl) throw Object.assign(new Error('视频任务已完成，但未返回可获取的视频。请使用原任务恢复。'), { deliveryStage: 'acquire' });
        let videoBlob = null;
        try {
            videoBlob = await saveTaskMedia(node, (downloadSignal = signal) => result.videoBlob instanceof Blob
                ? result.videoBlob
                : downloadTaskVideo(node, result.videoUrl, apiCfg, modelCfg, downloadSignal),
            videoBlob => saveVideoGenerationHistoryEntry({
                nodeId: node.id,
                video: videoBlob,
                videoBlob,
                videoUrl: result.videoUrl,
                videoId: result.videoId || '',
                videoMimeType: videoBlob?.type || 'video/mp4',
                videoSizeBytes: videoBlob?.size || 0,
                prompt: result.prompt || node.data?.prompt || '',
                model: modelCfg?.name || '',
                generationDurationSeconds: getNodeGenerationDurationSeconds(node)
            }), signal, result);
            addLog('info', '视频自动保存完成', '视频结果已写入本地保存目录。', {
                nodeId: node.id,
                model: modelCfg?.name || '',
                videoId: result.videoId || '',
                videoUrl: result.videoUrl,
                videoSizeBytes: videoBlob?.size || 0
            });
            if (getImageHistorySidebarActive()) renderHistoryList();
            return videoBlob;
        } catch (error) {
            addLog('warning', '视频本地保存失败', '视频下载或写入保存目录失败，本轮未完成。', {
                nodeId: node.id,
                model: modelCfg?.name || '',
                videoId: result?.videoId || '',
                videoUrl: result?.videoUrl || '',
                error: error?.message || String(error)
            });
            throw error;
        }
    }

    function commitAsyncImageTaskState(node, payload = {}) {
        node.data = node.data || {};
        if (Object.prototype.hasOwnProperty.call(payload, 'imageTaskId')) node.data.imageTaskId = payload.imageTaskId || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'imageTaskStatus')) node.data.imageTaskStatus = payload.imageTaskStatus || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'imageTaskStatusText')) node.data.imageTaskStatusText = payload.imageTaskStatusText || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'imageTaskUrl')) node.data.imageTaskUrl = payload.imageTaskUrl || '';
        if (Object.hasOwn(payload, 'prompt') && !hasOriginalFileInput(node, state)) node.data.prompt = payload.prompt || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'createHttpStatus')) node.data.imageTaskCreateHttpStatus = payload.createHttpStatus || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'createStatus')) node.data.imageTaskCreateStatus = payload.createStatus || '';
        if (Object.prototype.hasOwnProperty.call(payload, 'progress')) node.data.imageTaskProgress = payload.progress === undefined || payload.progress === null ? '' : String(payload.progress);

        const taskId = node.data.imageTaskId || '';
        const resumeIdInput = documentRef.getElementById(`${node.id}-resume-image-id`);
        if (resumeIdInput) resumeIdInput.value = taskId;
        const resumeBtn = documentRef.getElementById(`${node.id}-resume-image`);
        if (resumeBtn) resumeBtn.disabled = !String(taskId || '').trim();
    }

    function getVideoCreateResponseSummary(result = {}, fallbackVideoId = '') {
        const videoId = String(result?.id || result?.data?.id || fallbackVideoId || '').trim();
        const status = String(result?.status || result?.data?.status || '').trim();
        const statusUpdateTime = String(result?.status_update_time || result?.data?.status_update_time || '').trim();
        const enhancedPrompt = String(result?.enhanced_prompt || result?.data?.enhanced_prompt || '').trim();
        return {
            videoId,
            status,
            statusUpdateTime,
            enhancedPrompt
        };
    }

    function buildVideoCreateResponseHtml({
        httpStatus = '',
        videoId = '',
        status = '',
        statusUpdateTime = '',
        enhancedPrompt = ''
    } = {}) {
        const lines = [];
        if (httpStatus !== '') lines.push(`<div><strong>HTTP 状态：</strong>${escapeHtml(String(httpStatus))}</div>`);
        if (videoId) lines.push(`<div><strong>任务 ID：</strong>${escapeHtml(videoId)}</div>`);
        if (status) lines.push(`<div><strong>创建状态：</strong>${escapeHtml(status)}</div>`);
        if (statusUpdateTime) lines.push(`<div><strong>状态更新时间：</strong>${escapeHtml(statusUpdateTime)}</div>`);
        if (enhancedPrompt) lines.push(`<div><strong>增强提示词：</strong>${escapeHtml(enhancedPrompt)}</div>`);
        if (!lines.length) {
            return '<div class="chat-response-placeholder">任务已创建，等待服务器返回更多信息...</div>';
        }
        return `<div><strong>视频创建响应</strong></div>${lines.join('')}<div style="margin-top:6px;color:var(--text-dim);">创建完成后将继续自动轮询视频状态。</div>`;
    }

    function getVideoProxyHeaders(url, method, extraHeaders = {}) {
        return getProxyHeaders(url, method, {
            ...extraHeaders,
            'x-proxy-timeout': String(getVideoRequestTimeoutSeconds(state))
        });
    }

    async function buildVideoRequestPayload(protocolPlan, requestBody) {
        if (!protocolPlan || protocolPlan.create.encoding !== 'multipart') {
            return JSON.stringify(requestBody);
        }
        return buildMultipartFormData(protocolPlan.create.fields);
    }

    function compileDeclaredVideoPlan(apiCfg, modelCfg, protocol, parameters = {}, inputs = {}, queryOnly = false) {
        if (modelCfg?.providerModelId) return null;
        const declarativeProtocol = getProtocolSnapshot(protocol);
        if (!isDeclaredVideoProtocol(declarativeProtocol)) return null;
        return compileVideoProtocol({
            protocol: declarativeProtocol,
            endpoint: apiCfg.endpoint,
            autoComplete: apiCfg.autoComplete,
            modelId: modelCfg.modelId,
            parameters,
            inputs,
            apiKey: apiCfg.modelAccess === undefined ? apiCfg.apikey : '',
            queryOnly
        });
    }

    async function pollVideoGeneration({
        node,
        apiCfg,
        modelCfg,
        protocol,
        videoId,
        signal,
        prompt,
        protocolPlan = null,
        projectUpdates = true
    }) {
        const intervalMs = 10000;
        const nodeStartedAt = Number.isFinite(node?.runStartedAt) && node.runStartedAt > 0
            ? node.runStartedAt
            : Date.now();
        const pollingBudget = getVideoPollingBudget({
            timeoutSeconds: getVideoRequestTimeoutSeconds(state),
            nodeStartedAt,
            intervalMs
        });
        const maxAttempts = pollingBudget.maxAttempts;
        const max404Retries = 5;
        if (maxAttempts === 0) throw videoPollTimeout();
        const polling = taskSession(node, modelCfg, apiCfg, signal, intervalMs, maxAttempts, pollingBudget.remainingMs);

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (signal?.aborted) {
                const abortError = new Error('Node run aborted');
                abortError.name = 'AbortError';
                throw abortError;
            }

            const url = protocolPlan ? protocolPlan.queryUrl(videoId) : resolveProviderUrl(apiCfg, modelCfg, 'video', {
                action: 'query',
                videoId
            });
            const requestBody = null;
            const headers = apiCfg.modelAccess !== undefined ? {} : getVideoProxyHeaders(url, 'GET', {
                ...originalFileRequestHeaders(node, state),
                ...(protocolPlan?.create.headers || { Authorization: `Bearer ${apiCfg.apikey}` }),
                Accept: 'application/json',
                ...(protocolPlan ? {} : { 'Content-Type': 'application/json' })
            });

            logRequestToPanel(
                `视频轮询请求: ${modelCfg.name} (${attempt}/${maxAttempts})`,
                url,
                {
                    method: 'GET',
                    query: { id: videoId },
                    pollAttempt: attempt,
                    pollIntervalMs: intervalMs
                },
                {
                    nodeType: 'VideoGenerate',
                    providerType: protocol,
                    videoId,
                    pollAttempt: attempt
                }
            );

            const pollResult = await runTrackedProviderRequest(node, apiCfg, modelCfg, url, async () => {
                const response = await polling.query(({ signal }) => requestMedia(fetchRef, apiCfg, url, 'poll', {
                    executionId: node.data?.mediaTaskBinding?.executionId,
                    selectedProtocol: modelCfg?.providerModelId ? modelCfg.protocolId : undefined, method: 'POST', headers, signal
                }));

                if (!response.ok) {
                    const t = await response.text();
                    checkMediaRejection(modelCfg, response, t);
                    addLog('warning', `视频轮询响应: ${modelCfg.name} (${attempt}/${maxAttempts})`, `服务器返回错误状态 ${response.status}`, {
                        url,
                        method: 'GET',
                        status: response.status,
                        videoId,
                        pollAttempt: attempt,
                        body: t
                    });
                    const errorContext = buildProviderErrorContext(apiCfg, modelCfg, url);
                    const err = new Error(formatProxyErrorMessage(response.status, t, '视频状态查询失败', errorContext));
                    err.serverResponse = {
                        url,
                        requestBody,
                        status: response.status,
                        body: t
                    };
                    applyUserFacingError(err, classifyProviderError(response.status, t, errorContext));
                    throw err;
                }

                const result = await parseJsonResponseOrThrow(response, {
                    apiCfg,
                    modelCfg,
                    url,
                    requestBody
                });
                addLog('info', `视频轮询响应: ${modelCfg.name} (${attempt}/${maxAttempts})`, '已收到服务器返回', {
                    url,
                    method: 'GET',
                    status: response.status,
                    videoId,
                    pollAttempt: attempt,
                    responseBody: result
                });
                return { result, statusCode: response.status };
            }, { nodeType: 'VideoGenerate' }).catch(async (error) => {
                if (protocol === 'veo-unified' && Number(error?.serverResponse?.status) === 404 && attempt < Math.min(maxAttempts, max404Retries)) {
                    return null;
                }
                throw error;
            });
            if (!pollResult) continue;
            const { result } = pollResult;
            const returnedId = modelCfg.providerModelId && extractVideoTaskId(result, protocol);
            if (returnedId && returnedId !== videoId) throw new Error('视频查询返回的任务 ID 与原任务不匹配。');
            const status = protocolPlan ? protocolPlan.parseStatus(result) : extractVideoStatus(result, protocol);
            taskStatus(node, status);
            const extracted = protocolPlan
                ? { url: protocolPlan.parseResultUrl(result), revisedPrompt: '' }
                : extractVideoResult(result, protocol);
            const videoUrlMeta = classifyVideoUrlForLog(extracted.url);

            const pollingStatus = formatVideoPollingStatus({
                videoId,
                supplierStatus: status,
                attempt,
                maxAttempts,
                elapsedMs: Date.now() - nodeStartedAt
            });
            if (projectUpdates) {
                commitVideoGenerateOutputs(node, { videoId, status, statusText: pollingStatus, prompt });
                updateVideoGenerationStatus(node.id, pollingStatus, 'progress');
                scheduleSave();
                onNodeResultUpdated(node.id);
            }

            const completedStatuses = protocolPlan?.asyncTask?.completedStatuses || ['completed', 'succeeded', 'success'];
            const failedStatuses = protocolPlan?.asyncTask?.failedStatuses || ['failed', 'error', 'cancelled', 'canceled'];
            if (failedStatuses.includes(status)) {
                const detail = protocol === ARK_VIDEO_PROTOCOL_ID ? String(result?.error?.message || '').trim() : '';
                throw new Error(`视频生成失败，当前状态：${status}${detail ? `。${detail}` : ''}`);
            }
            if (completedStatuses.includes(status) || (!modelCfg.providerModelId && extracted.url)) {
                let finalUrl = extracted.url;
                if (protocol === ARK_VIDEO_PROTOCOL_ID && !finalUrl) throw new Error('方舟视频任务已完成，但未返回视频下载链接。');
                if (finalUrl) {
                    addLog('info', `视频结果链接: ${modelCfg.name} (${attempt}/${maxAttempts})`, `已识别为${videoUrlMeta.label}`, {
                        videoId,
                        videoUrl: finalUrl,
                        videoUrlType: videoUrlMeta.kind,
                        videoUrlLabel: videoUrlMeta.label
                    });
                }
                if (protocol === 'veo-openai' && !finalUrl) {
                    const downloadUrl = resolveProviderUrl(apiCfg, modelCfg, 'video', {
                        action: 'download',
                        videoId
                    });
                    const blob = await taskDownload(node, (downloadSignal = signal) =>
                        downloadTaskVideo(node, downloadUrl, apiCfg, modelCfg, downloadSignal));
                    finalUrl = URL.createObjectURL(blob);
                    return {
                        videoId,
                        videoUrl: finalUrl,
                        videoBlob: blob,
                        status,
                        statusText: `视频生成完成（任务 ${videoId}）`,
                        prompt,
                        statusUpdateTime: String(result?.status_update_time || result?.data?.status_update_time || '').trim()
                    };
                }
                return {
                    videoId,
                    videoUrl: finalUrl,
                    status,
                    statusText: `视频生成完成（任务 ${videoId}）`,
                    prompt,
                    statusUpdateTime: String(result?.status_update_time || result?.data?.status_update_time || '').trim()
                };
            }

        }

        throw videoPollTimeout();
    }

    function videoPollTimeout() {
        return Object.assign(new Error('视频生成轮询超时，远程任务可能仍在执行并计费。请使用原任务恢复。'), { failureCategory: 'timeout' });
    }

    async function pollAsyncImageGeneration({
        node,
        apiCfg,
        modelCfg,
        imageTaskId,
        signal,
        prompt
    }) {
        const maxAttempts = 180;
        const intervalMs = 5000;
        const protocol = 'newapi-image-async';
        const polling = taskSession(node, modelCfg, apiCfg, signal, intervalMs, maxAttempts);

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (signal?.aborted) {
                const abortError = new Error('Node run aborted');
                abortError.name = 'AbortError';
                throw abortError;
            }

            const url = resolveProviderUrl(apiCfg, modelCfg, 'image', {
                action: 'query',
                imageTaskId
            });
            const headers = apiCfg.modelAccess !== undefined ? {} : getProxyHeaders(url, 'GET', {
                ...originalFileRequestHeaders(node, state),
                Authorization: `Bearer ${apiCfg.apikey}`,
                Accept: 'application/json',
                'Content-Type': 'application/json'
            });

            logRequestToPanel(
                `图片异步轮询请求: ${modelCfg.name} (${attempt}/${maxAttempts})`,
                url,
                {
                    method: 'GET',
                    taskId: imageTaskId,
                    pollAttempt: attempt,
                    pollIntervalMs: intervalMs
                },
                {
                    nodeType: 'ImageGenerate',
                    providerType: protocol,
                    imageTaskId,
                    pollAttempt: attempt
                }
            );

            const result = await runTrackedProviderRequest(node, apiCfg, modelCfg, url, async () => {
                const response = await polling.query(({ signal }) => requestMedia(fetchRef, apiCfg, url, 'poll', {
                    executionId: node.data?.mediaTaskBinding?.executionId,
                    selectedProtocol: modelCfg?.providerModelId ? modelCfg.protocolId : undefined, method: 'POST', headers, signal
                }));

                if (!response.ok) {
                    const t = await response.text();
                    checkMediaRejection(modelCfg, response, t);
                    const recoveredResult = await recoverImageResultFromFailedResponse(t, response.headers.get('content-type') || '', {
                        apiCfg,
                        modelCfg,
                        url,
                        requestBody: null,
                        status: response.status
                    });
                    if (recoveredResult?.recoveredImage?.dataUrl) {
                        return {
                            imageTaskId,
                            imageData: recoveredResult.recoveredImage.dataUrl,
                            status: 'completed',
                            progress: 100,
                            statusText: `图片生成完成（任务 ${imageTaskId}，已从失败响应恢复）`,
                            prompt,
                            recovered: true,
                            recoverySource: recoveredResult.recoveredImage.source || 'backend'
                        };
                    }
                    addLog('warning', `图片异步轮询响应: ${modelCfg.name} (${attempt}/${maxAttempts})`, `服务器返回错误状态 ${response.status}`, {
                        url,
                        method: 'GET',
                        status: response.status,
                        imageTaskId,
                        pollAttempt: attempt,
                        body: t
                    });
                    const errorContext = buildProviderErrorContext(apiCfg, modelCfg, url);
                    const err = new Error(formatProxyErrorMessage(response.status, t, '图片异步状态查询失败', errorContext));
                    err.serverResponse = {
                        url,
                        requestBody: null,
                        status: response.status,
                        body: t
                    };
                    applyUserFacingError(err, classifyProviderError(response.status, t, errorContext));
                    throw err;
                }

                return parseJsonResponseOrThrow(response, {
                    apiCfg,
                    modelCfg,
                    url,
                    requestBody: null
                });
            }, { nodeType: 'ImageGenerate' });
            if (result?.imageData) return result;
            addLog('info', `图片异步轮询响应: ${modelCfg.name} (${attempt}/${maxAttempts})`, '已收到服务器返回', {
                url,
                method: 'GET',
                imageTaskId,
                pollAttempt: attempt,
                responseBody: result
            });

            const status = extractAsyncImageStatus(result);
            taskStatus(node, status);
            const extracted = extractAsyncImageResult(result);
            const progress = result?.progress ?? result?.data?.progress ?? '';

            if (status === 'completed' || status === 'succeeded' || status === 'success' || extracted.url) {
                if (!extracted.url) {
                    throw new Error('图片异步任务已完成，但接口没有返回图片链接');
                }
                addLog('info', `图片异步结果链接: ${modelCfg.name}`, '已获取图片直链', {
                    imageTaskId,
                    imageUrl: extracted.url,
                    status
                });
                return {
                    imageTaskId,
                    imageUrl: extracted.url,
                    status: status || 'completed',
                    progress,
                    statusText: `图片生成完成（任务 ${imageTaskId}）`,
                    prompt
                };
            }

            if (status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled') {
                const message = result?.error?.message || result?.error || result?.data?.error?.message || '';
                throw new Error(`图片异步生成失败，当前状态：${status || 'unknown'}${message ? `，原因：${message}` : ''}`);
            }

        }

        throw new Error('图片异步生成轮询超时，请稍后使用任务 ID 恢复进度');
    }

    async function finalizeAsyncImageGeneration(node, finalResult, signal, { collectOnly = false, apiCfg, owner = node } = {}) {
        const imageData = await saveTaskMedia(owner, async () => finalResult.imageData ||
            blobToDataUrl(await downloadGeneratedImage(finalResult.imageUrl, signal, apiCfg, owner.data?.mediaTaskBinding?.executionId)),
        image => saveImageGenerationHistoryEntry({
            nodeId: node.id, image, prompt: finalResult.prompt || node.data?.prompt || '',
            model: finalResult.modelName || '', generationDurationSeconds: getNodeGenerationDurationSeconds(node)
        }), signal, finalResult);
        if (finalResult.recovered) {
            addLog('warning', '图片异步响应兜底恢复成功', '图片异步任务返回失败状态，但后端恢复模块已从响应中提取出图片。', {
                nodeId: node.id,
                imageTaskId: finalResult.imageTaskId,
                recoverySource: finalResult.recoverySource || 'backend'
            });
        }
        if (collectOnly) signal?.throwIfAborted();
        if (collectOnly) return imageData;
        commitImageGenerateOutputs(node, [imageData], finalResult.prompt || node.data?.prompt || '');
        commitAsyncImageTaskState(node, {
            imageTaskId: finalResult.imageTaskId,
            imageTaskStatus: finalResult.status || 'completed',
            imageTaskStatusText: finalResult.statusText || `图片生成完成（任务 ${finalResult.imageTaskId}）`,
            imageTaskUrl: finalResult.imageUrl || '',
            prompt: finalResult.prompt || node.data?.prompt || '',
            progress: finalResult.progress
        });
        publishTask(owner);
        await refreshDependentImageResizePreviews(node.id);
        if (getImageHistorySidebarActive()) renderHistoryList();
        connectionProjection?.nodeGeometryChanged(node.id);
        return imageData;
    }

    async function runAsyncImageGeneration({
        node,
        signal,
        apiCfg,
        modelCfg,
        requestPlan,
        prompt,
        generationCount,
        concurrentRequestStatus = null,
        collectOnly = false
    }) {
        const id = node.id;
        const { protocol, url } = requestPlan;
        const responseArea = documentRef.getElementById(`${id}-image-async-response`);
        const executionId = node.activeMediaOperationId || crypto.randomUUID();
        const results = [];
        const offset = concurrentRequestStatus?.requestOffset ?? 0;
        const aggregate = concurrentRequestStatus?.total > generationCount;
        if (!collectOnly) {
            renderNodeApiGenerationProgress(node, { current: 0, total: generationCount });
            updateAsyncImageGenerationStatus(id, '创建中：正在提交图片异步任务...', 'progress');
            if (responseArea) responseArea.innerHTML = '<div class="chat-response-placeholder">正在提交图片异步任务...</div>';
        }

        for (let index = 0; index < generationCount; index += 1) {
            let task;
            let taskNode;
            try {
                concurrentRequestStatus?.markRequestStatus?.(index, 'running');
                const requestBody = requestPlan.buildBody();
                const headers = apiCfg.modelAccess !== undefined ? {} : getProxyHeaders(url, 'POST', {
                    ...originalFileRequestHeaders(node, state),
                    Authorization: `Bearer ${apiCfg.apikey}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json'
                });

                logRequestToPanel(
                    generationCount > 1 ? `图片异步请求发送: ${modelCfg.name} (${index + 1}/${generationCount})` : `图片异步请求发送: ${modelCfg.name}`,
                    url,
                    requestBody,
                    {
                        nodeId: id,
                        nodeType: 'TextToImage',
                        providerType: protocol
                    }
                );

                const createResponseContext = {
                    apiCfg,
                    modelCfg,
                    url,
                    requestBody
                };
                const createResultPayload = await runTrackedProviderRequest(node, apiCfg, modelCfg, url, async () => {
                    const response = await requestMedia(fetchRef, apiCfg, url, 'create', {
                        executionId,
                        selectedProtocol: modelCfg?.providerModelId ? modelCfg.protocolId : undefined, method: 'POST',
                        headers,
                        body: JSON.stringify(requestBody),
                        signal
                    });

                    if (!response.ok) {
                        const t = await response.text();
                        checkMediaRejection(modelCfg, response, t);
                        const recoveredResult = await recoverImageResultFromFailedResponse(t, response.headers.get('content-type') || '', {
                            apiCfg,
                            modelCfg,
                            url,
                            requestBody,
                            status: response.status
                        });
                        if (recoveredResult?.recoveredImage?.dataUrl) {
                            return {
                                recoveredImage: recoveredResult.recoveredImage,
                                responseStatus: response.status
                            };
                        }
                        const errorContext = buildProviderErrorContext(apiCfg, modelCfg, url);
                        const err = new Error(formatProxyErrorMessage(response.status, t, '图片异步任务创建失败', errorContext));
                        err.serverResponse = {
                            url,
                            requestBody,
                            status: response.status,
                            body: t
                        };
                        applyUserFacingError(err, classifyProviderError(response.status, t, errorContext));
                        throw err;
                    }

                    const createResult = await parseJsonResponseOrThrow(response, createResponseContext);
                    const imageTaskId = extractAsyncImageTaskId(createResult);
                    if (!imageTaskId) throw new Error('图片异步任务创建成功，但接口没有返回任务 ID');
                    return {
                        createResult,
                        imageTaskId,
                        responseStatus: response.status
                    };
                }, { nodeType: 'ImageGenerate' });
                if (createResultPayload.recoveredImage?.dataUrl) {
                    // A result recovered directly from a failed create must not use a previous job.
                    const imageData = await finalizeAsyncImageGeneration(node, {
                        imageTaskId: `recovered:${Date.now()}`,
                        imageData: createResultPayload.recoveredImage.dataUrl,
                        status: 'completed',
                        progress: 100,
                        statusText: '图片生成完成（已从失败响应恢复）',
                        prompt,
                        recovered: true,
                        recoverySource: createResultPayload.recoveredImage.source || 'backend',
                        modelName: modelCfg.name
                    }, signal, { collectOnly: collectOnly || aggregate, owner: { ...node, data: {} } });
                    if (collectOnly) return { image: imageData, images: [imageData], prompt };
                    results.push({
                        imageTaskId: createResultPayload.recoveredImage.id || `recovered:${Date.now()}`,
                        imageUrl: '',
                        imageData,
                        status: 'completed'
                    });
                    incrementNodeApiGenerationProgress(node, 1, {
                        current: results.length,
                        total: generationCount
                    });
                    concurrentRequestStatus?.markRequestStatus?.(index, 'success', null, imageData);
                    continue;
                }
                const { createResult, imageTaskId, responseStatus } = createResultPayload;

                task = rememberMediaTask(node, imageTaskId, modelCfg, apiCfg, offset + index, executionId);
                // Keep the checkpoint on the visible node, but never let a sibling's
                // acknowledgement replace this member's poll session or delivery cache.
                taskNode = { ...node, data: { ...node.data, mediaTaskBinding: task } };
                if (collectOnly) {
                    node.data.imageTaskId = imageTaskId;
                    onNodeResultUpdated(id);
                    scheduleSave();
                } else {
                    const createStatus = extractAsyncImageStatus(createResult) || 'submitted';
                    const createProgress = createResult?.progress ?? createResult?.data?.progress ?? '';
                    commitAsyncImageTaskState(node, {
                        imageTaskId,
                        imageTaskStatus: createStatus,
                        imageTaskStatusText: `创建中：任务 ${imageTaskId} 已创建，等待轮询`,
                        imageTaskUrl: '',
                        prompt,
                        createHttpStatus: responseStatus,
                        createStatus,
                        progress: createProgress
                    });

                    if (responseArea) responseArea.innerHTML = `
                        <div><strong>图片异步创建响应</strong></div>
                        <div>HTTP 状态：${escapeHtml(String(responseStatus))}</div>
                        <div>任务 ID：${escapeHtml(imageTaskId)}</div>
                        <div>创建状态：${escapeHtml(createStatus)}</div>
                        ${createProgress !== '' ? `<div>进度：${escapeHtml(String(createProgress))}</div>` : ''}
                        <div style="margin-top:6px;color:var(--text-dim);">创建完成后将继续自动轮询图片状态。</div>
                    `;
                    onNodeResultUpdated(id);
                    scheduleSave();
                    updateAsyncImageGenerationStatus(
                        id,
                        generationCount > 1
                            ? `轮询中：第 ${index + 1}/${generationCount} 个任务已创建，正在检查状态`
                            : `轮询中：任务 ${imageTaskId} 已创建，正在检查状态`,
                        'progress'
                    );
                }

                const finalResult = await pollAsyncImageGeneration({
                    node: taskNode,
                    apiCfg,
                    modelCfg,
                    imageTaskId,
                    signal,
                    prompt
                });
                const imageData = await finalizeAsyncImageGeneration(node, {
                    ...finalResult,
                    modelName: modelCfg.name
                }, signal, { collectOnly: collectOnly || aggregate, apiCfg, owner: taskNode });
                if (aggregate && node.data.mediaTaskBinding === task) commitAsyncImageTaskState(node, {
                    imageTaskId, imageTaskStatus: finalResult.status, imageTaskStatusText: finalResult.statusText,
                    imageTaskUrl: finalResult.imageUrl, progress: finalResult.progress
                });
                if (collectOnly) return { image: imageData, images: [imageData], prompt };
                results.push({
                    imageData,
                    imageUrl: finalResult.imageUrl,
                    imageTaskId,
                    status: finalResult.status
                });
                incrementNodeApiGenerationProgress(node, 1, { current: index + 1, total: generationCount });
                concurrentRequestStatus?.markRequestStatus?.(index, 'success', null, imageData);
            } catch (error) {
                if (task) {
                    interruptTask(node.data.mediaTaskBinding === task ? node : taskNode, task);
                    onNodeResultUpdated(node.id);
                    scheduleSave();
                }
                if (!collectOnly) concurrentRequestStatus?.markRequestStatus?.(index, signal?.aborted ? 'canceled' : 'failed', error);
                throw error;
            }
        }

        const completedImages = results.map((result) => result.imageData).filter(Boolean);
        if (aggregate) return { image: completedImages.at(-1), images: completedImages };
        commitImageGenerateOutputs(node, completedImages, prompt);
        const lastResult = results[results.length - 1] || {};
        commitAsyncImageTaskState(node, {
            imageTaskId: lastResult.imageTaskId || node.data?.imageTaskId || '',
            imageTaskStatus: lastResult.status || 'completed',
            imageTaskStatusText: generationCount > 1 ? `已完成：${generationCount} 张图片都已生成完成` : '已完成：图片生成成功',
            imageTaskUrl: lastResult.imageUrl || '',
            prompt
        });
        node.isSucceeded = true;
        completeNodeApiGenerationProgress(node, { current: generationCount, total: generationCount });
        updateAsyncImageGenerationStatus(id, generationCount > 1 ? `已完成：${generationCount} 张图片都已生成完成` : '已完成：图片生成成功', 'success');
        if (responseArea) {
            responseArea.innerHTML = results.map((result, index) => {
                const linkHtml = result.imageUrl
                    ? `<a href="${escapeHtml(result.imageUrl)}" target="_blank" rel="noreferrer">打开图片 ${index + 1}</a>`
                    : '图片地址待供应商提供';
                return `<div><strong>第 ${index + 1} 个结果</strong></div><div>${linkHtml}</div><div style="margin-top:4px;color:var(--text-dim);">任务 ID：${escapeHtml(result.imageTaskId || '')}</div>`;
            }).join('<hr />');
        }
        await refreshDependentImageResizePreviews(id);
        connectionProjection?.nodeGeometryChanged(id);
        return {
            image: completedImages[completedImages.length - 1] || '',
            images: completedImages.slice()
        };
    }

    async function resumeAsyncImageGeneration(nodeId, signal = null) {
        const node = state.nodes.get(nodeId);
        if (!node || node.type !== 'ImageGenerate') {
            throw new Error('未找到可恢复的图片生成节点');
        }

        const configId = documentRef.getElementById(`${nodeId}-apiconfig`)?.value || '';
        const selectedProviderId = documentRef.getElementById(`${nodeId}-provider`)?.value || node.providerId || '';
        const { modelCfg, apiCfg } = resolveMediaTask(node, state, node.data?.imageTaskId, configId, selectedProviderId);
        if (!node.data?.mediaTaskBinding) node.providerId = apiCfg.id;

        const protocol = getEffectiveProtocol(modelCfg, apiCfg);
        if (protocol !== 'newapi-image-async') {
            throw new Error('当前模型没有选择 NEW API 原生异步模式');
        }

        const imageTaskId = String(node.data?.imageTaskId || documentRef.getElementById(`${nodeId}-resume-image-id`)?.value || '').trim();
        if (!imageTaskId) throw new Error('当前节点没有可恢复的任务 ID');

        const prompt = String(node.data?.prompt || documentRef.getElementById(`${nodeId}-prompt`)?.value || '').trim();
        const responseArea = documentRef.getElementById(`${nodeId}-image-async-response`);
        const resumeBtn = documentRef.getElementById(`${nodeId}-resume-image`);
        const resumeIdInput = documentRef.getElementById(`${nodeId}-resume-image-id`);
        if (resumeIdInput) resumeIdInput.value = imageTaskId;

        renderNodeApiGenerationProgress(node, { current: 0, total: 1 });
        updateAsyncImageGenerationStatus(nodeId, `轮询中：正在恢复任务 ${imageTaskId} 的状态...`, 'progress');
        if (responseArea) {
            responseArea.innerHTML = `<div class="chat-response-placeholder">正在恢复任务 ${escapeHtml(imageTaskId)} 的进度...</div>`;
        }
        if (resumeBtn) resumeBtn.disabled = true;

        try {
            const finalResult = pendingDelivery(node) ?? await pollAsyncImageGeneration({
                node,
                apiCfg,
                modelCfg,
                imageTaskId,
                signal,
                prompt
            });
            const imageData = await finalizeAsyncImageGeneration(node, {
                ...finalResult,
                modelName: modelCfg.name
            }, signal, { apiCfg });
            if (responseArea) {
                responseArea.innerHTML = `<div><strong>图片异步任务完成</strong></div><div>任务 ID：${escapeHtml(imageTaskId)}</div><div style="margin-top:6px;"><a href="${escapeHtml(finalResult.imageUrl)}" target="_blank" rel="noreferrer">打开图片结果</a></div>`;
            }
            updateAsyncImageGenerationStatus(nodeId, finalResult.statusText || `已完成：任务 ${imageTaskId} 已恢复`, 'success');
            completeNodeApiGenerationProgress(node, { current: 1, total: 1 });
            scheduleSave();
            return {
                image: imageData,
                images: [imageData]
            };
        } catch (error) {
            interruptTask(node);
            onNodeResultUpdated(node.id);
            scheduleSave();
            throw error;
        } finally {
            if (resumeBtn) resumeBtn.disabled = false;
        }
    }

    async function recoverAsyncImageTaskMedia(nodeId, signal = null) {
        const sourceNode = state.nodes.get(nodeId);
        if (!sourceNode || sourceNode.type !== 'ImageGenerate') throw new Error('未找到可恢复的图片生成节点');
        const configId = documentRef.getElementById(`${nodeId}-apiconfig`)?.value || '';
        const imageTaskId = String(sourceNode.data?.imageTaskId || '').trim();
        const { modelCfg, apiCfg } = resolveMediaTask(sourceNode, state, imageTaskId, configId,
            documentRef.getElementById(`${nodeId}-provider`)?.value || sourceNode.providerId || '');
        if (!modelCfg || !apiCfg || !imageTaskId || getEffectiveProtocol(modelCfg, apiCfg) !== 'newapi-image-async') {
            throw new Error('持久任务 identity 无法由当前模型配置恢复');
        }
        const node = { ...sourceNode, data: { ...sourceNode.data } };
        const result = await pollAsyncImageGeneration({
            node, apiCfg, modelCfg, imageTaskId, signal, prompt: String(node.data.prompt || '')
        });
        return taskDownload(node, () => downloadGeneratedImage(result.imageUrl, signal, apiCfg, node.data?.mediaTaskBinding?.executionId));
    }

    async function persistVideoOutputs(node, blobs, model, signal) {
        signal?.throwIfAborted();
        const keys = await persistVideoGenerationResults(node, blobs);
        signal?.throwIfAborted();
        // A transient URL can still be displayed by older workflows. Provider tasks
        // must have a durable result before publishing or advancing the success time.
        if (model.providerModelId && (keys.length !== blobs.length || keys.some(key => !key))) {
            throw Object.assign(new Error('视频已写入保存目录，节点资产保存失败。请使用原任务恢复。'), { deliveryStage: 'save' });
        }
        return keys;
    }

    async function resumeVideoGeneration(nodeId, signal = null) {
        const node = state.nodes.get(nodeId);
        if (!node || node.type !== 'VideoGenerate') {
            throw new Error('未找到可恢复的视频生成节点');
        }

        const configId = documentRef.getElementById(`${nodeId}-apiconfig`)?.value || '';
        const selectedProviderId = documentRef.getElementById(`${nodeId}-provider`)?.value || node.providerId || '';
        const { modelCfg, apiCfg } = resolveMediaTask(node, state, node.data?.videoId, configId, selectedProviderId);
        if (!node.data?.mediaTaskBinding) node.providerId = apiCfg.id;

        const videoId = String(node.data?.videoId || '').trim();
        if (!videoId) throw new Error('当前节点没有可恢复的任务 ID');
        if (await hasDeliveredVideo(node.data, fetchRef, signal)) return { alreadyDelivered: true };

        const protocol = getEffectiveProtocol(modelCfg, apiCfg);
        const prompt = String(node.data?.prompt
            || node.data?.protocolParams?.prompt
            || documentRef.getElementById(`${nodeId}-param-prompt`)?.value
            || documentRef.getElementById(`${nodeId}-prompt`)?.value
            || '').trim();
        const protocolPlan = compileDeclaredVideoPlan(apiCfg, modelCfg, protocol, {
            ...(node.data?.protocolParams || {}),
            ...(prompt ? { prompt } : {})
        }, {}, true);
        const responseArea = documentRef.getElementById(`${nodeId}-response`);
        const downloadBtn = documentRef.getElementById(`${nodeId}-download-video`);
        const resumeBtn = documentRef.getElementById(`${nodeId}-resume-video`);
        const resumeIdInput = documentRef.getElementById(`${nodeId}-resume-video-id`);
        if (resumeIdInput) resumeIdInput.value = videoId;

        renderNodeApiGenerationProgress(node, { current: 0, total: 1 });
        updateVideoGenerationStatus(nodeId, `轮询中：正在恢复任务 ${videoId} 的状态...`, 'progress');
        if (responseArea) {
            responseArea.innerHTML = `<div class="chat-response-placeholder">正在恢复任务 ${escapeHtml(videoId)} 的进度...</div>`;
        }
        if (downloadBtn) downloadBtn.disabled = true;
        if (resumeBtn) resumeBtn.disabled = true;

        try {
            const finalResult = pendingDelivery(node) ?? await pollVideoGeneration({
                node,
                apiCfg,
                modelCfg,
                protocol,
                videoId,
                signal,
                prompt,
                protocolPlan
            });
            if (finalResult.videoUrl) {
                updateVideoGenerationStatus(nodeId, `下载中：任务 ${videoId} 已完成，正在缓存视频...`, 'progress');
                if (responseArea) {
                    responseArea.innerHTML = `${buildVideoCreateResponseHtml({
                        httpStatus: node.data?.videoCreateHttpStatus || '',
                        videoId: node.data?.videoId || videoId,
                        status: finalResult.status || node.data?.videoCreateStatus || '',
                        statusUpdateTime: finalResult.statusUpdateTime || node.data?.videoStatusUpdateTime || '',
                        enhancedPrompt: node.data?.videoEnhancedPrompt || ''
                    })}<div style="margin-top:8px;"><a href="${escapeHtml(finalResult.videoUrl)}" target="_blank" rel="noreferrer">打开视频结果</a></div><div style="margin-top:6px;">正在下载并缓存视频，完成后会继续运行下游节点...</div>`;
                }
            }
            const cachedVideoBlob = await saveVideoGenerationToHistory(node, finalResult, modelCfg, signal, apiCfg);
            const persistentKeys = await persistVideoOutputs(node, [cachedVideoBlob], modelCfg, signal);
            if (persistentKeys.length === 1) finalResult.videoAssetKey = persistentKeys[0];
            if (cachedVideoBlob instanceof Blob && !(finalResult.videoBlob instanceof Blob)) {
                finalResult.videoBlob = cachedVideoBlob;
            }
            const safeFinalResult = stripVideoHistoryPayload(finalResult);
            commitVideoGenerateOutputs(node, safeFinalResult);
            if (safeFinalResult.videoUrl) {
                const video = {
                    id: safeFinalResult.videoId || videoId,
                    url: getVideoResultSource(safeFinalResult),
                    assetKey: safeFinalResult.videoAssetKey || '',
                    status: safeFinalResult.status || 'completed',
                    prompt
                };
                const tasks = submittedTasks(node).sort((a, b) => a.index - b.index);
                // A recovery publishes one member. Preserve its delivered siblings in request order.
                node.data.videos = tasks.length ? tasks.map(task => task === node.data.mediaTaskBinding ? video
                    : node.data.videos?.find(item => item.id === task.remoteTaskId && item.assetKey === task.assetId))
                    .filter(Boolean) : [video];
                if (video.assetKey) node.data.mediaAssetKeys = node.data.videos.map(item => item.assetKey);
            } else {
                delete node.data.videos;
            }
            if (responseArea) {
                responseArea.innerHTML = safeFinalResult.videoUrl
                    ? `${buildVideoCreateResponseHtml({
                        httpStatus: node.data?.videoCreateHttpStatus || '',
                        videoId: node.data?.videoId || videoId,
                        status: node.data?.videoCreateStatus || safeFinalResult.status || '',
                        statusUpdateTime: safeFinalResult.statusUpdateTime || node.data?.videoStatusUpdateTime || '',
                        enhancedPrompt: node.data?.videoEnhancedPrompt || ''
                    })}<div style="margin-top:8px;"><a href="${escapeHtml(safeFinalResult.videoUrl)}" target="_blank" rel="noreferrer">打开视频结果</a></div><div style="margin-top:6px;">${escapeHtml(safeFinalResult.statusText || '')}</div>`
                    : `${buildVideoCreateResponseHtml({
                        httpStatus: node.data?.videoCreateHttpStatus || '',
                        videoId: node.data?.videoId || videoId,
                        status: node.data?.videoCreateStatus || safeFinalResult.status || '',
                        statusUpdateTime: safeFinalResult.statusUpdateTime || node.data?.videoStatusUpdateTime || '',
                        enhancedPrompt: node.data?.videoEnhancedPrompt || ''
                    })}<div style="margin-top:6px;" class="chat-response-placeholder">${escapeHtml(safeFinalResult.statusText || '任务已恢复')}</div>`;
            }
            updateVideoGenerationStatus(nodeId, safeFinalResult.statusText || `已完成：任务 ${videoId} 已恢复`, 'success');
            completeNodeApiGenerationProgress(node, { current: 1, total: 1 });
            if (downloadBtn) downloadBtn.disabled = !safeFinalResult.videoUrl;
            connectionProjection?.nodeGeometryChanged(nodeId);
            signal?.throwIfAborted();
            const task = node.data.mediaTaskBinding;
            const newlyDelivered = task?.localTaskId && task.publication !== 'completed';
            publishTask(node, safeFinalResult.videoAssetKey);
            if (newlyDelivered && task.assetId) recordModelDelivery(modelCfg, apiCfg);
            scheduleSave();
            return safeFinalResult;
        } catch (error) {
            interruptTask(node);
            onNodeResultUpdated(node.id);
            scheduleSave();
            throw error;
        } finally {
            if (resumeBtn) resumeBtn.disabled = false;
        }
    }

    async function recoverVideoTaskMedia(nodeId, signal = null) {
        const sourceNode = state.nodes.get(nodeId);
        if (!sourceNode || sourceNode.type !== 'VideoGenerate') throw new Error('未找到可恢复的视频生成节点');
        const configId = documentRef.getElementById(`${nodeId}-apiconfig`)?.value || '';
        const videoId = String(sourceNode.data?.videoId || '').trim();
        const { modelCfg, apiCfg } = resolveMediaTask(sourceNode, state, videoId, configId,
            documentRef.getElementById(`${nodeId}-provider`)?.value || sourceNode.providerId || '');
        if (!modelCfg || !apiCfg || !videoId) throw new Error('持久任务 identity 无法由当前模型配置恢复');
        const protocol = getEffectiveProtocol(modelCfg, apiCfg);
        const prompt = String(sourceNode.data?.prompt || sourceNode.data?.protocolParams?.prompt || '').trim();
        const protocolPlan = compileDeclaredVideoPlan(apiCfg, modelCfg, protocol, {
            ...(sourceNode.data?.protocolParams || {}), ...(prompt ? { prompt } : {})
        }, {}, true);
        const node = { ...sourceNode, data: { ...sourceNode.data } };
        const result = await pollVideoGeneration({
            node, apiCfg, modelCfg, protocol, videoId, signal, prompt, protocolPlan, projectUpdates: false
        });
        return result.videoBlob || taskDownload(node, (downloadSignal = signal) =>
            downloadTaskVideo(node, result.videoUrl, apiCfg, modelCfg, downloadSignal));
    }

    async function runVideoGenerateNode(node, inputs, signal, executionInput, batchIndex) {
        const executionId = node.activeMediaOperationId || crypto.randomUUID();
        const tasks = [];
        try {
            return await generateVideos(node, signal, executionInput, { batchIndex, executionId, tasks });
        } catch (error) {
            const task = tasks.at(-1);
            if (task && interruptTask(node, task)) {
                if (error.failureCategory === 'timeout') node.data.videoStatusText = videoPollTimeout().message;
                scheduleSave();
                onNodeResultUpdated(node.id);
            }
            throw error;
        }
    }

    async function generateVideos(node, signal, executionInput, { batchIndex, executionId, tasks }) {
        const { id } = node;
        const errorEl = documentRef.getElementById(`${id}-error`);
        const responseArea = documentRef.getElementById(`${id}-response`);
        const downloadBtn = documentRef.getElementById(`${id}-download-video`);
        if (errorEl) {
            errorEl.style.display = 'none';
            errorEl.innerHTML = '';
            requestNodeFit(id);
        }

        if (!executionInput?.valid) throw new Error('视频执行输入未准备完成');
        const executionInputs = executionInput.inputs;
        const configId = executionInput.selection.modelConfigId;
        const modelCfg = state.models.find((model) => model.id === configId);
        if (!modelCfg) throw new Error('未找到选定的视频模型配置');
        const selectedProviderId = executionInput.selection.providerId;
        const resolvedProviderId = getResolvedProviderIdForModel(modelCfg, state.providers, selectedProviderId);
        const apiCfg = getResolvedProviderForModel(modelCfg, state.providers, resolvedProviderId);
        if (!apiCfg) throw new Error('未找到绑定的 API 提供商');
        node.providerId = resolvedProviderId;

        const controls = executionInput.controls;
        const userPrompt = executionInput.prompt;
        const systemPrompt = String(controls.protocolParams?.systemPrompt || '').trim();
        const prompt = systemPrompt ? systemPrompt + '\n' + userPrompt : userPrompt;
        const protocolParams = videoParameters({ model: modelCfg, provider: apiCfg, prompt, inputs: executionInputs, settings: controls });
        const aspect = protocolParams.size || protocolParams.aspect_ratio || protocolParams.aspect || '16:9';
        const useVideoSizeParam = protocolParams.size !== undefined;
        const videoDuration = protocolParams.duration ?? '';
        const videoLoop = protocolParams.loop === true;
        const enhancePrompt = protocolParams.enhance_prompt;
        const enableUpsample = protocolParams.enable_upsample;
        const doubaoResolution = protocolParams.resolution;
        const doubaoDuration = protocolParams.duration;
        const doubaoCameraFixed = protocolParams.camera_fixed;
        const doubaoGenerateAudio = protocolParams.generate_audio;
        const doubaoWatermark = protocolParams.watermark;
        const doubaoSeed = protocolParams.seed;
        const generationCountValue = controls.generationCount ?? 1;
        const generationCount = Math.max(1, parseInt(generationCountValue, 10) || 1);
        const offset = batchIndex == null
            ? submittedTasks(node).filter(task => task.executionId === executionId).length
            : batchIndex * generationCount;
        const protocol = getEffectiveProtocol(modelCfg, apiCfg);
        const normalizedModelId = String(modelCfg.modelId || '').toLowerCase();

        if (apiCfg.modelAccess === undefined && !apiCfg.apikey) throw new Error('API 提供商密钥未配置');
        if (!prompt.trim() && protocol !== ARK_VIDEO_PROTOCOL_ID) throw new Error('请输入提示词');
        if (protocol === 'doubao-video') {
            const durationValue = parseInt(doubaoDuration, 10);
            const minDuration = normalizedModelId.includes('seedance-1-5-pro') ? 4 : 2;
            if (!Number.isFinite(durationValue) || durationValue < minDuration || durationValue > 12) {
                throw new Error(`豆包视频时长不符合要求：当前模型只支持 ${minDuration}-12 秒`);
            }
            if (doubaoSeed !== '') {
                const seedValue = parseInt(doubaoSeed, 10);
                if (!Number.isFinite(seedValue) || seedValue < 0) {
                    throw new Error('豆包视频种子必须为空或大于等于 0，不能传 -1');
                }
            }
        }

        const results = [];
        const cachedVideoBlobs = [];
        renderNodeApiGenerationProgress(node, { current: 0, total: generationCount });
        if (responseArea) {
            responseArea.innerHTML = '<div class="chat-response-placeholder">正在提交视频任务...</div>';
        }
        updateVideoGenerationStatus(id, '创建中：正在提交视频任务...', 'progress');
        if (downloadBtn) downloadBtn.disabled = true;

        for (let index = 0; index < generationCount; index += 1) {
            const protocolPlan = compileDeclaredVideoPlan(apiCfg, modelCfg, protocol, { ...protocolParams, prompt }, executionInputs);
            const url = protocolPlan?.create.url || resolveProviderUrl(apiCfg, modelCfg, 'video', { action: 'create' });
            const useSizeParam = (protocol === 'veo-unified' || protocol === 'veo-openai') && useVideoSizeParam;
            const requestBody = protocolPlan?.create.body || (protocol === 'veo-openai'
                ? buildOpenAiVideoRequest({ modelCfg, prompt, aspectRatio: aspect, useSizeParam, duration: videoDuration, loop: videoLoop, inputs: executionInputs })
                : (protocol === 'doubao-video'
                    ? buildDoubaoVideoRequest({
                        modelCfg,
                        prompt,
                        aspectRatio: aspect,
                        resolution: doubaoResolution,
                        duration: doubaoDuration,
                        cameraFixed: doubaoCameraFixed,
                        generateAudio: doubaoGenerateAudio,
                        watermark: doubaoWatermark,
                        seed: doubaoSeed,
                        inputs: executionInputs
                    })
                    : buildUnifiedVideoRequest({ modelCfg, prompt, aspectRatio: aspect, useSizeParam, duration: videoDuration, loop: videoLoop, enhancePrompt, enableUpsample, inputs: executionInputs })));
            const headers = apiCfg.modelAccess !== undefined ? {} : getVideoProxyHeaders(url, 'POST', {
                ...originalFileRequestHeaders(node, state),
                ...(protocolPlan ? {
                    ...protocolPlan.create.headers,
                    ...(protocolPlan.create.encoding === 'multipart' ? { 'Content-Type': null } : {})
                }
                : {
                    Authorization: `Bearer ${apiCfg.apikey}`
                })
            });

            logRequestToPanel(
                generationCount > 1 ? `视频请求发送: ${modelCfg.name} (${index + 1}/${generationCount})` : `视频请求发送: ${modelCfg.name}`,
                url,
                requestBody,
                {
                    nodeId: id,
                    nodeType: 'VideoGenerate',
                    providerType: protocol
                }
            );

            const createResponseContext = {
                apiCfg,
                modelCfg,
                url,
                requestBody
            };
            let receivedSuccess = false;
            const createResultPayload = await runTrackedProviderRequest(node, apiCfg, modelCfg, url, async () => {
                const response = await requestMedia(fetchRef, apiCfg, url, 'create', {
                    executionId,
                    selectedProtocol: modelCfg?.providerModelId ? modelCfg.protocolId : undefined, method: 'POST',
                    headers,
                    body: await buildVideoRequestPayload(protocolPlan, requestBody),
                    signal
                });

                if (!response.ok) {
                    const t = await response.text();
                    const errorContext = buildProviderErrorContext(apiCfg, modelCfg, url);
                    checkMediaRejection(modelCfg, response, t);
                    const err = new Error(formatProxyErrorMessage(response.status, t, '视频创建失败', errorContext));
                    err.serverResponse = {
                        url,
                        requestBody,
                        status: response.status,
                        body: t
                    };
                    applyUserFacingError(err, classifyProviderError(response.status, t, errorContext));
                    throw err;
                }

                receivedSuccess = true;
                const createResult = await parseJsonResponseOrThrow(response, createResponseContext);
                const videoId = protocolPlan ? protocolPlan.parseTaskId(createResult) : extractVideoTaskId(createResult, protocol);
                if (!videoId) throw new Error('视频创建成功，但接口没有返回任务 ID');
                return {
                    createResult,
                    videoId,
                    responseStatus: response.status
                };
            }, { nodeType: 'VideoGenerate' }).catch(error => {
                if (!modelCfg.providerModelId || (!receivedSuccess && !isUncertainDelivery(error))) throw error;
                // A broken bridge or unreadable acknowledgement may hide a billable job.
                const delivery = receivedSuccess ? 'response_received' : error.delivery;
                tasks.push(rememberMediaTask(node, undefined, modelCfg, apiCfg, offset + index, executionId, delivery));
                // A previous output remains viewable, but its ID cannot identify this submission.
                node.data.videoId = '';
                const message = interruptTask(node);
                throw Object.assign(new Error(message, { cause: error }), {
                    delivery, failureCategory: error.failureCategory, modelApiFailure: true
                });
            });
            const { createResult, videoId, responseStatus } = createResultPayload;
            const createSummary = getVideoCreateResponseSummary(createResult, videoId);
            const task = rememberMediaTask(node, createSummary.videoId || videoId, modelCfg, apiCfg, offset + index, executionId);
            tasks.push(task);
            if (createSummary.status) taskStatus(node, createSummary.status);
            commitVideoGenerateOutputs(node, {
                videoId: createSummary.videoId || videoId,
                videoUrl: '',
                videoAssetKey: '',
                status: createSummary.status || 'submitted',
                statusText: `创建中：任务 ${createSummary.videoId || videoId} 已创建，等待轮询`,
                prompt,
                createHttpStatus: responseStatus,
                createStatus: createSummary.status,
                statusUpdateTime: createSummary.statusUpdateTime,
                enhancedPrompt: createSummary.enhancedPrompt
            });

            if (responseArea) {
                responseArea.innerHTML = buildVideoCreateResponseHtml({
                    httpStatus: responseStatus,
                    videoId: createSummary.videoId || videoId,
                    status: createSummary.status,
                    statusUpdateTime: createSummary.statusUpdateTime,
                    enhancedPrompt: createSummary.enhancedPrompt
                });
            }
            scheduleSave();
            onNodeResultUpdated(id);
            updateVideoGenerationStatus(
                id,
                generationCount > 1
                    ? `轮询中：第 ${index + 1}/${generationCount} 个任务已创建，正在检查状态`
                    : `轮询中：任务 ${createSummary.videoId || videoId} 已创建，正在检查状态`,
                'progress'
            );

            // Sibling requests share the visible node but never the polling or download session.
            const taskNode = batchIndex == null ? node : { ...node, data: { ...node.data, mediaTaskBinding: task } };
            const finalResult = await pollVideoGeneration({
                node: taskNode,
                projectUpdates: batchIndex == null,
                apiCfg,
                modelCfg,
                protocol,
                videoId: createSummary.videoId || videoId,
                signal,
                prompt,
                protocolPlan
            });
            const cachedVideoBlob = await saveVideoGenerationToHistory(taskNode, finalResult, modelCfg, signal, apiCfg);
            cachedVideoBlobs.push(cachedVideoBlob);
            results.push(stripVideoHistoryPayload(finalResult));
            incrementNodeApiGenerationProgress(node, 1, { current: index + 1, total: generationCount });
        }

        const persistentKeys = await persistVideoOutputs(node, cachedVideoBlobs, modelCfg, signal);
        if (persistentKeys.length === results.length) {
            results.forEach((result, index) => { result.videoAssetKey = persistentKeys[index]; });
        }
        const lastResult = results[results.length - 1] || {};
        commitVideoGenerateOutputs(node, lastResult);
        node.data.videos = results.map((result) => ({
            id: result.videoId || '',
            url: getVideoResultSource(result),
            assetKey: result.videoAssetKey || '',
            status: result.status || '',
            prompt: hasOriginalFileInput(node, state) ? '' : result.prompt || prompt
        }));

        if (responseArea) {
            responseArea.innerHTML = results.map((result, index) => {
                const linkHtml = result.videoUrl
                    ? `<a href="${escapeHtml(result.videoUrl)}" target="_blank" rel="noreferrer">打开视频 ${index + 1}</a>`
                    : '视频地址待供应商提供';
                return `<div><strong>第 ${index + 1} 个结果</strong></div><div>${linkHtml}</div><div style="margin-top:4px;color:var(--text-dim);">${escapeHtml(result.statusText || result.status || '')}</div>`;
            }).join('<hr />');
        }
        updateVideoGenerationStatus(id, generationCount > 1 ? `已完成：${generationCount} 个视频都已生成完成` : '已完成：视频生成成功', 'success');
        if (downloadBtn) downloadBtn.disabled = !lastResult.videoUrl;
        completeNodeApiGenerationProgress(node, { current: generationCount, total: generationCount });
        connectionProjection?.nodeGeometryChanged(id);
        signal?.throwIfAborted();
        for (const [index, task] of tasks.entries()) {
            publishTask(node, results[index]?.videoAssetKey, task);
        }
        node.isSucceeded = true;
        if (results.length === generationCount && results.every(result => result.videoAssetKey)) {
            recordModelDelivery(modelCfg, apiCfg);
        }
        return {
            video: lastResult.videoUrl
                ? {
                    id: lastResult.videoId,
                    url: getVideoResultSource(lastResult),
                    assetKey: lastResult.videoAssetKey || '',
                    status: lastResult.status,
                    prompt
                }
                : undefined
        };
    }

    return {
        runAsyncImageGeneration,
        runVideoGenerateNode,
        resumeAsyncImageGeneration,
        resumeVideoGeneration,
        recoverAsyncImageTaskMedia,
        recoverVideoTaskMedia
    };
}
