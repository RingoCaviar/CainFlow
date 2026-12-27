import { clearCanonicalImageOutput, getCanonicalImageList, setCanonicalImageOutput } from '../execution/execution-data-utils.js';
import { getCommerceOutputAssetKey, orderCommerceOutputRows } from '../ecommerce-image-set/commerce-detail-page.js';
import { hasNodeCapability, NODE_CAPABILITIES } from '../../nodes/registry.js';
import { isInlineImageData } from './utils/image-validation-utils.js';
import { rememberWorkflowMediaOperation } from './workflow-media-operation.js';

// The cover or a subset of shots can be shown in a different order from the node's outputs.
// Resolve once, before a crop replaces the URL in the viewer with inline pixels.
export function commercePreviewPositions(keys, images) {
    const used = new Set();
    return images.map(source => {
        const position = keys.findIndex((key, slot) => !used.has(slot) && source.endsWith('/api/storage/assets/' + encodeURIComponent(key)));
        used.add(position);
        return position;
    });
}

/** Stage new pixels before replacing the selected reference. Other nodes can share the old asset. */
export async function saveEditedImageOutput({ node, workflowId, images, positions, index, dataUrl, keys,
    isCurrent, pushHistory, saveWorkflowNodeMediaAsset, saveWorkflowNodeMediaAssets, cancelWorkflowNodeMediaOperation }) {
    if (!isCurrent() || !images[index]) return false;
    const position = positions ? positions[index] : index;
    if (!Number.isInteger(position) || position < 0 || (keys.length && !keys[position])) return false;
    const commerce = node.type === 'ECommerceImageSet';
    const shot = commerce && orderCommerceOutputRows(node.data.commerceImageSet)
        .filter(row => getCommerceOutputAssetKey(row))[position];
    if (commerce && (!shot || getCommerceOutputAssetKey(shot) !== keys[position])) return false;

    // Legacy results without durable keys need their entire batch persisted once.
    const migrate = !keys.length && images.length > 1;
    const assets = migrate
        ? await saveWorkflowNodeMediaAssets(images.with(index, dataUrl), workflowId, node.id)
        : [await saveWorkflowNodeMediaAsset(dataUrl, workflowId, node.id)];
    let accepted = false;
    try {
        if (!isCurrent() || assets.length !== (migrate ? images.length : 1) || assets.some(asset => !asset?.asset_key)) return false;
        pushHistory();
        accepted = true;
    } finally {
        if (!accepted && assets[0]?.mediaOperationId) {
            await cancelWorkflowNodeMediaOperation?.(workflowId, node.id, assets[0].mediaOperationId);
        }
    }

    const nextKeys = keys.length ? keys.with(position, assets[0].asset_key) : assets.map(asset => asset.asset_key);
    rememberWorkflowMediaOperation(node, assets);
    node.data.mediaAssetKeys = nextKeys;
    if (!commerce && node.type !== 'ImageGenerate') node.editedImageOutput = nextKeys.join('|');
    if (shot) {
        if (shot.detailAssetKind === 'clean') shot.detailOutputKey = nextKeys[position];
        else shot.assetKey = nextKeys[position];
    }
    if (!hasNodeCapability(node.type, NODE_CAPABILITIES.CANONICAL_IMAGES)) {
        clearCanonicalImageOutput(node, { clearPromptList: false });
        node.imageData = node.data.image = dataUrl;
        node.imageDataList = [dataUrl];
        Object.assign(node.data, { imageAssetKey: nextKeys[0], imageCount: 1, imageAssetReady: true, imageHydratedAt: Date.now() });
        return true;
    }
    const batch = commerce || (node.type === 'ImageGenerate' && !images.every(isInlineImageData))
        ? getCanonicalImageList(node) : images;
    if (batch.length === nextKeys.length) {
        setCanonicalImageOutput(node, batch.with(position, dataUrl), { currentIndex: position, assetKey: nextKeys[0],
            imageCount: nextKeys.length, assetReady: true, hydratedAt: Date.now() });
    } else {
        // A compact preview may omit missing originals. Keep their positions in the reference list.
        clearCanonicalImageOutput(node, { clearPromptList: false });
        Object.assign(node.data, { imageAssetKey: nextKeys[0], imageCount: nextKeys.length, imageAssetReady: true, imageMemoryReleased: true });
    }
    node.imagePreviewIndex = position;
    if (node.type === 'ImageGenerate') {
        delete node.data.imageResultPersistence;
        const request = node.data.concurrentRequestStatus?.requests?.findIndex(item => item.resultIndex === position);
        if (request >= 0 && request < node.imageGenerationRequestImages?.length) {
            node.imageGenerationRequestImages = node.imageGenerationRequestImages.with(request, dataUrl);
        }
    }
    return true;
}
