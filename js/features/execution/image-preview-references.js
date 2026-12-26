import { projectImageReferences } from '../../nodes/image-reference-projection.js';
import { isNodeDisabled } from '../../nodes/execution-mode.js';
import { getCanonicalImageList } from './execution-data-utils.js';
import { createFileImportRunReader, findImageFileSource } from '../workflow/file-import.js';

// A late media read must still describe the same inputs and selected result.
export function capturePreviewVersion(state, target, getActiveWorkflowId) {
    const workflowId = getActiveWorkflowId();
    const edges = () => state.connections.filter(edge => edge.to.nodeId === target.id);
    const route = () => JSON.stringify(edges().map(edge => [edge.id, edge.from.nodeId, edge.from.port, edge.to.port, edge.order]));
    const selection = source => [source.enabled, source.executionMode, source.imagePreviewIndex, source.data?.imageIndex,
        source.data?.imageAssetSaveToken, source.data?.imageAssetKey, source.data?.mediaAssetKeys?.join('|'),
        source.originalFileVersion, source.fileImport?.id, source.apiConfigId, source.providerId, source.promptDraft,
        source.data?.prompt, source.data?.generationRevision?.successFingerprint, ...getCanonicalImageList(source)];
    const sources = [target, ...edges().map(edge => state.nodes.get(edge.from.nodeId)).filter(Boolean)];
    const versions = sources.map(selection);
    const order = route();
    return () => {
        if (workflowId !== getActiveWorkflowId() || order !== route()) return false;
        return sources.every((source, i) => {
            if (source !== state.nodes.get(source.id)) return false;
            const next = selection(source);
            return next.length === versions[i].length && next.every((item, j) => item === versions[i][j]);
        });
    };
}

// The runner may evict an upstream batch after its last consumer finishes.
// Resolve originals for this plan only, without rehydrating or running the graph.
export function readImagePreviewReferences({ state, targetId, workflowId, getCachedOutputValue, getImageAsset, getImageAssetList }) {
    const { groups } = projectImageReferences({ state, targetId,
        getOutput: (source, port) => port === 'image' && (source.type === 'ImageResize' || source.data?.imageMemoryReleased)
            ? getCanonicalImageList(source, { includeResizePreview: false }) : getCachedOutputValue(source, port) });
    if (groups.some(group => !group.source)) throw new Error('已连接的参考来源已不存在。请检查连线后重新读取。');
    const sources = [];
    const readFile = createFileImportRunReader(workflowId);
    const restored = new Map();
    const batches = groups.filter(group => group.enabled && !isNodeDisabled(group.source)).map(group => {
        const { source, count, assets, images, missingPositions } = group;
        const label = group.name;
        if (group.running) throw new Error(`参考图输入「${label}」正在生成。请等待生成完成后重新读取。`);
        const missing = position => new Error(
            `参考图输入「${label}」第 ${position + 1} 张未读取到图片数据，读取批次不完整。请恢复原图后重新读取。`);
        const original = findImageFileSource(source, state);
        sources.push({ source: label, port: group.connection.to.port, count: original ? 1 : count });
        if (original) {
            return () => readFile(original, 'image', state.nodes.get(targetId)).then(image => [image], () => {
                throw new Error(`参考图输入「${label}」的原文件无法读取。请在导入节点重新定位文件或恢复读取权限后重新读取。`);
            });
        }
        if (count && images.length === count && !missingPositions.length && !group.missing && !source.data?.imageMemoryReleased) return images;
        if (!assets.length) throw missing(missingPositions[0] ?? images.length);
        const key = source.data?.imageAssetKey;
        const legacy = key && !source.data.mediaAssetKeys?.length && source.type !== 'ImageImport';
        return async () => {
            const batch = legacy ? await getImageAssetList(key).catch(() => [])
                : await Promise.all(assets.map(async asset => {
                    try { return await getImageAsset(asset); } catch { return null; }
                }));
            for (let index = 0; index < count; index++) {
                if (!batch?.[index]) throw missing(index);
            }
            // Recheck a formerly missing original without clearing the workflow's saved integrity report.
            if (missingPositions.length) restored.set(source.id, { ...source, data: { ...source.data, mediaIntegrity: undefined } });
            return batch;
        };
    });
    const finish = values => ({ images: values.flat(), sources,
        inputState: restored.size ? { ...state, nodes: new Map([...state.nodes, ...restored]) } : state });
    if (batches.every(Array.isArray)) return finish(batches);
    return Promise.all(batches.map(batch => Array.isArray(batch) ? batch : batch())).then(finish);
}
