const isAsset = key => typeof key === 'string' && key.startsWith('media:');

export function createNodeAssetPreviews(readAsset, isCurrentNode, refresh) {
    // The synchronous card, inspector and comparison dialog share one set of
    // preview URLs. Discard URLs as soon as the corresponding version leaves.
    const previews = new Map();
    const assetUrl = key => !isAsset(key) ? '' : readAsset
        ? previews.get(key)?.url || '' : '/api/storage/assets/' + encodeURIComponent(key);

    function syncPreviews(keys) {
        if (!readAsset) return;
        for (const [key, item] of previews) {
            if (keys.has(key)) continue;
            if (item.url) URL.revokeObjectURL(item.url);
            previews.delete(key);
        }
        for (const key of keys) {
            if (!isAsset(key) || previews.has(key)) continue;
            const item = {};
            previews.set(key, item);
            item.ready = readAsset(key).catch(() => null).then(blob => {
                if (!blob || previews.get(key) !== item || !isCurrentNode()) return;
                item.url = URL.createObjectURL(blob);
                refresh();
            });
        }
    }

    return { assetUrl, syncPreviews, ready: key => previews.get(key)?.ready };
}
