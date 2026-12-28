import { isWebPage } from '../workflow/web-original-files.js';
import { historyReference, readSelectedHistoryImage } from '../history/history-reference.js';
import { canReuseCommerceOutput, commerceOutputStatus, projectCommerceReferences } from '../ecommerce-image-set/commerce-reference-revision.js';
import { getDerivedImagePreview } from '../../nodes/derived-image-preview.js';
import { projectImageOutput } from '../../nodes/image-output-projection.js';
import { projectImageReferences } from '../../nodes/image-reference-projection.js';
import { getNodeDefinitionPorts, getNodeDefinition } from '../../nodes/registry.js';
import { getCanonicalImageList } from '../execution/execution-data-utils.js';
import { getImageDescription } from '../execution/reference-image-description.js';
import { createCanvasImageSourceId, getImageFingerprint } from './reference-image-identity.js';
import { isOriginalFileImport, isOriginalFileUrl, originalFileValue, readFileImportInfo, readOriginalImageDataUrl } from '../workflow/file-import.js';

const isRemote = value => typeof value === 'string' && /^https?:\/\//i.test(value);
const isImage = value => typeof value === 'string' && (/^data:image\//i.test(value) || isRemote(value));
const getNodeImages = (node, workflowId, connected = false) => {
    if (isOriginalFileImport(node)) {
        const reference = node.fileImport ?? node.data?.fileImport;
        if (!reference?.id || reference.kind !== 'image') return [];
        const url = node.originalImagePreviewUrl;
        if (url) {
            if (!isOriginalFileUrl(url)) return [];
            const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
            const workflow = workflowId ?? query.get('workflowId');
            const version = query.get('v');
            if (!version || (!workflow && !isWebPage())) return [];
            try { return originalFileValue(workflow, node.id, reference, { version }).url === url ? [url] : []; }
            catch { return []; }
        }
        // Background and saved runs have no preview watcher. Their connected input is read by the run reader.
        if (!isWebPage() && connected && workflowId && !node.fileImportStatus) return [originalFileValue(workflowId, node.id, reference, {}).url];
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

function projectCanvasImage(node, sourcePort = 'image', workflowId, connected = false) {
    if (isOriginalFileImport(node)) return projectImageOutput(null, getNodeImages(node, workflowId, connected));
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
    if (index >= output.count) return null;
    const cameraPreview = node.type === 'CameraControl' && sourcePort === 'cameraPreviewImage';
    const integrity = cameraPreview || isOriginalFileImport(node) ? null : node.data?.mediaIntegrity;
    if (!output.remote && (output.missingPositions.includes(index) || integrity?.state === 'missing' && !output.missingPositions.length)) return null;
    const image = output.images[index];
    const asset = cameraPreview ? {} : getAssetPosition(node, output, index);
    const imageUrl = !asset.assetKey && isRemote(image) ? image : undefined;
    const originalFile = isOriginalFileImport(node) && isOriginalFileUrl(image);
    const needsFingerprint = asset.legacyAssetIndex !== undefined || !asset.assetKey && !imageUrl;
    const imageFingerprint = needsFingerprint && (isImage(image) || originalFile) ? getImageFingerprint(image) : undefined;
    if (!asset.assetKey && !imageUrl && !imageFingerprint) return null;

    const identity = asset.assetKey || imageUrl || imageFingerprint;
    const id = createCanvasImageSourceId(node.id, sourcePort, index, identity, asset.legacyAssetIndex, imageFingerprint);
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

export function describeCanvasImageSlot(node, sourcePort, index, workflowId) {
    return describeOutputSlot(node, projectCanvasImage(node, sourcePort, workflowId), index, sourcePort);
}

function describeHistory(item) {
    const historyId = String(item.id);
    const historyVersion = item.fileVersion || '';
    const fileName = String(item.relativePath || '').split(/[/\\]/).pop();
    const fileUrl = item.fileUrl === `/api/storage/library/${historyId}/file` ? item.fileUrl : '';
    const previewUrl = typeof item.thumbUrl === 'string' && item.thumbUrl.startsWith(`/api/storage/library/${historyId}/thumbnail?v=`)
        ? item.thumbUrl : isImage(item.thumb) ? item.thumb : fileUrl && historyVersion ? `${fileUrl}?v=${encodeURIComponent(historyVersion)}` : fileUrl;
    const { referenceId: id } = historyReference(historyId, historyVersion);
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
            getOutput: source => getNodeImages(source, imageState.activeWorkflowId, true) });
        const outputs = new Map();
        return slots.flatMap(({ source, connection, index, number }) => {
            if (!visibleCanvasOutput(imageState, source)) return [];
            if (!outputs.has(source.id)) outputs.set(source.id, projectCanvasImage(source, 'image', imageState.activeWorkflowId, true));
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
            const output = projectCanvasImage(node, port, state.activeWorkflowId);
            for (let index = 0; index < output.count; index++) {
                const candidate = describeOutputSlot(node, output, index, port);
                if (candidate) candidates.push(candidate);
            }
        }
        return candidates;
    }

    async function getScene() {
        let history = [], warning;
        try {
            history = await getHistoryMetadata({ thumbnailUrls: true, throwOnError: true });
        } catch {
            warning = '目录历史读取失败，仍可选择画布图片。';
        }
        const candidates = getCanvas();
        // A released legacy batch has only a mutable list key. Pin each visible slot before offering it.
        const lists = new Map();
        for (const candidate of candidates) {
            if (candidate.legacyAssetIndex === undefined || candidate.imageFingerprint) continue;
            if (!lists.has(candidate.assetKey)) {
                try { lists.set(candidate.assetKey, await getImageAssetList(candidate.assetKey)); }
                catch { lists.set(candidate.assetKey, []); }
            }
            const value = lists.get(candidate.assetKey)?.[candidate.legacyAssetIndex];
            if (!isImage(value)) continue;
            candidate.imageFingerprint = getImageFingerprint(value);
            candidate.id = candidate.sourceId = createCanvasImageSourceId(candidate.sourceNodeId, candidate.sourcePort,
                candidate.sourceImageIndex, candidate.assetKey, candidate.legacyAssetIndex, candidate.imageFingerprint);
        }
        const scene = [...candidates.filter(item => item.legacyAssetIndex === undefined || item.imageFingerprint),
            ...history.filter(item => item.id != null && item.mediaType !== 'video' && !item.hasVideo).map(describeHistory)];
        return warning ? Object.assign(scene, { warning }) : scene;
    }

    function isAvailableNode(imageState, node) {
        return node && node.enabled !== false && !imageState.runningNodeIds?.has(node.id) && !['running', 'waiting'].includes(node.runStatus);
    }

    async function readImage(candidate, { state: imageState = state } = {}) {
        if (!candidate) return '';
        if (candidate.historyId) {
            return readSelectedHistoryImage(getHistoryEntry, candidate);
        }

        const { assetKey, legacyAssetIndex, imageUrl, imageFingerprint, sourceNodeId, sourceId, sourcePort = 'image', sourceImageIndex = 0 } = candidate;
        const source = imageState.nodes.get(sourceNodeId);
        const commerce = source?.type === 'ECommerceImageSet';
        if (commerce && !await canReuseCommerceOutput(imageState, source, getImageAsset)) return '';
        const checkSource = sourceNodeId && (sourceId || legacyAssetIndex !== undefined || !assetKey && !imageUrl);
        if (sourceNodeId && legacyAssetIndex !== undefined && !imageFingerprint && !candidate.connectionId) return '';
        function getCurrentOutput() {
            const node = imageState.nodes.get(sourceNodeId);
            if (!isAvailableNode(imageState, node)) return null;
            const output = projectCanvasImage(node, sourcePort, imageState.activeWorkflowId);
            const current = describeOutputSlot(node, output, sourceImageIndex, sourcePort);
            if (!current) return null;
            if (legacyAssetIndex !== undefined) {
                if (current.assetKey !== assetKey || current.legacyAssetIndex !== legacyAssetIndex
                    || imageFingerprint && current.imageFingerprint && current.imageFingerprint !== imageFingerprint) return null;
            } else if (sourceId && sourceId !== current.sourceId || imageFingerprint && imageFingerprint !== current.imageFingerprint) return null;
            return { node, image: output.images[sourceImageIndex] };
        }
        const current = checkSource ? getCurrentOutput() : null;
        if (checkSource && !current) return '';
        if (isOriginalFileImport(current?.node)) {
            const revision = current.node.originalSourceVersion;
            const workflow = imageState.activeWorkflowId;
            const bytes = await readOriginalImageDataUrl(current.image);
            const stillSelected = () => {
                const after = getCurrentOutput();
                return after?.node === current.node && after.image === current.image && revision === current.node.originalSourceVersion
                    && workflow === imageState.activeWorkflowId;
            };
            if (!stillSelected()) return '';
            const query = new URLSearchParams(current.image.split('?')[1]);
            const version = query.get('v');
            const info = await readFileImportInfo(query.get('workflowId'), sourceNodeId, { id: query.get('referenceId') }, version);
            return info.version === version && stillSelected() ? bytes : '';
        }
        if (assetKey) {
            const value = legacyAssetIndex === undefined ? await getImageAsset(assetKey) : (await getImageAssetList(assetKey))[legacyAssetIndex];
            if (commerce && !await canReuseCommerceOutput(imageState, source, getImageAsset)) return '';
            if (checkSource && getCurrentOutput()?.node !== current.node) return '';
            if (legacyAssetIndex !== undefined && imageFingerprint && (!isImage(value) || getImageFingerprint(value) !== imageFingerprint)) return '';
            return isImage(value) ? value : '';
        }
        const value = imageUrl || current?.image;
        return isImage(value) ? value : '';
    }

    async function readThumbnail(candidate) {
        const node = !candidate.historyId && state.nodes.get(candidate.sourceNodeId);
        if (node && !visibleCanvasOutput(state, node)) return '';
        if (isOriginalFileUrl(candidate.previewUrl) && (!node || describeCanvasImageSlot(node, candidate.sourcePort || 'image',
            candidate.sourceImageIndex ?? 0, state.activeWorkflowId)?.sourceId !== candidate.sourceId)) return '';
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
