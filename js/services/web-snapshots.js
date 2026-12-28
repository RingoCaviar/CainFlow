import { getSnapshotMediaKeys } from '../features/persistence/snapshot-media-keys.js';

const key = id => 'snapshots:' + id;
const canonical = value => JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);

function canvasDocument(source) {
    const { canvas, nodes, connections, groups = [], notes = [], version } = source;
    if (!canvas || ![nodes, connections, groups, notes].every(Array.isArray)
        || nodes.some(node => !node?.id || !node.type)
        || connections.some(edge => !edge?.from?.nodeId || !edge.to?.nodeId)) {
        throw new Error('画布数据不完整，已停止操作。');
    }
    const graph = structuredClone({ canvas, nodes, connections, groups, notes, version });
    for (const item of [...graph.nodes, ...graph.groups, ...graph.notes]) delete item.selected;
    return graph;
}

async function hash({ canvas, ...content }) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(content)));
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

function publicLabel(value, fallback = '') {
    return /[a-z]:[\\/]|\\\\|(?:^|\s)\/\S+|(?:basic|bearer)\s+\S+|sk-[\w-]+|(?:api[_ -]?key|token|secret|pass(?:word|wd)|pwd|authorization|密钥|密码|令牌)\s*[:=：]\s*\S+/i.test(value)
        ? fallback : value;
}

function summary({ id, name, description, createdAt, kind, document }, current, automation) {
    const before = new Map(document.nodes.map(node => [node.id, canonical(node)]));
    let added = 0, changed = 0;
    for (const node of current.nodes) {
        if (!before.has(node.id)) added++;
        else if (before.get(node.id) !== canonical(node)) changed++;
        before.delete(node.id);
    }
    return {
        id, createdAt, kind,
        name: automation ? publicLabel(name, '工作流快照') : name,
        description: automation ? publicLabel(description) : description,
        summary: {
            nodeCount: document.nodes.length, connectionCount: document.connections.length,
            groupCount: document.groups.length, noteCount: document.notes.length,
            resultCount: document.nodes.reduce((sum, node) => sum + (node.type === 'ImageImport' ? 0
                : (node.mediaAssetKeys || node.data?.mediaAssetKeys || []).length), 0)
        },
        diff: { added, removed: before.size, changed }
    };
}

function label(value, max, optional = false) {
    if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) {
        throw new Error('请输入有效的快照名称或备注。');
    }
    return value.trim();
}

// One workflow's archive is independent of its autosaved graph. Each record
// owns only stable IDs, and pruning/removal commits with those references.
export function createWebSnapshots({ transact, read, access, derive }) {
    async function request(action, args, workflowId) {
        if (!workflowId) throw new Error('请先命名并保存工作流。');
        const automation = ['list_snapshots', 'create_snapshot', 'derive_snapshot'].includes(action);
        const method = automation ? action.split('_')[0] : action;
        const graph = args.document && canvasDocument(args.document);
        if (graph && args.document.workflowId !== workflowId) throw new Error('工作流已切换。');
        if (['create', 'list', 'protect'].includes(method) && !graph) throw new Error('无效的画布文档。');
        const currentHash = graph && await hash(graph);
        const view = method === 'list' || method === 'get';
        const result = await transact(view ? 'readonly' : 'readwrite', async (catalogue, store) => {
            const entry = catalogue.entries.find(row => row.workflowId === workflowId);
            if (!entry) throw new Error('请先保存工作流，再操作快照。');
            if (!view) await access.guardWrite(store, entry, catalogue.storageEpoch);
            const archive = await read(store, key(workflowId));
            if (archive !== undefined && (archive?.version !== 1 || !Array.isArray(archive.records))) {
                throw new Error('快照损坏或版本过新，已停止写入。');
            }
            const records = archive?.records || [];
            const item = records.find(row => row.id === args.snapshotId);
            if ((args.snapshotId !== undefined || !['create', 'list'].includes(method)) && !item) {
                throw new Error('找不到工作流快照。');
            }
            if (method === 'get') return { document: canvasDocument(item.document), hash: item.hash };
            if (method === 'list') {
                const { offset = 0, limit = 20 } = args;
                if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
                    throw new Error('分页参数无效。');
                }
                const rows = item ? [item] : records;
                const page = automation ? rows.slice(offset, offset + limit) : rows;
                return {
                    snapshots: page.map(row => summary(row, graph, automation)),
                    total: rows.length, currentHash, nextOffset: offset + page.length < rows.length ? offset + page.length : null,
                    manualLimitReached: records.filter(row => row.kind === 'manual').length >= 50
                };
            }
            if (method === 'derive') {
                const name = label(args.name, 120);
                if (/[\\/:*?"<>|]/.test(name)) throw new Error('副本名称无效。');
                return derive(catalogue, store, name, canvasDocument(item.document));
            }
            let created;
            if (method === 'create' || method === 'protect') {
                const automatic = method === 'protect';
                if (automatic && args.expectedHash !== undefined && currentHash !== args.expectedHash) {
                    throw new Error('画布内容已变化，请重新查看快照差异。');
                }
                if (automatic && [item.hash, records[0]?.hash].includes(currentHash)) return;
                const assetKeys = [...new Set(graph.nodes.flatMap(getSnapshotMediaKeys))];
                for (const asset of assetKeys) {
                    if ((await read(store, asset))?.version !== 1) throw new Error('找不到快照引用的媒体，请先恢复素材。');
                }
                const snapshot = {
                    id: crypto.randomUUID().replaceAll('-', ''), createdAt: Date.now(),
                    kind: automatic ? 'auto_safety' : 'manual',
                    name: automatic ? new Date().toLocaleString() : label(args.name, 80),
                    description: label(args.description ?? '', 500, true),
                    document: graph, hash: currentHash, assetKeys
                };
                records.unshift(snapshot);
                created = summary(snapshot, graph, automation);
            } else if (method === 'update') {
                if (args.name !== undefined) item.name = label(args.name, 80);
                if (args.description !== undefined) item.description = label(args.description, 500, true);
                if (args.kind === 'manual') item.kind = 'manual';
            } else if (method === 'delete') records.splice(records.indexOf(item), 1);
            else throw new Error('未知的快照操作。');
            let count = 0;
            const kept = records.filter(row => row.kind !== 'auto_safety' || ++count <= 5);
            store.put({ version: 1, records: kept }, key(workflowId));
            return created;
        });
        if (method === 'get') {
            if (await hash(result.document) !== result.hash) throw new Error('快照损坏，已停止恢复。');
            return { document: result.document };
        }
        return result;
    }
    return { request, remove: (store, id) => store.delete(key(id)) };
}
