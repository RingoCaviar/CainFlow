import { savedNodeFailure } from './node-execution-failure.js';
import { normalizeVisualStyleDetailLevel } from '../features/visual-style/visual-style.js';
import { shareWorkflowJson } from '../features/workflow/workflow-json.js';
import { isOriginalFileImport, stripOriginalFileCopies } from '../features/workflow/file-import.js';
/**
 * 负责节点与连接的序列化和反序列化，为保存、导入、撤销和工作流复制提供数据结构转换。
 */
import { normalizeConcurrentRequestStatusPayload } from '../features/execution/concurrent-request-status-ui.js';
import {
    getCanonicalImageList,
    getPrimaryImageImportMediaAssetReference
} from '../features/execution/execution-data-utils.js';
import { applyProtocolVariantSnapshot } from './protocol-variant-drafts.js';
import { readColorResetConfig } from '../features/media/color-reset-config.js';
import { readImageSaveFilename } from './image-save-settings.js';
import { hasNodeCapability, NODE_CAPABILITIES } from './registry.js';
import { readImageGenerationSettings } from './image-generation-settings.js';
import { readImageResizeSettings } from './image-resize-settings.js';
import { applyNodePersistenceExtensions } from './node-persistence-extensions.js';
import { normalizeCommerceImageSetState } from '../features/ecommerce-image-set/commerce-image-set-plan.js';
import { normalizeProductRetouchSettings, readProductRetouchAnalysis } from '../features/product-retouch/product-retouch-settings.js';
import { readProductRetouchComparison } from '../features/product-retouch/product-retouch-comparison.js';
import { readGenerationRevision } from './image-generation-revision.js';
import { normalizePromptImageMentions } from './prompt-image-mentions.js';
import { getNodeExecutionMode, hasNodeReusableResult } from './execution-mode.js';
import { serializeNodeSize } from './node-size-persistence.js';
import { serializeGroupRecord, serializeNoteRecord } from '../features/canvas-organization/group-note-model.js';

