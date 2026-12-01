import { canReuseCommerceOutput, commerceOutputStatus, projectCommerceReferences } from '../ecommerce-image-set/commerce-reference-revision.js';
import { getDerivedImagePreview } from '../../nodes/derived-image-preview.js';
import { projectImageOutput } from '../../nodes/image-output-projection.js';
import { projectImageReferences } from '../../nodes/image-reference-projection.js';
import { getNodeDefinitionPorts, getNodeDefinition } from '../../nodes/registry.js';
import { getCanonicalImageList } from '../execution/execution-data-utils.js';
import { getImageDescription } from '../execution/reference-image-description.js';
import { createCanvasImageSourceId } from './reference-image-identity.js';
import { isOriginalFileImport, isOriginalFileUrl, originalFileValue, readOriginalImageDataUrl } from '../workflow/file-import.js';

const isRemote = value => typeof value === 'string' && /^https?:\/\//i.test(value);
const isImage = value => typeof value === 'string' && (/^data:image\//i.test(value) || isRemote(value));
const getNodeImages = (node, workflowId) => {
    if (isOriginalFileImport(node)) {
        const reference = node.fileImport ?? node.data?.fileImport;
        if (!reference?.id || reference.kind !== 'image') return [];
        if (node.originalImagePreviewUrl) return [node.originalImagePreviewUrl];
        // Background and saved runs have no preview watcher. Their connected input is read by the run reader.
        if (workflowId && !node.fileImportStatus) return [originalFileValue(workflowId, node.id, reference, {}).url];
        return [];
    }
    const images = getCanonicalImageList(node);
    return images.length ? images : getDerivedImagePreview(node);
};

function getRemoteFileName(value) {
    if (!value) return '';
    try { return decodeURIComponent(new URL(value).pathname.split('/').pop()); }
    catch { return ''; }
}

// Only images without a durable key or URL need a compact content identity.
function getImageFingerprint(value) {
    let hash = 0x811c9dc5;
    let check = 5381;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        hash = Math.imul(hash ^ code, 0x01000193);
        check = Math.imul(check, 33) ^ code;
    }
    return `${value.length}:${(hash >>> 0).toString(36)}:${(check >>> 0).toString(36)}`;
}

function projectCanvasImage(node, sourcePort = 'image', workflowId) {
    if (node.type === 'CameraControl' && sourcePort === 'cameraPreviewImage') {
        return projectImageOutput(null, node.data?.cameraPreviewImage);
    }
    return projectImageOutput(node, getNodeImages(node, workflowId));
}

function getAssetPosition(node, output, index) {
    if (output.remote) return {};
    const batchKey = node.data?.imageAssetKey;
    if (node.type === 'ImageImport' || node.data?.mediaAssetKeys?.length || !batchKey) {
        return output.assets[index] ? { assetKey: output.assets[index] } : {};
    }
    if (batchKey.startsWith('media:')) return index === 0 ? { assetKey: batchKey } : {};
    return { assetKey: batchKey, legacyAssetIndex: index };
}

