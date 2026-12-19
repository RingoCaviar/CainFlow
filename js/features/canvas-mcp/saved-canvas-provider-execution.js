import { isSeedreamLayerMode } from '../execution/seedream-layers.js';
import { consumeSeedreamResults } from '../execution/seedream-group-response.js';
import { isSeedreamMultiResult } from '../execution/seedream-groups.js';
import { imageVariantId, seedreamResultMetadata } from '../execution/seedream.js';
import { getPrimaryTextInput } from '../execution/execution-data-utils.js';
import { buildImageRequestPrompt, createImageRequestPlan } from '../execution/image-request-plan.js';
import { buildOpenAiImageEditFormData } from '../execution/openai-image-edit-form.js';
import {
    buildDoubaoVideoRequest, buildOpenAiVideoRequest, buildUnifiedVideoRequest,
    extractAsyncImageResult, extractAsyncImageStatus, extractAsyncImageTaskId, extractImageResult, getEffectiveProtocol,
    extractVideoResult, extractVideoStatus, extractVideoTaskId, getOpenAiImageContents, getResolvedProviderForModel, normalizeModelTaskType, resolveProviderUrl
} from '../execution/provider-request-utils.js';
import { createChatRequestPlan, isArkChatProtocol, requestChatCompletion } from '../execution/chat-request-plan.js';
import { FILE_ATTACHMENTS_PORT, fileAttachmentError, modelFileRejection, prepareModelFileAttachments } from '../execution/model-file-attachments.js';
import { appendReferenceDescriptions } from '../execution/reference-image-description.js';
import { getProtocolSnapshot } from '../execution/protocols/index.js';
import { buildMultipartFormData } from '../execution/protocols/multipart-transport-adapter.js';
import { compileVideoProtocol, isDeclaredVideoProtocol } from '../execution/protocols/video-protocol-compiler.js';
import { readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { validateUniversalImageInputs } from '../../nodes/universal-input-policy.js';
import { resolveVideoExecutionInputRecord } from '../../nodes/video-execution-input-record.js';

const imageDataPattern = /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml));base64,([A-Za-z0-9+/]+={0,2})$/i;

import { savedExecutionError } from './saved-canvas-planning.js';
import { reserveRunCost } from '../execution/run-cost-guard.js';
import { createHistoricalRequestRecorder, readObservedRequestUsage } from '../statistics/historical-request-cost.js';
export { savedExecutionError } from './saved-canvas-planning.js';

function delay(ms, _value, { signal } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
        signal?.addEventListener('abort', abort, { once: true });
    });
}

async function blobDataUrl(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 16384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
    return `data:${blob.type};base64,${btoa(binary)}`;
}


function providerFailure(status) {
    if (status === 401) return savedExecutionError('invalid_api_key');
    if (status === 403) return savedExecutionError('forbidden');
    if (status === 404) return savedExecutionError('model_not_found');
    if (status === 408 || status === 504) return savedExecutionError('timeout');
    if (status === 429) return savedExecutionError('rate_limit');
    return savedExecutionError('provider_request_failed');
}

function modelConfiguration(state, node, taskType) {
    const model = state.models.find(item => item.id === node.data.apiConfigId && normalizeModelTaskType(item.taskType, item) === taskType);
    const provider = model && getResolvedProviderForModel(model, state.providers, node.data.providerId);
    if (!provider?.endpoint || !provider?.apikey) throw savedExecutionError('provider_model_mismatch');
    const protocol = getEffectiveProtocol(model, provider);
    return { model, provider, protocol };
}

function headersFor(provider, protocol, json = true) {
    const headers = json ? { 'Content-Type': 'application/json' } : {};
    if (protocol === 'ttapi' || protocol === 'ttapi-openai') headers['TT-API-KEY'] = provider.apikey;
    else if (protocol !== 'google') headers.Authorization = `Bearer ${provider.apikey}`;
    return headers;
}

async function providerResponse(requestProvider, request, attachments) {
    if (typeof requestProvider !== 'function') throw savedExecutionError('provider_request_failed');
    let response;
    try {
        response = await requestProvider(request);
    } catch (error) {
        if (request.signal?.aborted) throw error;
        throw savedExecutionError('connection_interrupted');
    }
    if (!response?.ok) {
        const rejection = modelFileRejection(attachments, response?.status);
        if (rejection) throw fileAttachmentError(rejection);
        throw providerFailure(response?.status);
    }
    return response;
}

