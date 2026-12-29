import { setNodeRunningLock, syncNodeFreezeButton } from '../../nodes/node-controls.js';
import { getNodeExecutionMode } from '../../nodes/execution-mode.js';
import { normalizeVisualStyle, normalizeVisualStyleDetailLevel } from '../visual-style/visual-style.js';
import { hasOriginalFileInput, isOriginalFileImport, isOriginalFileUrl, stripOriginalFileCopies } from './file-import.js';
import { refreshVideoResult } from '../media/video/web-video.js';
import { cleanupElementResources } from '../../core/common-utils.js';
import { renderWorkflowRunControls } from '../ui/workflow-toolbar-status.js';
import { createInitialState } from '../../core/state.js';
import { createProxyHeadersGetter } from '../../services/api-client.js';
import { createConnectionsApi } from '../../canvas/connections.js';
import { createConnectionProjection } from '../../canvas/connection-projection.js';
import { createCameraControlNodeApi } from '../camera/camera-control-node-proxy.js';
import { createExecutionCoreApi } from '../execution/execution-core.js';
import { getCommerceRunBlocker, usesCommerceInputPort } from '../execution/commerce-run-preflight.js';
import { createWorkflowRunnerApi, clearNodeExecutionFailure, showNodeExecutionFailure } from '../execution/workflow-runner.js';
import {
    normalizeConcurrentRequestStatusPayload,
    removeConcurrentRequestStatusPanel,
    renderConcurrentRequestStatusPanel
} from '../execution/concurrent-request-status-ui.js';
import {
    clearCanonicalImageOutput,
    getCanonicalImageList,
    getPrimaryImageImportMediaAssetReference,
    getTextInputList,
    normalizeImageList,
    setCanonicalImageOutput
} from '../execution/execution-data-utils.js';
import { createDisplayImageRenderer } from '../media/display-image-renderer.js';
import { projectImageOutput } from '../../nodes/image-output-projection.js';
import { orderInputConnections, REFERENCE_IMAGES_PORT } from '../../nodes/reference-image-ports.js';
import { createNodeDomBindingsApi } from '../../nodes/node-dom-bindings.js';
import { createNodeLifecycleApi } from '../../nodes/node-lifecycle.js';
import { migrateLegacyWorkflowData } from '../persistence/legacy-node-migration.js';
import {
    normalizeWorkflowReference,
    requireStableWorkflowReference
} from './workflow-identity.js';
import { createDetachedWorkflowViewBuilder } from './detached-workflow-view-builder.js';
import { createWorkflowLayoutElements, createWorkflowLayoutHost } from './workflow-layout-host.js';
import {
    getNodeImageResultPersistence,
    hasNodeCapability,
    IMAGE_RESULT_PERSISTENCE,
    NODE_CAPABILITIES
} from '../../nodes/registry.js';
import { readColorResetConfig } from '../media/color-reset-config.js';
import { normalizeProductRetouchSettings, readProductRetouchAnalysis } from '../product-retouch/product-retouch-settings.js';
import {
    appendCommerceSceneShot, commerceImageSetPlanningSettingsKey,
    getRunnableCommerceImageSetShots, getUnfinishedCommerceImageSetShots, normalizeCommerceImageSetState,
    setCommerceShotFinalized
} from '../ecommerce-image-set/commerce-image-set-plan.js';
import { readProductRetouchComparison } from '../product-retouch/product-retouch-comparison.js';
import { readImageResizeSettings } from '../../nodes/image-resize-settings.js';
import { readImageSaveFilename } from '../../nodes/image-save-settings.js';
import { createImageGenerationRevisionApi, readGenerationRevision } from '../../nodes/image-generation-revision.js';
import { renderImageNodeRunState } from '../../nodes/image-node-run-state.js';
import { createWorkflowRuntimeDisposer } from './workflow-runtime-disposal.js';
import { applyProtocolVariantSnapshot } from '../../nodes/protocol-variant-drafts.js';
import { saveGeneratedMediaToDirectory } from '../media/generated-media-directory-save.js';
import { downloadGeneratedVideo } from '../media/video/video-download.js';
import { applyNodePersistenceExtensions } from '../../nodes/node-persistence-extensions.js';
import { serializeNodeSize } from '../../nodes/node-size-persistence.js';
import { normalizePromptImageMentions } from '../../nodes/prompt-image-mentions.js';
import { applyImageSaveMediaState, resolveImagePreviewInputState } from '../media/image-display-input-state.js';
import {
    normalizeGroupsAndNotes,
    serializeGroupRecord,
    serializeNoteRecord
} from '../canvas-organization/group-note-model.js';
export { applyImageSaveMediaState } from '../media/image-display-input-state.js';
import {
    buildImageSaveFilenameBases,
    buildVideoSaveFilenameBase,
    detectVideoExtensionFromSource
} from '../media/utils/filename-builder.js';

const WORKFLOW_RUNTIME_STATE_KEYS = [
    'autoRetry',
    'maxRetries',
    'concurrentRequestMode',
    'notificationsEnabled',
    'notificationVolume',
    'globalSaveDirHandle',
    'imageSaveUsePromptFilename',
    'imageAutoResizeEnabled',
    'imageMaxPixels',
    'proxy',
    'requestTimeoutEnabled',
    'requestTimeoutSeconds',
    'videoRequestTimeoutEnabled',
    'videoRequestTimeoutSeconds'
];

const IMAGE_RESULT_NODE_TYPES = new Set(['ImageGenerate', 'ECommerceImageSet', 'ProductRetouch', 'ImagePreview', 'ImageSave', 'ImageResize', 'ImageCompare', 'ImageMerge']);
const CANONICAL_IMAGE_NODE_TYPES = new Set(['ImageGenerate', 'ECommerceImageSet', 'ImageMerge', 'ImagePreview', 'ImageSave']);

export function createRuntimeForwardedMediaReferenceApi({ runtimeState, workflowId, referenceMediaAsset, removeMediaReference }) {
    const getRuntimeNode = (nodeId) => runtimeState.nodes.get(nodeId);
    const getMediaKeys = (node) => (Array.isArray(node?.data?.mediaAssetKeys)
        ? node.data.mediaAssetKeys
        : [node?.imageImportAssetKey, node?.data?.imageImportAssetKey, node?.data?.imageAssetKey])
        .filter((key) => typeof key === 'string' && key.startsWith('media:'));
    const getForwardedKeys = (nodeId, ports = ['image']) => runtimeState.connections
        .filter((connection) => connection?.to?.nodeId === nodeId && ports.includes(connection.to.port))
        .flatMap((connection) => getMediaKeys(getRuntimeNode(connection.from?.nodeId)));
    const syncForwardedKeys = async (node, keys) => {
        const previous = getMediaKeys(node);
        const ownerId = `${workflowId}:${node.id}`;
        const added = [];
        for (const key of [...new Set(keys.filter((key) => !previous.includes(key)))]) {
            if (await referenceMediaAsset('workflow-node', ownerId, key)) {
                added.push(key);
                continue;
            }
            await Promise.all([...new Set([...added, ...previous])]
                .map((addedKey) => removeMediaReference('workflow-node', ownerId, addedKey)));
            delete node.data.mediaAssetKeys;
            return false;
        }
        await Promise.all([...new Set(previous.filter((key) => !keys.includes(key)))]
            .map((key) => removeMediaReference('workflow-node', ownerId, key)));
        if (keys.length === 0) {
            delete node.data.mediaAssetKeys;
            return false;
        }
        node.data.mediaAssetKeys = keys;
        node.data.imageAssetKey = keys[0];
        node.data.imageCount = keys.length;
        node.data.imageAssetReady = true;
        return true;
    };
    return { getForwardedKeys, syncForwardedKeys };
}

function clonePlainValue(value) {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => clonePlainValue(item));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clonePlainValue(item)]));
}

function cloneWorkflowNode(node = {}) {
    return Object.fromEntries(Object.entries(node || {}).map(([key, value]) => [key, clonePlainValue(value)]));
}

function cloneWorkflowConnection(connection = {}) {
    return serializeConnection(connection);
}

function cloneWorkflowData(data = {}) {
    data = migrateLegacyWorkflowData(data);
    return {
        canvas: {
            x: Number(data?.canvas?.x) || 0,
            y: Number(data?.canvas?.y) || 0,
            zoom: Number(data?.canvas?.zoom) || 1
        },
        nodes: Array.isArray(data?.nodes) ? data.nodes.map((node) => cloneWorkflowNode(node)) : [],
        connections: Array.isArray(data?.connections) ? data.connections.map((connection) => cloneWorkflowConnection(connection)) : [],
        groups: Array.isArray(data?.groups) ? data.groups.map((group) => clonePlainValue(group)) : [],
        notes: Array.isArray(data?.notes) ? data.notes.map((note) => clonePlainValue(note)) : [],
        version: data?.version || '1.3'
    };
}