function describeOutputSlot(node, output, index, sourcePort) {
    const cameraPreview = node.type === 'CameraControl' && sourcePort === 'cameraPreviewImage';
    const integrity = cameraPreview ? null : node.data?.mediaIntegrity;
    if (!output.remote && (output.missingPositions.includes(index) || integrity?.state === 'missing' && !output.missingPositions.length)) return null;
    const image = output.images[index];
    const asset = cameraPreview ? {} : getAssetPosition(node, output, index);
    const imageUrl = !asset.assetKey && isRemote(image) ? image : undefined;
    const originalFile = isOriginalFileImport(node) && isOriginalFileUrl(image);
    const imageFingerprint = !asset.assetKey && !imageUrl && (isImage(image) || originalFile) ? getImageFingerprint(image) : undefined;
    if (!asset.assetKey && !imageUrl && !imageFingerprint) return null;

    const identity = asset.assetKey || imageUrl || imageFingerprint;
    const id = createCanvasImageSourceId(node.id, sourcePort, index, identity, asset.legacyAssetIndex);
    const fileName = originalFile ? (node.fileImport ?? node.data?.fileImport)?.name
        : node.type === 'ImageImport' ? (output.remote ? getRemoteFileName(imageUrl) : node.imageImportFileName) : '';
    const nodeTitle = node.customTitle || fileName || node.el?.dataset.nodeTitle || getNodeDefinition(node.type)?.title || node.id;
    const title = sourcePort === 'cameraPreviewImage' ? `${nodeTitle} · 视角预览` : nodeTitle;
    const description = getImageDescription(node, index);
    const prompt = node.data?.imagePromptList?.[index] || node.data?.prompt || '';
    return {
        id, sourceId: id, kind: node.type === 'ImageImport' ? 'import' : 'canvas',
        name: output.count > 1 ? `${title} · ${index + 1}` : title,
        sourceNodeId: node.id, sourceImageIndex: index, sourcePort, ...asset, imageUrl, imageFingerprint, description,
        searchText: [fileName, description, prompt].filter(Boolean).join(' '),
        // The persisted node thumbnail can represent the last viewed member of a batch.
        previewUrl: originalFile ? image : imageUrl || (!cameraPreview && output.count === 1 && isImage(node.data?.imagePreviewThumbnail) ? node.data.imagePreviewThumbnail : '')
    };
}

export function describeCanvasImageSlot(node, sourcePort, index) {
    return describeOutputSlot(node, projectCanvasImage(node, sourcePort), index, sourcePort);
}

function describeHistory(item) {
    const historyId = String(item.id);
    const historyVersion = item.fileVersion || '';
    const fileName = String(item.relativePath || '').split(/[/\\]/).pop();
    const fileUrl = item.fileUrl === `/api/storage/library/${historyId}/file` ? item.fileUrl : '';
    const previewUrl = typeof item.thumbUrl === 'string' && item.thumbUrl.startsWith(`/api/storage/library/${historyId}/thumbnail?v=`)
        ? item.thumbUrl : isImage(item.thumb) ? item.thumb : fileUrl && historyVersion ? `${fileUrl}?v=${encodeURIComponent(historyVersion)}` : fileUrl;
    const id = JSON.stringify(['history', historyId, historyVersion]);
    return {
        id, sourceId: id, kind: 'history', historyId, historyVersion, previewUrl, thumbAssetKey: item.thumbAssetKey,
        name: item.name || item.title || fileName || `历史图片 ${historyId}`,
        searchText: [item.relativePath, item.prompt, item.model].filter(Boolean).join(' ')
    };
}

function visibleCanvasOutput(state, node) {
    return node.type !== 'ECommerceImageSet' || commerceOutputStatus(node.data?.commerceImageSet ?? node.commerceImageSet,
        projectCommerceReferences(state, node.id)) === 'available';
}

