import { createSeedreamRunResults } from '../execution/seedream-group-response.js';
import { runReadyWorkflowNodes } from '../execution/workflow-node-scheduler.js';
import { canReuseCommerceOutput } from '../ecommerce-image-set/commerce-reference-revision.js';
import { escapeHtml, splitTextForTextSplitNode } from '../../core/common-utils.js';
import { isMultiConnectionInput, orderInputConnections, MAX_REFERENCE_IMAGE_COUNT } from '../../nodes/reference-image-ports.js';
import { projectImageOutput } from '../../nodes/image-output-projection.js';
import { createImageGenerationRevisionApi } from '../../nodes/image-generation-revision.js';
import { resolvePromptImageMentions } from '../../nodes/prompt-image-mentions.js';
import { validateUniversalImageInputs } from '../../nodes/universal-input-policy.js';
import { generateCameraPrompt } from '../camera/camera-prompt-utils.js';
import {
    appendReferenceImages, coerceCustomParamValue, getImageImportMediaAssetReferences, getPrimaryTextInput,
    getTextInputList, normalizeImageList
} from '../execution/execution-data-utils.js';
import { planSavedWorkflowExecution, fixedChat } from './saved-canvas-planning.js';
import { estimateWorkflowCost, prepareCostEstimateTokenCounter } from '../execution/workflow-cost-estimate.js';
import { batchSweepResultKeys, batchSweepRoundFields, captureBatchSweepReferences, executeBatchSweepImageCombination, loadBatchSweepReferences, runBatchSweepRound } from '../batch-sweep/batch-sweep-runner.js';
import { projectBatchSweepSource, readBatchSweepInputs } from '../batch-sweep/batch-sweep-inputs.js';
import { selectedBatchSweepAssets } from '../batch-sweep/batch-sweep-selection.js';
import { createRunCostGuard, reserveRunCost } from '../execution/run-cost-guard.js';
export { planSavedWorkflowExecution } from './saved-canvas-planning.js';
import { buildInputBatches, shouldRunNodeForEachInput } from '../execution/workflow-runner.js';
import { createReferenceImageCatalog } from '../media/reference-image-catalog.js';
import { createFileImportRunReader, fileImportOutput, findImageFileSource, getFileDerivedInputConnection, hasOriginalFileInput, isOriginalFileImport, originalFileValue } from '../workflow/file-import.js';
import { FILE_ATTACHMENTS_PORT } from '../execution/model-file-attachments.js';
import { normalizeVisualStyle } from '../visual-style/visual-style.js';
import { executeArkInference } from '../execution/ark-inference.js';
import { getResolvedProviderForModel, normalizeModelTaskType } from '../execution/provider-request-utils.js';
import { generateSavedImages, generateSavedVideos, runSavedConversation, savedExecutionError } from './saved-canvas-provider-execution.js';

export const SAVED_EXECUTABLE_TYPES = Object.freeze([
    'Text', 'TextMerge', 'TextSplit', 'CustomParams', 'TextChat', 'ImageImport', 'ImagePreview', 'ImageMerge',
    'ImageCompare', 'VisualStyle', 'CameraControl', 'ImageGenerate', 'BatchSweep', 'VideoGenerate', 'ArkInference'
]);

const imageData = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/i;
const svgDataPrefix = /^data:image\/svg\+xml;/i;

