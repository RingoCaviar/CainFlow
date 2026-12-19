import { splitTextForTextSplitNode } from '../../core/common-utils.js';
import { getCanonicalImageList } from '../execution/execution-data-utils.js';
import { orderInputConnections } from '../../nodes/reference-image-ports.js';
import { selectedBatchSweepAssets } from './batch-sweep-selection.js';

export function projectBatchSweepSource(node) {
    const data = { ...node.data, ...node };
    const control = name => node.el?.ownerDocument?.getElementById(`${node.id}-${name}`);
    let assetKeys = data.mediaAssetKeys ?? [];
    if (node.type === 'BatchSweep') {
        try { assetKeys = selectedBatchSweepAssets(node); } catch { assetKeys = []; }
    }
    return {
        id: node.id, type: node.type, enabled: node.enabled,
        text: control('text')?.value ?? data.text ?? data.lastText,
        texts: data.texts, parts: data.parts, delimiter: control('delimiter')?.value ?? data.delimiter,
        outputCount: control('output-count')?.value ?? data.outputCount,
        mergeOutputEnabled: data.mergeOutputEnabled, removeEmptyLines: data.removeEmptyLines,
        assetKeys,
        imageCount: node.type === 'BatchSweep' ? assetKeys.length : Math.max(assetKeys.length, getCanonicalImageList(node).length, Number(data.imageCount) || 0)
    };
}

export function readBatchSweepInputs(sources, connections, nodeId) {
    const prompts = [], references = [];
    let pendingPrompts = false, pendingReferences = false;
    for (const edge of orderInputConnections('BatchSweep', connections.filter(connection => connection.to.nodeId === nodeId))) {
        const source = sources.get(edge.from.nodeId);
        if (!source || source.enabled === false) continue;
        if (edge.to.port === 'prompt') {
            let value;
            if (source.type === 'TextSplit') {
                const splitInput = connections.some(link => link.to.nodeId === source.id && link.to.port === 'text');
                let parts = source.mergeOutputEnabled && source.texts?.length ? source.texts : source.parts;
                if (!parts?.length && !splitInput && typeof source.text === 'string') {
                    parts = splitTextForTextSplitNode(source.text, source.delimiter, { removeEmptyLines: source.removeEmptyLines === true });
                    const limit = Number(source.outputCount);
                    if (limit > 0) parts = parts.slice(0, limit);
                }
                value = edge.from.port === 'text' && source.mergeOutputEnabled ? parts : parts?.[Number(edge.from.port.slice(5)) - 1];
            } else if (edge.from.port === 'text') value = source.texts?.length ? source.texts : source.text;
            const supplied = (Array.isArray(value) ? value : [value]).filter(item => typeof item === 'string' && item.trim());
            if (!supplied.length) pendingPrompts = true;
            prompts.push(...supplied);
        } else if (edge.to.port === 'referenceImages') {
            if (!source.imageCount) pendingReferences = true;
            for (let index = 0; index < source.imageCount; index++) references.push({ nodeId: source.id, port: edge.from.port, index, ...(source.assetKeys?.[index] ? { assetKey: source.assetKeys[index] } : {}) });
        }
    }
    return { prompts, references, pending: pendingPrompts || pendingReferences, pendingPrompts, pendingReferences };
}