export function createReferenceImageCatalog({
    state,
    getHistoryMetadata = async () => [],
    getHistoryEntry = async () => null,
    getImageAsset = async () => '',
    getImageAssetList = async () => [],
    createThumbnail = async value => value
}) {
    function getUpstream(nodeId, { state: imageState = state, connections = imageState.connections } = {}) {
        if (!nodeId) return [];
        const { slots } = projectImageReferences({ state: imageState, targetId: nodeId, connections,
            getOutput: source => getNodeImages(source, imageState.activeWorkflowId) });
        const outputs = new Map();
        return slots.flatMap(({ source, connection, index, number }) => {
            if (!visibleCanvasOutput(imageState, source)) return [];
            if (!outputs.has(source.id)) outputs.set(source.id, projectCanvasImage(source, 'image', imageState.activeWorkflowId));
            const candidate = describeOutputSlot(source, outputs.get(source.id), index, connection.from.port);
            if (!candidate) return [];
            return [{ ...candidate, id: JSON.stringify(['input', connection.id || connection.to.port, candidate.id]),
                connectionId: connection.id, targetPort: connection.to.port, referenceNumber: number }];
        });
    }

    function getCanvas() {
        const candidates = [];
        for (const node of state.nodes.values()) {
            const port = node.type === 'CameraControl' ? 'cameraPreviewImage'
                : getNodeDefinitionPorts(node.type, 'output').find(({ type }) => type === 'image')?.name;
            if (!port || !isAvailableNode(state, node) || !visibleCanvasOutput(state, node)) continue;
            const output = projectCanvasImage(node, port);
            for (let index = 0; index < output.count; index++) {
                const candidate = describeOutputSlot(node, output, index, port);
                if (candidate) candidates.push(candidate);
            }
        }
        return candidates;
    }

    async function getScene() {
        let history;
        try {
            history = await getHistoryMetadata({ thumbnailUrls: true, throwOnError: true });
        } catch {
            return Object.assign(getCanvas(), { warning: '目录历史读取失败，仍可选择画布图片。' });
        }
        return [...getCanvas(), ...history.filter(item => item.id != null && item.mediaType !== 'video' && !item.hasVideo).map(describeHistory)];
    }

    function isAvailableNode(imageState, node) {
        return node && node.enabled !== false && !imageState.runningNodeIds?.has(node.id) && !['running', 'waiting'].includes(node.runStatus);
    }

    async function readImage(candidate, { state: imageState = state } = {}) {
        if (!candidate) return '';
        if (candidate.historyId) {
            const entry = await getHistoryEntry(candidate.historyId, { fileVersion: candidate.historyVersion });
            if (candidate.historyVersion && entry?.fileVersion !== candidate.historyVersion) return '';
            return isImage(entry?.image) ? entry.image : '';
        }

        const { assetKey, legacyAssetIndex, imageUrl, imageFingerprint, sourceNodeId, sourceId, sourcePort = 'image', sourceImageIndex = 0 } = candidate;
        const source = imageState.nodes.get(sourceNodeId);
        const commerce = source?.type === 'ECommerceImageSet';
        if (commerce && !await canReuseCommerceOutput(imageState, source, getImageAsset)) return '';
        const checkSource = sourceNodeId && (sourceId || !assetKey && !imageUrl);
        function getCurrentOutput() {
            const node = imageState.nodes.get(sourceNodeId);
            if (!isAvailableNode(imageState, node)) return null;
            const output = projectCanvasImage(node, sourcePort);
            const current = describeOutputSlot(node, output, sourceImageIndex, sourcePort);
            if (!current || sourceId && sourceId !== current.sourceId || imageFingerprint && imageFingerprint !== current.imageFingerprint) return null;
            return { node, image: output.images[sourceImageIndex] };
        }
        const current = checkSource ? getCurrentOutput() : null;
        if (checkSource && !current) return '';
        if (assetKey) {
            const value = legacyAssetIndex === undefined ? await getImageAsset(assetKey) : (await getImageAssetList(assetKey))[legacyAssetIndex];
            if (commerce && !await canReuseCommerceOutput(imageState, source, getImageAsset)) return '';
            if (checkSource && getCurrentOutput()?.node !== current.node) return '';
            return isImage(value) ? value : '';
        }
        const value = imageUrl || current?.image;
        if (isOriginalFileImport(current?.node) && isOriginalFileUrl(current.image)) {
            const bytes = await readOriginalImageDataUrl(current.image);
            return getCurrentOutput()?.image === current.image ? bytes : '';
        }
        return isImage(value) ? value : '';
    }

    async function readThumbnail(candidate) {
        const node = !candidate.historyId && state.nodes.get(candidate.sourceNodeId);
        if (node && !visibleCanvasOutput(state, node)) return '';
        if (candidate.previewUrl) return candidate.previewUrl;
        if (candidate.thumbAssetKey) {
            const thumbnail = await getImageAsset(candidate.thumbAssetKey);
            if (isImage(thumbnail)) return thumbnail;
        }
        const original = await readImage(candidate);
        return !original || isRemote(original) ? original : await createThumbnail(original) || original;
    }

    return { getUpstream, getCanvas, getScene, readImage, readThumbnail };
}
