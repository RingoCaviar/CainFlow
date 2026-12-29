import { protocolCatalog } from '../model-api/index.js';
import { isUncertainDelivery, mediaResponseFailure, parseMediaResponse, savedMediaRequester } from '../execution/provider-access.js';
import { canUseProviderModel, modelDelivery, resolveProviderSelection } from '../execution/model-runtime.js';
import { isSeedreamLayerMode } from '../execution/seedream-layers.js';
import { consumeSeedreamResults } from '../execution/seedream-group-response.js';
import { isSeedreamMultiResult } from '../execution/seedream-groups.js';
import { imageVariantId, seedreamResultMetadata } from '../execution/seedream.js';
import { rememberMediaTask, submittedTasks, taskSession, taskDownload, taskStatus } from '../execution/media-task-runtime.js';
import { getPrimaryTextInput } from '../execution/execution-data-utils.js';
import { buildImageRequestPrompt, createImageRequestPlan } from '../execution/image-request-plan.js';
import { buildVideoSubmission } from '../execution/media-input-plan.js';
import { buildOpenAiImageEditFormData } from '../execution/openai-image-edit-form.js';
import {
    extractAsyncImageResult, extractAsyncImageStatus, extractAsyncImageTaskId, extractImageResult, getEffectiveProtocol,
    extractVideoResult, extractVideoStatus, extractVideoTaskId, getImageMedia, getResolvedProviderForModel, normalizeModelTaskType, resolveProviderUrl
} from '../execution/provider-request-utils.js';
import { createChatRequestPlan, requestChatCompletion } from '../execution/chat-request-plan.js';
import { FILE_ATTACHMENTS_PORT, fileAttachmentError, modelFileRejection, prepareModelFileAttachments } from '../execution/model-file-attachments.js';
import { appendReferenceDescriptions } from '../execution/reference-image-description.js';
import { getProtocolSnapshot } from '../execution/protocols/index.js';
import { readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { validateUniversalImageInputs } from '../../nodes/universal-input-policy.js';
import { resolveVideoExecutionInputRecord } from '../../nodes/video-execution-input-record.js';

const imageDataPattern = /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml));base64,([A-Za-z0-9+/]+={0,2})$/i;

export function savedExecutionError(failureCategory) {
    return Object.assign(new Error(failureCategory), { failureCategory });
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
    const matches = state.models.filter(item => item.id === node.data.apiConfigId && normalizeModelTaskType(item.taskType, item) === taskType);
    const model = matches.length === 1 ? matches[0] : null;
    const provider = model && getResolvedProviderForModel(model, state.providers, node.data.providerId);
    if (model?.providerModelId) {
        const selection = { providerId: node.data.providerId, providerModelId: model.providerModelId, taskType };
        try {
            const selected = resolveProviderSelection({ ...state, selection }, taskType);
            if (selected.model !== model || selected.provider !== provider || !canUseProviderModel(model, provider)) {
                throw savedExecutionError('provider_model_mismatch');
            }
        } catch { throw savedExecutionError('provider_model_mismatch'); }
        node.delivered = () => modelDelivery(model, provider);
    }
    if (!model?.providerModelId || !provider?.endpoint || (taskType !== 'chat' && !provider.modelAccess)) {
        throw savedExecutionError('provider_model_mismatch');
    }
    if (taskType === 'chat') return { model, provider };
    const protocol = getEffectiveProtocol(model, provider);
    return { model, provider, protocol };
}

function headersFor(json = true) {
    return json ? { 'Content-Type': 'application/json' } : {};
}

async function providerResponse(requestProvider, request, attachments) {
    if (typeof requestProvider !== 'function') throw savedExecutionError('provider_request_failed');
    let response;
    try {
        response = await requestProvider(request);
    } catch (error) {
        if (request.signal?.aborted) throw error;
        throw Object.assign(savedExecutionError('connection_interrupted'), {
            delivery: error?.delivery ?? 'possibly_sent', attempts: error?.attempts
        });
    }
    if (!response?.ok) {
        await response?.body?.cancel().catch(() => {});
        const rejection = modelFileRejection(attachments, response?.status);
        if (rejection) throw fileAttachmentError(rejection);
        throw mediaResponseFailure(providerFailure(response?.status), response?.status);
    }
    return response;
}

