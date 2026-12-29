import { readProductRetouchComparison } from '../product-retouch/product-retouch-comparison.js';
import { getCommerceImageSetHistoryAssetKeys } from '../ecommerce-image-set/commerce-image-set-plan.js';

export function interruptedImageKeys(node) {
    if (node?.type !== 'ImageGenerate') return [];
    const items = (node.data?.interruptedMediaResult ?? node.interruptedMediaResult)?.items;
    return Array.isArray(items) ? items.filter(item => item?.status === 'success' &&
        typeof item.assetId === 'string' && item.assetId.startsWith('media:')).map(item => item.assetId) : [];
}

/** Durable media identities retained by a node snapshot, including forwarded video results. */
export function getSnapshotMediaKeys(node, { includeCommerceHistory = true, includeInterrupted = true } = {}) {
    const keys = [node, node?.data].filter(Boolean).flatMap(holder => [
        ...(Array.isArray(holder.mediaAssetKeys) ? holder.mediaAssetKeys : []),
        holder.imageAssetKey, holder.imageImportAssetKey, holder.audioAssetKey, holder.videoAssetKey,
        holder.video?.assetKey,
        ...(Array.isArray(holder.videos) ? holder.videos.map(video => video?.assetKey) : [])
    ]);
    const comparison = readProductRetouchComparison(node);
    if (comparison) keys.push(comparison.originalAssetKey);
    if (includeInterrupted) keys.push(...interruptedImageKeys(node));
    if (node?.type === 'ECommerceImageSet' && includeCommerceHistory) {
        keys.push(...getCommerceImageSetHistoryAssetKeys(node.commerceImageSet ?? node.data?.commerceImageSet));
    }
    if (node?.type === 'BatchSweep') {
        const round = node.batchSweepRound ?? node.data?.batchSweepRound;
        keys.push(...(round?.referenceIdentities || []).map(reference => reference.assetKey));
    }
    return [...new Set(keys.filter(key => typeof key === 'string' && key.startsWith('media:')))];
}
