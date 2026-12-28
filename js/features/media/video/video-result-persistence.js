export function getVideoResultSource(result = {}) {
    const assetKey = String(result.videoAssetKey || result.assetKey || '');
    if (assetKey) return `/api/storage/assets/${encodeURIComponent(assetKey)}`;
    return String(result.videoUrl || result.url || '');
}

// Only reuse assets still owned by this node. A missing file needs the original job again.
export async function hasDeliveredVideo(data, fetchRef, signal, videoAssetExists) {
    const task = data.mediaTaskBinding;
    if (task?.publication !== 'completed' || !task.assetId || task.remoteTaskId !== data.videoId) return false;
    if (task.assetId !== data.videoAssetKey &&
        !data.videos?.some(video => video.id === task.remoteTaskId && video.assetKey === task.assetId)) return false;
    if (videoAssetExists) return videoAssetExists(task.assetId);
    const response = await fetchRef(getVideoResultSource({ assetKey: task.assetId }), {
        method: 'HEAD', cache: 'no-store', signal
    });
    if (response.status === 404) return false;
    if (!response.ok) throw Error('无法检查已保存的视频，请稍后重试。');
    return true;
}

export async function persistVideoResultForNode({
    node,
    videoBlobs,
    workflowId,
    saveWorkflowNodeMediaAssets,
    rememberWorkflowMediaOperation = () => {}
} = {}) {
    const blobs = Array.isArray(videoBlobs) ? videoBlobs.filter((value) => value instanceof Blob) : [];
    if (!node?.id || blobs.length === 0 || !workflowId
        || typeof saveWorkflowNodeMediaAssets !== 'function') return [];
    let assets = [];
    try {
        assets = await saveWorkflowNodeMediaAssets(
            blobs, workflowId, node.id, node.activeMediaOperationId || ''
        );
    } catch {
        return [];
    }
    const assetKeys = Array.isArray(assets)
        ? assets.map((asset) => String(asset?.asset_key || '')).filter(Boolean)
        : [];
    if (assetKeys.length !== blobs.length) return [];
    node.data = node.data || {};
    rememberWorkflowMediaOperation(node, assets);
    node.data.mediaAssetKeys = assetKeys;
    node.data.videoAssetKey = assetKeys.at(-1) || '';
    return assetKeys;
}