async function inlineImage(value, requestProvider, signal, { allowRemote = false } = {}) {
    const match = typeof value === 'string' && value.match(imageDataPattern);
    if (match) return new Blob([Uint8Array.from(atob(match[2]), value => value.charCodeAt(0))], { type: match[1].toLowerCase() });
    if (!allowRemote || typeof value !== 'string' || !/^https?:\/\//i.test(value)) throw savedExecutionError('input');
    const response = await providerResponse(requestProvider, { url: value, method: 'GET', headers: {}, signal });
    const blob = await response.blob();
    if (!blob.size || !/^image\/(?:png|jpeg|webp|gif|svg\+xml)$/i.test(blob.type)) throw savedExecutionError('no_image_in_response');
    return blob;
}

async function waitForAsyncImage(createResult, { model, provider, protocol, requestProvider, signal, onOutcome }) {
    const taskId = extractAsyncImageTaskId(createResult);
    if (!taskId) throw savedExecutionError('no_image_in_response');
    const url = resolveProviderUrl(provider, model, 'image', { action: 'query', imageTaskId: taskId });
    const headers = { ...headersFor(provider, protocol), Accept: 'application/json' };
    for (let attempt = 0; attempt < 180; attempt++) {
        signal?.throwIfAborted();
        const response = await providerResponse(requestProvider, { url, method: 'GET', headers, signal });
        const payload = await response.json();
        const result = extractAsyncImageResult(payload);
        const status = extractAsyncImageStatus(payload);
        if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) { await onOutcome?.(taskId, false, payload); throw savedExecutionError('provider_request_failed'); }
        if (result.url || ['completed', 'succeeded', 'success'].includes(status)) { await onOutcome?.(taskId, true, payload, { image: readObservedRequestUsage(payload, model).image ?? 1 }); return result; }
        await delay(5000, undefined, { signal });
    }
    throw savedExecutionError('timeout');
}