export function commercePlanningPublicationKey(nodeId, connections, getNode, shotId, { ignoreReferences = false, commerceAction } = {}) {
    const target = getNode(nodeId);
    if (target?.type !== 'ECommerceImageSet' || target.enabled === false) return null;
    const links = ignoreReferences ? [] : orderInputConnections(target.type, connections.filter(connection =>
        connection.to.nodeId === nodeId && [REFERENCE_IMAGES_PORT, 'styleReferenceImages'].includes(connection.to.port)
        && usesCommerceInputPort(commerceAction, connection.to.port)));
    const references = links.flatMap(({ from, to }) => {
        const source = getNode(from.nodeId);
        if (!source || source.enabled === false) return [];
        // Workflow snapshots store Media identities at the node root.
        const node = { ...source, data: { ...source, ...source.data } };
        const output = projectImageOutput(node, getCanonicalImageList(node));
        return [[to.port, from.nodeId, from.port, output.assets.length ? output.assets : output.images, output.missingPositions]];
    });
    const commerce = target.commerceImageSet ?? target.data?.commerceImageSet;
    return JSON.stringify([
        shotId ? commerceImageSetPlanningSettingsKey(commerce, shotId) : normalizeCommerceImageSetState(commerce),
        references,
        connections.filter(edge => edge.to.nodeId === nodeId && edge.to.port === 'style').map(edge => {
            const source = getNode(edge.from.nodeId);
            return [edge.from.nodeId, source?.enabled !== false, source?.type, normalizeVisualStyle(source?.visualStyle ?? source?.data?.visualStyle)];
        })
    ]);
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getWorkflowConnectionIdentity(connection, index = 0) {
    if (connection?.id) return String(connection.id);
    const from = connection?.from || {};
    const to = connection?.to || {};
    return [
        from.nodeId || '',
        from.port || '',
        to.nodeId || '',
        to.port || '',
        connection?.type || '',
        index
    ].join('::');
}

function readElementControlValue(doc, id, fallback = '') {
    const control = doc.getElementById(id);
    if (!control) return fallback;
    if (control.type === 'checkbox') return control.checked;
    return control.value ?? fallback;
}

function readRuntimeProtocolParams(node, doc) {
    const params = { ...(node?.data?.protocolParams || {}) };
    doc.querySelectorAll(`#${node.id}-protocol-params [id^="${node.id}-param-"]`).forEach((element) => {
        const paramId = element.id.slice(`${node.id}-param-`.length);
        if (!paramId || paramId.endsWith('-custom')) return;
        if (element.type === 'checkbox') {
            params[paramId] = element.checked === true;
            return;
        }
        if (element.tagName === 'SELECT' && element.value === 'custom') {
            params[paramId] = doc.getElementById(`${node.id}-param-${paramId}-custom`)?.value || '';
            return;
        }
        params[paramId] = element.value;
    });
    return params;
}

export function serializeRuntimeNode(node, doc) {
    const serialized = {
        id: node.id,
        type: node.type,
        x: node.x,
        y: node.y,
        ...serializeNodeSize(node, doc),

        executionMode: getNodeExecutionMode(node),
        enabled: getNodeExecutionMode(node) !== 'disabled',
        isSucceeded: node.isSucceeded === true,
        isFailed: node.isFailed === true || node.el?.classList?.contains('error') === true,
        lastDuration: node.lastDuration || null
    };
    if (node.data?.thinking) serialized.thinking = JSON.parse(JSON.stringify(node.data.thinking));
    if (node.data?.modelDrafts) serialized.modelDrafts = structuredClone(node.data.modelDrafts);
    if (node.data?.mediaTaskBinding) serialized.mediaTaskBinding = structuredClone(node.data.mediaTaskBinding);
    if (node.data?.mediaResult) serialized.mediaResult = structuredClone(node.data.mediaResult);
    if (node.data?.interruptedMediaResult) serialized.interruptedMediaResult = structuredClone(node.data.interruptedMediaResult);
    if (node.data?.imagePromptMentions?.length) serialized.imagePromptMentions = normalizePromptImageMentions(node.data.imagePromptMentions);
    if (typeof node.data?.imageDescription === 'string' && node.data.imageDescription.trim()) {
        serialized.imageDescription = node.data.imageDescription.trim().slice(0, 2000);
    }
    if (Array.isArray(node.data?.imageDescriptions) && node.data.imageDescriptions.some(Boolean)) {
        serialized.imageDescriptions = Array.from(node.data.imageDescriptions, value => String(value || '').trim().slice(0, 2000));
    }
    if (node.isClone === true && node.cloneSourceId) {
        serialized.isClone = true;
        serialized.cloneSourceId = node.cloneSourceId;
    }
    if (node.customTitle) serialized.customTitle = node.customTitle;
    const usesCanonicalImages = hasNodeCapability(node.type, NODE_CAPABILITIES.CANONICAL_IMAGES);
    const images = getCanonicalImageList(node, { includeResizePreview: false });
    const imageCount = Math.max(images.length, Math.max(0, parseInt(node.data?.imageCount || '0', 10) || 0));
    const imageAssetKey = typeof node.data?.imageAssetKey === 'string' && node.data.imageAssetKey
        ? node.data.imageAssetKey
        : '';
    const imageImportAssetKey = getPrimaryImageImportMediaAssetReference(node);
    const isTransientImageGeneration = node.type === 'ImageGenerate'
        && node.data?.imageResultPersistence === 'transient';
    const hasRecoverableImageAsset = !isTransientImageGeneration && Boolean(imageAssetKey || imageImportAssetKey);
    const mediaAssetKeys = Array.isArray(node.data?.mediaAssetKeys)
        ? node.data.mediaAssetKeys.filter((key) => typeof key === 'string' && key)
        : (imageAssetKey.startsWith('media:') ? [imageAssetKey] : []);
    if (mediaAssetKeys.length > 0 && !isTransientImageGeneration) serialized.mediaAssetKeys = mediaAssetKeys;
    if (node.type === 'ImageMerge' && node.data?.mediaIntegrity?.state === 'missing') serialized.mediaIntegrity = clonePlainValue(node.data.mediaIntegrity);
    if (hasNodeCapability(node.type, NODE_CAPABILITIES.IMAGE_RESULT)) {
        if (usesCanonicalImages) {
            if (imageAssetKey && !isTransientImageGeneration) serialized.imageAssetKey = imageAssetKey;
            if (imageCount > 0) serialized.imageCount = imageCount;
            if (imageCount > 1) {
                serialized.imagePreviewIndex = Math.max(0, parseInt(node.imagePreviewIndex || '0', 10) || 0);
            }
        }
        if (hasRecoverableImageAsset) {
            if (!usesCanonicalImages && imageAssetKey) serialized.imageAssetKey = imageAssetKey;
            if (imageCount > 0 && !usesCanonicalImages) serialized.imageCount = imageCount;
            if (imageCount > 1 && !usesCanonicalImages) {
                serialized.imagePreviewIndex = Math.max(0, parseInt(node.imagePreviewIndex || '0', 10) || 0);
            }
            if (node.data?.imageAssetReady === true) serialized.imageAssetReady = true;
            if (node.data?.imageHydratedAt) serialized.imageHydratedAt = node.data.imageHydratedAt;
        }
        if (node.data?.imageMemoryReleased === true && hasRecoverableImageAsset) {
            serialized.imageMemoryReleased = true;
            if (imageAssetKey) serialized.imageAssetKey = imageAssetKey;
        }
    }

    if (node.type === 'ImageCompare') {
        const position = Number(node.comparePosition ?? node.data?.comparePosition ?? 50);
        serialized.comparePosition = Number.isFinite(position) ? Math.max(0, Math.min(100, position)) : 50;
        if (node.compareInputState) serialized.compareInputState = node.compareInputState;
        const compareA = node.compareImageA || node.data?.compareImageA || '';
        const compareB = node.compareImageB || node.data?.compareImageB || node.data?.image || '';
        if (compareA) serialized.compareImageA = compareA;
        if (compareB) serialized.compareImageB = compareB;
        if (imageAssetKey) serialized.imageAssetKey = imageAssetKey;
        if (imageCount > 0) serialized.imageCount = imageCount;
        if (node.data?.imageAssetReady === true) serialized.imageAssetReady = true;
        if (node.data?.imageHydratedAt) serialized.imageHydratedAt = node.data.imageHydratedAt;
    }
    if (isOriginalFileImport(node)) {
        const reference = node.fileImport ?? node.data?.fileImport;
        serialized.importMode = 'original';
        serialized.fileImport = reference ? { ...reference } : null;
    } else if (node.type === 'ImageImport') {
        if (node.data?.audioAssetKey) serialized.audioAssetKey = node.data.audioAssetKey;
        if (node.data?.videoAssetKey) serialized.videoAssetKey = node.data.videoAssetKey;
        serialized.importMode = readElementControlValue(doc, `${node.id}-import-mode`, node.importMode || 'upload');
        serialized.imageUrl = readElementControlValue(doc, `${node.id}-url-input`, node.imageUrl || '');
        serialized.imageImportAssetKey = imageImportAssetKey;
        if (node.data?.imageAssetReady === true) serialized.imageAssetReady = true;
        if (node.data?.imageHydratedAt) serialized.imageHydratedAt = node.data.imageHydratedAt;
    }
    if (node.type === 'ImageResize') {
        Object.assign(serialized, readImageResizeSettings(node));
        serialized.originalWidth = node.originalWidth || 0;
        serialized.originalHeight = node.originalHeight || 0;
        serialized.outputWidth = node.outputWidth || 0;
        serialized.outputHeight = node.outputHeight || 0;
        serialized.outputFormat = node.outputFormat || '';
        serialized.outputQuality = node.outputQuality || null;
        serialized.estimatedBytes = node.estimatedBytes || null;
    }
    if (node.type === 'ColorReset') {
        const config = readColorResetConfig(node, doc);
        serialized.whiteBalanceMode = config.whiteBalanceMode;
        serialized.whiteBalanceGains = node.whiteBalanceGains || node.data?.whiteBalanceGains || { r: 1, g: 1, b: 1 };
        serialized.customWhiteBalanceGains = node.customWhiteBalanceGains || node.data?.customWhiteBalanceGains || serialized.whiteBalanceGains;
        serialized.autoWhiteBalanceGains = node.autoWhiteBalanceGains || node.data?.autoWhiteBalanceGains || { r: 1, g: 1, b: 1 };
        serialized.whiteBalanceSamplePoint = node.whiteBalanceSamplePoint || node.data?.whiteBalanceSamplePoint || null;
        serialized.whiteBalanceStatus = node.whiteBalanceStatus || node.data?.whiteBalanceStatus || 'idle';
        serialized.whiteBalanceMessage = node.whiteBalanceMessage || node.data?.whiteBalanceMessage || '';
        serialized.temperature = config.temperature;
        serialized.tint = config.tint;
        serialized.vibrance = config.vibrance;
        serialized.saturation = config.saturation;
    }
    if (node.type === 'ImageGenerate' || node.type === 'VideoGenerate' || node.type === 'TextChat') {
        serialized.referenceImageCount = Math.max(0, parseInt(node.referenceImageCount ?? node.data?.referenceImageCount ?? '5', 10) || 0);
        serialized.apiConfigId = readElementControlValue(doc, `${node.id}-apiconfig`, node.apiConfigId || 'default');
        serialized.providerId = readElementControlValue(doc, `${node.id}-provider`, node.providerId || '');
        serialized.prompt = readElementControlValue(doc, `${node.id}-prompt`, node.data?.prompt || '');
        serialized.generationCount = Math.max(1, parseInt(readElementControlValue(doc, `${node.id}-generation-count`, node.generationCount || node.data?.generationCount || '1'), 10) || 1);
        if (node.type === 'ImageGenerate') {
            const revision = readGenerationRevision(node.data?.generationRevision);
            if (revision) serialized.generationRevision = revision;
            serialized.aspect = readElementControlValue(doc, `${node.id}-aspect`, node.aspect || '');
            serialized.resolution = readElementControlValue(doc, `${node.id}-resolution`, node.resolution || '');
            serialized.customWidth = readElementControlValue(doc, `${node.id}-custom-resolution-width`, '');
            serialized.customHeight = readElementControlValue(doc, `${node.id}-custom-resolution-height`, '');
            serialized.customResolution = serialized.customWidth && serialized.customHeight ? `${serialized.customWidth}x${serialized.customHeight}` : '';
            serialized.quality = readElementControlValue(doc, `${node.id}-quality`, 'auto');
            serialized.moderation = readElementControlValue(doc, `${node.id}-moderation`, 'auto');
            serialized.background = readElementControlValue(doc, `${node.id}-background`, 'auto');
            serialized.search = readElementControlValue(doc, `${node.id}-search`, false) === true;
            if (node.data?.seedreamLastFailure) serialized.seedreamLastFailure = node.data.seedreamLastFailure;
            if (node.data?.seedreamResults) serialized.seedreamResults = node.data.seedreamResults;
            if (node.data?.imageSizeDrafts) serialized.imageSizeDrafts = structuredClone(node.data.imageSizeDrafts);
            if (node.data?.protocolVariantDrafts) applyProtocolVariantSnapshot(serialized, node.data);
            serialized.protocolParams = readRuntimeProtocolParams(node, doc);
            serialized.imageTaskId = node.data?.imageTaskId || '';
            serialized.imageTaskStatus = node.data?.imageTaskStatus || '';
            serialized.imageTaskStatusText = node.data?.imageTaskStatusText || '';
            serialized.imageTaskUrl = node.data?.imageTaskUrl || '';
            serialized.imageTaskCreateHttpStatus = node.data?.imageTaskCreateHttpStatus || '';
            serialized.imageTaskCreateStatus = node.data?.imageTaskCreateStatus || '';
            serialized.imageTaskProgress = node.data?.imageTaskProgress || '';
            serialized.generationCompletedCount = Math.max(0, parseInt(node.generationCompletedCount ?? images.length ?? '0', 10) || 0);
            if (node.data?.concurrentRequestStatus?.total > 0) {
                serialized.concurrentRequestStatus = normalizeConcurrentRequestStatusPayload(node.data.concurrentRequestStatus);
            }
        } else if (node.type === 'VideoGenerate') {
            applyProtocolVariantSnapshot(serialized, node.data);
            serialized.aspect = readElementControlValue(doc, `${node.id}-aspect`, '16:9');
            serialized.useVideoSizeParam = readElementControlValue(doc, `${node.id}-use-size-param`, false) === true;
            serialized.enhancePrompt = readElementControlValue(doc, `${node.id}-enhance-prompt`, false) === true;
            serialized.enableUpsample = readElementControlValue(doc, `${node.id}-enable-upsample`, false) === true;
            serialized.doubaoResolution = readElementControlValue(doc, `${node.id}-doubao-resolution`, '720p');
            serialized.doubaoDuration = readElementControlValue(doc, `${node.id}-doubao-duration`, '5');
            serialized.doubaoCameraFixed = readElementControlValue(doc, `${node.id}-doubao-camera-fixed`, false) === true;
            serialized.doubaoGenerateAudio = readElementControlValue(doc, `${node.id}-doubao-generate-audio`, false) === true;
            serialized.doubaoWatermark = readElementControlValue(doc, `${node.id}-doubao-watermark`, false) === true;
            serialized.doubaoSeed = readElementControlValue(doc, `${node.id}-doubao-seed`, '');
            serialized.videoId = node.data?.videoId || '';
            serialized.videoUrl = node.data?.videoUrl || '';
            serialized.videoAssetKey = node.data?.videoAssetKey || '';
            serialized.videoStatus = node.data?.videoStatus || '';
            serialized.videoStatusText = node.data?.videoStatusText || '';
            serialized.videoCreateHttpStatus = node.data?.videoCreateHttpStatus || '';
            serialized.videoCreateStatus = node.data?.videoCreateStatus || '';
            serialized.videoStatusUpdateTime = node.data?.videoStatusUpdateTime || '';
            serialized.videoEnhancedPrompt = node.data?.videoEnhancedPrompt || '';
            if (Array.isArray(node.data?.videos) && node.data.videos.length > 0) {
                serialized.videos = clonePlainValue(node.data.videos);
            }
            if (node.data?.video) serialized.video = clonePlainValue(node.data.video);
        } else {
            serialized.sysprompt = readElementControlValue(doc, `${node.id}-sysprompt`, '');
            serialized.search = readElementControlValue(doc, `${node.id}-search`, false) === true;
            serialized.fixed = readElementControlValue(doc, `${node.id}-fixed`, false) === true;
            serialized.lastResponse = node.lastResponse || '';
            serialized.lastText = node.data?.text || '';
        }
    }
    if (node.type === 'ArkInference') {
        serialized.apiConfigId = readElementControlValue(doc, `${node.id}-apiconfig`, node.apiConfigId || '');
        serialized.providerId = readElementControlValue(doc, `${node.id}-provider`, node.providerId || '');
        serialized.prompt = readElementControlValue(doc, `${node.id}-prompt`, node.data?.prompt || '');
        serialized.arkParams = readElementControlValue(doc, `${node.id}-ark-params`, node.data?.arkParams || '');
        serialized.lastText = node.data?.text || '';
    }
    if (node.type === 'ImageSave') {
        serialized.filename = readImageSaveFilename(node);
        if (Number.isInteger(node.videoPreviewIndex ?? node.data?.videoPreviewIndex)) serialized.videoPreviewIndex = node.videoPreviewIndex ?? node.data.videoPreviewIndex;
        if (['image', 'video'].includes(node.savePreviewMode ?? node.data?.savePreviewMode)) serialized.savePreviewMode = node.savePreviewMode ?? node.data.savePreviewMode;
        if (Array.isArray(node.data?.videos) && node.data.videos.length > 0) {
            serialized.videos = clonePlainValue(node.data.videos);
        }
        if (node.data?.video) serialized.video = clonePlainValue(node.data.video);
    }
    if (node.type === 'ImageMerge' || node.type === 'TextMerge') {
        serialized.inputCount = Math.max(1, parseInt(node.data?.inputCount || '1', 10) || 1);
        if (node.type === 'TextMerge' && node.data?.texts?.length) serialized.texts = node.data.texts.slice();
        if (node.type === 'ImageMerge' && node.mergeInputState) {
            serialized.mergeInputState = node.mergeInputState;
            serialized.mergeMessage = node.mergeMessage || '';
        }
    }
    if (node.type === 'Text') {
        serialized.text = readElementControlValue(doc, `${node.id}-text`, node.data?.text || '');
        if (Array.isArray(node.data?.texts) && node.data.texts.length > 0) {
            serialized.texts = node.data.texts.slice();
            serialized.textPreviewIndex = Math.max(0, parseInt(node.textPreviewIndex || '0', 10) || 0);
        }
    }
    if (node.type === 'TextSplit') {
        serialized.text = node.data?.text || '';
        serialized.delimiter = readElementControlValue(doc, `${node.id}-delimiter`, node.data?.delimiter || '');
        const mergeOutputEnabled = readElementControlValue(doc, `${node.id}-merge-output-enabled`, node.data?.mergeOutputEnabled === true) === true;
        const parsedOutputCount = parseInt(readElementControlValue(doc, `${node.id}-output-count`, node.data?.outputCount ?? '0'), 10);
        serialized.outputCount = mergeOutputEnabled ? 0 : (Number.isFinite(parsedOutputCount) ? Math.max(0, parsedOutputCount) : 0);
        serialized.removeEmptyLines = readElementControlValue(doc, `${node.id}-remove-empty-lines`, node.data?.removeEmptyLines === true) === true;
        serialized.previewEnabled = readElementControlValue(doc, `${node.id}-preview-enabled`, node.data?.previewEnabled !== false) !== false;
        serialized.mergeOutputEnabled = mergeOutputEnabled;
        serialized.parts = Array.isArray(node.data?.parts) ? node.data.parts.slice() : [];
    }
    if (node.data?.visualStyleSnapshot) serialized.visualStyleSnapshot = structuredClone(node.data.visualStyleSnapshot);
    if (node.type === 'VisualStyle') {
        serialized.visualStyle = structuredClone(node.data.visualStyle);
        serialized.styleModelId = node.data.styleModelId || '';
        serialized.styleProviderId = node.data.styleProviderId || '';
        serialized.styleDetailLevel = normalizeVisualStyleDetailLevel(node.data.styleDetailLevel);
    }
    if (node.type === 'CustomParams') {
        serialized.params = Array.isArray(node.data?.params) ? clonePlainValue(node.data.params) : [];
    }
    if (node.type === 'ECommerceImageSet' && node.data?.commerceImageSet) {
        serialized.commerceImageSet = clonePlainValue(node.data.commerceImageSet);
    }
    if (node.type === 'ProductRetouch') {
        serialized.productRetouch = normalizeProductRetouchSettings(node.data?.productRetouch);
        const analysis = readProductRetouchAnalysis(node);
        if (analysis) serialized.productRetouchAnalysis = analysis;
        const comparison = readProductRetouchComparison(node);
        if (comparison) serialized.productRetouchComparison = comparison;
        if (node.data?.mediaIntegrity?.state === 'missing') {
            serialized.mediaIntegrity = clonePlainValue(node.data.mediaIntegrity);
        }
    }
    if (['ECommerceImageSet', 'ProductRetouch'].includes(node.type) && node.data?.mediaOwnershipTemporaryOwners?.length) {
        serialized.data = { mediaOwnershipTemporaryOwners: clonePlainValue(node.data.mediaOwnershipTemporaryOwners) };
    }
    if (node.type === 'CameraControl') {
        serialized.pitch = Number(node.data?.pitch ?? 12);
        serialized.yaw = Number(node.data?.yaw ?? 28);
        serialized.distance = Number(node.data?.distance ?? 6.5);
        serialized.fov = Number(node.data?.fov ?? 50);
        serialized.roll = Number(node.data?.roll ?? 0);
        serialized.cameraViewMode = node.data?.cameraViewMode === 'thirdPerson' ? 'thirdPerson' : 'firstPerson';
        serialized.text = node.data?.text || node.data?.cameraPrompt || '';
        serialized.cameraPrompt = serialized.text;
        serialized.cameraPreviewImage = node.data?.cameraPreviewImage || '';
    }
    return stripOriginalFileCopies(node, applyNodePersistenceExtensions(node, serialized));
}

function serializeRuntimeWorkflow(runtimeState, doc, workflowVersion = '1.3') {
    return {
        canvas: {
            x: Number(runtimeState.canvas?.x) || 0,
            y: Number(runtimeState.canvas?.y) || 0,
            zoom: Number(runtimeState.canvas?.zoom) || 1
        },
        nodes: Array.from(runtimeState.nodes.values()).map((node) => serializeRuntimeNode(node, doc)),
        connections: runtimeState.connections.map(serializeConnection),
        groups: runtimeState.groups instanceof Map
            ? Array.from(runtimeState.groups.values()).map((group) => serializeGroupRecord(group))
            : [],
        notes: runtimeState.notes instanceof Map
            ? Array.from(runtimeState.notes.values()).map((note) => serializeNoteRecord(note))
            : [],
        version: workflowVersion
    };
}

function sanitizeRuntimeFilenamePart(value, fallback = 'image') {
    const safe = String(value || '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 80);
    return safe || fallback;
}

async function getAvailableRuntimeFileHandle(directoryHandle, baseName, extension = '.png') {
    const safeBaseName = sanitizeRuntimeFilenamePart(baseName, 'image');
    const safeExtension = String(extension || '.png').startsWith('.') ? extension : `.${extension}`;
    for (let index = 0; index < 1000; index += 1) {
        const filename = index === 0
            ? `${safeBaseName}${safeExtension}`
            : `${safeBaseName}_${index + 1}${safeExtension}`;
        try {
            await directoryHandle.getFileHandle(filename, { create: false });
        } catch {
            const fileHandle = await directoryHandle.getFileHandle(filename, { create: true });
            return { fileHandle, filename };
        }
    }
    throw new Error('无法创建可用文件名');
}

function normalizeRuntimeImageList(value) {
    return normalizeImageList(value);
}

function getRuntimeDisplayImageCount(node) {
    return Math.max(
        getCanonicalImageList(node, { includeResizePreview: false }).length,
        Math.max(0, parseInt(node?.data?.imageCount || '0', 10) || 0)
    );
}

function getPlanImageRestoreNodeIds(plan = {}, state) {
    const nodeIds = new Set();
    const planNodeIds = plan?.executionOrder || plan?.nodeIds || [];
    planNodeIds.forEach((nodeId) => {
        if (nodeId) nodeIds.add(String(nodeId));
        for (const { source } of normalizePromptImageMentions(state?.nodes.get(nodeId)?.data?.imagePromptMentions)) {
            if (source.sourceNodeId && (!source.workflowId || source.workflowId === state.activeWorkflowId)) nodeIds.add(source.sourceNodeId);
        }
    });
    Object.values(plan?.inputConnectionsByNode || {}).forEach((connections) => {
        if (!Array.isArray(connections)) return;
        connections.forEach((connection) => {
            if (connection?.from?.nodeId) nodeIds.add(String(connection.from.nodeId));
            if (connection?.to?.nodeId) nodeIds.add(String(connection.to.nodeId));
        });
    });
    return nodeIds;
}

export function createRuntimeAutoSaveToDir({
    runtimeState, runtimeDocument, workflowName, dataURLtoBlob, fetchRef,
    formatProxyErrorMessage, addLog, windowRef, showToast
} = {}) {
    return async (nodeId, payload) => {
        const node = runtimeState.nodes.get(nodeId);
        if (!node) return;
        try {
            const videos = Array.isArray(payload?.videos) ? payload.videos : [payload?.video];
            const prefix = node.type === 'ImageSave' ? readImageSaveFilename(node, '') || (videos.some(video => video?.url) ? 'video' : 'image')
                : runtimeDocument.getElementById(`${nodeId}-filename`)?.value || (videos.some((video) => video?.url) ? 'video' : 'image');
            const result = await saveGeneratedMediaToDirectory({
                payload: { images: normalizeImageList(payload?.images ?? payload), videos: videos.filter(Boolean).map(video => ({ ...video, url: video.assetKey ? `/api/storage/assets/${encodeURIComponent(video.assetKey)}` : video.url })) }, directoryHandle: runtimeState.globalSaveDirHandle, filenamePrefix: prefix,
                dataURLtoBlob,
                downloadVideo: (url, options) => downloadGeneratedVideo(url, options, { fetchRef, formatProxyErrorMessage, addLog, windowRef }),
                buildImageFilenameBases: (images, name) => buildImageSaveFilenameBases(nodeId, images, name, runtimeState, (id) => runtimeState.nodes.get(id), { includeTimestamp: true }),
                buildVideoFilenameBase: (video, name) => buildVideoSaveFilenameBase(nodeId, video, name, runtimeState, { includeTimestamp: true }),
                detectVideoExtension: detectVideoExtensionFromSource,
                getAvailableFileHandle: getAvailableRuntimeFileHandle
            });
            if (result.status === 'empty') return;
            if (result.status === 'missing-directory') {
                showToast('自动保存提醒：尚未在通用设置中选择全局保存目录，内容仅保存在节点内', 'warning', 5000);
                addLog('warning', '自动保存跳过', '未在通用设置中配置保存路径', { nodeId, workflowName });
                return;
            }
            if (result.status === 'permission-denied') {
                showToast('【自动保存失败】目录访问权限被拒绝', 'error');
                addLog('error', '自动保存失败', '权限被拒绝', { nodeId, workflowName });
                return;
            }
            addLog('success', '自动保存成功', `已保存至: ${runtimeState.globalSaveDirHandle.name}/${result.filenames.join(', ')}`, { nodeId, workflowName });
        } catch (error) {
            console.error('Runtime auto-save error:', error);
            showToast('自动保存出错: ' + error.message, 'error', 5000);
            addLog('error', '自动保存异常', error.message, { nodeId, workflowName, error: error.stack || error });
        }
    };
}

export function createWorkflowRuntimeManager({
    state,
    commercePanelRuns = new Set(),
    referenceImageCatalog = null,
    nodeConfigs,
    createNodeMarkup,
    createBezierPath,
    getConnectionSamplePoints,
    generateId,
    showToast,
    addLog,
    scheduleSave,
    updateAllConnections,
    connectionProjection = null,
    updatePortStyles,
    onCommitGroupsAndNotes = null,
    getWorkflowManagerApi,
    getWorkflowDesk,
    getSettingsControllerApi,
    getSystemNotificationApi,
    getImageAsset,
    getImageAssetList,
    displayPreviewCache = null,
    deleteImageImportAsset,
    deleteImageAsset,
    saveWorkflowNodeMediaAsset,
    saveWorkflowNodeMediaAssets,
    releaseWorkflowNodeMediaAssets,
    referenceMediaAsset = async () => false,
    removeMediaReference = async () => false,
    saveHistoryEntry,
    renderHistoryList,
    logRequestToPanel,
    recordNodeRequest = () => {},
    classifyProviderError,
    formatProxyErrorMessage,
    getAbortMessage,
    dataURLtoBlob,
    blobToDataUrl,
    resizeImageData,
    processColorResetImage,
    copyToClipboard,
    debounce,
    fitNodeToContent,
    syncImagePreviewNode = async () => {},
    syncImageSaveNode = async () => {},
    syncImageCompareNode = async () => {},
    syncImageMergeNode = async () => {},
    renderImageMergePreview = () => {},
    syncCameraControlNode = () => {},
    refreshDependentImageResizePreviews = async () => {},
    restoreImageResizePreview = () => {},
    restoreColorResetPreview = () => {},
    showResolutionBadge = async () => {},
    visibleNodesLayer = null,
    bindVisibleNodeInteractions = () => {},
    onVisibleNodeChanged = () => {},
    scheduleExecutionVisualRefresh = () => {},
    visibleConnectionProjectionMaintenance = null,
    createRunContext = null,
    documentRef = document,
    windowRef = window,
    readWebVideo,
    videoAssetExists,
    readMediaAsset,
    chatTransport,
    mediaTransport,
    fetchRef = fetch
}) {
    const workflowRunContexts = new Map();
    const workflowRunViewTimers = new Map();
    const workflowRunViewNodeIds = new Set();
    const pendingVisibleNodeFitIds = new Set();
    let visibleNodeFitFrame = null;
    let workflowRunContextSeq = 0;

    function scheduleVisibleNodeFit(nodeId) {
        if (!nodeId || typeof fitNodeToContent !== 'function') return;
        pendingVisibleNodeFitIds.add(nodeId);
        if (visibleNodeFitFrame !== null) return;
        const scheduleFrame = typeof windowRef.requestAnimationFrame === 'function'
            ? windowRef.requestAnimationFrame.bind(windowRef)
            : (callback) => windowRef.setTimeout(callback, 0);
        visibleNodeFitFrame = scheduleFrame(() => {
            visibleNodeFitFrame = null;
            const nodeIds = Array.from(pendingVisibleNodeFitIds);
            pendingVisibleNodeFitIds.clear();
            nodeIds.forEach((id) => fitNodeToContent(id));
        });
    }

    function runBackgroundRuntimeMediaTask(task, label = 'Background runtime media task failed:') {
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

    function getPendingCommerceStarts(workflowId) {
        return [...commercePanelRuns].filter(run => !run.dispatched && (workflowId === undefined || run.workflowId === workflowId));
    }

    function syncGlobalRunToolbarState() {
        let activeRunCount = workflowRunContexts.size;
        workflowRunContexts.forEach((context) => {
            if ((context.state?.activeRunCount || 0) > 0) context.executionStarted = true;
            if ((context.state?.activeRunCount || 0) > 1) {
                activeRunCount += (context.state.activeRunCount - 1);
            }
        });
        state.activeRunCount = activeRunCount;
        state.isRunning = activeRunCount > 0;
        for (const node of state.nodes.values()) if (node.type === 'VisualStyle') setNodeRunningLock(node, state.isRunning);
        const activeId = getWorkflowManagerApi()?.getActiveWorkflow?.()?.workflowId || '';
        const contexts = [...workflowRunContexts.values()].filter(context => context.workflowId === activeId);
        const starting = state.isRunStarting === true && (!state.runStartingWorkflowId || state.runStartingWorkflowId === activeId);
        const pendingStart = starting ? state.runStartController : null;
        const pendingStarts = getPendingCommerceStarts(activeId).map(run => run.controller);
        if (pendingStart) pendingStarts.push(pendingStart);
        const stopping = (contexts.length > 0 || pendingStarts.length > 0)
            && contexts.every(context => context.stopController?.signal.aborted)
            && pendingStarts.every(controller => controller.signal.aborted);
        renderWorkflowRunControls({ documentRef,
            starting: (starting && !pendingStart?.signal.aborted) || pendingStarts.some(controller => !controller.signal.aborted)
                || contexts.some(context => !context.executionStarted && !context.stopController?.signal.aborted),
            runCount: contexts.reduce((count, context) => count + Math.max(1, context.state?.activeRunCount || 0), 0),
            stopping,
            canStopStarting: !!activeId && pendingStarts.some(controller => !controller.signal.aborted)
        });
    }

    function isActiveWorkflow(workflow) {
        const reference = requireStableWorkflowReference(workflow);
        return getWorkflowManagerApi()?.getActiveWorkflow?.()?.workflowId === reference.workflowId;
    }

    function getWorkflowRunContexts(workflow) {
        const reference = requireStableWorkflowReference(workflow);
        return Array.from(workflowRunContexts.values())
            .filter((context) => context.workflowId === reference.workflowId);
    }

    function getWorkflowRunContext(workflowReference) {
        return getWorkflowRunContexts(workflowReference)[0] || null;
    }

    function getWorkflowRunContextForNode(workflowReference, nodeId) {
        return getWorkflowRunContexts(workflowReference)
            .find((context) => context.state?.runningNodeIds?.has(nodeId)) || null;
    }

    async function waitForNodeRun(workflow, nodeId) {
        const context = getWorkflowRunContexts(workflow).find(entry => entry.activePlanNodeIds.has(nodeId));
        if (!context) return true;
        const runtimeNode = context.state.nodes.get(nodeId);
        // The context settles after the results have been merged into the editor.
        await context.promise;
        return !context.stopController.signal.aborted && runtimeNode?.runStatus !== 'aborted';
    }

    function waitForSettlingCommerceRun(workflow, nodeId, signal, { exclusive = false } = {}) {
        const owner = getWorkflowRunContexts(workflow).find(context => context.activePlanNodeIds.has(nodeId));
        if (!owner?.promise || (!exclusive && !owner.commerceClosing && !owner.stopController.signal.aborted)) return null;
        if (signal.aborted) return Promise.resolve(false);
        return new Promise((resolve, reject) => {
            const finish = (callback, value) => {
                signal.removeEventListener('abort', abort);
                callback(value);
            };
            const abort = () => finish(resolve, false);
            signal.addEventListener('abort', abort, { once: true });
            owner.promise.then(() => finish(resolve, true), error => finish(reject, error));
        });
    }

    function getActivePlanNodeIds(workflowReference) {
        const nodeIds = new Set();
        getWorkflowRunContexts(workflowReference).forEach((context) => {
            if (context.activePlanNodeIds instanceof Set) {
                context.activePlanNodeIds.forEach((nodeId) => nodeIds.add(nodeId));
            }
        });
        return nodeIds;
    }

    function getPlanOverlapNodeIds(workflowReference, nodeIds = []) {
        const activePlanNodeIds = getActivePlanNodeIds(workflowReference);
        return Array.from(nodeIds).filter((nodeId) => activePlanNodeIds.has(nodeId));
    }

    function syncVisibleGenerationProgress(node, runtimeNode) {
        if (!node?.id || !runtimeNode) return;
        if (node.type === 'ProductRetouch') {
            if (runtimeNode.productRetouchStage && state.runningNodeIds.has(node.id)) {
                node.productRetouchStage = runtimeNode.productRetouchStage;
            } else delete node.productRetouchStage;
            return;
        }
        if (node.type === 'ECommerceImageSet') {
            if (runtimeNode.apiGenerationProgress && state.runningNodeIds.has(node.id)) {
                node.apiGenerationProgress = { ...runtimeNode.apiGenerationProgress };
            } else delete node.apiGenerationProgress;
            if (runtimeNode.commerceShotPreviews && state.runningNodeIds.has(node.id)) {
                node.commerceShotPreviews = { ...runtimeNode.commerceShotPreviews };
            } else delete node.commerceShotPreviews;
            if (runtimeNode.commerceShotTasks && state.runningNodeIds.has(node.id)) {
                node.commerceShotTasks = { ...runtimeNode.commerceShotTasks };
            } else delete node.commerceShotTasks;
            if (typeof documentRef.defaultView?.CustomEvent === 'function') {
                documentRef.dispatchEvent(new documentRef.defaultView.CustomEvent('cainflow:commerce-image-set-updated', { detail: { nodeId: node.id } }));
            }
            return;
        }
        if (node.type === 'TextChat') {
            const progress = runtimeNode.apiGenerationProgress;
            if (progress?.total > 1 && state.runningNodeIds.has(node.id)) node.apiGenerationProgress = { ...progress };
            else delete node.apiGenerationProgress;
            return;
        }
        if (node.type === 'ImageGenerate') {
            const progress = runtimeNode.apiGenerationProgress;
            if (progress && Number.isInteger(progress.completed) && Number.isInteger(progress.total)
                && progress.total > 0 && progress.completed >= 0 && progress.completed <= progress.total) {
                node.apiGenerationProgress = { completed: progress.completed, total: progress.total };
            } else delete node.apiGenerationProgress;
            renderImageNodeRunState(node);
        }
    }

    function syncVisibleTextNode(runtimeNode, node) {
        node.data = node.data || {};
        node.fileDerivedText = runtimeNode.fileDerivedText === true;
        const texts = getTextInputList(runtimeNode?.data?.texts);
        if (texts.length > 0) {
            node.data.texts = texts.slice();
            node.data.text = texts[texts.length - 1];
        } else if (typeof runtimeNode?.data?.text === 'string') {
            delete node.data.texts;
            node.data.text = runtimeNode.data.text;
        } else {
            delete node.data.texts;
        }
        if (typeof runtimeNode?.textPreviewIndex === 'number') {
            node.textPreviewIndex = runtimeNode.textPreviewIndex;
        }
        const textarea = documentRef.getElementById(`${node.id}-text`);
        if (textarea && typeof node.data.text === 'string') {
            textarea.value = node.data.text;
        }
    }

    function syncVisibleTextChatNode(runtimeNode, node) {
        node.data = node.data || {};
        const texts = getTextInputList(runtimeNode?.data?.texts);
        if (texts.length > 0) {
            node.data.texts = texts.slice();
            node.data.text = texts[texts.length - 1];
        } else if (typeof runtimeNode?.data?.text === 'string') {
            delete node.data.texts;
            node.data.text = runtimeNode.data.text;
        }
        node.lastResponse = runtimeNode?.lastResponse || '';
        const responseArea = documentRef.getElementById(`${node.id}-response`);
        if (responseArea) {
            responseArea.innerHTML = node.lastResponse || '<div class="chat-response-placeholder">运行后显示对话结果</div>';
        }
        syncVisibleGenerationProgress(node, runtimeNode);
    }

    function syncVisibleImageGenerateAsyncUi(runtimeNode, node) {
        if (!runtimeNode || !node) return;
        node.data = node.data || {};
        node.receivingGroup = runtimeNode.receivingGroup;
        if (runtimeNode.data?.seedreamLastFailure) node.data.seedreamLastFailure = structuredClone(runtimeNode.data.seedreamLastFailure);
        else delete node.data.seedreamLastFailure;
        if (runtimeNode.data?.seedreamResults) node.data.seedreamResults = structuredClone(runtimeNode.data.seedreamResults);
        else delete node.data.seedreamResults;
        [
            'imageTaskId',
            'imageTaskStatus',
            'imageTaskStatusText',
            'imageTaskUrl',
            'imageTaskCreateHttpStatus',
            'imageTaskCreateStatus',
            'imageTaskProgress'
        ].forEach((key) => {
            if (typeof runtimeNode?.data?.[key] === 'string') node.data[key] = runtimeNode.data[key];
            else delete node.data[key];
        });
        const statusEl = documentRef.getElementById(`${node.id}-image-async-status`);
        if (statusEl) {
            const statusText = node.data.imageTaskStatusText || '异步模式：运行后显示任务状态';
            statusEl.textContent = statusText;
            const status = node.data.imageTaskStatus === 'completed'
                ? 'success'
                : (node.data.imageTaskId ? 'progress' : 'idle');
            statusEl.className = `video-generation-status video-generation-status-${status}`;
        }
        const responseEl = documentRef.getElementById(`${node.id}-image-async-response`);
        if (responseEl) {
            responseEl.innerHTML = node.data.imageTaskUrl
                ? `<div><strong>图片异步任务</strong></div><div>任务 ID：${escapeHtml(node.data.imageTaskId || '')}</div><div style="margin-top:6px;"><a href="${escapeHtml(node.data.imageTaskUrl)}" target="_blank" rel="noreferrer">打开图片结果</a></div>`
                : `<div class="chat-response-placeholder">${escapeHtml(node.data.imageTaskStatusText || '创建任务后会自动轮询 /v1/videos/{id}')}</div>`;
        }
        const resumeInput = documentRef.getElementById(`${node.id}-resume-image-id`);
        if (resumeInput) resumeInput.value = node.data.imageTaskId || '';
        const resumeBtn = documentRef.getElementById(`${node.id}-resume-image`);
        if (resumeBtn) resumeBtn.disabled = !(node.data.imageTaskId || '').trim();
        syncVisibleGenerationProgress(node, runtimeNode);
    }

    function syncVisibleVideoGenerateNode(runtimeNode, node) {
        node.data = node.data || {};
        const previousRecoverableTask = node.data.videoUrl ? '' : node.data.videoId;
        [
            'videoId',
            'videoUrl',
            'videoAssetKey',
            'videoStatus',
            'videoStatusText',
            'videoCreateHttpStatus',
            'videoCreateStatus',
            'videoStatusUpdateTime',
            'videoEnhancedPrompt'
        ].forEach((key) => {
            const value = runtimeNode?.data?.[key];
            if (typeof value === 'string') node.data[key] = value;
            else delete node.data[key];
        });
        if (runtimeNode?.data?.video && typeof runtimeNode.data.video === 'object') {
            node.data.video = clonePlainValue(runtimeNode.data.video);
        } else {
            delete node.data.video;
        }
        if (Array.isArray(runtimeNode?.data?.videos) && runtimeNode.data.videos.length) node.data.videos = clonePlainValue(runtimeNode.data.videos);
        else delete node.data.videos;
        if (readWebVideo && Array.isArray(runtimeNode.data?.mediaAssetKeys)) {
            node.data.mediaAssetKeys = runtimeNode.data.mediaAssetKeys.slice();
        }
        if (readWebVideo && node.data.videoAssetKey) {
            // The detached run owns its blob URLs. Playing one before refreshVideoResult
            // resolves the canvas copy would reset playback when the source changes.
            node.data.videoUrl = '';
            for (const video of [node.data.video, ...(node.data.videos || [])]) {
                if (video?.assetKey === node.data.videoAssetKey) video.url = '';
            }
        }
        const statusText = node.data.videoStatusText || '运行后显示视频结果';
        const statusEl = documentRef.getElementById(`${node.id}-video-status`);
        if (statusEl) {
            const stateClass = node.data.videoUrl
                ? 'success'
                : ((node.data.videoStatus === 'processing' || node.data.videoStatus === 'queued' || node.data.videoStatus === 'submitted')
                    ? 'progress'
                    : 'idle');
            statusEl.textContent = statusText;
            statusEl.className = `video-generation-status video-generation-status-${stateClass}`;
        }
        const responseArea = documentRef.getElementById(`${node.id}-response`);
        if (responseArea) {
            const createSummaryLines = [
                node.data.videoCreateHttpStatus ? `<div><strong>HTTP 状态：</strong>${escapeHtml(node.data.videoCreateHttpStatus)}</div>` : '',
                node.data.videoId ? `<div><strong>任务 ID：</strong>${escapeHtml(node.data.videoId)}</div>` : '',
                node.data.videoCreateStatus ? `<div><strong>创建状态：</strong>${escapeHtml(node.data.videoCreateStatus)}</div>` : '',
                node.data.videoStatusUpdateTime ? `<div><strong>状态更新时间：</strong>${escapeHtml(node.data.videoStatusUpdateTime)}</div>` : '',
                node.data.videoEnhancedPrompt ? `<div><strong>增强提示词：</strong>${escapeHtml(node.data.videoEnhancedPrompt)}</div>` : ''
            ].filter(Boolean).join('');
            responseArea.innerHTML = node.data.videoUrl
                ? `${createSummaryLines ? `<div><strong>视频创建响应</strong></div>${createSummaryLines}<div style="margin-top:8px;"></div>` : ''}<div><a href="${escapeHtml(node.data.videoUrl)}" target="_blank" rel="noreferrer">打开视频结果</a></div><div style="margin-top:6px;">${escapeHtml(statusText)}</div>`
                : (createSummaryLines
                    ? `<div><strong>视频创建响应</strong></div>${createSummaryLines}<div style="margin-top:6px;color:var(--text-dim);">${escapeHtml(statusText)}</div>`
                    : `<div class="chat-response-placeholder">${escapeHtml(statusText)}</div>`);
        }
        const downloadBtn = documentRef.getElementById(`${node.id}-download-video`);
        if (downloadBtn) downloadBtn.disabled = !(node.data.videoUrl || '').trim();
        const resumeInput = documentRef.getElementById(`${node.id}-resume-video-id`);
        if (resumeInput) resumeInput.value = node.data.videoId || '';
        const resumeBtn = documentRef.getElementById(`${node.id}-resume-video`);
        if (resumeBtn) resumeBtn.disabled = !(node.data.videoId || '').trim();
        if (node.data.videoId && !node.data.videoUrl && node.data.videoId !== previousRecoverableTask) {
            const recovery = documentRef.getElementById(`${node.id}-video-recovery`);
            if (recovery) recovery.open = true;
        }
    }

    async function syncVisibleNodeResult(workflow, runtimeNodeId, sourceContext = null) {
        const reference = requireStableWorkflowReference(workflow);
        if (!isActiveWorkflow(reference) || !runtimeNodeId) return false;
        const context = sourceContext || getWorkflowRunContexts(reference)
            .find((entry) => entry.state?.nodes?.has(runtimeNodeId));
        const runtimeNode = context?.state?.nodes?.get(runtimeNodeId);
        const node = state.nodes.get(runtimeNodeId);
        if (!runtimeNode || !node) return false;

        node.data = node.data || {};
        for (const key of ['mediaTaskBinding', 'mediaResult', 'interruptedMediaResult']) {
            if (runtimeNode.data?.[key]) node.data[key] = structuredClone(runtimeNode.data[key]);
            else delete node.data[key];
        }
        node.isSucceeded = runtimeNode.isSucceeded === true;
        node.isFailed = runtimeNode.isFailed === true;
        if (Number.isFinite(runtimeNode.lastDuration)) node.lastDuration = runtimeNode.lastDuration;
        if (typeof runtimeNode.generationCompletedCount === 'number') {
            node.generationCompletedCount = runtimeNode.generationCompletedCount;
        }
        if (runtimeNode?.data?.concurrentRequestStatus?.total > 0) {
            node.data.concurrentRequestStatus = clonePlainValue(runtimeNode.data.concurrentRequestStatus);
        } else {
            delete node.data.concurrentRequestStatus;
        }
        if (Array.isArray(runtimeNode.imageGenerationRequestImages)) {
            node.imageGenerationRequestImages = runtimeNode.imageGenerationRequestImages.slice();
        } else delete node.imageGenerationRequestImages;

        if (runtimeNode.data?.visualStyleSnapshot !== undefined) node.data.visualStyleSnapshot = clonePlainValue(runtimeNode.data.visualStyleSnapshot);
        if (runtimeNode.type === 'VisualStyle') {
            node.data.visualStyle = clonePlainValue(runtimeNode.data.visualStyle);
            node.refreshVisualStyle?.();
        }
        if (runtimeNode.type === 'ImagePreview') {
            const images = getCanonicalImageList(runtimeNode, { includeResizePreview: false });
            await syncImagePreviewNode(runtimeNodeId, { resultProjection: runtimeNode });
            if (images[0]) await showResolutionBadge(runtimeNodeId, images[0]);
        } else if (runtimeNode.type === 'ImageSave') {
            const images = getCanonicalImageList(runtimeNode, { includeResizePreview: false });
            await syncImageSaveNode(runtimeNodeId, { resultProjection: runtimeNode });
            if (images[0]) await showResolutionBadge(runtimeNodeId, images[0]);
        } else if (runtimeNode.type === 'ImageCompare') {
            node.comparePosition = runtimeNode.comparePosition ?? runtimeNode.data?.comparePosition ?? node.comparePosition ?? 50;
            node.data.comparePosition = node.comparePosition;
            await syncImageCompareNode(runtimeNodeId, runtimeNode.compareImageA || runtimeNode?.data?.compareImageA || null, runtimeNode.compareImageB || runtimeNode?.data?.compareImageB || runtimeNode?.data?.image || null);
            if (runtimeNode.compareInputState === 'stale' || runtimeNode.compareInputState === 'empty') {
                node.compareInputState = runtimeNode.compareInputState;
                const preview = node.el?.querySelector?.(`#${runtimeNodeId}-compare`);
                if (preview) {
                    preview.dataset.compareState = runtimeNode.compareInputState;
                    preview.dataset.compareMessage = 'B 输入未连接有效原图，预览未更新';
                }
            }
            const previewImage = runtimeNode.compareImageB || runtimeNode?.data?.compareImageB || runtimeNode?.data?.image || '';
            if (previewImage) await showResolutionBadge(runtimeNodeId, previewImage);
        } else if (runtimeNode.type === 'ImageResize') {
            for (const field of ['mediaAssetKeys', 'imageAssetKey', 'imageCount', 'imageAssetReady', 'mediaIntegrity']) {
                if (runtimeNode.data?.[field] !== undefined) node.data[field] = clonePlainValue(runtimeNode.data[field]);
                else delete node.data[field];
            }
            const images = normalizeImageList(runtimeNode.resizePreviewData || runtimeNode?.data?.imageList || runtimeNode?.data?.image || runtimeNode.imageData);
            const currentImage = images[0] || '';
            if (currentImage) {
                node.resizePreviewData = currentImage;
                node.resizePreviewMeta = clonePlainValue(runtimeNode.resizePreviewMeta || {});
                node.outputWidth = runtimeNode.outputWidth || runtimeNode.resizePreviewMeta?.outputWidth || 0;
                node.outputHeight = runtimeNode.outputHeight || runtimeNode.resizePreviewMeta?.outputHeight || 0;
                node.outputQuality = runtimeNode.outputQuality || runtimeNode.resizePreviewMeta?.outputQuality || null;
                node.estimatedBytes = runtimeNode.estimatedBytes || runtimeNode.resizePreviewMeta?.estimatedBytes || null;
                node.imageData = currentImage;
                node.imageDataList = images.slice();
                node.data.image = currentImage;
                node.data.imageList = images.slice();
                restoreImageResizePreview(runtimeNodeId, currentImage, {
                    outputWidth: node.outputWidth,
                    outputHeight: node.outputHeight,
                    outputQuality: node.outputQuality,
                    estimatedBytes: node.estimatedBytes
                });
                await refreshDependentImageResizePreviews(runtimeNodeId, { sourceImage: currentImage });
                await showResolutionBadge(runtimeNodeId, currentImage);
            }
        } else if (runtimeNode.type === 'ColorReset') {
            for (const field of ['mediaAssetKeys', 'imageAssetKey', 'imageCount', 'imageAssetReady', 'mediaIntegrity']) {
                if (runtimeNode.data?.[field] !== undefined) node.data[field] = clonePlainValue(runtimeNode.data[field]);
                else delete node.data[field];
            }
            const currentImage = runtimeNode.colorResetPreviewData || runtimeNode?.data?.image || runtimeNode.imageData || '';
            if (currentImage) {
                node.colorResetPreviewData = currentImage;
                node.colorResetPreviewMeta = clonePlainValue(runtimeNode.colorResetPreviewMeta || {});
                node.imageData = currentImage;
                node.imageDataList = [currentImage];
                node.data.image = currentImage;
                ['whiteBalanceGains', 'customWhiteBalanceGains', 'autoWhiteBalanceGains', 'whiteBalanceSamplePoint', 'whiteBalanceStatus', 'whiteBalanceMessage']
                    .forEach((key) => {
                        if (runtimeNode[key] !== undefined) node[key] = clonePlainValue(runtimeNode[key]);
                        if (runtimeNode?.data?.[key] !== undefined) node.data[key] = clonePlainValue(runtimeNode.data[key]);
                    });
                restoreColorResetPreview(runtimeNodeId, currentImage, node.colorResetPreviewMeta);
                await refreshDependentImageResizePreviews(runtimeNodeId, { sourceImage: currentImage });
                await showResolutionBadge(runtimeNodeId, currentImage);
            }
        } else if (runtimeNode.type === 'ImageGenerate') {
            if (runtimeNode.data?.imageResultPersistence === 'transient') node.data.imageResultPersistence = 'transient';
            else delete node.data.imageResultPersistence;
            const revision = readGenerationRevision(runtimeNode.data?.generationRevision);
            if (revision) node.data.generationRevision = revision;
            node.generationDirty = runtimeNode.generationDirty === true;
            node.generationAttemptIncomplete = runtimeNode.generationAttemptIncomplete === true;
            const images = getCanonicalImageList(runtimeNode, { includeResizePreview: false });
            const currentImages = getCanonicalImageList(node, { includeResizePreview: false });
            const runtimeAssets = runtimeNode.data?.mediaAssetKeys || [];
            const mappedResults = runtimeNode.data?.concurrentRequestStatus?.requests.filter(request => request.status === 'success') || [];
            const hasMappedAssets = mappedResults.length > 0 && mappedResults.length === runtimeAssets.length
                && mappedResults.every((request, index) => request.resultIndex === index);
            const currentAssets = node.data?.mediaAssetKeys || [];
            const sameAssets = runtimeAssets.length > 0 && runtimeAssets.length === currentAssets.length && runtimeAssets.every((key, index) => key === currentAssets[index]);
            const sameImages = images.length > 0 && images.length === currentImages.length && images.every((image, index) => image === currentImages[index]);
            if (images.length > 0) {
                setCanonicalImageOutput(node, images, {
                    currentIndex: sameAssets || sameImages ? node.imagePreviewIndex : (runtimeNode.imagePreviewIndex ?? Math.max(0, images.length - 1)),
                    assetKey: getNodeImageResultPersistence(runtimeNode.type) === IMAGE_RESULT_PERSISTENCE.PERSISTENT
                        ? (runtimeNode?.data?.imageAssetKey || '')
                        : '',
                    imageCount: Math.max(images.length, parseInt(runtimeNode?.data?.imageCount || images.length, 10) || images.length),
                    imagePromptList: Array.isArray(runtimeNode?.data?.imagePromptList) ? runtimeNode.data.imagePromptList.slice() : undefined,
                    assetReady: runtimeNode?.data?.imageAssetReady === true,
                    hydratedAt: runtimeNode?.data?.imageHydratedAt || undefined
                });
                if (Array.isArray(runtimeNode?.data?.mediaAssetKeys)) {
                    node.data.mediaAssetKeys = runtimeNode.data.mediaAssetKeys.slice();
                } else {
                    delete node.data.mediaAssetKeys;
                }
                node.imagePromptList = Array.isArray(runtimeNode.imagePromptList) ? runtimeNode.imagePromptList.slice() : [];
                node.previewZoom = 1;
                await showResolutionBadge(runtimeNodeId, images[node.imagePreviewIndex || 0] || images[0]);
            } else if ((runtimeNode.isSucceeded === true || hasMappedAssets || runtimeNode.preserveImageResult) && runtimeAssets.length > 0) {
                // Releasing decoded pixels does not discard a successful durable batch or its viewing index.
                clearCanonicalImageOutput(node, { preservePreviewIndex: true, preservePreviewThumbnail: true });
                node.data.mediaAssetKeys = runtimeAssets.slice();
                node.data.imageAssetKey = runtimeAssets[0];
                node.data.imageCount = runtimeAssets.length;
                node.data.imageAssetReady = true;
                node.data.imageMemoryReleased = true;
            } else {
                clearCanonicalImageOutput(node);
                delete node.data.mediaAssetKeys;
                node.imagePromptList = [];
            }
            if (hasMappedAssets && !state.runningNodeIds.has(node.id)) delete node.imageGenerationRequestImages;
            syncVisibleImageGenerateAsyncUi(runtimeNode, node);
            syncVisibleGenerationProgress(node, runtimeNode);
        } else if (runtimeNode.type === 'ECommerceImageSet' || runtimeNode.type === 'ProductRetouch') {
            if (runtimeNode.type === 'ECommerceImageSet') node.data.commerceImageSet = clonePlainValue(runtimeNode.data?.commerceImageSet || {});
            const images = getCanonicalImageList(runtimeNode, { includeResizePreview: false });
            const assetKeys = runtimeNode.data?.mediaAssetKeys || [];
            if (images.length) {
                setCanonicalImageOutput(node, images, { defaultToFirst: true, assetKey: assetKeys[0],
                    imageCount: images.length, assetReady: runtimeNode.data?.imageAssetReady === true });
            } else if (assetKeys.length) {
                clearCanonicalImageOutput(node, { preservePreviewIndex: true });
                node.data.imageAssetKey = assetKeys[0];
                node.data.imageCount = assetKeys.length;
                node.data.imageAssetReady = true;
                node.data.imageMemoryReleased = true;
            } else if (runtimeNode.type === 'ECommerceImageSet') {
                clearCanonicalImageOutput(node);
                delete node.data.mediaIntegrity;
            }
            node.data.mediaAssetKeys = assetKeys.slice();
            if (runtimeNode.type === 'ProductRetouch') {
                const analysis = readProductRetouchAnalysis(runtimeNode);
                if (analysis) node.data.productRetouchAnalysis = analysis;
                else delete node.data.productRetouchAnalysis;
                const comparison = readProductRetouchComparison(runtimeNode);
                if (comparison) node.data.productRetouchComparison = comparison;
                else delete node.data.productRetouchComparison;
                if (runtimeNode.data?.mediaIntegrity) node.data.mediaIntegrity = clonePlainValue(runtimeNode.data.mediaIntegrity);
                else delete node.data.mediaIntegrity;
            }
            if (runtimeNode.data?.mediaOwnershipTemporaryOwners?.length) {
                node.data.mediaOwnershipTemporaryOwners = clonePlainValue(runtimeNode.data.mediaOwnershipTemporaryOwners);
            }
            syncVisibleGenerationProgress(node, runtimeNode);
        } else if (runtimeNode.type === 'TextChat') {
            syncVisibleTextChatNode(runtimeNode, node);
        } else if (runtimeNode.type === 'ArkInference') {
            node.data.text = runtimeNode.data?.text || '';
            const result = documentRef.getElementById(`${node.id}-ark-result`);
            if (result) result.value = node.data.text;
        } else if (runtimeNode.type === 'VideoGenerate') {
            syncVisibleVideoGenerateNode(runtimeNode, node);
            if (readWebVideo) refreshVideoResult(node, readWebVideo);
        } else if (runtimeNode.type === 'Text') {
            syncVisibleTextNode(runtimeNode, node);
        } else if (runtimeNode.type === 'ImageMerge') {
            const images = getCanonicalImageList(runtimeNode);
            for (const field of ['mediaAssetKeys', 'imageAssetKey', 'imageCount', 'imageAssetReady', 'mediaIntegrity']) {
                if (runtimeNode.data?.[field] !== undefined) node.data[field] = clonePlainValue(runtimeNode.data[field]);
                else delete node.data[field];
            }
            if (!Number.isFinite(node.imagePreviewIndex)) node.imagePreviewIndex = runtimeNode.imagePreviewIndex || 0;
            if (!images.length && runtimeNode.isSucceeded === true && node.data.mediaAssetKeys?.length) {
                node.mergeInputState = 'current'; node.mergeMessage = '';
                renderImageMergePreview(runtimeNodeId, getCanonicalImageList(node));
            } else await syncImageMergeNode(runtimeNodeId, images);
            if (runtimeNode.mergeInputState === 'stale') {
                node.mergeInputState = 'stale';
                node.mergeMessage = runtimeNode.mergeMessage || '无有效输入，保留上次结果，未更新';
                const preview = node.el?.querySelector?.(`#${runtimeNodeId}-merge-preview`);
                if (preview) { preview.dataset.mergeState = 'stale'; preview.dataset.mergeMessage = node.mergeMessage; }
            }
        } else if (runtimeNode.type === 'TextSplit') {
            node.fileDerivedText = runtimeNode.fileDerivedText === true;
            node.data.text = runtimeNode.data?.text || '';
            node.data.parts = runtimeNode.data?.parts?.slice() || [];
            for (const key of Object.keys(node.data)) if (/^part_\d+$/.test(key)) delete node.data[key];
            node.data.parts.forEach((part, i) => { node.data[`part_${i + 1}`] = part; });
            if (runtimeNode.data?.texts) node.data.texts = runtimeNode.data.texts.slice();
            else delete node.data.texts;
        } else if (runtimeNode.type === 'TextMerge') {
            node.fileDerivedText = runtimeNode.fileDerivedText === true;
            const texts = getTextInputList(runtimeNode?.data?.texts);
            node.data.texts = texts.slice();
            node.data.text = runtimeNode.data?.text || '';
            const summary = documentRef.getElementById(`${runtimeNodeId}-merge-summary`);
            if (summary) {
                summary.textContent = texts.length > 0
                    ? `已合并 ${texts.length} 段文本`
                    : '连接多个文本输入后，输出合并后的多文本数据';
            }
        } else if (runtimeNode.type === 'CameraControl') {
            for (const key of ['pitch', 'yaw', 'distance', 'fov', 'roll', 'cameraViewMode', 'text', 'cameraPrompt']) {
                if (runtimeNode.data?.[key] !== undefined) node.data[key] = runtimeNode.data[key];
            }
            const imageValue = typeof runtimeNode?.data?.image === 'string'
                ? runtimeNode.data.image
                : '';
            node.data.image = imageValue;
            if (typeof runtimeNode?.data?.cameraPreviewImage === 'string') {
                node.data.cameraPreviewImage = runtimeNode.data.cameraPreviewImage;
            }
            await syncCameraControlNode(runtimeNodeId, imageValue);
        }

        scheduleVisibleNodeFit(runtimeNodeId);
        if (isActiveWorkflow(reference) && state.nodes.get(runtimeNodeId) === node) {
            syncNodeFreezeButton(node);
            onVisibleNodeChanged(runtimeNodeId);
        }
        return true;
    }

    function isWorkflowRunning(workflow) {
        return getWorkflowRunContexts(workflow).length > 0;
    }

    function recordRuntimeNodeRunState(context, payload = {}) {
        if (!context) return;
        const status = payload.status || '';
        if (payload.running === true || status === 'running') {
            context.nodeRunStarted = true;
            return;
        }
        if (status === 'error' || status === 'aborted') {
            context.runResult = 'error';
            return;
        }
        if (status === 'completed' && context.runResult !== 'error') {
            context.runResult = 'success';
        }
    }

    function getWorkflowRunResultNodes(context) {
        if (!context?.state?.nodes) return [];
        const scopedNodeIds = context.activePlanNodeIds instanceof Set && context.activePlanNodeIds.size > 0
            ? context.activePlanNodeIds
            : null;
        if (!scopedNodeIds) {
            return Array.from(context.state.nodes.values());
        }
        const nodes = [];
        scopedNodeIds.forEach((nodeId) => {
            const node = context.state.nodes.get(nodeId);
            if (node) nodes.push(node);
        });
        return nodes;
    }

    async function captureWorkflowNodeResult(node, includeImages, includeText, runState) {
        if (['Text', 'TextSplit', 'TextMerge'].includes(node.type) && hasOriginalFileInput(node, runState)) includeText = false;
        let images = includeImages ? getCanonicalImageList(node, { includeResizePreview: false }).slice() : [];
        const hasOriginalMedia = images.some(isOriginalFileUrl);
        images = images.filter(value => !isOriginalFileUrl(value));
        if (includeImages && !hasOriginalMedia && images.length === 0 && IMAGE_RESULT_NODE_TYPES.has(node.type)) {
            const keys = (node.data?.mediaAssetKeys?.length
                ? node.data.mediaAssetKeys : [node.data?.imageAssetKey])
                .filter((key) => typeof key === 'string' && key);
            const batches = await Promise.all(keys.map(async (key) => {
                try {
                    return normalizeImageList(typeof getImageAssetList === 'function'
                        ? await getImageAssetList(key) : await getImageAsset?.(key));
                } catch (error) {
                    // A preview read error must not turn a successful generation
                    // into a failed run; its persisted result still belongs to the node.
                    addLog('warning', '运行结果预览读取失败', error?.message || String(error), { nodeId: node.id });
                    return [];
                }
            }));
            images = batches.flat();
        }
        const texts = includeText && node.isSucceeded === true
            ? getTextInputList(node.data?.texts || node.data?.text).slice(0, 5).map(value => value.slice(0, 4000))
            : [];
        return {
            nodeId: node.id,
            succeeded: node.isSucceeded === true,
            images,
            mediaAssetKeys: includeImages && !hasOriginalMedia && Array.isArray(node.data?.mediaAssetKeys)
                ? node.data.mediaAssetKeys.slice() : [],
            ...(texts.length ? { texts } : {}),
            ...(includeText && node.modelUsage?.length ? { modelUsage: node.modelUsage } : {}),
            ...(node.executionFailure?.message ? { error: node.executionFailure.message } : {}),
            ...(includeText && node.executionFailure?.category ? { failureCategory: node.executionFailure.category } : {})
        };
    }

    function deriveWorkflowRunResult(context, caughtError = null) {
        if (!context) return '';
        if (caughtError || context.runResult === 'error' || context.abortReason) return 'error';

        let hasFailedNode = false;
        let hasCompletedNode = false;
        getWorkflowRunResultNodes(context).forEach((node) => {
            if (node?.isFailed === true || node?.el?.classList?.contains('error')) {
                hasFailedNode = true;
            }
            if (node?.isSucceeded === true || node?.el?.classList?.contains('completed')) {
                hasCompletedNode = true;
            }
        });

        if (context.nodeRunStarted === true && hasFailedNode) return 'error';
        if (context.nodeRunStarted === true && (context.runResult === 'success' || hasCompletedNode)) return 'success';
        return '';
    }

    function clearWorkflowRunViewTimer(nodeId) {
        const timerId = workflowRunViewTimers.get(nodeId);
        if (timerId !== undefined) {
            windowRef.clearInterval(timerId);
            workflowRunViewTimers.delete(nodeId);
        }
    }

    function clearWorkflowRunView({ keepLock = false } = {}) {
        workflowRunViewTimers.forEach((timerId) => windowRef.clearInterval(timerId));
        workflowRunViewTimers.clear();
        workflowRunViewNodeIds.forEach((nodeId) => {
            state.runningNodeIds.delete(nodeId);
            state.runningNodeCancelHandlers.delete(nodeId);
            const node = state.nodes.get(nodeId);
            if (!node?.el) return;
            if (node.type === 'ECommerceImageSet' || node.type === 'ProductRetouch') syncVisibleGenerationProgress(node, {});
            node.el.classList.remove('running', 'running-locked');
            node.el.querySelector('.node-run-cancel-btn')?.classList.remove('is-holding', 'is-canceling');
            setNodeRunningLock(node, false);
            removeConcurrentRequestStatusPanel(node);
        });
        if (workflowRunViewNodeIds.size) {
            connectionProjection?.nodeAppearanceChanged([...workflowRunViewNodeIds]);
            scheduleExecutionVisualRefresh();
        }
        workflowRunViewNodeIds.clear();
        if (!keepLock) {
            state.nodes.forEach((node) => {
                node.el?.classList.remove('workflow-running-locked');
            });
        }
    }

    function clearVisibleNodeRunState(nodeId) {
        clearWorkflowRunViewTimer(nodeId);
        workflowRunViewNodeIds.delete(nodeId);
        state.runningNodeIds.delete(nodeId);
        state.runningNodeCancelHandlers.delete(nodeId);
        const node = state.nodes.get(nodeId);
        if (!node?.el) return null;
        node.runStartedAt = null;
        node.el.classList.remove('running');
        node.el.querySelector('.node-run-cancel-btn')?.classList.remove('is-holding', 'is-canceling');
        setNodeRunningLock(node, node.type === 'VisualStyle' && state.isRunning);
        return node;
    }

    function updateVisibleNodeRunTimer(nodeId, startedAt) {
        const timeBadge = documentRef.getElementById(`${nodeId}-time`);
        const timeContainer = documentRef.getElementById(`${nodeId}-time-container`);
        if (!timeBadge) return;
        if (timeContainer) timeContainer.style.display = 'flex';
        const startTime = Number(startedAt) || Date.now();
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        timeBadge.textContent = `${elapsed}s`;
        timeBadge.style.color = elapsed > 60 ? 'var(--node-time-overrun-text, var(--accent-red))' : '';
    }

    function renderVisibleConcurrentRequestStatus(node, statusPayload = {}) {
        if (!node?.el) return;
        const normalized = normalizeConcurrentRequestStatusPayload(statusPayload);
        node.data = node.data || {};
        if (normalized.total > 0) node.data.concurrentRequestStatus = normalized;
        else delete node.data.concurrentRequestStatus;
        renderConcurrentRequestStatusPanel(node, normalized, { documentRef });
    }

    function startVisibleNodeRunTimer(nodeId, startedAt) {
        clearWorkflowRunViewTimer(nodeId);
        updateVisibleNodeRunTimer(nodeId, startedAt);
        workflowRunViewTimers.set(nodeId, windowRef.setInterval(() => {
            updateVisibleNodeRunTimer(nodeId, startedAt);
        }, 100));
    }

    function applyVisibleNodeRunState(workflow, payload = {}) {
        const reference = requireStableWorkflowReference(workflow);
        if (!isActiveWorkflow(reference)) return;
        const nodeId = payload.nodeId;
        if (!nodeId) return;
        const node = state.nodes.get(nodeId);
        if (!node?.el) return;

        if (payload.status === 'result-updated') {
            void syncVisibleNodeResult(reference, nodeId);
            return;
        }

        if (payload.status === 'concurrent-request-status') {
            renderVisibleConcurrentRequestStatus(node, payload.concurrentRequestStatus);
            if (Array.isArray(payload.imageGenerationRequestImages)) {
                node.imageGenerationRequestImages = payload.imageGenerationRequestImages;
            }
            if (payload.imageGenerationProgress) syncVisibleGenerationProgress(node, { apiGenerationProgress: payload.imageGenerationProgress });
            onVisibleNodeChanged(nodeId);
            return;
        }

        node.runStatus = payload.status || 'idle';
        scheduleExecutionVisualRefresh();
        if (node.type === 'TextChat' && node.runStatus !== 'running') delete node.apiGenerationProgress;
        if (node.type === 'ECommerceImageSet') node.commerceRunPartial = payload.commerceRunPartial;
        if (payload.status === 'waiting' || payload.status === 'running' || payload.running === true) {
            clearNodeExecutionFailure(node);
        }
        if (payload.status === 'waiting') {
            node.isSucceeded = false;
            if (node.type === 'ECommerceImageSet' || node.type === 'ProductRetouch') syncVisibleGenerationProgress(node, {});
            if (node.type === 'ImageGenerate' && !payload.preserveImageBatch) {
                clearCanonicalImageOutput(node);
                delete node.data.mediaAssetKeys;
                delete node.data.concurrentRequestStatus;
                delete node.imageGenerationRequestImages;
                delete node.apiGenerationProgress;
                node.generationCompletedCount = 0;
                node.generationAttemptIncomplete = false;
            }
            workflowRunViewNodeIds.add(nodeId);
            state.runningNodeIds.add(nodeId);
            setNodeRunningLock(node, true);
            onVisibleNodeChanged(nodeId);
            return;
        }

        if (payload.running === true || payload.status === 'running') {
            const startedAt = Number(payload.startedAt) || Date.now();
            if (!payload.preserveImageBatch) {
                removeConcurrentRequestStatusPanel(node);
                if (node.data?.concurrentRequestStatus) delete node.data.concurrentRequestStatus;
                delete node.imageGenerationRequestImages;
            }
            workflowRunViewNodeIds.add(nodeId);
            state.runningNodeIds.add(nodeId);
            state.runningNodeCancelHandlers.set(nodeId, () => {
                if (node.type === 'ECommerceImageSet') return cancelCommerceImageSet(reference, nodeId, undefined, { stopBranch: true });
                const context = getWorkflowRunContextForNode(reference, nodeId);
                return context?.runner?.cancelRunningNode?.(nodeId) || false;
            });
            node.runStartedAt = startedAt;
            node.el.classList.add('running');
            node.el.classList.remove('completed', 'error', 'workflow-running-locked');
            setNodeRunningLock(node, true);
            startVisibleNodeRunTimer(nodeId, startedAt);
            connectionProjection?.nodeAppearanceChanged(nodeId);
            onVisibleNodeChanged(nodeId);
            return;
        }

        clearVisibleNodeRunState(nodeId);
        if (node.type === 'ECommerceImageSet' || node.type === 'ProductRetouch') syncVisibleGenerationProgress(node, {});

        const status = payload.status || 'idle';
        if (status === 'completed') {
            clearNodeExecutionFailure(node);
            node.isSucceeded = true;
            node.isFailed = false;
            node.el.classList.add('completed');
            node.el.classList.remove('error');
            const timeBadge = documentRef.getElementById(`${nodeId}-time`);
            const timeContainer = documentRef.getElementById(`${nodeId}-time-container`);
            if (timeContainer) timeContainer.style.display = 'flex';
            if (timeBadge && payload.durationSec) {
                timeBadge.textContent = `${payload.durationSec}s`;
                timeBadge.style.color = '';
            }
        } else if (status === 'error') {
            if (payload.failure) showNodeExecutionFailure(node, payload.failure);
            node.isSucceeded = false;
            node.isFailed = true;
            node.el.classList.add('error');
            node.el.classList.remove('completed');
            const timeBadge = documentRef.getElementById(`${nodeId}-time`);
            const timeContainer = documentRef.getElementById(`${nodeId}-time-container`);
            if (timeContainer) timeContainer.style.display = 'flex';
            if (timeBadge) timeBadge.textContent = 'Err';
        }
        syncNodeFreezeButton(node);
        connectionProjection?.nodeAppearanceChanged(nodeId);
        onVisibleNodeChanged(nodeId);
    }

    function applyRuntimeNodeRunState(context, payload) {
        const runtimeNode = context.state.nodes.get(payload.nodeId);
        const plan = context.commercePrimaryPlan;
        const action = plan?.commerceNodeId === payload.nodeId ? plan.commerceAction : '';
        if (runtimeNode?.type === 'ECommerceImageSet' && payload.status === 'completed'
            && !['analyze', 'plan', 'replan-shot'].includes(action)) {
            const settings = normalizeCommerceImageSetState(runtimeNode.data?.commerceImageSet);
            const total = getRunnableCommerceImageSetShots(settings).length;
            const completed = total - getUnfinishedCommerceImageSetShots(settings).length;
            if (completed > 0 && completed < total) payload = { ...payload, commerceRunPartial: { completed, total } };
        }
        applyVisibleNodeRunState(context, payload);
    }

    function refreshVisibleWorkflowRunState(workflowReference = (() => {
        const activeWorkflow = getWorkflowManagerApi()?.getActiveWorkflow?.();
        return {
            workflowName: activeWorkflow?.label || '',
            workflowId: activeWorkflow?.workflowId || ''
        };
    })()) {
        syncGlobalRunToolbarState();
        const contexts = getWorkflowRunContexts(workflowReference);
        clearWorkflowRunView({ keepLock: contexts.length > 0 });
        if (contexts.length === 0) {
            return;
        }
        contexts.forEach((context) => {
            context.state.nodes.forEach((runtimeNode, nodeId) => {
                if (runtimeNode.runStatus === 'waiting') applyVisibleNodeRunState(workflowReference, {
                    nodeId, status: 'waiting', preserveImageBatch: runtimeNode.imageGenerationRetryActive === true || runtimeNode.preserveImageResult === true
                });
            });
            const runningNodeIds = new Set(context.state.runningNodeIds || []);
            for (const { nodeId } of context.commerceShotRuns?.values() || []) runningNodeIds.add(nodeId);
            runningNodeIds.forEach((nodeId) => {
                const runtimeNode = context.state.nodes.get(nodeId);
                if (runtimeNode?.runStatus === 'waiting') return;
                applyVisibleNodeRunState(workflowReference, {
                    nodeId,
                    status: 'running',
                    running: true,
                    startedAt: runtimeNode?.runStartedAt || Date.now(),
                    preserveImageBatch: runtimeNode?.imageGenerationRetryActive === true || runtimeNode?.preserveImageResult === true
                });
                if (runtimeNode?.type === 'ECommerceImageSet') syncVisibleGenerationProgress(state.nodes.get(nodeId), runtimeNode);
                if (runtimeNode?.type === 'ProductRetouch' || runtimeNode?.type === 'TextChat') {
                    syncVisibleGenerationProgress(state.nodes.get(nodeId), runtimeNode);
                    onVisibleNodeChanged(nodeId);
                }
                if (runtimeNode?.data?.concurrentRequestStatus?.total > 0) {
                    applyVisibleNodeRunState(workflowReference, {
                        nodeId,
                        status: 'concurrent-request-status',
                        concurrentRequestStatus: runtimeNode.data.concurrentRequestStatus,
                        imageGenerationRequestImages: runtimeNode.imageGenerationRequestImages,
                        imageGenerationProgress: runtimeNode.imageGenerationRetryActive ? runtimeNode.apiGenerationProgress : undefined
                    });
                }
            });
        });
    }

    function createRuntimeMediaApi(runtimeState, doc, workflowId) {
        const getRuntimeNode = (nodeId) => runtimeState.nodes.get(nodeId);
        const { getForwardedKeys, syncForwardedKeys } = createRuntimeForwardedMediaReferenceApi({
            runtimeState, workflowId, referenceMediaAsset, removeMediaReference
        });
        const {
            createPreviewPlaceholder,
            ensureElement,
            removeElements,
            renderDisplayImagePreview,
            renderReusableComparePreview,
            renderReusableMultiImagePreview,
            updatePlaceholderText
        } = createDisplayImageRenderer({
            documentRef: doc,
            previewCache: displayPreviewCache || {
                getCachedPreviewThumbnail: () => '',
                createPreviewThumbnail: () => Promise.resolve('')
            },
            normalizeImages: normalizeRuntimeImageList
        });
        const renderImagePreviewImage = (nodeId, images, emptyMessage = '无输入图片') => {
            const node = getRuntimeNode(nodeId);
            if (!node) return;
            const previewContainer = doc.getElementById(`${nodeId}-preview`);
            if (!previewContainer) return;
            const projection = projectImageOutput(node, images);
            renderDisplayImagePreview(previewContainer, node, projection.images, {
                totalCount: getRuntimeDisplayImageCount(node),
                altPrefix: '预览',
                placeholderClass: 'preview-placeholder',
                emptyMessage: projection.compacted ? '原图位置待恢复，请选择图片查看' : emptyMessage,
                cursor: 'pointer',
                placeholderWithIcon: true
            });
            const image = previewContainer.querySelector('.image-preview-viewport > img, :scope > img');
            if (image) image.style.transform = `scale(${node.previewZoom || 1})`;
            node.onImagePreviewRendered?.();
        };
        const getSavePanes = nodeId => {
            const container = doc.getElementById(`${nodeId}-save-preview`);
            if (!container) return null;
            let image = container.querySelector('.image-save-image-pane'), video = container.querySelector('.image-save-video-pane');
            if (!image) { image = doc.createElement('div'); image.className = 'image-save-image-pane'; }
            if (!video) { video = doc.createElement('div'); video.className = 'image-save-video-pane'; }
            for (const child of Array.from(container.children || [])) {
                if (child !== image && child !== video && !child.classList.contains('image-save-preview-tools')) (child.tagName === 'VIDEO' ? video : image).append(child);
            }
            if (image.parentNode !== container) container.append(image);
            if (video.parentNode !== container) container.append(video);
            return { container, image, video };
        };
        const renderImageSavePreview = (nodeId, images, emptyMessage = '无输入图片') => {
            const node = getRuntimeNode(nodeId), panes = getSavePanes(nodeId);
            if (!node || !panes) return;
            renderDisplayImagePreview(panes.image, node, images, { totalCount: getRuntimeDisplayImageCount(node), altPrefix: '待保存', placeholderClass: 'save-preview-placeholder', emptyMessage, placeholderWithIcon: false });
            const videos = Array.isArray(node.data?.videos) && node.data.videos.length ? node.data.videos : [node.data?.video].filter(Boolean);
            const index = Math.max(0, Math.min(videos.length - 1, node.videoPreviewIndex ?? node.data?.videoPreviewIndex ?? videos.length - 1));
            const video = videos[index], source = readWebVideo && video?.assetKey ? (video.url?.startsWith('blob:') ? video.url : '') : video?.assetKey ? `/api/storage/assets/${encodeURIComponent(video.assetKey)}` : /^\/api\/storage\/assets\//.test(video?.url || '') ? video.url : '';
            let player = panes.video.querySelector('video');
            if (source) {
                if (!player) { player = doc.createElement('video'); player.className = 'save-preview-video'; player.controls = true; player.preload = 'metadata'; player.playsInline = true; panes.video.append(player); }
                if (player.getAttribute('src') !== source) player.src = source;
                player.hidden = false;
                panes.video.querySelector('.save-preview-placeholder')?.remove();
            } else {
                if (player) { player.pause?.(); if (player.getAttribute('src')) player.removeAttribute('src'); player.hidden = true; }
                const placeholder = ensureElement(panes.video, '.save-preview-placeholder', () => createPreviewPlaceholder('save-preview-placeholder', '本地视频缓存缺失；请确认后恢复原文件', { withIcon: false }));
                updatePlaceholderText(placeholder, '本地视频缓存缺失；请确认后恢复原文件');
            }
            const mode = node.savePreviewMode ?? node.data?.savePreviewMode ?? (videos.length ? 'video' : 'image');
            panes.container.dataset.saveMode = mode;
            panes.image.hidden = mode !== 'image'; panes.video.hidden = mode !== 'video';
        };
        const renderImageMergePreview = (nodeId, images) => {
            const node = getRuntimeNode(nodeId);
            if (!node) return;
            const preview = doc.getElementById(`${nodeId}-merge-preview`);
            const count = Math.max(getRuntimeDisplayImageCount(node), node.data?.mediaAssetKeys?.length || 0);
            if (preview) {
                renderDisplayImagePreview(preview, node, images, { totalCount: count, altPrefix: '合并结果', placeholderClass: 'preview-placeholder', emptyMessage: '等待图片输入', placeholderWithIcon: true });
                preview.dataset.mergeState = node.mergeInputState || (count ? 'current' : 'empty');
                if (node.mergeMessage) preview.dataset.mergeMessage = node.mergeMessage;
                else delete preview.dataset.mergeMessage;
            }
        };
        const syncImageMergeNode = async (nodeId, images) => {
            const node = getRuntimeNode(nodeId);
            if (!node || node.type !== 'ImageMerge') return;
            const values = normalizeImageList(images);
            if (!values.length) {
                node.mergeInputState = getCanonicalImageList(node).length || node.data?.mediaAssetKeys?.length ? 'stale' : 'empty';
                node.mergeMessage = node.mergeInputState === 'stale' ? '无有效输入，保留上次结果，未更新' : '等待图片输入';
                node.isSucceeded = false;
            } else {
                const index = node.imagePreviewIndex || 0;
                setCanonicalImageOutput(node, values, { currentIndex: index, assetKey: node.data?.imageAssetKey || nodeId, imageCount: Math.max(values.length, node.data?.mediaAssetKeys?.length || 0), assetReady: node.data?.imageAssetReady === true });
                node.imagePreviewIndex = Math.max(0, Math.min(Math.max(values.length, node.data?.mediaAssetKeys?.length || 0) - 1, index));
                node.mergeInputState = node.data?.mediaIntegrity?.missingItems?.length ? 'stale' : 'current';
                node.mergeMessage = node.mergeInputState === 'stale' ? '来源原图缺失，缺失位置已保留，预览未更新' : '';
            }
            renderImageMergePreview(nodeId, getCanonicalImageList(node));
        };
        const renderImageComparePreview = (nodeId, imageA = null, imageB = null) => {
            const node = getRuntimeNode(nodeId);
            if (!node) return;
            const retained = node.compareImageB || node.data?.compareImageB || node.data?.image;
            const stale = !imageB && Boolean(retained);
            node.compareInputState = stale ? 'stale' : imageB ? 'current' : 'empty';
            if (stale) { imageA = node.compareImageA || node.data?.compareImageA || null; imageB = retained; }
            node.compareImageA = imageA || null;
            node.compareImageB = imageB || null;
            node.data = node.data || {};
            if (imageA) node.data.compareImageA = imageA;
            else delete node.data.compareImageA;
            if (imageB) node.data.compareImageB = imageB;
            else delete node.data.compareImageB;
            if (imageB) {
                node.imageData = imageB;
                node.data.image = imageB;
            }
            const container = doc.getElementById(`${nodeId}-compare`);
            if (container) {
                container.classList.toggle('has-images', !!imageB);
                container.classList.toggle('has-a-image', Boolean(imageA));
                container.classList.remove('is-comparing');
                const position = Number(node.comparePosition ?? node.data?.comparePosition ?? 50);
                container.style.setProperty('--compare-x', `${Number.isFinite(position) ? Math.max(0, Math.min(100, position)) : 50}%`);
                container.dataset.compareState = stale ? 'stale' : imageB ? 'current' : 'empty';
                if (stale || !imageB) container.dataset.compareMessage = stale ? 'B 输入未连接有效原图，预览未更新' : 'B 输入未连接有效原图';
                else delete container.dataset.compareMessage;
                if (imageB) {
                    removeElements(container, '.preview-placeholder');
                    renderReusableComparePreview(container, imageA, imageB);
                } else {
                    removeElements(container, '.image-compare-img, .image-compare-divider');
                    const message = imageA ? '等待 B 输入' : '等待 A / B 输入';
                    const placeholder = ensureElement(container, '.preview-placeholder', () => createPreviewPlaceholder('preview-placeholder', message));
                    updatePlaceholderText(placeholder, message);
                }
            }
        };
        return {
            restoreColorResetPreview: (nodeId, dataUrl, meta = {}) => {
                const node = getRuntimeNode(nodeId);
                if (!node) return;
                node.colorResetPreviewData = dataUrl || null;
                node.colorResetPreviewMeta = meta;
                node.imageData = dataUrl || null;
                node.data = node.data || {};
                if (dataUrl) node.data.image = dataUrl;
                const preview = doc.getElementById(`${nodeId}-color-preview`);
                if (preview) renderReusableMultiImagePreview(preview, dataUrl || '', 0, dataUrl ? 1 : 0, {
                    altPrefix: '调色结果', placeholderClass: 'preview-placeholder',
                    emptyMessage: '等待上游图片', placeholderWithIcon: true
                });
            },
            restoreImageResizePreview: (nodeId, dataUrl, meta = {}) => {
                const node = getRuntimeNode(nodeId);
                if (!node) return;
                node.resizePreviewData = dataUrl || null;
                node.resizePreviewMeta = meta || null;
                node.imageData = dataUrl || null;
                node.data = node.data || {};
                if (dataUrl) node.data.image = dataUrl;
                const preview = doc.getElementById(`${nodeId}-resize-preview`);
                if (preview) {
                    renderReusableMultiImagePreview(preview, dataUrl || '', 0, dataUrl ? 1 : 0, {
                        altPrefix: '缩放结果',
                        placeholderClass: 'preview-placeholder',
                        emptyMessage: '等待上游图片',
                        placeholderWithIcon: true
                    });
                }
            },
            renderImagePreviewImage,
            renderImageSavePreview,
            renderImageMergePreview,
            syncImageMergeNode,
            renderImageComparePreview,
            syncImagePreviewNode: async (nodeId, imageData) => {
                const node = getRuntimeNode(nodeId);
                if (!node || node.type !== 'ImagePreview') return;
                const imageList = normalizeRuntimeImageList(imageData);
                if (imageList.length > 0) {
                    const keys = getForwardedKeys(nodeId), previousKeys = node.data?.mediaAssetKeys || [];
                    const previousImages = getCanonicalImageList(node);
                    const unchanged = keys.length > 0 && keys.length === previousKeys.length && keys.every((key, index) => key === previousKeys[index])
                        || imageList.length === previousImages.length && imageList.every((image, index) => image === previousImages[index]);
                    if (!unchanged) node.previewZoom = 1;
                    setCanonicalImageOutput(node, imageList, {
                        currentIndex: unchanged ? node.imagePreviewIndex : 0,
                        assetKey: nodeId,
                        trackImageCount: true,
                        hydratedAt: Date.now(),
                        assetReady: false
                    });
                    const forwarded = await syncForwardedKeys(node, keys);
                    node.data.imageAssetReady = forwarded;
                    node.previewInputState = resolveImagePreviewInputState(node, imageList);
                } else {
                    node.previewInputState = resolveImagePreviewInputState(node, []);
                }
            },
            syncImageSaveNode: async (nodeId, imageData) => {
                const node = getRuntimeNode(nodeId);
                if (!node || node.type !== 'ImageSave') return;
                const payload = applyImageSaveMediaState(node, imageData);
                const supplied = payload.input.images;
                if (supplied.length) {
                    setCanonicalImageOutput(node, supplied, { currentIndex: node.imagePreviewIndex || 0, assetKey: node.data?.imageAssetKey || nodeId, imageCount: supplied.length, hydratedAt: Date.now() });
                    const keys = getForwardedKeys(nodeId, ['image']);
                    if (keys.length) node.data.imageAssetReady = await syncForwardedKeys(node, keys);
                }
                renderImageSavePreview(nodeId, getCanonicalImageList(node));
                const preview = doc.getElementById(`${nodeId}-save-preview`);
                if (preview) { preview.dataset.saveState = node.saveInputState; if (node.saveInputMessage) preview.dataset.saveMessage = node.saveInputMessage; else delete preview.dataset.saveMessage; }
            },
            syncImageCompareNode: async (nodeId, imageA, imageB) => {
                const node = getRuntimeNode(nodeId);
                if (!node || node.type !== 'ImageCompare') return;
                node.data = node.data || {};
                if (!imageB) {
                    renderImageComparePreview(nodeId, imageA, null);
                    node.isSucceeded = false;
                    return;
                }
                node.compareInputState = 'current';
                node.compareImageA = imageA || null;
                node.compareImageB = imageB || null;
                node.imageData = imageB || null;
                node.imageDataList = [imageB];
                node.generatedImages = [];
                delete node.data.imageList;
                delete node.data.images;
                if (imageA) node.data.compareImageA = imageA;
                else delete node.data.compareImageA;
                if (imageB) {
                    node.data.compareImageB = imageB;
                    node.data.image = imageB;
                    const forwarded = await syncForwardedKeys(node, getForwardedKeys(nodeId, ['imageB']).slice(0, 1));
                    node.data.imageAssetReady = forwarded;
                }
                renderImageComparePreview(nodeId, imageA, imageB);
            }
        };
    }

    function syncRuntimeWorkflowSnapshot(context, options = {}) {
        if (!context?.workflowId) return false;
        const data = context.serialize();
        data.workflowId = context.workflowId;
        const active = getWorkflowManagerApi()?.getActiveWorkflow?.()?.workflowId === context.workflowId;
        const applyToCanvas = active && options.applyToCanvas === true;
        const mergeRunResults = options.mergeRunResults !== false;
        const mergeNodeIds = options.mergeNodeIds instanceof Set ? options.mergeNodeIds : context.activePlanNodeIds;
        return getWorkflowManagerApi()?.updateWorkflowTabDataById?.(context.workflowId, data, {
            dirty: options.dirty !== false,
            applyToCanvas,
            mergeRunResults,
            mergeWithCanvas: mergeRunResults && active,
            baseNodeIds: context.baseNodeIds,
            baseConnectionIds: context.baseConnectionIds,
            mergeNodeIds
        });
    }

    function syncRuntimeNodeSnapshot(context, nodeId, options = {}) {
        if (!context?.workflowId || !nodeId) return false;
        return syncRuntimeWorkflowSnapshot(context, {
            dirty: options.dirty !== false,
            applyToCanvas: options.applyToCanvas !== false,
            mergeRunResults: true,
            mergeNodeIds: new Set([nodeId])
        });
    }

    function createWorkflowRuntimeContext(workflow, workflowData, { editorPreparation = false, configurationSnapshot } = {}) {
        const { workflowName, workflowId } = normalizeWorkflowReference(workflow);
        if (!workflowId) throw new TypeError('A workflow reference with a stable workflowId is required');
        const contextId = `${workflowId}::${Date.now()}::${workflowRunContextSeq += 1}`;
        const runtimeState = createInitialState();
        const visibleRect = visibleNodesLayer?.parentElement?.getBoundingClientRect?.() || {};
        const layoutHost = editorPreparation
            ? createWorkflowLayoutHost(documentRef, {
                width: Number(visibleRect.width) || 1600,
                height: Number(visibleRect.height) || 1200
            })
            : null;
        const runtimeDocument = layoutHost?.document
            || documentRef.implementation.createHTMLDocument(`CainFlow Runtime - ${workflowName}`);
        const skipHiddenConnectionRefresh = () => {};
        WORKFLOW_RUNTIME_STATE_KEYS.forEach((key) => {
            runtimeState[key] = state[key];
        });
        runtimeState.providers = JSON.parse(JSON.stringify(configurationSnapshot?.providers || state.providers));
        runtimeState.models = JSON.parse(JSON.stringify(configurationSnapshot?.models || state.models));
        runtimeState.nodeDefaults = clonePlainValue(state.nodeDefaults);
        runtimeState.activeWorkflowName = workflowName;
        runtimeState.activeWorkflowId = workflowId;
        runtimeState.workflowTabs = [];

        let runtimeElements = null;
        let runtimeConnectionsApi = null;
        let runtimeConnectionProjection = null;
        let runtimeNodeLifecycleApi = null;
        const disposalResources = {
            contextId,
            registry: workflowRunContexts,
            state: runtimeState,
            nodeLifecycle: null,
            connections: null,
            elements: null,
            layoutHost,
            cleanupNode: (node) => cleanupElementResources(node.el)
        };
        const disposeRuntime = createWorkflowRuntimeDisposer(disposalResources);
        try {
        runtimeElements = createWorkflowLayoutElements(runtimeDocument, {
            width: Number(visibleRect.width) || 1000,
            height: Number(visibleRect.height) || 800
        });
        disposalResources.elements = runtimeElements;
        runtimeConnectionsApi = createConnectionsApi({
            state: runtimeState,
            canvasContainer: runtimeElements.canvasContainer,
            connectionsGroup: runtimeElements.connectionsGroup,
            tempConnection: runtimeElements.tempConnection,
            originAxes: runtimeElements.originAxes,
            getNodeById: (nodeId) => runtimeState.nodes.get(nodeId),
            createBezierPath,
            getConnectionSamplePoints,
            pushHistory: () => {},
            showToast,
            scheduleSave: () => {},
            onConnectionsChanged: () => {},
            addNode: () => null,
            documentRef: runtimeDocument
        });
        runtimeConnectionProjection = createConnectionProjection({
            projectionHandoffAdapter: runtimeConnectionsApi.projectionHandoffAdapter,
            requestAnimationFrameRef: runtimeDocument.defaultView?.requestAnimationFrame?.bind(runtimeDocument.defaultView),
            cancelAnimationFrameRef: runtimeDocument.defaultView?.cancelAnimationFrame?.bind(runtimeDocument.defaultView),
            setTimeoutRef: runtimeDocument.defaultView?.setTimeout?.bind(runtimeDocument.defaultView),
            clearTimeoutRef: runtimeDocument.defaultView?.clearTimeout?.bind(runtimeDocument.defaultView)
        });
        disposalResources.connections = runtimeConnectionsApi;
        const runtimeMediaApi = createRuntimeMediaApi(runtimeState, runtimeDocument, workflowId);
        const runtimeAutoSaveToDir = createRuntimeAutoSaveToDir({
            runtimeState, runtimeDocument, workflowName, dataURLtoBlob, fetchRef,
            formatProxyErrorMessage, addLog, windowRef, showToast
        });
        let runtimeRunnerApi = null;
        const runtimeCameraApi = createCameraControlNodeApi({
            state: runtimeState,
            getImageAsset,
            getImageAssetList,
            getActiveWorkflowId: () => workflowId,
            fitNodeToContent: () => {},
            scheduleSave: () => {},
            showToast,
            documentRef: runtimeDocument
        });
        const runtimeNodeBindingsApi = createNodeDomBindingsApi({
            state: runtimeState,
            canvasContainer: runtimeElements.canvasContainer,
            connectionsGroup: runtimeElements.connectionsGroup,
            tempConnection: runtimeElements.tempConnection,
            viewportApi: { updateCanvasTransform: () => {}, screenToCanvas: (x, y) => ({ x, y }) },
            getPortPosition: (nodeId, portName, direction) => runtimeConnectionsApi.getPortPosition(nodeId, portName, direction),
            pushHistory: () => {},
            removeNode: () => {},
            selectNode: () => {},
            toggleNodesEnabled: () => {},
            cancelRunningNode: (nodeId) => runtimeRunnerApi?.cancelRunningNode?.(nodeId),
            finishConnection: () => false,
            resumeVideoGeneration: (nodeId) => runtimeRunnerApi?.resumeVideoNodeBranch?.(nodeId),
            resumeImageGeneration: (nodeId) => runtimeRunnerApi?.resumeImageNodeBranch?.(nodeId),
            setupImageImport: () => {},
            setupImageResize: () => {},
            setupColorReset: () => {},
            setupImageSave: () => {},
            setupImagePreview: () => {},
            setupImageCompare: () => {},
            setupImageMerge: () => {},
            setupCameraControlNode: (id) => runtimeCameraApi.setupCameraControlNode(id, runtimeDocument.getElementById(id)),
            copyToClipboard,
            showToast,
            scheduleSave: () => {},
            debounce,
            fitNodeToContent: () => {},
            enforceNodeContentMinimum: () => {},
            getNodeMinimumSizeFromLifecycle: () => ({ minWidth: 120, minHeight: 80 }),
            updateAllConnections: skipHiddenConnectionRefresh,
            updatePortStyles: skipHiddenConnectionRefresh,
            onConnectionsChanged: () => {},
            documentRef: runtimeDocument
        });
        runtimeNodeLifecycleApi = createNodeLifecycleApi({
            state: runtimeState,
            observeFileImports: false,
            nodeConfigs,
            createNodeMarkup,
            nodesLayer: runtimeElements.nodesLayer,
            generateId,
            getImageAsset,
            getImageAssetList,
            saveWorkflowNodeMediaAsset,
            saveWorkflowNodeMediaAssets,
            releaseWorkflowNodeMediaAssets,
            deleteImageImportAsset,
            showResolutionBadge: async () => {},
            restoreImageResizePreview: runtimeMediaApi.restoreImageResizePreview,
            restoreColorResetPreview: runtimeMediaApi.restoreColorResetPreview,
            renderImageImportUploadState: () => {},
            renderImagePreviewImage: runtimeMediaApi.renderImagePreviewImage,
            renderImageSavePreview: runtimeMediaApi.renderImageSavePreview,
            renderImageComparePreview: runtimeMediaApi.renderImageComparePreview,
            renderImageMergePreview: runtimeMediaApi.renderImageMergePreview,
            bindNodeInteractions: editorPreparation
                ? () => {}
                : ({ id, type, el }) => runtimeNodeBindingsApi.bindNodeInteractions({ id, type, el }),
            deferTextAndVideoCardFit: editorPreparation,
            serializeOneNode: null,
            pushHistory: () => {},
            scheduleSave: () => {},
            showToast,
            updateAllConnections: skipHiddenConnectionRefresh,
            updatePortStyles: skipHiddenConnectionRefresh,
            onConnectionsChanged: () => {},
            getCacheSidebarActive: () => false,
            updateCacheUsage: () => {},
            documentRef: runtimeDocument
        });
        disposalResources.nodeLifecycle = runtimeNodeLifecycleApi;
        const data = cloneWorkflowData(workflowData);
        const publishedCommerceSettings = new Map();
        function onNodeResultUpdated(nodeId, { progressOnly = false, downstreamImageResults = false, commitMediaTask = false } = {}) {
            const runtimeNode = runtimeState.nodes.get(nodeId);
            if (progressOnly) {
                const visibleNode = state.nodes.get(nodeId);
                if (['ECommerceImageSet', 'ProductRetouch'].includes(runtimeNode?.type) && !context.activePlanNodeIds.has(nodeId)) return;
                if (runtimeNode && visibleNode && isActiveWorkflow({ workflowId, workflowName })) {
                    syncVisibleGenerationProgress(visibleNode, runtimeNode);
                    onVisibleNodeChanged(nodeId);
                }
                return;
            }
            if (runtimeNode?.type === 'ECommerceImageSet') {
                publishedCommerceSettings.set(nodeId, clonePlainValue(runtimeNode.data?.commerceImageSet));
            }
            syncRuntimeNodeSnapshot(context, nodeId, { applyToCanvas: false });
            const projected = syncVisibleNodeResult({ workflowId, workflowName }, nodeId, context);
            if (commitMediaTask && mediaTransport?.direct && ['VideoGenerate', 'ImageGenerate'].includes(runtimeNode?.type)) {
                const projections = [projected];
                // Web can reload before the preview's own plan step runs. Commit only
                // in-scope consumers that already received this generation's asset keys.
                const keys = runtimeNode.type === 'ImageGenerate' && runtimeNode.data?.mediaAssetKeys;
                if (keys?.length) for (const { from, to } of runtimeState.connections) {
                    if (from.nodeId !== nodeId || from.port !== 'image' || to.port !== 'image'
                        || !context.activePlanNodeIds.has(to.nodeId)) continue;
                    const target = runtimeState.nodes.get(to.nodeId);
                    if (!['ImagePreview', 'ImageSave'].includes(target?.type)) continue;
                    const forwarded = target.data?.mediaAssetKeys;
                    if (keys.length !== forwarded?.length || keys.some((key, i) => key !== forwarded[i])) continue;
                    syncRuntimeNodeSnapshot(context, target.id, { applyToCanvas: false });
                    projections.push(syncVisibleNodeResult({ workflowId, workflowName }, target.id, context));
                }
                return Promise.all(projections).then(async () => {
                    const saved = await getWorkflowManagerApi().flushAutosave([workflowId]);
                    if (saved.results.some(item => item.status !== 'committed')) {
                        throw new Error('媒体任务未能写入工作流。请保留当前页面并重试保存，避免重复提交。');
                    }
                    context.mediaCommitted = true;
                });
            }
            if (downstreamImageResults) {
                const downstreamIds = new Set(runtimeState.connections
                    .filter(connection => connection.from.nodeId === nodeId && connection.from.port === 'image')
                    .map(connection => connection.to.nodeId));
                for (const targetId of downstreamIds) {
                    const targetNode = runtimeState.nodes.get(targetId);
                    if (!['ImagePreview', 'ImageSave'].includes(targetNode?.type)) continue;
                    syncRuntimeNodeSnapshot(context, targetId, { applyToCanvas: false });
                    void syncVisibleNodeResult({ workflowId, workflowName }, targetId, context);
                }
            }
        }

        const runtimeExecutionCoreApi = createExecutionCoreApi({
            videoAssetExists,
            readMediaAsset,
            chatTransport,
            mediaTransport,
            showTextDraft(id, text) {
                if (!isActiveWorkflow({ workflowId, workflowName })) return;
                const area = documentRef.getElementById(`${id}-response`);
                if (!area) return;
                if (text === null) {
                    if (area.querySelector('.model-text-draft')) syncVisibleTextChatNode(runtimeState.nodes.get(id), state.nodes.get(id));
                    return;
                }
                let draft = area.querySelector('.model-text-draft');
                if (!draft) {
                    draft = documentRef.createElement('div');
                    draft.className = 'chat-response-placeholder model-text-draft';
                    area.replaceChildren(draft);
                }
                draft.textContent = text;
            },
            state: runtimeState,
            referenceImageCatalog,
            nodeConfigs,
            syncTextSplitNodeData: () => {},
            documentRef: runtimeDocument,
            windowRef,
            fetchRef,
            showToast,
            addLog,
            recordNodeRequest: record => recordNodeRequest({ ...record, workflowId: runtimeState.activeWorkflowId,
                source: runtimeState.requestSource || 'canvas', purpose: runtimeState.requestSource === 'agent' ? 'generate' : 'node' }),
            getProxyHeaders: (url, method = 'POST', extraHeaders = {}) => createProxyHeadersGetter(() => runtimeState)(url, method, extraHeaders),
            classifyProviderError,
            logRequestToPanel,
            formatProxyErrorMessage,
            saveHistoryEntry,
            renderHistoryList,
            showResolutionBadge: async () => {},
            getImageAsset,
            saveWorkflowNodeMediaAsset,
            saveWorkflowNodeMediaAssets,
            releaseWorkflowNodeMediaAssets,
            deleteImageAsset,
            dataURLtoBlob,
            blobToDataUrl,
            resizeImageData,
            processColorResetImage,
            autoSaveToDir: runtimeAutoSaveToDir,
            restoreImageResizePreview: runtimeMediaApi.restoreImageResizePreview,
            restoreColorResetPreview: runtimeMediaApi.restoreColorResetPreview,
            refreshDependentImageResizePreviews: async () => syncRuntimeWorkflowSnapshot(context, { dirty: true }),
            syncImagePreviewNode: runtimeMediaApi.syncImagePreviewNode,
            syncImageSaveNode: runtimeMediaApi.syncImageSaveNode,
            syncImageCompareNode: runtimeMediaApi.syncImageCompareNode,
            syncImageMergeNode: runtimeMediaApi.syncImageMergeNode,
            syncCameraControlNode: (nodeId, imageValue) => runtimeCameraApi.syncCameraControlFromExecution(nodeId, imageValue),
            fitNodeToContent: () => {},
            scheduleSave: () => syncRuntimeWorkflowSnapshot(context),
            getActiveWorkflowId: () => workflowId,
            assertCommercePlanningCurrent(nodeId, shotId, options) {
                if (!shotId && context.commercePrimaryPlan?.commerceNodeId !== nodeId) return;
                const original = commercePlanningPublicationKey(nodeId, data.connections,
                    id => {
                        const node = data.nodes.find(item => item.id === id);
                        return publishedCommerceSettings.has(id) ? { ...node, commerceImageSet: publishedCommerceSettings.get(id) } : node;
                    }, shotId, options);
                const isActive = isActiveWorkflow({ workflowId, workflowName });
                const tabData = isActive ? null : state.workflowTabs.find(tab => tab.workflowId === workflowId)?.data;
                const current = commercePlanningPublicationKey(nodeId, isActive ? state.connections : tabData?.connections || [], id => {
                    if (!isActive) return tabData?.nodes?.find(node => node.id === id);
                    const node = state.nodes.get(id);
                    return node ? serializeRuntimeNode(node, documentRef) : null;
                }, shotId, options);
                if (current === null || current !== original) {
                    throw new Error('商品参考图已改变，或节点设置已更新，请根据当前画布重新执行。');
                }
            },
            onNodeResultUpdated,
            getAbortMessage,
            updateAllConnections: skipHiddenConnectionRefresh,
            getImageHistorySidebarActive: () => documentRef.getElementById('history-sidebar')?.classList.contains('active')
        });
        const context = {
            id: contextId,
            workflowName,
            workflowId,
            state: runtimeState,
            elements: runtimeElements,
            layoutHost,
            baseNodeIds: new Set(data.nodes.map((node) => node?.id).filter(Boolean)),
            baseConnectionIds: new Set(data.connections.map((connection, index) => getWorkflowConnectionIdentity(connection, index))),
            activePlanNodeIds: new Set(),
            nodeRunStarted: false,
            runResult: '',
            abortReason: null,
            dispose: disposeRuntime,
            serialize() {
                return serializeRuntimeWorkflow(runtimeState, runtimeDocument, workflowData?.version || '1.3');
            },
            resolveExecutionPlan(runInput) {
                return runtimeExecutionCoreApi.resolveExecutionPlan(runInput);
            },
            waitForImageRestores(nodeIds = null) {
                return runtimeNodeLifecycleApi.waitForImageRestores?.(nodeIds) || Promise.resolve();
            },
            captureSceneReferenceImages: runtimeExecutionCoreApi.captureSceneReferenceImages,
            waitForPendingImageAssetSaves() {
                return runtimeExecutionCoreApi.waitForPendingImageAssetSaves();
            },
            updateCommerceShotDraft(visibleCommerce, node, {
                commerceShotId: shotId, commerceShotField: field, commerceSceneChanged: sceneChanged,
                commerceFinalizedChanged: finalizedChanged
            }) {
                const visible = normalizeCommerceImageSetState(visibleCommerce);
                const current = normalizeCommerceImageSetState(node.data?.commerceImageSet);
                if (!current.plan || visible.plan?.sourceKey !== current.plan.sourceKey) return;
                const edited = visible.plan.shots.find(shot => shot.id === shotId);
                const target = current.plan.shots.find(shot => shot.id === shotId);
                if (finalizedChanged) {
                    const edited = visible.results.find(result => result.shotId === shotId);
                    const retained = current.results.find(result => result.shotId === shotId);
                    if (!edited?.assetKey || edited.assetKey !== retained?.assetKey
                        || !setCommerceShotFinalized(current, shotId, edited.finalized === true)) return;
                } else if (sceneChanged) {
                    const scene = visible.customScenes?.find(item => item.id === shotId);
                    if (!scene || !edited?.customScene) return;
                    const draft = target || appendCommerceSceneShot(current, scene.group, shotId);
                    const existing = current.customScenes.find(item => item.id === shotId);
                    if (!draft?.customScene || !existing) return;
                    existing.description = scene.description;
                    Object.assign(draft, edited);
                    if (!edited.sceneNeedsReview) delete draft.sceneNeedsReview;
                    if (!edited.sceneSummaryPromptKey) delete draft.sceneSummaryPromptKey;
                } else {
                    if (target?.source !== 'generate' || !edited) return;
                    const revokedSceneConfirmation = target.customScene && target.sceneConfirmed && !edited.sceneConfirmed;
                    if (target[field] === edited[field] && !revokedSceneConfirmation) return;
                    target[field] = edited[field];
                    if (target.customScene) target.sceneConfirmed = false;
                    else current.plan.confirmed = false;
                }
                const updated = normalizeCommerceImageSetState(current);
                node.data.commerceImageSet = updated;
                publishedCommerceSettings.set(node.id, clonePlainValue(updated));
            },
            captureConnectionProjectionHandoff() {
                return runtimeConnectionProjection.maintenance.captureViewHandoff();
            },
            refreshConnectionProjection() {
                runtimeConnectionsApi.updateAllConnections();
            }
        };
        const runtimeGenerationRevisionApi = createImageGenerationRevisionApi({
            state: runtimeState,
            documentRef: runtimeDocument,
            getActiveWorkflowId: () => workflowId,
            getCachedOutputValue: runtimeExecutionCoreApi.getCachedOutputValue
        });
        runtimeRunnerApi = createWorkflowRunnerApi({
            state: runtimeState,
            nodeConfigs,
            documentRef: runtimeDocument,
            resolveExecutionPlan: (runInput) => runtimeExecutionCoreApi.resolveExecutionPlan(runInput),
            normalizeRunOptions: (runInput) => runtimeExecutionCoreApi.normalizeRunOptions(runInput),
            getCachedOutputValue: (...args) => runtimeExecutionCoreApi.getCachedOutputValue(...args),
            executeNode: (node, inputs, signal, executionContext) => runtimeExecutionCoreApi.executeNode(node, inputs, signal, executionContext),
            generationRevisionApi: runtimeGenerationRevisionApi,
            commitMediaAttempt: mediaTransport?.direct ? nodeId => onNodeResultUpdated(nodeId, { commitMediaTask: true }) : null,
            waitForPendingImageAssetSaves: runtimeExecutionCoreApi.waitForPendingImageAssetSaves,
            resumeVideoGeneration: (nodeId, signal) => runtimeExecutionCoreApi.resumeVideoGeneration(nodeId, signal),
            resumeAsyncImageGeneration: (nodeId, signal) => runtimeExecutionCoreApi.resumeAsyncImageGeneration(nodeId, signal),
            addNode: (type, x, y, restoreData, silent = true) => runtimeNodeLifecycleApi.addNode(type, x, y, restoreData, silent),
            generateId,
            showToast,
            addLog,
            scheduleSave: () => syncRuntimeWorkflowSnapshot(context),
            updateAllConnections: skipHiddenConnectionRefresh,
            updatePortStyles: skipHiddenConnectionRefresh,
            getImageAsset,
            getImageAssetList,
            deleteImageAsset,
            saveWorkflowNodeMediaAsset,
            saveWorkflowNodeMediaAssets,
            releaseWorkflowNodeMediaAssets,
            getActiveWorkflowId: () => workflowId,
            syncImagePreviewNode: runtimeMediaApi.syncImagePreviewNode,
            syncImageSaveNode: runtimeMediaApi.syncImageSaveNode,
            refreshDependentImageResizePreviews: async () => syncRuntimeWorkflowSnapshot(context, { dirty: true }),
            getAbortMessage,
            playNotificationSound: () => getSettingsControllerApi()?.playNotificationSound?.(),
            systemNotificationApi: getSystemNotificationApi(),
            onRunStateChanged: () => syncGlobalRunToolbarState(),
            onNodeRunStateChange: (payload) => {
                const runtimeNode = context.state.nodes.get(payload?.nodeId);
                const commerce = runtimeNode?.type === 'ECommerceImageSet';
                recordRuntimeNodeRunState(context, payload);
                if (commerce && payload.status === 'running') {
                    context.commerceReadyNodeIds?.add(payload.nodeId);
                    context.notifyCommerceReady?.(payload.nodeId, true);
                }
                if (commerce && ['completed', 'aborted', 'error', 'idle'].includes(payload.status)
                    && hasAttachedCommerceRuns(context, payload.nodeId)) {
                    context.commerceTerminalStates.set(payload.nodeId, payload);
                } else applyRuntimeNodeRunState(context, payload);
                if (payload?.status === 'completed' && payload.nodeId) {
                    syncRuntimeNodeSnapshot(context, payload.nodeId, {
                        dirty: true,
                        applyToCanvas: false
                    });
                    void syncVisibleNodeResult({ workflowId, workflowName }, payload.nodeId, context);
                    // ImageGenerate 完成后，立即把图片同步到主画布的下游 ImagePreview/ImageSave 节点，
                    // 不再等待 ImagePreview 自身执行完成（解决预览空白、刷新后旧图等问题）。
                    const completedRuntimeNode = context.state.nodes.get(payload.nodeId);
                    if (completedRuntimeNode?.type === 'ImageGenerate') {
                        const downstreamIds = (context.state.connections || [])
                            .filter((conn) => conn.from?.nodeId === payload.nodeId && conn.from?.port === 'image')
                            .map((conn) => conn.to?.nodeId)
                            .filter(Boolean);
                        for (const targetId of downstreamIds) {
                            const targetRuntimeNode = context.state.nodes.get(targetId);
                            if (targetRuntimeNode && (targetRuntimeNode.type === 'ImagePreview' || targetRuntimeNode.type === 'ImageSave')) {
                                void syncVisibleNodeResult({ workflowId, workflowName }, targetId);
                            }
                        }
                    }
                }
            }
        });
        context.runner = runtimeRunnerApi;
        context.isFixedTextChatWithCachedResult = runtimeExecutionCoreApi.isFixedTextChatWithCachedResult;

        runtimeState.canvas.x = data.canvas.x;
        runtimeState.canvas.y = data.canvas.y;
        runtimeState.canvas.zoom = data.canvas.zoom;
        for (const nodeData of data.nodes) {
            const created = runtimeNodeLifecycleApi.addNode(nodeData.type, nodeData.x, nodeData.y, nodeData, true,
                editorPreparation ? data.connections : undefined);
            if (!created) throw new Error(`无法准备工作流节点：${nodeData.type}（${nodeData.id}）`);
        }
        data.connections.forEach((connection) => {
            if (runtimeState.nodes.has(connection.from.nodeId) && runtimeState.nodes.has(connection.to.nodeId)) {
                runtimeState.connections.push({
                    ...serializeConnection(connection),
                    id: connection.id || `c_${generateId()}`,
                });
            }
        });
        const { groups: normalizedGroups, notes: normalizedNotes } = normalizeGroupsAndNotes(
            data.groups || [],
            data.notes || [],
            { validNodeIds: new Set(runtimeState.nodes.keys()) }
        );
        runtimeState.groups.clear();
        for (const group of normalizedGroups) runtimeState.groups.set(group.id, group);
        runtimeState.notes.clear();
        for (const note of normalizedNotes) runtimeState.notes.set(note.id, note);
        runtimeGenerationRevisionApi.observeAll({ initialize: true });
        if (editorPreparation) runtimeConnectionsApi.updateAllConnections();
        workflowRunContexts.set(contextId, context);
        return context;
        } catch (error) {
            disposeRuntime();
            throw error;
        }
    }

    function hasAttachedCommerceRuns(context, nodeId) {
        return [...(context.commerceShotRuns?.values() || [])].some(run => run.nodeId === nodeId);
    }

    function primaryCanStillRunCommerceNode(context, nodeId) {
        return !context.commercePrimaryDone
            && (!context.commerceReadyNodeIds.has(nodeId) || context.state.runningNodeIds?.has(nodeId));
    }

    function waitForCommerceNode(context, nodeId, signal) {
        if (context.commerceReadyNodeIds.has(nodeId)) return Promise.resolve(true);
        if (signal.aborted || context.commercePrimaryDone) return Promise.resolve(false);
        return new Promise(resolve => {
            const waiters = context.commerceReadyWaiters.get(nodeId) || new Set();
            const finish = ready => {
                waiters.delete(finish);
                signal.removeEventListener('abort', abort);
                resolve(ready);
            };
            const abort = () => finish(false);
            waiters.add(finish);
            context.commerceReadyWaiters.set(nodeId, waiters);
            signal.addEventListener('abort', abort, { once: true });
        });
    }

    function startAttachedCommerceShot(context, plan, panelSignal) {
        const { commerceNodeId: nodeId, commerceShotId: shotId } = plan;
        const primary = context.commercePrimaryPlan;
        const key = JSON.stringify([nodeId, shotId]);
        const node = context.state.nodes.get(nodeId);
        if (context.commerceClosing || context.stopController.signal.aborted || context.commerceShotRuns.has(key)
            || node?.commerceShotCancelHandlers?.has(shotId) || (primary?.commerceNodeId === nodeId && primaryCanStillRunCommerceNode(context, nodeId)
                && (primary.commerceShotId === shotId || ['analyze', 'plan'].includes(primary.commerceAction)))) {
            return { started: false, executed: false, reason: 'already-running' };
        }
        const controller = new AbortController();
        const signal = AbortSignal.any([panelSignal, controller.signal, context.stopController.signal]);
        const run = { nodeId, shotId, controller };
        context.commerceShotRuns.set(key, run);
        run.promise = (async () => {
            try {
                const ready = await waitForCommerceNode(context, nodeId, signal);
                if (!ready || signal.aborted) {
                    return { started: false, executed: false, outcome: signal.aborted ? 'stopped' : 'no-execution' };
                }
                return await context.runner.runCommerceShot(plan, { signal });
            } finally {
                context.commerceShotRuns.delete(key);
                if (!hasAttachedCommerceRuns(context, nodeId)) {
                    const terminal = context.commerceTerminalStates.get(nodeId);
                    if (terminal) {
                        context.commerceTerminalStates.delete(nodeId);
                        applyRuntimeNodeRunState(context, terminal);
                    }
                }
            }
        })();
        return run.promise;
    }

    async function runWorkflowInContext(workflow, workflowData, runInput = null, {
        waitForCompletion = false, retainResults, configurationSnapshot, resumeNodeId = null,
        captureTextResults = false, commercePanelSignal, validateExecutionPlan
    } = {}) {
        const { workflowName, workflowId } = requireStableWorkflowReference(workflow);
        const stoppedBeforeStart = { started: false, executed: false, reason: 'stopped-before-start', outcome: 'stopped' };
        if (commercePanelSignal?.aborted) return stoppedBeforeStart;
        if (commercePanelSignal && ['retry', 'generate-candidates', 'replan-shot'].includes(runInput?.commerceAction)) {
            const owner = getWorkflowRunContexts(workflow).find(context => context.activePlanNodeIds.has(runInput.commerceNodeId));
            if (owner) {
                const shotPlan = owner.resolveExecutionPlan(runInput);
                if (shotPlan?.commerceShotId && shotPlan.commerceNodeId && owner.runner.runCommerceShot) {
                    return startAttachedCommerceShot(owner, shotPlan, commercePanelSignal);
                }
            }
        }
        const context = typeof createRunContext === 'function'
            ? createRunContext({ workflowName, workflowId }, workflowData)
            : createWorkflowRuntimeContext({ workflowName, workflowId }, workflowData, { configurationSnapshot });
        context.stopController = new AbortController();
        context.commercePrimaryController = commercePanelSignal ? new AbortController() : null;
        context.commerceShotRuns = new Map();
        context.commerceReadyNodeIds = new Set();
        context.commerceReadyWaiters = new Map();
        context.commerceTerminalStates = new Map();
        context.notifyCommerceReady = (nodeId, ready) => {
            const waiters = context.commerceReadyWaiters.get(nodeId);
            context.commerceReadyWaiters.delete(nodeId);
            waiters?.forEach(finish => finish(ready));
        };
        context.executionStarted = false;
        context.workflowHandle = getWorkflowDesk?.().workflow(context.workflowId);
        context.state.requestSource = runInput?.requestSource === 'agent' || runInput?.agentSequential ? 'agent' : 'canvas';
        if (runInput?.agentSequential || runInput?.imageBatch || runInput?.commerceAction === 'select-candidate') context.state.autoRetry = false;
        if (typeof createRunContext === 'function') {
            const dispose = context.dispose?.bind(context) || (() => {});
            context.dispose = () => {
                workflowRunContexts.delete(context.id);
                dispose();
            };
            workflowRunContexts.set(context.id, context);
        }
        let plan;
        try {
            plan = context.resolveExecutionPlan(runInput);
            if (plan) validateExecutionPlan?.({ state: context.state, plan,
                isFixedTextChatWithCachedResult: context.isFixedTextChatWithCachedResult });
        } catch (error) {
            context.dispose();
            syncGlobalRunToolbarState();
            throw error;
        }
        if (!plan) {
            context.dispose();
            syncGlobalRunToolbarState();
            return waitForCompletion ? { started: false, executed: false, reason: 'no-plan' } : false;
        }
        const commerceBlocker = resumeNodeId ? null : getCommerceRunBlocker({ state: context.state, plan });
        if (commerceBlocker) {
            context.dispose();
            showToast(commerceBlocker.error, 'warning', 8000);
            syncGlobalRunToolbarState();
            return waitForCompletion ? commerceBlocker : false;
        }
        context.commercePrimaryPlan = plan;
        const runnableNodeIds = (plan.executionOrder || plan.nodeIds || [])
            .filter((nodeId) => context.state.nodes.get(nodeId)?.enabled !== false);
        const workflowReference = { workflowName, workflowId: context.workflowId };
        const overlappingNodeIds = getPlanOverlapNodeIds(workflowReference, runnableNodeIds);
        if (overlappingNodeIds.length > 0) {
            context.dispose();
            showToast(`当前运行线路上有 ${overlappingNodeIds.length} 个节点仍在运行，请等待这些节点完成后再运行`, 'warning');
            syncGlobalRunToolbarState();
            return waitForCompletion ? { started: false, executed: false, reason: 'already-running' } : false;
        }

        context.activePlanNodeIds = new Set(runnableNodeIds);
        const wasAlreadyRunning = getWorkflowRunContexts(workflowReference).some((entry) => entry !== context);
        try {
            context.workflowHandle.runningChanged(true);
            getWorkflowManagerApi()?.projectWorkflowRunningStateById?.(workflowId, true);
        } catch (error) {
            try {
                context.workflowHandle.runningChanged(wasAlreadyRunning);
            } catch {}
            context.activePlanNodeIds.clear();
            context.dispose();
            syncGlobalRunToolbarState();
            throw error;
        }
        syncGlobalRunToolbarState();

        let resolvePanelCompletion;
        const panelCompletion = commercePanelSignal && new Promise(resolve => { resolvePanelCompletion = resolve; });
        context.promise = (async () => {
            let runError = null;
            let executionResult = null;
            let completionResult;
            const signal = context.commercePrimaryController
                ? AbortSignal.any([context.stopController.signal, context.commercePrimaryController.signal, commercePanelSignal])
                : context.stopController.signal;
            try {
                if (signal.aborted) throw new Error('运行已取消');
                if (plan.commerceAction !== 'select-candidate') {
                    await context.waitForImageRestores(getPlanImageRestoreNodeIds(plan, context.state));
                    if (!signal.aborted) {
                        const capture = context.captureSceneReferenceImages?.(plan, signal);
                        if (capture) await capture;
                    }
                }
                if (signal.aborted) {
                    executionResult = stoppedBeforeStart;
                } else {
                    let execution;
                    const options = { signal };
                    if (resumeNodeId) {
                        const node = context.state.nodes.get(resumeNodeId);
                        if (node?.type === 'ImageGenerate') execution = context.runner.resumeImageNodeBranch(resumeNodeId, options);
                        else if (node?.type === 'VideoGenerate') execution = context.runner.resumeVideoNodeBranch(resumeNodeId, options);
                        else throw new Error('当前节点没有可恢复的生成任务');
                    } else execution = context.runner.runWorkflow(runInput, options);
                    syncGlobalRunToolbarState();
                    executionResult = await execution;
                }
            } catch (error) {
                if (signal.aborted) executionResult = stoppedBeforeStart;
                else {
                    runError = error;
                    const currentWorkflowName = getWorkflowManagerApi()?.getWorkflowNameById?.(workflowId) || workflowName;
                    addLog('error', `工作流运行异常: ${currentWorkflowName}`, error?.message || String(error), {
                        workflowName: currentWorkflowName,
                        workflowId,
                        error: error?.stack || error
                    }, { suppressErrorModal: error?.suppressErrorModal === true });
                }
            } finally {
                context.commercePrimaryDone = true;
                if (resolvePanelCompletion && context.commerceShotRuns.size) {
                    const node = context.state.nodes.get(plan.commerceNodeId);
                    resolvePanelCompletion({
                        ...executionResult,
                        workflowId,
                        ...(runError ? { reason: 'error', outcome: 'failed', error: runError.message || String(runError) } : {}),
                        nodeResults: node ? [{ nodeId: node.id, error: node.executionFailure?.message }] : []
                    });
                }
                for (const nodeId of context.commerceReadyWaiters.keys()) context.notifyCommerceReady(nodeId, false);
                while (context.commerceShotRuns.size) {
                    await Promise.allSettled([...context.commerceShotRuns.values()].map(run => run.promise));
                }
                context.commerceClosing = true;
                await context.waitForPendingImageAssetSaves?.();
                if (isActiveWorkflow(workflowReference)) {
                    const imageNodes = [...context.activePlanNodeIds]
                        .filter((nodeId) => context.state.nodes.get(nodeId)?.type === 'ImageGenerate');
                    const downstreamNodes = [...context.activePlanNodeIds]
                        .filter((nodeId) => ['ImagePreview', 'ImageSave', 'ImageResize', 'ColorReset'].includes(context.state.nodes.get(nodeId)?.type));
                    for (const nodeId of [...imageNodes, ...downstreamNodes]) {
                        try {
                            await syncVisibleNodeResult(workflowReference, nodeId);
                        } catch (error) {
                            addLog('warning', '图片结果同步失败', error?.message || String(error), { nodeId });
                        }
                    }
                }
                const runResult = deriveWorkflowRunResult(context, runError);
                if (waitForCompletion) {
                    // Capture this run's outputs before disposal clears its nodes.
                    // The visible canvas may already show a different workflow.
                    completionResult = {
                        ...(executionResult || { started: context.nodeRunStarted === true, executed: false, reason: 'error', outcome: 'failed' }),
                        workflowId,
                        ...(runError ? { reason: 'error', outcome: 'failed', error: runError.message || String(runError) } : {}),
                        nodeResults: await Promise.all(getWorkflowRunResultNodes(context).map((node) => captureWorkflowNodeResult(
                            node, runInput?.agentSequential || runInput?.imageBatch ? node.isSucceeded === true : !runError && executionResult?.outcome === 'completed',
                            captureTextResults, context.state
                        )))
                    };
                    if (typeof retainResults === 'function') {
                        try {
                            completionResult = await retainResults(completionResult) || completionResult;
                        } catch (error) {
                            completionResult.resultRetentionError = error?.message || '生成结果本地保存失败';
                        }
                    }
                }
                context.activePlanNodeIds.clear();
                const stillRunning = getWorkflowRunContexts(workflowReference).some((entry) => entry !== context);
                let runningStateError = null;
                try {
                    context.workflowHandle.runningChanged(stillRunning);
                } catch (error) {
                    runningStateError = error;
                }
                try {
                    if (!runningStateError) {
                        syncRuntimeWorkflowSnapshot(context, { dirty: true, applyToCanvas: false, mergeRunResults: true });
                        getWorkflowManagerApi()?.projectWorkflowRunningStateById?.(context.workflowId, stillRunning);
                        if (runResult && !stillRunning) {
                            getWorkflowManagerApi()?.setWorkflowRunResultById?.(context.workflowId, runResult);
                        }
                        if (isActiveWorkflow(workflowReference)) {
                            refreshVisibleWorkflowRunState(workflowReference);
                        }
                        // The Web media checkpoint precedes the final node status.
                        // Commit that last snapshot now, while the page can still await it.
                        if (context.mediaCommitted) {
                            await getWorkflowManagerApi().flushAutosave([workflowId]);
                        }
                    }
                } finally {
                    context.dispose();
                    syncGlobalRunToolbarState();
                    scheduleSave({ dirty: false });
                }
                if (runningStateError) throw runningStateError;
            }
            return completionResult;
        })();
        // Toolbar callers only need launch acceptance; result consumers must
        // await the exact context they started, including result persistence.
        if (!waitForCompletion) return true;
        return panelCompletion ? Promise.race([context.promise, panelCompletion]) : context.promise;
    }

    function getRunConflictInfo(workflow, workflowData, runInput = null) {
        const reference = requireStableWorkflowReference(workflow);
        if (getWorkflowRunContexts(reference).length === 0) {
            return { blocked: false, count: 0, nodeIds: [] };
        }
        const context = createWorkflowRuntimeContext(reference, workflowData);
        workflowRunContexts.delete(context.id);
        try {
            const plan = context.resolveExecutionPlan(runInput);
            if (!plan) return { blocked: false, count: 0, nodeIds: [] };
            const runnableNodeIds = (plan.executionOrder || plan.nodeIds || [])
                .filter((nodeId) => context.state.nodes.get(nodeId)?.enabled !== false);
            const overlapNodeIds = getPlanOverlapNodeIds(reference, runnableNodeIds);
            return {
                blocked: overlapNodeIds.length > 0,
                count: overlapNodeIds.length,
                nodeIds: overlapNodeIds
            };
        } finally {
            context.dispose();
        }
    }

    const detachedWorkflowViewBuilder = createDetachedWorkflowViewBuilder({
        liveState: state,
        visibleNodesLayer,
        bindVisibleNodeInteractions,
        visibleConnectionProjectionMaintenance,
        onCommitGroupsAndNotes,
        createRuntimeContext: (workflow, workflowData) => {
            const { workflowName, workflowId } = normalizeWorkflowReference(workflow);
            const context = createWorkflowRuntimeContext({
                workflowName,
                workflowId: workflowId || workflowData?.workflowId || ''
            }, workflowData, { editorPreparation: true });
            workflowRunContexts.delete(context.id);
            return context;
        }
    });

    function prepareEditorView(workflow, workflowData) {
        return detachedWorkflowViewBuilder.prepare(workflow, workflowData);
    }

    function releaseEditorView(workflow) {
        return detachedWorkflowViewBuilder.release(workflow);
    }

    function requestContextStop(context, reason) {
        context.runResult = 'error';
        context.abortReason = reason;
        context.state.abortReason = reason;
        context.stopController?.abort(reason);
        if (context.state.runAbortControllers instanceof Set && context.state.runAbortControllers.size > 0) {
            context.state.runAbortControllers.forEach((controller) => controller.abort());
        } else {
            context.state.abortController?.abort();
        }
    }

    function abortWorkflowRuns(workflow, reason = 'manual') {
        const reference = requireStableWorkflowReference(workflow);
        const contexts = getWorkflowRunContexts(reference);
        const preparing = state.isRunStarting && (!state.runStartingWorkflowId || state.runStartingWorkflowId === reference.workflowId) && state.runStartController;
        if (preparing) state.runStartController.abort(reason);
        const commerceStarts = getPendingCommerceStarts(reference.workflowId);
        commerceStarts.forEach(run => run.controller.abort(reason));
        contexts.forEach(context => requestContextStop(context, reason));
        syncGlobalRunToolbarState();
        return contexts.length + commerceStarts.length + (preparing ? 1 : 0);
    }

    function abortAllWorkflowRuns(reason = 'manual') {
        state.abortReason = reason;
        state.runStartController?.abort(reason);
        getPendingCommerceStarts().forEach(run => run.controller.abort(reason));
        workflowRunContexts.forEach(context => requestContextStop(context, reason));
        syncGlobalRunToolbarState();
    }

    function cancelCommerceImageSet(workflow, nodeId, shotId, { stopBranch = false } = {}) {
        const context = getWorkflowRunContexts(workflow).find(entry => entry.activePlanNodeIds.has(nodeId));
        const node = context?.state.nodes.get(nodeId);
        if (node?.type !== 'ECommerceImageSet') return false;
        const handlers = node.commerceShotCancelHandlers;
        const batchGenerating = [...(handlers?.keys() || [])]
            .some(id => !['planning', 'running', 'selecting'].includes(node.commerceShotTasks?.[id]));
        const cancelHandlers = new Map([...(handlers || [])].filter(([id]) => !shotId || id === shotId));
        let canceled = false;
        for (const cancel of cancelHandlers.values()) canceled = cancel() || canceled;

        for (const run of context.commerceShotRuns.values()) {
            if (run.nodeId !== nodeId || (shotId && run.shotId !== shotId) || run.controller.signal.aborted) continue;
            if (!stopBranch && cancelHandlers.has(run.shotId)) continue;
            run.controller.abort('manual');
            canceled = true;
        }
        if (primaryCanStillRunCommerceNode(context, nodeId)) {
            const primary = context.commercePrimaryPlan;
            const controller = context.commercePrimaryController;
            const primaryAction = primary?.commerceNodeId === nodeId ? primary.commerceAction : 'generate';
            // A batch keeps its previews while it publishes, after its slot handlers have been removed.
            const batchPublishing = ['generate', 'fill'].includes(primaryAction) && !batchGenerating
                && Object.entries(node.commerceShotPreviews || {}).some(([id, preview]) => !node.commerceShotTasks?.[id]
                    && ['completed', 'failed', 'canceled'].includes(preview.status));
            const coreOwnsBatchCancellation = batchGenerating || batchPublishing;
            const coreOwnsPrimaryCancellation = primary?.commerceShotId
                ? cancelHandlers.has(primary.commerceShotId) : coreOwnsBatchCancellation;
            if (primary?.commerceNodeId === nodeId && (!shotId || shotId === primary.commerceShotId)
                && (stopBranch || !coreOwnsPrimaryCancellation) && controller && !controller.signal.aborted) {
                controller.abort('manual');
                canceled = true;
            }
            if (!shotId && (stopBranch || (!controller && !coreOwnsBatchCancellation))) {
                canceled = context.runner.cancelRunningNode(nodeId) || canceled;
            }
        }
        return canceled;
    }

    function updateCommerceShotDraft(workflow, visibleNode, change) {
        const { commerceShotId: shotId, commerceShotField: field, commerceSceneChanged: sceneChanged, commerceFinalizedChanged: finalizedChanged } = change;
        if (!sceneChanged && !finalizedChanged && !['prompt', 'copy'].includes(field)) return;
        const context = getWorkflowRunContexts(workflow).find(entry => entry.activePlanNodeIds.has(visibleNode.id));
        if (!context) return;
        const runtimeNode = context.state.nodes.get(visibleNode.id);
        if (runtimeNode?.type !== 'ECommerceImageSet' || runtimeNode.commerceShotCancelHandlers?.has(shotId)) return;
        context.updateCommerceShotDraft?.(visibleNode.data?.commerceImageSet, runtimeNode, change);
    }

    function cancelRunningNode(workflow, nodeId) {
        const reference = requireStableWorkflowReference(workflow);
        if (cancelCommerceImageSet(reference, nodeId, undefined, { stopBranch: true })) return true;
        const visibleHandler = state.runningNodeCancelHandlers?.get(nodeId);
        if (isActiveWorkflow(reference) && typeof visibleHandler === 'function') {
            visibleHandler();
            return true;
        }
        for (const context of getWorkflowRunContexts(reference)) {
            if (context.state.runningNodeIds?.has(nodeId)) {
                return context.runner.cancelRunningNode(nodeId);
            }
        }
        return false;
    }

    return {
        abortAllWorkflowRuns,
        abortWorkflowRuns,
        async settleForExit() {
            const pending = [...workflowRunContexts.values()].map(context => context.promise).filter(Boolean);
            pending.push(...getPendingCommerceStarts().map(run => run.promise).filter(Boolean));
            abortAllWorkflowRuns('软件正在退出');
            await Promise.allSettled(pending);
        },
        applyVisibleNodeRunState,
        cancelCommerceImageSet,
        cancelRunningNode,
        getPlanOverlapNodeIds,
        getRunConflictInfo,
        prepareEditorView,
        releaseEditorView,
        refreshVisibleWorkflowRunState,
        runWorkflowInContext,
        syncGlobalRunToolbarState,
        updateCommerceShotDraft,
        waitForNodeRun,
        waitForSettlingCommerceRun
    };
}
import { serializeConnection } from '../../canvas/connection-snapshot.js';