async function inlineImage(value, requestProvider, signal, { allowRemote = false } = {}) {
    const match = typeof value === 'string' && value.match(imageDataPattern);
    if (match) return new Blob([Buffer.from(match[2], 'base64')], { type: match[1].toLowerCase() });
    if (!allowRemote || typeof value !== 'string' || !/^https?:\/\//i.test(value)) throw savedExecutionError('input');
    const response = await providerResponse(requestProvider, { url: value, method: 'GET', headers: {}, signal });
    const blob = await response.blob();
    if (!blob.size || !/^image\/(?:png|jpeg|webp|gif|svg\+xml)$/i.test(blob.type)) throw savedExecutionError('no_image_in_response');
    return blob;
}

async function acquireImage(url, requestProvider, signal) {
    try {
        const image = await inlineImage(url, requestProvider, signal, { allowRemote: true });
        return `data:${image.type};base64,${Buffer.from(await image.arrayBuffer()).toString('base64')}`;
    } catch (error) {
        throw Object.assign(savedExecutionError(error?.failureCategory || 'media_download_failed'), { deliveryStage: 'acquire' });
    }
}

async function waitForAsyncImage(createResult, { node, index, executionId, checkpointTask, model, provider, protocol, requestProvider, signal }) {
    const taskId = extractAsyncImageTaskId(createResult);
    if (!taskId) throw savedExecutionError('no_image_in_response');
    rememberMediaTask(node, taskId, model, provider, index, executionId);
    await checkpointTask?.(node, 'imageTaskId', taskId);
    const polling = taskSession(node, model, provider, signal, 5000, 180);
    const url = resolveProviderUrl(provider, model, 'image', { action: 'query', imageTaskId: taskId });
    const headers = { ...headersFor(), Accept: 'application/json' };
    for (let attempt = 0; attempt < 180; attempt++) {
        signal?.throwIfAborted();
        const response = await providerResponse(request => polling.query(({ signal }) => requestProvider({ ...request, signal })), { url, operation: 'poll', method: 'GET', headers, signal });
        const payload = await parseMediaResponse(response, JSON.parse, model);
        const result = extractAsyncImageResult(payload);
        const status = extractAsyncImageStatus(payload);
        taskStatus(node, status);
        if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status)) throw savedExecutionError('provider_request_failed');
        if (result.url || ['completed', 'succeeded', 'success'].includes(status)) return result;
    }
    throw savedExecutionError('timeout');
}

export async function generateSavedImages(node, inputs, { state, signal, transport, requestProvider, resolveMentions, publishImage, checkpointTask, groupRun, readAttachment, executionId = crypto.randomUUID() }) {
    const { model, provider } = modelConfiguration(state, node, 'image');
    requestProvider = savedMediaRequester(provider, requestProvider, transport, model, executionId);
    const settings = readImageGenerationSettings(node);
    const promptText = buildImageRequestPrompt({ state, nodeId: node.id, settings, inputs });
    const resolved = await resolveMentions(node, inputs, [promptText], { signal });
    const [prompt] = resolved.prompts;
    inputs = resolved.inputs;
    if (!prompt && !isSeedreamLayerMode(getEffectiveProtocol(model, provider), settings.protocolParams)) throw savedExecutionError('input');
    if (validateUniversalImageInputs({ state, node, inputs })) throw savedExecutionError('input');
    const requestPlan = createImageRequestPlan({ model, provider, settings, prompt, inputs, thinking: node.data.thinking });
    const { protocol, asyncImage, edit, url } = requestPlan;
    const attachments = await requestPlan.readAttachments({ signal, transport, read: readAttachment,
        readImage: (value, requestSignal) => inlineImage(value, requestProvider, requestSignal, { allowRemote: true }) });
    const body = requestPlan.buildBody(attachments);

    const offset = node.remoteTaskSubmitted ? submittedTasks(node).length : 0;
    for (let index = 0; index < settings.generationCount; index++) {
        signal?.throwIfAborted();
        const payload = edit
            ? await buildOpenAiImageEditFormData(body, inputs, model.modelId, value => inlineImage(value))
            : JSON.stringify(body);
        const response = await providerResponse(requestProvider, { url, method: 'POST', headers: headersFor(!edit),
            body: payload, signal, firstByteTimeoutMs: requestPlan.firstByteTimeoutMs }, attachments);
        if (protocol === 'seedream' && isSeedreamMultiResult(body)) {
            const group = groupRun.beginRequest();
            const history = { prompt, model: model.name || model.modelId };
            await consumeSeedreamResults(response, body, { requestIndex: group.requestIndex, signal, delivery: requestPlan.mediaPlan.profile.delivery, modelId: imageVariantId(model, protocol),
                onUpdate: members => group.onUpdate(members.map(member => ({ ...member, history }))),
                async resolveImage(item) {
                    const result = extractImageResult(provider, { data: [item] }, model, body.layer_decomposition && item.z_index > 0 ? 'png' : body.output_format);
                    if (result?.dataUrl) return result.dataUrl;
                    return acquireImage(result.url, requestProvider, signal);
                }
            });
            continue;
        }
        const responseBody = await parseMediaResponse(response, JSON.parse, model);
        const result = asyncImage ? await waitForAsyncImage(responseBody, { node, index: offset + index, executionId, checkpointTask, model, provider, protocol, requestProvider, signal })
            : extractImageResult(provider, responseBody, model, body.output_format);
        let dataUrl = result?.dataUrl;
        if (!dataUrl && result?.url) {
            const read = () => acquireImage(result.url, requestProvider, signal);
            dataUrl = await (asyncImage ? taskDownload(node, read) : read());
        }
        if (!imageDataPattern.test(dataUrl || '')) {
            throw mediaResponseFailure(savedExecutionError('no_image_in_response'), response.status);
        }
        await publishImage(dataUrl, protocol === 'seedream' ? seedreamResultMetadata(responseBody, response.headers) : undefined,
            { asyncImage, count: settings.generationCount, response });
    }
}