function entriesForNumberedPorts(inputs, prefix) {
    return Object.entries(inputs).filter(([port]) => port.startsWith(prefix) && /^\d+$/.test(port.slice(prefix.length)))
        .sort(([a], [b]) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
}

function customParams(node, inputs) {
    const result = Object.create(null);
    const { params, customParams: legacyParams } = node.data;
    const rows = Array.isArray(params) ? params : Array.isArray(legacyParams) ? legacyParams : [];
    for (const row of rows) {
        const key = String(row?.key || '').trim();
        if (!key) continue;
        const port = `param_${key}`;
        if (Object.hasOwn(inputs, port)) {
            const value = inputs[port];
            result[key] = typeof value === 'string' ? coerceCustomParamValue(value) : value;
        } else {
            result[key] = coerceCustomParamValue(row.value);
        }
    }
    return result;
}

function writeNode(node, fields) {
    Object.assign(node.saved, fields);
    Object.assign(node.data, fields);
    if (node.saved.data && typeof node.saved.data === 'object') Object.assign(node.saved.data, fields);
}


function textSplit(node, text) {
    const { delimiter = '', removeEmptyLines, mergeOutputEnabled, outputCount } = node.data;
    const count = mergeOutputEnabled ? 0 : Math.max(0, parseInt(outputCount, 10) || 0);
    const parts = splitTextForTextSplitNode(text, delimiter, { removeEmptyLines: removeEmptyLines === true });
    return count ? parts.slice(0, count) : parts;
}


export async function executeSavedWorkflow({ document, models = [], providers = [], nodeIds, targetNodeId, groupId, batchSweepRetry, costLimits, authorizeCost, recordModelRequest,
    signal, getNodeSignal, isNodeStopped = () => false, imageBatch = false, loadMedia, loadFileValue, getHistoryEntry, saveMedia, commitGeneration, requestProvider }) {
    const { document: saved, nodes, plan, enabledNodeIds } = planSavedWorkflowExecution({ document, nodeIds, targetNodeId, groupId, imageBatch, batchSweepRetry });
    if (!plan) return { outcome: 'no-execution', nodeResults: [], document: saved };
    const state = { nodes, groups: saved.groups, connections: saved.connections, models, providers, activeWorkflowId: saved.workflowId, recordModelRequest, requestStatisticsSource: 'mcp' };
    if (authorizeCost) {
        if (enabledNodeIds.some(id => nodes.get(id)?.type === 'TextChat')) await prepareCostEstimateTokenCounter(models);
        state.runCostGuard = createRunCostGuard({ estimate: estimateWorkflowCost(state, plan, { isFixedTextChatWithCachedResult: fixedChat }),
            limits: costLimits, batch: enabledNodeIds.some(id => nodes.get(id)?.type === 'BatchSweep'), authorize: authorizeCost });
        try { await state.runCostGuard.start(); }
        catch (error) {
            if (error.name !== 'AbortError') throw error;
            return { outcome: 'stopped', nodeResults: [], document: saved };
        }
    }

    const outcomes = new Map();
    const publishedSeedreamGroups = new Map();
    const outputs = new Map();
    const cachedOutputs = new Map();
    const media = new Map();
    const readOriginal = createFileImportRunReader(saved.workflowId, {
        readInfo(_workflowId, nodeId, reference) {
            if (!loadFileValue) throw savedExecutionError('input');
            return loadFileValue(nodeId, reference.id, 'original');
        },
        async readOutput(workflowId, nodeId, reference, port, info) {
            const value = await loadFileValue(nodeId, reference.id, port, info.version);
            return port === 'video' ? originalFileValue(workflowId, nodeId, reference, value) : value;
        }
    });
    const readAttachment = file => loadFileValue(file.fileImport.nodeId, file.fileImport.id, 'attachment', file.version);
    const generationRevision = createImageGenerationRevisionApi({ state,
        getCachedOutputValue: (node, port) => outputs.get(node.id)?.[port] ?? cachedOutputs.get(node.id)?.[port] });
    const referenceCatalog = createReferenceImageCatalog({ state, getImageAsset: readAsset, getHistoryEntry });

    async function resolveMentions(node, inputs, prompts, { signal, videoPorts } = {}) {
        try {
            return await resolvePromptImageMentions({ node, inputs, prompts, signal, videoPorts, workflowId: saved.workflowId,
                getUpstream: () => referenceCatalog.getUpstream(node.id), readImage: referenceCatalog.readImage });
        } catch (error) {
            if (signal?.aborted) throw error;
            throw savedExecutionError('input');
        }
    }

    async function readAsset(assetKey) {
        if (!assetKey.startsWith('media:') || !media.has(assetKey) && typeof loadMedia !== 'function') return null;
        if (!media.has(assetKey)) media.set(assetKey, Promise.resolve().then(() => loadMedia(assetKey)));
        const dataUrl = await media.get(assetKey);
        return imageData.test(dataUrl || '') ? dataUrl : null;
    }

    async function savedImages(node) {
        if (node.type === 'ECommerceImageSet' && !await canReuseCommerceOutput(state, node, readAsset)) {
            throw Object.assign(savedExecutionError('commerce_reference'), { commerceSourceId: node.id });
        }
        if (node.type === 'ImageImport' && node.data.importMode === 'url') {
            return /^https?:\/\//i.test(node.data.imageUrl || '') ? [node.data.imageUrl] : [];
        }
        const keys = node.type === 'ImageImport' ? getImageImportMediaAssetReferences(node) :
            (node.data.mediaAssetKeys?.length ? node.data.mediaAssetKeys : [node.data.imageAssetKey]).filter(key => typeof key === 'string' && key);
        const missing = node.data.mediaIntegrity?.missingItems?.length;
        if (missing) throw savedExecutionError('input');
        if (!keys.length) {
            const inlineImages = normalizeImageList(node.data.imageDataList || node.data.imageData || node.data.image);
            return inlineImages.filter(value => imageData.test(value) && !svgDataPrefix.test(value));
        }
        if (node.type === 'ImageImport') {
            for (const key of keys) {
                const value = await readAsset(key);
                if (value) return [value];
            }
            throw savedExecutionError('input');
        }
        const values = await Promise.all(keys.map(readAsset));
        if (values.some(value => !value)) throw savedExecutionError('input');
        return projectImageOutput(node, values).images;
    }

    async function outputFor(node, port, resolvingParams) {
        if (isOriginalFileImport(node)) return readOriginal(node, port);
        if (node.type === 'BatchSweep' && port === 'image') {
            const selected = selectedBatchSweepAssets(node);
            if (!selected.length) throw Object.assign(savedExecutionError('batch_sweep_selection_required'), { message: '请先确认批量实验选图' });
            const images = await Promise.all(selected.map(readAsset));
            if (images.some(image => !image)) throw savedExecutionError('input');
            return images;
        }
        const output = outputs.get(node.id);
        if (output) return output[port];
        const original = port === 'image' ? findImageFileSource(node, state) : null;
        if (original) return readOriginal(original, port);
        if (node.type === 'Text' && port === 'text') {
            const edge = getFileDerivedInputConnection(node, state, 'text');
            if (edge) return outputFor(nodes.get(edge.from.nodeId), edge.from.port, resolvingParams);
        }
        if ((node.type === 'ImageMerge' && port === 'image' || node.type === 'TextMerge' && port === 'text')
            && hasOriginalFileInput(node, state)) {
            const inputs = await collectInputs(node, state.connections.filter(edge => edge.to.nodeId === node.id), resolvingParams);
            return entriesForNumberedPorts(inputs, port + '_').flatMap(([, value]) => port === 'image' ? normalizeImageList(value) : getTextInputList(value));
        }
        if (port === 'image') return savedImages(node);
        if (port === 'video' && node.type === 'VideoGenerate') return node.data.videos || node.data.video;
        if (port === 'style' && node.type === 'VisualStyle') return normalizeVisualStyle(node.data.visualStyle);
        if (port === 'params' && node.type === 'CustomParams') {
            if (resolvingParams.has(node.id)) throw savedExecutionError('input');
            const connections = state.connections.filter(edge => edge.to.nodeId === node.id);
            const inputs = await collectInputs(node, connections, new Set([...resolvingParams, node.id]));
            return customParams(node, inputs);
        }
        if (node.type === 'TextSplit') {
            const edge = getFileDerivedInputConnection(node, state, 'text');
            const text = edge ? getPrimaryTextInput(await outputFor(nodes.get(edge.from.nodeId), edge.from.port, resolvingParams)) : node.data.text || '';
            const parts = textSplit(node, text);
            if (port === 'text' && node.data.mergeOutputEnabled) return parts;
            if (/^part_\d+$/.test(port)) return parts[Number(port.slice(5)) - 1];
        }
        if (port === 'text' && ['TextChat', 'ArkInference'].includes(node.type)) return node.data.lastText || undefined;
        if (port === 'text') return node.data.texts?.length ? node.data.texts : node.data.text || node.data.cameraPrompt;
        return undefined;
    }

    async function collectInputs(node, connections = plan.inputConnectionsByNode[node.id], resolvingParams = new Set()) {
        const inputs = Object.create(null);
        for (const edge of orderInputConnections(node.type, connections)) {
            const source = nodes.get(edge.from.nodeId);
            if (!source || source.enabled === false) continue;
            const value = await outputFor(source, edge.from.port, resolvingParams);
            const missingExternalOutput = plan?.groupId && plan.mode === 'selected-only' && !plan.scopeNodeSet.has(source.id)
                && (value === undefined || value === null
                    || (Array.isArray(value) && value.length === 0)
                    || (typeof value === 'string' && value.trim() === ''));
            if (missingExternalOutput) throw savedExecutionError('input');
            if (!cachedOutputs.has(source.id)) cachedOutputs.set(source.id, Object.create(null));
            cachedOutputs.get(source.id)[edge.from.port] = value;
            const { port } = edge.to;
            if (port === FILE_ATTACHMENTS_PORT && value !== undefined) {
                (inputs[port] ||= []).push(value);
            } else if (node.type === 'BatchSweep' && port === 'prompt') {
                (inputs.prompt ||= []).push(...getTextInputList(value));
            } else if (isMultiConnectionInput(node.type, port)) {
                if (!normalizeImageList(value).length) throw savedExecutionError('input');
                inputs[port] = appendReferenceImages(inputs[port], value, MAX_REFERENCE_IMAGE_COUNT);
            } else if (value !== undefined) inputs[port] = value;
        }
        return inputs;
    }

    async function storeImages(node, images, nodeSignal) {
        const mediaAssetKeys = [];
        for (const value of images) {
            nodeSignal?.throwIfAborted();
            if (!imageData.test(value) || typeof saveMedia !== 'function') throw savedExecutionError('input');
            const assetKey = await saveMedia(value, node.id);
            if (typeof assetKey !== 'string' || !assetKey.startsWith('media:')) throw savedExecutionError('media_save_failed');
            mediaAssetKeys.push(assetKey);
            media.set(assetKey, Promise.resolve(value));
        }
        return mediaAssetKeys;
    }

    async function saveVideo(node, { dataUrl, ...video }, nodeSignal) {
        nodeSignal?.throwIfAborted();
        if (typeof saveMedia !== 'function') throw savedExecutionError('media_save_failed');
        const assetKey = await saveMedia(dataUrl, node.id);
        if (typeof assetKey !== 'string' || !assetKey.startsWith('media:')) throw savedExecutionError('media_save_failed');
        return { ...video, assetKey, url: '' };
    }

    async function outputImages(node, images, nodeSignal) {
        const keys = images.length ? await storeImages(node, images, nodeSignal) : [];
        nodeSignal?.throwIfAborted();
        writeNode(node, { mediaAssetKeys: keys, imageAssetKey: keys[0] || '', imageCount: keys.length, imageAssetReady: keys.length > 0,
            imageMemoryReleased: keys.length > 0, imagePreviewIndex: Math.min(node.data.imagePreviewIndex || 0, Math.max(0, keys.length - 1)) });
        delete node.saved.mediaIntegrity;
        delete node.data.mediaIntegrity;
        if (node.saved.data) delete node.saved.data.mediaIntegrity;
        return { image: images };
    }

    async function executeNode(node, inputs, nodeSignal) {
        if (isOriginalFileImport(node)) {
            const port = plan.fileAttachmentSourceIds.has(node.id) ? 'file' : fileImportOutput(node.data.fileImport).name;
            return { [port]: await readOriginal(node, port) };
        }
        const providerContext = { state, signal: nodeSignal, requestProvider, resolveMentions, readAttachment };
        switch (node.type) {
            case 'Text': {
                const texts = getTextInputList(inputs.text);
                const text = Object.hasOwn(inputs, 'text') ? texts[0] || '' : node.data.text || '';
                if (!getFileDerivedInputConnection(node, state, 'text')) writeNode(node, { text, texts, textPreviewIndex: 0 });
                return { text: texts.length ? texts : text };
            }
            case 'TextMerge': {
                const texts = entriesForNumberedPorts(inputs, 'text_').flatMap(([, value]) => getTextInputList(value));
                if (!texts.length) throw savedExecutionError('input');
                if (!hasOriginalFileInput(node, state)) writeNode(node, { texts, text: texts.at(-1), textPreviewIndex: 0 });
                return { text: texts };
            }
            case 'TextSplit': {
                const text = Object.hasOwn(inputs, 'text') ? getPrimaryTextInput(inputs.text) : node.data.text || '';
                const parts = textSplit(node, text);
                const merge = node.data.mergeOutputEnabled === true;
                if (hasOriginalFileInput(node, state)) {
                    writeNode(node, { text: '', parts: [], texts: [], fileTextPartCount: parts.length });
                } else writeNode(node, { text, parts, texts: merge ? parts : [] });
                return merge ? { text: parts } : Object.fromEntries(parts.map((part, index) => [`part_${index + 1}`, part]));
            }
            case 'CustomParams':
                return { params: customParams(node, inputs) };
            case 'TextChat': {
                if (fixedChat(node) && plan.targetNodeId !== node.id) return { text: node.data.lastText };
                const batches = shouldRunNodeForEachInput(node, inputs) ? buildInputBatches(node, inputs) : [inputs];
                const texts = [];
                for (const batch of batches) texts.push(await runSavedConversation(node, batch, providerContext));
                nodeSignal?.throwIfAborted();
                const lastText = texts.at(-1);
                writeNode(node, { lastText, lastResponse: escapeHtml(lastText).replace(/\n/g, '<br>'), isSucceeded: true });
                return { text: texts };
            }
            case 'ArkInference': {
                const model = state.models.find(item => item.id === node.data.apiConfigId && normalizeModelTaskType(item.taskType, item) === 'inference');
                const provider = model && getResolvedProviderForModel(model, state.providers, node.data.providerId);
                if (state.runCostGuard && model && provider) {
                    await reserveRunCost(state, node, model, provider, { signal: nodeSignal });
                }
                const payload = await executeArkInference({
                    model, provider, signal: nodeSignal,
                    requestProvider: model?.protocol === 'ark-audio'
                        ? request => requestProvider({ ...request, timeoutSeconds: 1800 })
                        : requestProvider,
                    input: getPrimaryTextInput(inputs.prompt) || node.data.prompt,
                    params: inputs.params ?? node.data.arkParams
                });
                nodeSignal?.throwIfAborted();
                const text = JSON.stringify(payload, null, 2);
                writeNode(node, { lastText: text, isSucceeded: true });
                return { text };
            }
            case 'ImageImport': {
                const images = await savedImages(node);
                if (!images.length) throw savedExecutionError('input');
                return { image: images };
            }
            case 'ImagePreview':
                if (hasOriginalFileInput(node, state)) return { image: normalizeImageList(inputs.image) };
                return normalizeImageList(inputs.image).length ? outputImages(node, normalizeImageList(inputs.image), nodeSignal) : { image: [] };
            case 'ImageMerge': {
                if (validateUniversalImageInputs({ state, node, inputs })) throw savedExecutionError('input');
                const images = entriesForNumberedPorts(inputs, 'image_').flatMap(([, value]) => normalizeImageList(value));
                if (!images.length) throw savedExecutionError('input');
                if (hasOriginalFileInput(node, state)) return { image: images };
                return outputImages(node, images, nodeSignal);
            }
            case 'ImageCompare': {
                const a = normalizeImageList(inputs.imageA)[0];
                const b = normalizeImageList(inputs.imageB)[0];
                if (!b) throw savedExecutionError('input');
                if (hasOriginalFileInput(node, state)) return { image: [b] };
                const output = await outputImages(node, [b], nodeSignal);
                writeNode(node, { compareImageA: /^https?:\/\//i.test(a || '') ? a : '', compareImageB: '' });
                return output;
            }
            case 'VisualStyle':
                return { style: normalizeVisualStyle(node.data.visualStyle) };
            case 'CameraControl': {
                const { pitch = 12, yaw = 28, distance = 6.5, fov = 50, roll = 0 } = node.data;
                const text = generateCameraPrompt({ pitch, yaw, distance, fov, roll });
                writeNode(node, { text, cameraPrompt: text });
                return { text, image: normalizeImageList(inputs.image).slice(0, 1) };
            }
            case 'ImageGenerate': {
                const recipe = generationRevision.beginAttempt(node, inputs);
                const batches = shouldRunNodeForEachInput(node, inputs) ? buildInputBatches(node, inputs) : [inputs];
                const images = [], metadata = [];
                let groupedOutput;
                const groupRun = createSeedreamRunResults(async image => (await storeImages(node, [image], nodeSignal))[0], members => {
                    const keys = members.map(item => item.asset);
                    groupedOutput = { image: members.map(item => item.image) };
                    publishedSeedreamGroups.set(node.id, { partialGeneration: true,
                        generatedHistory: members.map(item => item.history), images: groupedOutput.image, mediaAssetKeys: keys });
                    writeNode(node, { mediaAssetKeys: keys, imageAssetKey: keys[0], imageCount: keys.length, imageAssetReady: true,
                        imageMemoryReleased: true, imagePreviewIndex: Math.min(node.data.imagePreviewIndex || 0, keys.length - 1),
                        seedreamResults: members.map(item => item.metadata) });
                    delete node.saved.mediaIntegrity;
                    delete node.data.mediaIntegrity;
                    if (node.saved.data) delete node.saved.data.mediaIntegrity;
                });
                for (const batch of batches) {
                    await generateSavedImages(node, batch, { ...providerContext, groupRun, publishImage(image, details) {
                        images.push(image);
                        if (details) metadata.push(details);
                    } });
                }
                const output = groupedOutput || await outputImages(node, images, nodeSignal);
                if (node.data.seedreamLastFailure) writeNode(node, { seedreamLastFailure: null });
                if (!groupedOutput && (metadata.length || node.data.seedreamResults)) writeNode(node, { seedreamResults: metadata });
                const partial = Boolean(groupedOutput && node.data.seedreamResults.some(item => item.group.errors.length > 0));
                generationRevision.completeAttempt(recipe, { succeeded: true, partial });
                writeNode(node, { generationRevision: node.data.generationRevision, isSucceeded: true });
                return output;
            }
            case 'BatchSweep': {
                const existingRound = batchSweepRetry ? node.data.batchSweepRound : undefined;
                const references = existingRound ? await loadBatchSweepReferences(existingRound, readAsset) : normalizeImageList(inputs.referenceImages);
                const prompts = [inputs.prompt].flat().filter(value => typeof value === 'string');
                const projectedReferences = readBatchSweepInputs(new Map([...nodes.values()].map(source => [source.id, projectBatchSweepSource(source)])), state.connections, node.id).references;
                const referenceIdentities = existingRound?.referenceIdentities ?? await captureBatchSweepReferences(references, projectedReferences, async image => (await storeImages(node, [image], nodeSignal))[0]);
                const round = await runBatchSweepRound(node.data.batchSweep, { models, providers, prompts, references, referenceIdentities, signal: nodeSignal,
                    existingRound, retry: batchSweepRetry,
                    onUpdate: current => writeNode(node, batchSweepRoundFields(current)),
                    async execute(combination, publish) {
                        const publishImage = async (image, metadata) => {
                            const [assetKey] = await storeImages(node, [image], nodeSignal);
                            return publish({ assetKey, requestIndex: metadata?.requestIndex, imageIndex: metadata?.image_index, ...(metadata?.group ? { group: metadata.group } : {}) });
                        };
                        await executeBatchSweepImageCombination(node, combination, providerContext, publishImage);
                    }
                });
                if (!batchSweepResultKeys(round).length && !nodeSignal?.aborted) throw savedExecutionError('no_image_in_response');
                return { image: [] };
            }
            case 'VideoGenerate': {
                const batches = shouldRunNodeForEachInput(node, inputs) ? buildInputBatches(node, inputs) : [inputs];
                const videos = [];
                for (const batch of batches) {
                    await generateSavedVideos(node, batch, { ...providerContext,
                        publishVideo: async video => videos.push(await saveVideo(node, video, nodeSignal)) });
                }
                nodeSignal?.throwIfAborted();
                const last = videos.at(-1);
                writeNode(node, { videos, videoId: last.id, videoAssetKey: last.assetKey, videoStatus: last.status,
                    videoStatusText: '视频生成完成', videoUrl: '', mediaAssetKeys: videos.map(item => item.assetKey), isSucceeded: true });
                return { video: videos };
            }
            default:
                throw savedExecutionError('unsupported_node');
        }
    }

    async function runNode(id) {
        const node = nodes.get(id);
        const branchSignal = getNodeSignal?.(id);
        const nodeSignal = signal && branchSignal ? AbortSignal.any([signal, branchSignal]) : branchSignal || signal;
        const generates = ['ImageGenerate', 'BatchSweep', 'VideoGenerate'].includes(node.type);
        const prior = generates && commitGeneration ? structuredClone(node.saved) : null;
        const priorRound = node.data.batchSweepRound;
        let result, output, failureReport;
        try {
            nodeSignal?.throwIfAborted();
            if (isNodeStopped(id) || plan.incomingConnectionsByNode[id].some(edge => outcomes.get(edge.from.nodeId)?.failureCategory === 'cancelled')) {
                throw savedExecutionError('cancelled');
            }
            const failedInput = plan.incomingConnectionsByNode[id].map(edge => outcomes.get(edge.from.nodeId)).find(result => result?.succeeded === false);
            if (failedInput) throw Object.assign(savedExecutionError('input'), { fileImportFailure: failedInput.fileImportFailure,
                archiveDependency: failedInput.failureCategory === 'history_save_failed' || failedInput.archiveDependency });
            output = await executeNode(node, await collectInputs(node), nodeSignal);
            nodeSignal?.throwIfAborted();
            const original = isOriginalFileImport(node);
            const texts = original || (['Text', 'TextSplit', 'TextMerge'].includes(node.type) && hasOriginalFileInput(node, state)) ? [] :
                getTextInputList(output.text ?? entriesForNumberedPorts(output, 'part_').map(([, value]) => value));
            const images = node.type === 'BatchSweep' ? await savedImages(node) : original || (['ImagePreview', 'ImageMerge', 'ImageCompare'].includes(node.type) && hasOriginalFileInput(node, state))
                ? [] : normalizeImageList(output.image);
            const mediaAssetKeys = node.type === 'ImageImport' ? getImageImportMediaAssetReferences(node) : node.data.mediaAssetKeys || [];
            const sweepHistory = node.type === 'BatchSweep' ? node.data.batchSweepRound?.combinations.flatMap(combination => combination.results.filter(item => item.assetKey).map(() => ({ prompt: combination.prompt, model: combination.modelId }))) : null;
            result = { nodeId: id, succeeded: true, texts, images, mediaAssetKeys,
                ...(sweepHistory ? { generatedHistory: sweepHistory } : {}),
                ...(publishedSeedreamGroups.has(id) ? { generatedHistory: publishedSeedreamGroups.get(id).generatedHistory } : {}) };
        } catch (error) {
            failureReport = error?.seedreamReport;
            if (failureReport) writeNode(node, { seedreamLastFailure: failureReport });
            const failureCategory = nodeSignal?.aborted || isNodeStopped(id) ? 'cancelled' : error?.failureCategory || 'execution_failed';
            result = { nodeId: id, succeeded: false, failureCategory, ...publishedSeedreamGroups.get(id),
                ...(error?.archiveDependency ? { archiveDependency: true } : {}),
                ...(error?.commerceSourceId ? { commerceSourceId: error.commerceSourceId } : {}),
                ...(error?.fileImportFailure ? { fileImportFailure: true, failureMessage: error.message } : {}) };
            if (node.type === 'BatchSweep' && node.data.batchSweepRound && node.data.batchSweepRound !== priorRound) {
                result.partialGeneration = true;
                result.mediaAssetKeys = batchSweepResultKeys(node.data.batchSweepRound);
                result.generatedHistory = node.data.batchSweepRound.combinations.flatMap(combination => combination.results.filter(item => item.assetKey).map(() => ({ prompt: combination.prompt, model: combination.modelId })));
            }
        }
        if (prior && (result.succeeded || result.partialGeneration)) {
            try {
                const previousKeys = batchSweepRetry && node.type === 'BatchSweep' ? new Set(prior.mediaAssetKeys || []) : null;
                const fresh = previousKeys ? result.mediaAssetKeys.map((key, index) => ({ key, metadata: result.generatedHistory?.[index] })).filter(item => !previousKeys.has(item.key)) : null;
                await commitGeneration(node.saved, fresh ? { ...result, mediaAssetKeys: fresh.map(item => item.key), generatedHistory: fresh.map(item => item.metadata) } : result);
            } catch (error) {
                if (error.code !== 'history_save_failed') throw error;
                result = { nodeId: id, succeeded: false, failureCategory: 'history_save_failed' };
            }
        }
        if (prior && !result.succeeded && !result.partialGeneration) {
            // A stop can arrive after staging the last file but before committing the node.
            // Keep any provider failure report while restoring the previous successful output.
            saved.nodes[saved.nodes.indexOf(node.saved)] = prior;
            const fields = { ...prior.data, ...prior };
            const restored = { ...fields, data: fields, saved: prior };
            if (failureReport && result.failureCategory !== 'history_save_failed') writeNode(restored, { seedreamLastFailure: failureReport });
            nodes.set(id, restored);
        }
        if (result.succeeded) outputs.set(id, output);
        outcomes.set(id, result);
    }

    if (imageBatch) {
        const enabled = new Set(enabledNodeIds);
        await runReadyWorkflowNodes({
            order: enabledNodeIds, plan, isActive: () => !signal?.aborted,
            canStart: () => true, dependencySettled: id => !enabled.has(id) || outcomes.has(id), runNode
        });
    } else {
        for (const id of enabledNodeIds) {
            if (signal?.aborted) break;
            await runNode(id);
            const result = outcomes.get(id);
            if (result?.succeeded === false && result.failureCategory !== 'cancelled' && !result.fileImportFailure
                && result.failureCategory !== 'history_save_failed' && !result.archiveDependency) break;
        }
    }

    const nodeResults = enabledNodeIds.map(id => outcomes.get(id)).filter(Boolean);
    const selectionRequired = nodeResults.some(item => item.failureCategory === 'batch_sweep_selection_required');
    const failed = nodeResults.some(item => !item.succeeded && !['cancelled', 'batch_sweep_selection_required'].includes(item.failureCategory));
    const outcome = signal?.aborted ? 'stopped' : failed ? 'failed' : selectionRequired ? 'paused' : nodeResults.some(item => item.failureCategory === 'cancelled')
        ? 'cancelled' : nodeResults.length ? 'completed' : 'no-execution';
    return { outcome, nodeResults, document: saved };
}