export async function generateSavedImages(node, inputs, { state, signal, requestProvider, resolveMentions, publishImage, groupRun, readAttachment, includeRequestIdentity = false, requestIndices, promptSnapshot, onPromptResolved }) {
    const { model, provider } = modelConfiguration(state, node, 'image');
    const settings = readImageGenerationSettings(node);
    const resolved = promptSnapshot === undefined
        ? await resolveMentions(node, inputs, [buildImageRequestPrompt({ state, nodeId: node.id, settings, inputs })], { signal })
        : { inputs, prompts: [promptSnapshot] };
    const [prompt] = resolved.prompts;
    onPromptResolved?.(prompt);
    inputs = resolved.inputs;
    if (!prompt && !isSeedreamLayerMode(getEffectiveProtocol(model, provider), settings.protocolParams)) throw savedExecutionError('input');
    if (validateUniversalImageInputs({ state, node, inputs })) throw savedExecutionError('input');
    const requestPlan = createImageRequestPlan({ model, provider, settings, prompt, inputs, thinking: node.data.thinking });
    const { protocol, asyncImage, edit, url } = requestPlan;
    const attachments = await requestPlan.readAttachments({ signal, read: readAttachment,
        readImage: (value, requestSignal) => inlineImage(value, requestProvider, requestSignal, { allowRemote: true }) });
    const body = requestPlan.buildBody(attachments);

    for (const index of requestIndices ?? Array.from({ length: settings.generationCount }, (_, index) => index)) {
        signal?.throwIfAborted();
        const payload = edit
            ? await buildOpenAiImageEditFormData(body, inputs, model.modelId, value => inlineImage(value))
            : JSON.stringify(body);
        const response = await submitSavedProvider(state, node, model, provider, { signal, settings, requestBody: body }, requestProvider,
            { url, method: 'POST', headers: headersFor(provider, protocol, !edit), body: payload, signal }, attachments);
        if (protocol === 'seedream' && isSeedreamMultiResult(body)) {
            const group = groupRun.beginRequest();
            const history = { prompt, model: model.name || model.modelId };
            let imageCount = 0;
            await consumeSeedreamResults(response, body, { requestIndex: group.requestIndex, signal, modelId: imageVariantId(model, protocol),
                onUpdate: members => { imageCount = members.length; return group.onUpdate(members.map(member => ({ ...member, history }))); },
                async resolveImage(item) {
                    const result = extractImageResult(provider, { data: [item] }, model, body.layer_decomposition && item.z_index > 0 ? 'png' : body.output_format);
                    if (result?.dataUrl) return result.dataUrl;
                    const blob = await inlineImage(result.url, requestProvider, signal, { allowRemote: true });
                    return blobDataUrl(blob);
                }
            });
            await recordSavedTaskOutcome(state, node, model, '', true, null, { image: imageCount }, response.requestStatisticsId);
            continue;
        }
        const responseBody = await response.json();
        let result;
        try {
            result = asyncImage ? await waitForAsyncImage(responseBody, { model, provider, protocol, requestProvider, signal,
                onOutcome: (taskId, success, payload, usage) => recordSavedTaskOutcome(state, node, model, taskId, success, payload, usage, response.requestStatisticsId) })
                : extractImageResult(provider, responseBody, model, body.output_format);
        } catch (error) {
            await recordSavedTaskOutcome(state, node, model, '', false, null, {}, response.requestStatisticsId, signal?.aborted ? 'cancelled' : 'failed');
            throw error;
        }
        let dataUrl = result?.dataUrl;
        if (!dataUrl && result?.url) {
            const image = await inlineImage(result.url, requestProvider, signal, { allowRemote: true });
            dataUrl = await blobDataUrl(image);
        }
        if (!imageDataPattern.test(dataUrl || '')) {
            await recordSavedTaskOutcome(state, node, model, '', false, responseBody, {}, response.requestStatisticsId);
            throw savedExecutionError('no_image_in_response');
        }
        const metadata = protocol === 'seedream' ? seedreamResultMetadata(responseBody, response.headers) : undefined;
        await publishImage(dataUrl, includeRequestIdentity ? { ...metadata, requestIndex: index, image_index: 0 } : metadata);
        if (!asyncImage && readObservedRequestUsage(responseBody, model).image === undefined) {
            await recordSavedTaskOutcome(state, node, model, '', true, responseBody, { image: 1 }, response.requestStatisticsId);
        }
    }
}

export async function runSavedConversation(node, inputs, { state, signal, requestProvider, resolveMentions, readAttachment }) {
    const { model, provider, protocol } = modelConfiguration(state, node, 'chat');
    const promptText = appendReferenceDescriptions(getPrimaryTextInput(inputs.prompt) || node.data.prompt || '', state, node.id);
    const resolved = await resolveMentions(node, inputs, [promptText, node.data.sysprompt || ''], { signal });
    const [prompt, systemPrompt] = resolved.prompts;
    inputs = resolved.inputs;
    if (!String(prompt).trim() && !isArkChatProtocol(protocol)) throw savedExecutionError('input');
    const attachments = await prepareModelFileAttachments(inputs[FILE_ATTACHMENTS_PORT], {
        task: 'chat'
    }, { signal, read: readAttachment });
    const plan = createChatRequestPlan({ model, provider, protocol, systemPrompt,
        messages: [{ role: 'user', content: prompt }], thinking: node.data.thinking,
        searchEnabled: node.data.search === true, customParams: inputs.params, attachments,
        media: getOpenAiImageContents(inputs).map(item => ({ type: 'image', url: item.image_url.url })) });
    let statisticsId;
    const completion = await requestChatCompletion(plan, {
        fetchRef: async (_path, request) => {
            const response = await submitSavedProvider(state, node, model, provider, { signal }, requestProvider, { ...request, url: plan.url }, attachments);
            statisticsId = response.requestStatisticsId;
            return response;
        },
        headers: headersFor(provider, protocol), signal
    });
    await recordSavedTaskOutcome(state, node, model, '', true, completion, {}, statisticsId);
    return completion.text;
}

