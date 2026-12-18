import { getNodeDefinition } from '../../nodes/registry.js';
import { normalizeNodeExecutionMode } from '../../nodes/execution-mode.js';
import { computeBlueprintSummary } from './subflow-blueprint-model.js';

export const blueprintArguments = {
    list_blueprints: ['query', 'tag', 'offset', 'limit'],
    get_blueprint: ['blueprintId'],
    insert_blueprint: ['blueprintId'],
    save_blueprint: ['name', 'description', 'tags', 'nodeIds', 'groupId']
};

function invalid(message) {
    throw Object.assign(new Error(message), { code: 'invalid_arguments' });
}

// Imported records can carry arbitrary strings even in titles, IDs and tags.
// Keep all prompt, filename, note, model and provider fields private.
export function publicBlueprintLabel(value) {
    if (typeof value !== 'string' || /[\\/\x00-\x1f]|(?:bearer\s|sk-|api[_ -]?key|token|secret|password|authorization|密钥|密码|令牌)|[a-z\d_-]{32,}/i.test(value)) return '';
    return value;
}

function validId(value) {
    return publicBlueprintLabel(value) && /^[\w-]{1,120}$/.test(value);
}

function publicType(type) {
    return getNodeDefinition(type)?.type || 'Unknown';
}

function summaryOf(record) {
    const summary = record.summary || computeBlueprintSummary(record.graph);
    const { nodeCount, connectionCount, hasGroup, hasNotes, noteCount, hasUnboundFileImports } = summary;
    const nodeTypes = {};
    for (const [key, count] of Object.entries(summary.nodeTypes)) {
        const type = publicType(key);
        nodeTypes[type] = (nodeTypes[type] || 0) + count;
    }
    return {
        id: record.id, name: publicBlueprintLabel(record.name) || '工作流片段',
        tags: (record.tags || []).map(publicBlueprintLabel).filter(Boolean),
        summary: { nodeCount, connectionCount, nodeTypes, hasGroup, hasNotes, noteCount, hasUnboundFileImports }
    };
}

function structure({ nodes, connections = [], groups = [], notes = [] }) {
    const ids = new Map(nodes.map((node, index) => [node.id, 'n' + (index + 1)]));
    const endpoint = ({ nodeId, port }) => ({ nodeId: ids.get(nodeId), port: publicBlueprintLabel(port) });
    return {
        nodes: nodes.map(node => ({
            id: ids.get(node.id), type: publicType(node.type), executionMode: normalizeNodeExecutionMode(node)
        })),
        connections: connections.map(edge => ({ from: endpoint(edge.from), to: endpoint(edge.to) })),
        groups: groups.map(group => ({
            nodeIds: group.nodeIds.map(id => ids.get(id)), noteCount: group.noteIds?.length || 0
        })),
        noteCount: notes.length
    };
}

function saveSource({ nodeIds, groupId }, context) {
    if ((nodeIds === undefined) === (groupId === undefined)) invalid('请指定节点列表或一个分组。');
    if (groupId !== undefined) {
        if (typeof groupId !== 'string' || !context.groups.some(group => group.id === groupId && group.nodeIds.length)) {
            invalid('请指定包含节点的分组。');
        }
        return { sourceKind: 'group', sourceGroupId: groupId };
    }
    const available = new Set(context.nodes.map(node => node.id));
    if (!Array.isArray(nodeIds) || !nodeIds.length || nodeIds.length > 100 || new Set(nodeIds).size !== nodeIds.length
        || nodeIds.some(id => typeof id !== 'string' || !available.has(id))) invalid('请指定 1 至 100 个不同的画布节点。');
    return { sourceKind: 'selection', selectedNodeIds: nodeIds };
}

export async function dispatchBlueprintAction(method, args, api, { context, isCurrent, preview }) {
    if (method === 'save_blueprint') {
        const { name, description = '', tags = [] } = args;
        if (typeof name !== 'string' || !name.trim() || name.length > 80
            || typeof description !== 'string' || description.length > 500 || !Array.isArray(tags)
            || tags.length > 12 || tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 32)) {
            invalid('请检查工作流片段的名称、描述和标签。');
        }
        const source = saveSource(args, context);
        if (!isCurrent()) invalid('画布已变化，请重新保存。');
        return summaryOf(await api.saveSelectionAsBlueprint({ name, description, tags, source }));
    }
    if (method === 'list_blueprints') {
        const { query = '', tag = '', offset = 0, limit = 20 } = args;
        if (typeof query !== 'string' || query.length > 200 || typeof tag !== 'string' || tag.length > 64
            || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
            invalid('片段筛选或分页参数无效。');
        }
        const { blueprints, total, nextOffset } = await api.listBlueprints({ query, tag, offset, limit });
        return { blueprints: blueprints.filter(item => validId(item.id)).map(summaryOf), total, nextOffset };
    }
    if (!validId(args.blueprintId)) invalid('请使用片段列表中的 ID。');
    const record = await api.getBlueprint(args);
    if (!record || record.id !== args.blueprintId) invalid('找不到指定的工作流片段。');
    if (method === 'insert_blueprint') {
        if (!isCurrent()) invalid('画布已变化，请重新插入。');
        if (record.graph.nodes.some(node => !getNodeDefinition(node.type)?.type)) invalid('片段含有未注册的节点类型。');
        const insert = async current => {
            if (!current()) invalid('画布已变化，请重新插入。');
            const expanded = api.expandBlueprint(record);
            await api.applyBlueprint(expanded, current);
            return {
                blueprintId: record.id, name: summaryOf(record).name,
                nodeIds: expanded.nodes.map(node => node.id), groupIds: expanded.groups.map(group => group.id),
                noteIds: expanded.notes.map(note => note.id), unboundFileNodeIds: expanded.unboundFileNodeIds,
                degradedNodes: expanded.degradedNodes.map(({ nodeId, type, reason }) => ({ nodeId, type, reason }))
            };
        };
        // A local confirmation applies exactly the copy shown, even if the library changes.
        return preview ? { ...summaryOf(record), insert } : insert(isCurrent);
    }
    return { ...summaryOf(record), graph: structure(record.graph) };
}
