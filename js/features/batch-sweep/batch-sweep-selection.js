export function batchSweepResults(round) {
    return (round?.combinations || []).flatMap(combination => combination.results.map(result => ({ ...result,
        prompt: combination.prompt, modelId: combination.modelId, providerId: combination.providerId })));
}

export function updateBatchSweepReview(round, resultId, mark) {
    const item = batchSweepResults(round).find(result => result.id === resultId && result.assetKey);
    if (!item) throw new Error('该实验结果不可用');
    const field = mark === 'starred' ? 'starredResultIds' : mark === 'rejected' ? 'rejectedResultIds' : null;
    if (!field) throw new Error('未知挑图标记');
    const ids = round[field] || [];
    return { ...round, [field]: ids.includes(resultId) ? ids.filter(id => id !== resultId) : [...ids, resultId] };
}

export function confirmBatchSweepSelection(round, selection) {
    if (!round || selection?.roundId !== round.id) throw new Error('当前实验轮次已变化，请重新选择');
    if (selection.confirmed !== true || !Array.isArray(selection.resultIds) || !selection.resultIds.length ||
        selection.resultIds.some(id => typeof id !== 'string') || new Set(selection.resultIds).size !== selection.resultIds.length) {
        throw new Error('请显式确认至少一张不同的实验结果');
    }
    const available = new Set(batchSweepResults(round).filter(result => result.assetKey).map(result => result.id));
    if (selection.resultIds.some(id => !available.has(id))) throw new Error('实验结果已失效或缺失，请重新选择');
    return { ...round, selectedResultIds: [...selection.resultIds] };
}

export function selectedBatchSweepAssets(node) {
    const data = { ...node?.data, ...node };
    const round = data.batchSweepRound;
    const ids = round?.selectedResultIds || [];
    if (!ids.length) return [];
    const lookup = new Map(batchSweepResults(round).map(result => [result.id, result.assetKey]));
    const assets = data.mediaAssetKeys || [];
    const unavailable = new Set((data.mediaIntegrity?.missingItems || []).map(item => item.position));
    const selected = ids.map(id => lookup.get(id));
    if (selected.some(asset => !asset || !assets.includes(asset) || unavailable.has(assets.indexOf(asset)))) {
        throw new Error('已确认的实验图片缺失，请重新挑选');
    }
    return selected;
}

export function selectedBatchSweepImages(node, images) {
    const selected = selectedBatchSweepAssets(node);
    if (!selected.length) return [];
    const assets = node.data?.mediaAssetKeys ?? node.mediaAssetKeys ?? [];
    if (!Array.isArray(images) || images.length !== assets.length) throw new Error('已确认的实验图片缺失，请重新挑选');
    const values = selected.map(asset => images[assets.indexOf(asset)]);
    if (values.some(image => !image)) throw new Error('已确认的实验图片缺失，请重新挑选');
    return values;
}