async function resolveVideoRequest(node, inputs, { state, model, provider, protocol, signal, resolveMentions }) {
    const declared = getProtocolSnapshot(protocol);
    if (!declared?.taskTypes?.includes('video')) throw savedExecutionError('unsupported_node');
    const {
        prompt: localPrompt, protocolParams = {}, aspect = '16:9', useVideoSizeParam, doubaoResolution = '720p',
        doubaoDuration = '5', doubaoCameraFixed, doubaoGenerateAudio, doubaoWatermark, doubaoSeed = '', enhancePrompt, enableUpsample
    } = node.data;
    const connections = state.connections.filter(edge => edge.to.nodeId === node.id && state.nodes.get(edge.from.nodeId)?.enabled !== false);
    const record = resolveVideoExecutionInputRecord({ protocol: declared, modelId: model.modelId, inputs, connections,
        prompt: protocolParams.prompt || localPrompt || '' });
    if (!record.valid) throw savedExecutionError('input');
    const resolved = await resolveMentions(node, record.inputs,
        [appendReferenceDescriptions(record.prompt, state, node.id), protocolParams.systemPrompt || ''],
        { signal, videoPorts: record.projection.ports });
    const [userPrompt, systemPrompt] = resolved.prompts;
    const prompt = [systemPrompt, userPrompt].filter(Boolean).join('\n');
    const videoInputs = resolved.inputs;
    if (isDeclaredVideoProtocol(declared)) {
        const plan = compileVideoProtocol({ protocol: declared, endpoint: provider.endpoint, autoComplete: provider.autoComplete, modelId: model.modelId,
            parameters: { ...protocolParams, prompt }, inputs: videoInputs, apiKey: provider.apikey });
        const body = plan.create.encoding === 'multipart' ? buildMultipartFormData(plan.create.fields) : JSON.stringify(plan.create.body);
        return { plan, prompt, request: { ...plan.create, body } };
    }

    const common = { modelCfg: model, prompt, inputs: videoInputs, aspectRatio: protocolParams.size || protocolParams.aspect_ratio || protocolParams.aspect || aspect,
        useSizeParam: protocolParams.size !== undefined || useVideoSizeParam === true, duration: protocolParams.duration || '', loop: protocolParams.loop === true };
    const body = protocol === 'veo-openai' ? buildOpenAiVideoRequest(common) : protocol === 'doubao-video'
        ? buildDoubaoVideoRequest({ ...common, duration: protocolParams.duration ?? doubaoDuration, resolution: protocolParams.resolution ?? doubaoResolution,
            cameraFixed: protocolParams.camera_fixed ?? doubaoCameraFixed, generateAudio: protocolParams.generate_audio ?? doubaoGenerateAudio,
            watermark: protocolParams.watermark ?? doubaoWatermark, seed: protocolParams.seed ?? doubaoSeed })
        : buildUnifiedVideoRequest({ ...common, enhancePrompt: protocolParams.enhance_prompt ?? enhancePrompt,
            enableUpsample: protocolParams.enable_upsample ?? enableUpsample });
    return { prompt, request: { url: resolveProviderUrl(provider, model, 'video', { action: 'create' }), method: 'POST',
        headers: headersFor(provider, protocol), body: JSON.stringify(body) } };
}

async function waitForVideoResult(id, { model, provider, protocol, requestProvider, signal, plan, onOutcome }) {
    const url = plan ? plan.queryUrl(id) : resolveProviderUrl(provider, model, 'video', { action: 'query', videoId: id });
    const headers = { ...(plan?.create.headers || headersFor(provider, protocol)), Accept: 'application/json' };
    const completed = plan?.asyncTask.completedStatuses || ['completed', 'succeeded', 'success'];
    const failed = plan?.asyncTask.failedStatuses || ['failed', 'error', 'cancelled', 'canceled'];
    for (let attempt = 0; attempt < 180; attempt++) {
        signal?.throwIfAborted();
        let response;
        try { response = await providerResponse(requestProvider, { url, method: 'GET', headers, signal }); }
        catch (error) {
            if (protocol !== 'veo-unified' || error.failureCategory !== 'model_not_found' || attempt >= 4) throw error;
            await delay(10000, undefined, { signal });
            continue;
        }
        const payload = await response.json();
        const status = plan ? plan.parseStatus(payload) : extractVideoStatus(payload, protocol);
        const resultUrl = plan ? plan.parseResultUrl(payload) : extractVideoResult(payload, protocol).url;
        if (failed.includes(status)) { await onOutcome?.(id, false, payload); throw savedExecutionError('provider_request_failed'); }
        if (resultUrl) { await onOutcome?.(id, true, payload); return { url: resultUrl, headers: {} }; }
        if (completed.includes(status)) {
            if (protocol !== 'veo-openai') throw savedExecutionError('no_video_in_response');
            await onOutcome?.(id, true, payload);
            return { url: resolveProviderUrl(provider, model, 'video', { action: 'download', videoId: id }), headers: headersFor(provider, protocol, false) };
        }
        await delay(10000, undefined, { signal });
    }
    throw savedExecutionError('timeout');
}