export async function runSavedConversation(node, inputs, { state, signal, resolveMentions, readAttachment, transport }) {
    const { model, provider } = modelConfiguration(state, node, 'chat');
    const promptText = appendReferenceDescriptions(getPrimaryTextInput(inputs.prompt) || node.data.prompt || '', state, node.id);
    const resolved = await resolveMentions(node, inputs, [promptText, node.data.sysprompt || ''], { signal });
    const [prompt, systemPrompt] = resolved.prompts;
    inputs = resolved.inputs;
    const attachments = await prepareModelFileAttachments(inputs[FILE_ATTACHMENTS_PORT], {
        task: 'chat'
    }, { signal, read: readAttachment });
    const plan = createChatRequestPlan({ model, provider, systemPrompt,
        messages: [{ role: 'user', content: prompt }], thinking: node.data.thinking,
        searchEnabled: node.data.search === true, drafts: node.data.modelDrafts, customParams: inputs.params, attachments,
        media: getImageMedia(inputs) });
    if (!transport) throw savedExecutionError('provider_request_failed');
    const completion = await requestChatCompletion(plan, { transport, signal });
    signal?.throwIfAborted();
    if (completion.usage) (node.modelUsage ||= []).push(completion.usage);
    return completion.text;
}

async function resolveVideoRequest(node, inputs, { state, model, provider, protocol, signal, resolveMentions }) {
    const declared = getProtocolSnapshot(protocol);
    if (!declared?.taskTypes?.includes('video')) throw savedExecutionError('unsupported_node');
    const { prompt: localPrompt, protocolParams: draft = {} } = node.data;
    const connections = state.connections.filter(edge => edge.to.nodeId === node.id && state.nodes.get(edge.from.nodeId)?.enabled !== false);
    const record = resolveVideoExecutionInputRecord({ protocol: declared, modelId: model.modelId, inputs, connections,
        prompt: draft.prompt || localPrompt || '' });
    if (!record.valid) throw savedExecutionError('input');
    const resolved = await resolveMentions(node, record.inputs,
        [appendReferenceDescriptions(record.prompt, state, node.id), draft.systemPrompt || ''],
        { signal, videoPorts: record.projection.ports });
    const [userPrompt, systemPrompt] = resolved.prompts;
    const prompt = [systemPrompt, userPrompt].filter(Boolean).join('\n');
    const videoInputs = resolved.inputs;
    if (!prompt.trim() && !record.projection.promptOptional) throw savedExecutionError('input');
    const body = buildVideoSubmission({ model, provider, prompt, inputs: videoInputs, settings: node.data });
    return { prompt, request: { url: resolveProviderUrl(provider, model, 'video', { action: 'create' }), method: 'POST',
        headers: headersFor(), body: JSON.stringify(body) } };
}

