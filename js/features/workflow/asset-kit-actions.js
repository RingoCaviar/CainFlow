import { publicCanvasLabel } from '../canvas-mcp/public-canvas-label.js';
import { getNodeDefinition } from '../../nodes/registry.js';
import { getDynamicNodePorts } from '../../nodes/node-view-factory.js';
import { applyReferenceImagePorts, isMultiConnectionInput, MAX_REFERENCE_IMAGE_COUNT } from '../../nodes/reference-image-ports.js';
import { getGenerationNodeInputConnectionPolicy, resolveGenerationInputProjection } from '../../nodes/generation-input-projection.js';
import { getGenerationInputProtocolId, getResolvedProviderForModel } from '../execution/provider-request-utils.js';
import { getProtocol } from '../execution/protocols/index.js';
import { isUniversalInputNode, resolveUniversalInput } from '../../nodes/universal-input-policy.js';
import { classifyConnectionForCollapsedGroups } from '../canvas-organization/group-note-model.js';
import { fileImportOutputs } from './file-import.js';

export const assetKitArguments = {
    list_asset_kit: ['query', 'group', 'offset', 'limit'],
    insert_asset_kit: ['assetId', 'targetNodeId']
};

function publicEntry(entry) {
    return { id: entry.id, name: publicCanvasLabel(entry.name) || '素材',
        group: publicCanvasLabel(entry.group), tags: entry.tags.map(publicCanvasLabel).filter(Boolean),
        kind: entry.kind, mime: entry.mime, available: entry.available === true, pinned: entry.pinned === true };
}

export async function dispatchAssetKitAction(method, args, api, { context, isCurrent, preview }) {
    if (method === 'list_asset_kit') {
        const { query = '', group, offset = 0, limit = 20 } = args;
        if (typeof query !== 'string' || query.length > 200 || (group !== undefined && (typeof group !== 'string' || group.length > 200))
            || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('素材夹查询参数无效。');
        const entries = await api.list({ query, group });
        return { entries: entries.slice(offset, offset + limit).map(publicEntry),
            nextOffset: offset + limit < entries.length ? offset + limit : null };
    }
    const { assetId, targetNodeId } = args;
    if (typeof assetId !== 'string' || !/^[a-f0-9]{32}$/.test(assetId)) throw new Error('请提供素材夹条目 ID。');
    if (targetNodeId !== undefined && (typeof targetNodeId !== 'string' || !context.nodes.some(node => node.id === targetNodeId && !node.running && node.type !== 'ImageImport')))
        throw new Error('目标节点不存在或正在运行。');
    const entry = (await api.list({})).find(item => item.id === assetId);
    if (!entry?.available) throw new Error('素材缺失或不可用。');
    const insert = async current => {
        const valid = current || isCurrent;
        if (!valid()) throw new Error('工作流已变化，请重新发起。');
        return api.insert(assetId, targetNodeId, valid);
    };
    if (preview) return { entry: publicEntry(entry), targetNodeId, insert };
    return insert();
}

export function findAssetKitConnection(state, source, target) {
    const definition = getNodeDefinition(target.type);
    if (!definition) return null;
    let destination = target;
    if (target.type === 'VideoGenerate' && !target.generationInputProjection) {
        const model = state.models?.find(item => item.id === (target.apiConfigId || target.data?.apiConfigId));
        const provider = getResolvedProviderForModel(model, state.providers || [], target.providerId || target.data?.providerId);
        destination = { ...target, generationInputProjection: resolveGenerationInputProjection({
            protocol: getProtocol(getGenerationInputProtocolId(model, provider)), modelId: model?.modelId, taskType: 'video'
        }) };
    }
    const inputs = getDynamicNodePorts(target.type, 'inputs', target) || applyReferenceImagePorts(definition, target).inputs || [];
    const outputs = source.fileImport ? fileImportOutputs(source.fileImport)
        : source.videoAssetKey || source.data?.videoAssetKey
            ? [{ name: 'video', type: 'video' }] : getNodeDefinition('ImageImport').outputs;
    for (const output of outputs) {
        let port;
        if (isUniversalInputNode(destination)) {
            const result = resolveUniversalInput({ state, sourceNode: source, sourcePort: output.name,
                sourceType: output.type, targetNode: destination });
            if (!result.error) port = result.port;
        } else {
            port = inputs.find(input => {
                if (input.type !== output.type && input.type !== 'any') return false;
                const policy = getGenerationNodeInputConnectionPolicy(destination, input.name);
                if (policy && !policy.supported) return false;
                const multiple = policy?.multiple ?? isMultiConnectionInput(destination.type, input.name);
                const count = state.connections.filter(connection => connection.to.nodeId === destination.id && connection.to.port === input.name).length;
                return multiple ? count < (policy?.maxCount ?? MAX_REFERENCE_IMAGE_COUNT) : count === 0;
            })?.name;
        }
        if (!port) continue;
        const edge = { id: crypto.randomUUID(), from: { nodeId: source.id, port: output.name },
            to: { nodeId: destination.id, port }, type: output.type };
        if (!classifyConnectionForCollapsedGroups(edge, state.groups).readOnly) return edge;
    }
    return null;
}
