import { publicBlueprintLabel } from '../subflow-blueprints/subflow-blueprint-actions.js';

export const assetKitArguments = {
    list_asset_kit: ['query', 'group', 'offset', 'limit'],
    insert_asset_kit: ['assetId', 'targetNodeId']
};

function publicEntry(entry) {
    return { id: entry.id, name: publicBlueprintLabel(entry.name) || '素材',
        group: publicBlueprintLabel(entry.group), tags: entry.tags.map(publicBlueprintLabel).filter(Boolean),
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