async function waitForVideoResult(id, { node, model, provider, protocol, requestProvider, signal }) {
    const url = resolveProviderUrl(provider, model, 'video', { action: 'query', videoId: id });
    const headers = { ...(headersFor()), Accept: 'application/json' };
    const completed = ['completed', 'succeeded', 'success'];
    const failed = ['failed', 'error', 'cancelled', 'canceled', 'expired'];
    const polling = taskSession(node, model, provider, signal, 10000, 180);
    for (let attempt = 0; attempt < 180; attempt++) {
        signal?.throwIfAborted();
        let response;
        try { response = await providerResponse(request => polling.query(({ signal }) => requestProvider({ ...request, signal })), { url, operation: 'poll', method: 'GET', headers, signal }); }
        catch (error) {
            if (protocol !== 'veo-unified' || error.failureCategory !== 'model_not_found' || attempt >= 4) throw error;
            continue;
        }
        const payload = await parseMediaResponse(response, JSON.parse, model);
        const returnedId = extractVideoTaskId(payload, protocol);
        if (returnedId && returnedId !== id) throw savedExecutionError('provider_request_failed');
        const status = extractVideoStatus(payload, protocol);
        taskStatus(node, status);
        const resultUrl = extractVideoResult(payload, protocol).url;
        if (failed.includes(status)) throw savedExecutionError('provider_request_failed');
        if (resultUrl && completed.includes(status)) return { url: resultUrl, headers: {} };
        if (completed.includes(status)) {
            if (!protocolCatalog.get(model.protocolId)?.download) throw savedExecutionError('no_video_in_response');
            return { url: resolveProviderUrl(provider, model, 'video', { action: 'download', videoId: id }), headers: headersFor(false) };
        }
    }
    throw savedExecutionError('timeout');
}

export async function generateSavedVideos(node, inputs, { state, signal, transport, requestProvider, resolveMentions, checkpointTask, publishVideo, executionId = crypto.randomUUID() }) {
    const { model, provider, protocol } = modelConfiguration(state, node, 'video');
    const requestResult = requestProvider;
    requestProvider = savedMediaRequester(provider, requestProvider, transport, model, executionId);
    const { prompt, request } = await resolveVideoRequest(node, inputs, { state, model, provider, protocol, signal, resolveMentions });
    const count = Math.max(1, parseInt(node.data.generationCount, 10) || 1);
    const offset = node.remoteTaskSubmitted ? submittedTasks(node).length : 0;
    for (let index = 0; index < count; index++) {
        signal?.throwIfAborted();
        let response, id;
        try {
            response = await providerResponse(requestProvider, { ...request, signal });
            const creation = await parseMediaResponse(response, JSON.parse, model);
            id = extractVideoTaskId(creation, protocol);
            if (!id) throw savedExecutionError('no_video_in_response');
        } catch (error) {
            if (!response && !isUncertainDelivery(error)) throw error;
            rememberMediaTask(node, undefined, model, provider, offset + index, executionId, response ? 'response_received' : error.delivery);
            throw savedExecutionError('submission_unknown');
        }
        rememberMediaTask(node, id, model, provider, offset + index, executionId);
        await checkpointTask?.(node, 'videoId', id);
        const result = await waitForVideoResult(id, { node, model, provider, protocol, requestProvider, signal });
        // The worker bridge also checks configured origins. Never forward a grant to a task URL.
        const temporary = !protocolCatalog.get(model.protocolId)?.download;
        if (temporary) {
            const target = new URL(result.url);
            if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
                target.origin !== new URL(provider.endpoint).origin) {
                throw savedExecutionError('provider_target_rejected');
            }
        }
        const download = await taskDownload(node, () => providerResponse(temporary ? requestResult : requestProvider,
            { ...result, method: 'GET', signal }));
        const video = await download.blob();
        if (!video.size || !/^video\/[\w.+-]+$/i.test(video.type)) throw savedExecutionError('no_video_in_response');
        const dataUrl = `data:${video.type};base64,${Buffer.from(await video.arrayBuffer()).toString('base64')}`;
        await publishVideo({ dataUrl, id, status: 'completed', prompt });
    }
}