export async function generateSavedVideos(node, inputs, { state, signal, requestProvider, resolveMentions, publishVideo }) {
    const { model, provider, protocol } = modelConfiguration(state, node, 'video');
    const { plan, prompt, request } = await resolveVideoRequest(node, inputs, { state, model, provider, protocol, signal, resolveMentions });
    const count = Math.max(1, parseInt(node.data.generationCount, 10) || 1);
    for (let index = 0; index < count; index++) {
        signal?.throwIfAborted();
        const response = await submitSavedProvider(state, node, model, provider, { signal, settings: node.data }, requestProvider, { ...request, signal });
        const creation = await response.json();
        const id = plan ? plan.parseTaskId(creation) : extractVideoTaskId(creation, protocol);
        if (!id) {
            await recordSavedTaskOutcome(state, node, model, '', false, creation, {}, response.requestStatisticsId);
            throw savedExecutionError('no_video_in_response');
        }
        let result;
        try {
            result = await waitForVideoResult(id, { model, provider, protocol, requestProvider, signal, plan,
                onOutcome: (taskId, success, payload) => recordSavedTaskOutcome(state, node, model, taskId, success, payload, {}, response.requestStatisticsId) });
        } catch (error) {
            await recordSavedTaskOutcome(state, node, model, id, false, null, {}, response.requestStatisticsId, signal?.aborted ? 'cancelled' : 'failed');
            throw error;
        }
        const download = await providerResponse(requestProvider, { ...result, method: 'GET', signal });
        const video = await download.blob();
        if (!video.size || !/^video\/[\w.+-]+$/i.test(video.type)) throw savedExecutionError('no_video_in_response');
        const dataUrl = await blobDataUrl(video);
        await publishVideo({ dataUrl, id, status: 'completed', prompt });
    }
}

async function submitSavedProvider(state, node, model, provider, overrides, requestProvider, request, attachments) {
    await reserveRunCost(state, node, model, provider, overrides);
    const record = createHistoricalRequestRecorder({ node, model, provider, overrides, source: state.requestStatisticsSource,
        workflowId: state.activeWorkflowId, recordRequest: state.recordModelRequest });
    try {
        const response = await providerResponse(requestProvider, request, attachments);
        const payload = response.headers?.get('content-type')?.includes('json') ? await response.clone().json().catch(() => null) : null;
        const protocol = getEffectiveProtocol(model, provider);
        const taskId = payload && (protocol === 'newapi-image-async' ? extractAsyncImageTaskId(payload) : model.taskType === 'video' ? extractVideoTaskId(payload, protocol) : '');
        await record(true, taskId ? { payload, imageTaskId: taskId } : payload, response.status, taskId ? 'submitted' : 'succeeded');
        response.requestStatisticsId = record.id;
        return response;
    } catch (error) {
        await record(false, null, error?.serverResponse?.status ?? error?.status, overrides.signal?.aborted ? 'cancelled' : 'failed');
        throw error;
    }
}

async function recordSavedTaskOutcome(state, node, model, taskId, success, payload, usage = {}, id, outcome) {
    try { await state.recordModelRequest?.({ id, updateOnly: true, nodeId: node.id, workflowId: state.activeWorkflowId, taskId, success, outcome,
        usage: { ...readObservedRequestUsage(payload, model), ...usage } }); } catch { /* The submission already has a durable record. */ }
}