export function createNodeSerializer({ state, documentRef }) {
    function getOrderedNodes() {
        const nodesLayer = documentRef.getElementById('nodes-layer');
        if (!nodesLayer) return Array.from(state.nodes.entries());

        const orderedEntries = [];
        const seenIds = new Set();

        Array.from(nodesLayer.children).forEach((child) => {
            const nodeId = child?.id;
            if (!nodeId || !state.nodes.has(nodeId)) return;
            orderedEntries.push([nodeId, state.nodes.get(nodeId)]);
            seenIds.add(nodeId);
        });

        for (const entry of state.nodes.entries()) {
            if (!seenIds.has(entry[0])) {
                orderedEntries.push(entry);
            }
        }

        return orderedEntries;
    }

    function serializeNodes(nodeIds = null) {
        const selected = nodeIds ? new Set(nodeIds) : null;
        const nodes = [];
        for (const [id, node] of getOrderedNodes()) {
            if (selected && !selected.has(id)) continue;
            const serialized = {
                id,
                type: node.type,
                x: node.x,
                y: node.y,
                ...serializeNodeSize(node, documentRef, id),

                executionMode: getNodeExecutionMode(node),
                enabled: getNodeExecutionMode(node) !== 'disabled',
                lastDuration: node.lastDuration || null
            };
            const failure = savedNodeFailure(node);
            if (failure) {
                serialized.isFailed = true;
                serialized.executionFailure = failure;
            }
            if (node.unavailableRecord) {
                nodes.push({ ...structuredClone(node.unavailableRecord), ...serialized, customTitle: node.customTitle || undefined });
                continue;
            }
            if (node.isSucceeded === true && hasNodeReusableResult(node)) serialized.isSucceeded = true;
            if (node.data?.thinking) serialized.thinking = JSON.parse(JSON.stringify(node.data.thinking));
            if (node.data?.modelDrafts) serialized.modelDrafts = structuredClone(node.data.modelDrafts);
            if (node.data?.mediaTaskBinding) serialized.mediaTaskBinding = structuredClone(node.data.mediaTaskBinding);
            if (node.data?.mediaResult) serialized.mediaResult = structuredClone(node.data.mediaResult);
            if (node.data?.interruptedMediaResult) serialized.interruptedMediaResult = structuredClone(node.data.interruptedMediaResult);
            if (node.data?.imagePromptMentions?.length) serialized.imagePromptMentions = normalizePromptImageMentions(node.data.imagePromptMentions);
            if (node.isClone === true && typeof node.cloneSourceId === 'string' && node.cloneSourceId) {
                serialized.isClone = true;
                serialized.cloneSourceId = node.cloneSourceId;
            }
            if (typeof node.customTitle === 'string' && node.customTitle.trim()) {
                serialized.customTitle = node.customTitle.trim();
            }
            if (typeof node.data?.imageDescription === 'string' && node.data.imageDescription.trim()) {
                serialized.imageDescription = node.data.imageDescription.trim().slice(0, 2000);
            }
            if (Array.isArray(node.data?.imageDescriptions) && node.data.imageDescriptions.some(Boolean)) {
                serialized.imageDescriptions = Array.from(node.data.imageDescriptions, value => String(value || '').trim().slice(0, 2000));
            }
            if (node.type === 'ECommerceImageSet') {
                if (typeof node.data?.commerceProductInfoOpen === 'boolean') serialized.commerceProductInfoOpen = node.data.commerceProductInfoOpen;
                serialized.commerceImageSet = normalizeCommerceImageSetState(node.data?.commerceImageSet);
            }
            if (node.type === 'ProductRetouch') {
                serialized.productRetouch = normalizeProductRetouchSettings(node.data?.productRetouch);
                const analysis = readProductRetouchAnalysis(node);
                if (analysis) serialized.productRetouchAnalysis = analysis;
                const comparison = readProductRetouchComparison(node);
                if (comparison) serialized.productRetouchComparison = comparison;
            }
            if (['ECommerceImageSet', 'ProductRetouch', 'ImageImport'].includes(node.type) && node.data?.mediaOwnershipTemporaryOwners?.length) {
                serialized.data = { mediaOwnershipTemporaryOwners: JSON.parse(JSON.stringify(node.data.mediaOwnershipTemporaryOwners)) };
            }

            const usesCanonicalImages = hasNodeCapability(node.type, NODE_CAPABILITIES.CANONICAL_IMAGES);
            const images = getCanonicalImageList(node, { includeResizePreview: false });
            const imageCount = Math.max(
                images.length,
                Math.max(0, parseInt(node.data?.imageCount || '0', 10) || 0)
            );
            const imageAssetKey = typeof node.data?.imageAssetKey === 'string' && node.data.imageAssetKey
                ? node.data.imageAssetKey
                : '';
            const imageImportAssetKey = getPrimaryImageImportMediaAssetReference(node);
            const isTransientImageGeneration = node.type === 'ImageGenerate'
                && node.data?.imageResultPersistence === 'transient';
            if (isTransientImageGeneration) serialized.imageResultPersistence = 'transient';
            const hasRecoverableImageAsset = !isTransientImageGeneration && Boolean(imageAssetKey || imageImportAssetKey);
            const mediaAssetKeys = Array.isArray(node.data?.mediaAssetKeys)
                ? node.data.mediaAssetKeys.filter((key) => typeof key === 'string' && key)
                : (imageAssetKey.startsWith('media:') ? [imageAssetKey] : []);
            if (mediaAssetKeys.length > 0 && (!isTransientImageGeneration || node.data?.mediaIntegrity?.state === 'missing')) {
                serialized.mediaAssetKeys = mediaAssetKeys;
                if (node.editedImageOutput === mediaAssetKeys.join('|')) serialized.imageOutputEdited = true;
            }
            if (node.data?.mediaIntegrity?.state === 'missing') {
                serialized.mediaIntegrity = JSON.parse(JSON.stringify(node.data.mediaIntegrity));
            }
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
            if (isOriginalFileImport(node)) {
                serialized.importMode = 'original';
                serialized.fileImport = node.fileImport ? { ...node.fileImport } : null;
            } else if (node.type === 'ImageImport') {
                if (node.data?.audioAssetKey) serialized.audioAssetKey = node.data.audioAssetKey;
                if (node.data?.videoAssetKey) serialized.videoAssetKey = node.data.videoAssetKey;
                if (node.agentReferenceSource) serialized.agentReferenceSource = { ...node.agentReferenceSource };
                serialized.importMode = documentRef.getElementById(`${id}-import-mode`)?.value || node.importMode || 'upload';
                serialized.imageUrl = documentRef.getElementById(`${id}-url-input`)?.value || node.imageUrl || '';
                if (serialized.importMode !== 'url') {
                    serialized.imageImportAssetKey = imageImportAssetKey;
                }
            }

            if (node.type === 'ImagePreview') serialized.previewZoom = Number(node.previewZoom) || 1;

            if (node.type === 'ImageCompare') {
                serialized.comparePosition = Math.max(0, Math.min(100, Number(node.comparePosition ?? node.data?.comparePosition ?? 50) || 0));
                const imageA = node.compareImageA || node.data?.compareImageA;
                const imageB = node.compareImageB || node.data?.compareImageB;
                if (imageA) serialized.compareImageA = imageA;
                if (imageB) serialized.compareImageB = imageB;
            }

            if (node.type === 'ImageResize') {
                Object.assign(serialized, readImageResizeSettings(node));
                serialized.originalWidth = node.originalWidth || node.resizePreviewMeta?.originalWidth || 0;
                serialized.originalHeight = node.originalHeight || node.resizePreviewMeta?.originalHeight || 0;
                serialized.outputWidth = node.outputWidth || node.resizePreviewMeta?.outputWidth || 0;
                serialized.outputHeight = node.outputHeight || node.resizePreviewMeta?.outputHeight || 0;
                serialized.outputFormat = node.outputFormat || node.resizePreviewMeta?.outputFormat || '';
                serialized.outputQuality = node.outputQuality || node.resizePreviewMeta?.outputQuality || null;
                serialized.estimatedBytes = node.estimatedBytes || node.resizePreviewMeta?.estimatedBytes || null;
            }

            if (node.type === 'ColorReset') {
                const config = readColorResetConfig(node, documentRef);
                Object.assign(serialized, {
                    whiteBalanceMode: config.whiteBalanceMode,
                    whiteBalanceGains: node.whiteBalanceGains || node.data?.whiteBalanceGains || config.whiteBalanceGains,
                    customWhiteBalanceGains: node.customWhiteBalanceGains || node.data?.customWhiteBalanceGains || config.whiteBalanceGains,
                    autoWhiteBalanceGains: node.autoWhiteBalanceGains || node.data?.autoWhiteBalanceGains || { r: 1, g: 1, b: 1 },
                    whiteBalanceSamplePoint: config.samplePoint,
                    whiteBalanceStatus: node.whiteBalanceStatus || node.data?.whiteBalanceStatus || 'idle',
                    whiteBalanceMessage: config.whiteBalanceMessage,
                    temperature: config.temperature, tint: config.tint, vibrance: config.vibrance, saturation: config.saturation
                });
            }

            if (node.type === 'ImageGenerate' || node.type === 'VideoGenerate' || node.type === 'TextChat') {
                serialized.referenceImageCount = Math.max(0, parseInt(node.referenceImageCount ?? node.data?.referenceImageCount ?? '5', 10) || 0);
                serialized.apiConfigId = documentRef.getElementById(`${id}-apiconfig`)?.value || 'default';
                serialized.providerId = documentRef.getElementById(`${id}-provider`)?.value || node.providerId || '';
                serialized.prompt = documentRef.getElementById(`${id}-prompt`)?.value || '';
                if (node.type === 'ImageGenerate') {
                    if (node.data?.seedreamLastFailure) serialized.seedreamLastFailure = node.data.seedreamLastFailure;
                    if (node.data?.seedreamResults) serialized.seedreamResults = node.data.seedreamResults;
                    if (node.data?.imageSizeDrafts) serialized.imageSizeDrafts = structuredClone(node.data.imageSizeDrafts);
                    if (node.data?.protocolVariantDrafts) applyProtocolVariantSnapshot(serialized, node.data);
                    Object.assign(serialized, readImageGenerationSettings(node, documentRef));
                    const revision = readGenerationRevision(node.data?.generationRevision);
                    if (revision) serialized.generationRevision = revision;
                    serialized.customResolution = serialized.customWidth && serialized.customHeight
                        ? `${serialized.customWidth}x${serialized.customHeight}`
                        : '';
                    serialized.imageTaskId = node.data?.imageTaskId || '';
                    serialized.imageTaskStatus = node.data?.imageTaskStatus || '';
                    serialized.imageTaskStatusText = node.data?.imageTaskStatusText || '';
                    serialized.imageTaskUrl = node.data?.imageTaskUrl || '';
                    serialized.imageTaskCreateHttpStatus = node.data?.imageTaskCreateHttpStatus || '';
                    serialized.imageTaskCreateStatus = node.data?.imageTaskCreateStatus || '';
                    serialized.imageTaskProgress = node.data?.imageTaskProgress || '';
                    if (node.data?.concurrentRequestStatus?.total > 0) {
                        serialized.concurrentRequestStatus = normalizeConcurrentRequestStatusPayload(node.data.concurrentRequestStatus);
                    }
                } else if (node.type === 'VideoGenerate') {
                    serialized.aspect = documentRef.getElementById(`${id}-aspect`)?.value || '16:9';
                    serialized.useVideoSizeParam = documentRef.getElementById(`${id}-use-size-param`)?.checked === true;
                    serialized.enhancePrompt = documentRef.getElementById(`${id}-enhance-prompt`)?.checked === true;
                    serialized.enableUpsample = documentRef.getElementById(`${id}-enable-upsample`)?.checked === true;
                    serialized.doubaoResolution = documentRef.getElementById(`${id}-doubao-resolution`)?.value || '720p';
                    serialized.doubaoDuration = documentRef.getElementById(`${id}-doubao-duration`)?.value || '5';
                    serialized.doubaoCameraFixed = documentRef.getElementById(`${id}-doubao-camera-fixed`)?.checked === true;
                    serialized.doubaoGenerateAudio = documentRef.getElementById(`${id}-doubao-generate-audio`)?.checked === true;
                    serialized.doubaoWatermark = documentRef.getElementById(`${id}-doubao-watermark`)?.checked === true;
                    serialized.doubaoSeed = documentRef.getElementById(`${id}-doubao-seed`)?.value || '';
                    applyProtocolVariantSnapshot(serialized, node.data);
                    serialized.generationCount = Math.max(1, parseInt(documentRef.getElementById(`${id}-generation-count`)?.value || '1', 10) || 1);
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
                        serialized.videos = node.data.videos.map((video) => ({
                            id: video?.id || '', url: video?.url || '', assetKey: video?.assetKey || '',
                            status: video?.status || '', prompt: video?.prompt || ''
                        }));
                    }
                } else {
                    serialized.sysprompt = documentRef.getElementById(`${id}-sysprompt`)?.value || '';
                    serialized.search = documentRef.getElementById(`${id}-search`)?.checked || false;
                    serialized.fixed = documentRef.getElementById(`${id}-fixed`)?.checked || false;
                    serialized.lastResponse = node.lastResponse || '';
                    serialized.lastText = node.data?.text || '';
                    serialized.isSucceeded = node.isSucceeded || false;
                }
            }

            if (node.type === 'ArkInference') {
                serialized.apiConfigId = documentRef.getElementById(`${id}-apiconfig`)?.value ?? node.apiConfigId ?? '';
                serialized.providerId = documentRef.getElementById(`${id}-provider`)?.value ?? node.providerId ?? '';
                serialized.prompt = documentRef.getElementById(`${id}-prompt`)?.value ?? node.data?.prompt ?? '';
                serialized.arkParams = documentRef.getElementById(`${id}-ark-params`)?.value ?? node.data?.arkParams ?? '';
                serialized.lastText = node.data?.text || '';
                serialized.isSucceeded = node.isSucceeded === true;
            }

            if (node.type === 'ImageSave') {
                if (node.autoAddedForGeneration === true) serialized.autoAddedForGeneration = true;
                serialized.filename = readImageSaveFilename(node);
                const videoIndex = node.videoPreviewIndex ?? node.data?.videoPreviewIndex;
                if (videoIndex !== undefined && videoIndex !== null && Number.isFinite(Number(videoIndex))) serialized.videoPreviewIndex = Math.max(0, Math.floor(Number(videoIndex)));
                const previewMode = node.savePreviewMode ?? node.data?.savePreviewMode;
                if (previewMode === 'image' || previewMode === 'video') serialized.savePreviewMode = previewMode;
                if (Array.isArray(node.data?.videos) && node.data.videos.length > 0) {
                    serialized.videos = node.data.videos.map((video) => ({
                        id: video?.id || '', url: video?.url || '', assetKey: video?.assetKey || '',
                        status: video?.status || '', prompt: video?.prompt || ''
                    }));
                }
                if (node.data?.video && typeof node.data.video === 'object') {
                    serialized.video = {
                        id: node.data.video.id || '',
                        url: node.data.video.url || '',
                        assetKey: node.data.video.assetKey || '',
                        status: node.data.video.status || '',
                        prompt: node.data.video.prompt || ''
                    };
                }
            }
            if (node.type === 'ImageMerge') {
                serialized.inputCount = Math.max(1, parseInt(node.data?.inputCount || '1', 10) || 1);
            }
            if (node.type === 'TextMerge') {
                serialized.inputCount = Math.max(1, parseInt(node.data?.inputCount || '1', 10) || 1);
                if (node.data?.texts?.length) serialized.texts = node.data.texts.slice();
            }
            if (node.type === 'Text') {
                serialized.text = documentRef.getElementById(`${id}-text`)?.value || '';
                if (Array.isArray(node.data?.texts) && node.data.texts.length > 0) {
                    serialized.texts = node.data.texts.slice();
                    serialized.textPreviewIndex = Math.max(0, parseInt(node.textPreviewIndex || '0', 10) || 0);
                }
            }
            if (node.type === 'TextSplit') {
                serialized.text = node.data?.text || '';
                serialized.delimiter = documentRef.getElementById(`${id}-delimiter`)?.value || '';
                const mergeOutputEnabled = documentRef.getElementById(`${id}-merge-output-enabled`)?.checked === true;
                const parsedOutputCount = parseInt(documentRef.getElementById(`${id}-output-count`)?.value ?? node.data?.outputCount ?? '0', 10);
                serialized.outputCount = mergeOutputEnabled
                    ? 0
                    : (Number.isFinite(parsedOutputCount) ? Math.max(0, parsedOutputCount) : 0);
                serialized.removeEmptyLines = documentRef.getElementById(`${id}-remove-empty-lines`)?.checked === true;
                serialized.previewEnabled = documentRef.getElementById(`${id}-preview-enabled`)?.checked !== false;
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
                serialized.params = Array.from(documentRef.querySelectorAll(`#${id}-params-list [data-param-row]`))
                    .map((row) => ({
                        key: row.querySelector('.custom-param-key')?.value?.trim() || '',
                        value: row.querySelector('.custom-param-value')?.value || ''
                    }))
                    .filter((row) => row.key);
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

            nodes.push(stripOriginalFileCopies(node, applyNodePersistenceExtensions(node, serialized)));
        }
        return nodes;
    }

    function serializeGroups() {
        if (!(state.groups instanceof Map)) return [];
        const validNodeIds = new Set(state.nodes.keys());
        const validNoteIds = state.notes instanceof Map ? new Set(state.notes.keys()) : new Set();
        return Array.from(state.groups.values()).map((group) => {
            const serialized = serializeGroupRecord(group);
            serialized.nodeIds = serialized.nodeIds.filter((id) => validNodeIds.has(id));
            serialized.noteIds = serialized.noteIds.filter((id) => validNoteIds.has(id));
            return serialized;
        });
    }

    function serializeNotes() {
        if (!(state.notes instanceof Map)) return [];
        return Array.from(state.notes.values()).map((note) => serializeNoteRecord(note));
    }

    function buildStatePayload() {
        return {
            canvas: { x: state.canvas.x, y: state.canvas.y, zoom: state.canvas.zoom },
            nodes: serializeNodes(),
            connections: state.connections.map(serializeConnection),
            groups: serializeGroups(),
            notes: serializeNotes(),
            providers: state.providers,
            models: state.models,
            modelLibrary: state.modelLibrary,
            modelMigration: state.modelMigration,
            nodeDefaults: state.nodeDefaults,
            themeId: state.themeId,
            notificationsEnabled: state.notificationsEnabled,
            notificationVolume: state.notificationVolume,
            autoRetry: state.autoRetry,
            maxRetries: state.maxRetries,
            concurrentRequestMode: state.concurrentRequestMode,
            imageAutoResizeEnabled: state.imageAutoResizeEnabled,
            imageSaveUsePromptFilename: state.imageSaveUsePromptFilename === true,
            imageMaxPixels: state.imageMaxPixels,
            connectionLineType: state.connectionLineType,
            toolbarPinned: state.toolbarPinned === true,
            sidebarPinned: state.sidebarPinned === true,
            panelMotionFollowsSystem: state.panelMotionFollowsSystem !== false,
            globalAnimationEnabled: state.globalAnimationEnabled,
            canvasGpuAccelerationEnabled: state.canvasGpuAccelerationEnabled !== false,
            connectionFlowAnimationEnabled: state.globalAnimationEnabled,
            canvasRender: { denseModeOverride: state.canvasRender?.denseModeOverride || 'auto' },
            proxy: state.proxy,
            requestTimeoutEnabled: state.requestTimeoutEnabled,
            requestTimeoutSeconds: state.requestTimeoutSeconds,
            videoRequestTimeoutEnabled: state.videoRequestTimeoutEnabled,
            videoRequestTimeoutSeconds: state.videoRequestTimeoutSeconds,
            autoCheckUpdatesOnLoad: state.autoCheckUpdatesOnLoad !== false,
            historyGridCols: state.historyGridCols
        };
    }

    function buildWorkflowExport(version = '1.3') {
        return shareWorkflowJson({
            canvas: { x: state.canvas.x, y: state.canvas.y, zoom: state.canvas.zoom },
            nodes: serializeNodes(),
            connections: state.connections.map(serializeConnection),
            groups: serializeGroups(),
            notes: serializeNotes(),
            version
        });
    }

    return {
        serializeNodes,
        serializeGroups,
        serializeNotes,
        buildStatePayload,
        buildWorkflowExport
    };
}
/**
 * 负责节点与连线状态的序列化、反序列化和导出结构拼装。
 */
import { serializeConnection } from '../canvas/connection-snapshot.js';
