import {
    normalizeBlueprintRecord, mergeImportedBlueprints, parseBlueprintImportBundle, serializeBlueprintExportBundle
} from '../features/subflow-blueprints/subflow-blueprint-model.js';
import { shareWorkflowJson } from '../features/workflow/workflow-json.js';

const key = 'subflow_blueprints';

// Apply both the blueprint copy rules and the portable workflow boundary,
// including to imported extensions and data read back from older stores.
function clean(record) {
    const item = normalizeBlueprintRecord(record);
    if (!item) throw new Error('工作流片段格式无效，已停止写入');
    const { nodes, connections, groups, notes } = shareWorkflowJson(item.graph);
    item.graph = { nodes, connections, groups, notes };
    return item;
}

function find(records, id) {
    const record = records.find(item => item.id === id);
    if (!record) throw new Error('找不到工作流片段，请重新打开片段库');
    return record;
}

export function createWebBlueprintStore(documents) {
    async function read() {
        const { value, updatedAt } = await documents.read(key);
        if (updatedAt === 0) return { records: [], updatedAt };
        if (!Array.isArray(value) || value.some(item => !item?.id)) {
            throw new Error('片段库损坏，已停止写入');
        }
        return { records: value.map(clean), updatedAt };
    }

    async function change(edit) {
        const { records, updatedAt } = await read();
        const result = edit(records);
        const saved = await documents.write(key, records, {
            expectedUpdatedAt: updatedAt, isCurrent: () => true
        });
        if (!saved) throw new Error('片段库已在其他页面更新，请重试');
        return result;
    }

    function save(id, fields) {
        return change(records => {
            const old = id ? find(records, id) : null;
            const item = clean({ ...old, ...fields, id: id || crypto.randomUUID(), updatedAt: new Date().toISOString() });
            if (records.some(row => row.id !== id && row.name.toLowerCase() === item.name.toLowerCase())) {
                throw new Error('已有同名工作流片段，请修改名称后重试');
            }
            if (old) records.splice(records.indexOf(old), 1);
            records.unshift(item);
            return item;
        });
    }

    return {
        async list({ query = '', tag = '', offset = 0, limit = 50 } = {}) {
            const { records } = await read();
            const rows = records.filter(item => (!tag || item.tags.includes(tag))
                && [item.name, item.description, ...item.tags].some(label => label.toLowerCase().includes(query.toLowerCase())));
            const blueprints = rows.slice(offset, offset + limit).map(({ graph, ...summary }) => summary);
            return { blueprints, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null };
        },
        get: async id => find((await read()).records, id),
        create: fields => save(null, fields),
        update: save,
        remove: id => change(records => {
            const item = find(records, id);
            records.splice(records.indexOf(item), 1);
        }),
        async exportBundle(ids) {
            const { records } = await read();
            return serializeBlueprintExportBundle(ids ? ids.map(id => find(records, id)) : records);
        },
        importBundle(payload) {
            const incoming = parseBlueprintImportBundle(payload).map(clean);
            return change(records => {
                // Imported IDs may contain private data. Give each copy a fresh public UUID.
                for (const item of incoming) item.id = crypto.randomUUID();
                const { added, renamedCount } = mergeImportedBlueprints(records, incoming);
                records.unshift(...added);
                return { added, renamedCount };
            });
        }
    };
}
