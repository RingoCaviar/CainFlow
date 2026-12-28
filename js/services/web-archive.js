import { collectWorkflowMediaOwnerLists } from '../features/media/workflow-media-ownership-commit.js';
import { readWorkflowJson, shareWorkflowJson } from '../features/workflow/workflow-json.js';
import { readJsonEntry, jsonEntry } from '../features/settings/config-archive.js';

export async function digest(blob) {
    const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

export function createWebArchive({ documents, workflowServices, media, historyDirectory }) {
    async function collect(entries) {
        const names = await workflowServices.fetchWorkflows();
        if (!names) throw new Error('读取工作流目录失败');
        const assets = new Map();
        const workflows = [];
        for (const name of names) {
            const graph = await workflowServices.loadWorkflowFromFile(name);
            if (graph?.ok === false) throw new Error(graph.message);
            const data = shareWorkflowJson(graph);
            workflows.push({ name, data });
            for (const { assetKeys } of collectWorkflowMediaOwnerLists(data)) {
                for (const key of assetKeys) {
                    if (assets.has(key)) continue;
                    const blob = await media.getImageAssetBlob(key);
                    if (!blob) throw new Error('工作流缺少媒体副本，请重新选择原件后重试');
                    entries.push({ path: 'media/' + key.slice(6), bytes: new Uint8Array(await blob.arrayBuffer()) });
                    assets.set(key, blob.type);
                }
            }
        }
        entries.push(jsonEntry('media/index.json', [...assets]));
        return workflows;
    }

    async function importBatch(entries, workflows, replace) {
        const mediaIndex = readJsonEntry(entries, 'media/index.json') ?? [];
        const assets = new Map();
        for (const [key, type] of mediaIndex) {
            if (!/^media:[a-f0-9]{64}$/.test(key) || !/^(image|video)\//.test(type)) throw new Error('媒体索引无效');
            const bytes = entries.get('media/' + key.slice(6));
            const blob = new Blob([bytes], { type });
            if (!bytes?.length || 'media:' + await digest(blob) !== key) throw new Error('工作流媒体副本损坏');
            assets.set(key, blob);
        }
        const safe = workflows.map(({ name, data }) => {
            const clean = readWorkflowJson(JSON.stringify(data));
            clean.canvas ||= { x: 0, y: 0, zoom: 1 };
            return { name, data: clean };
        });
        return workflowServices.importWorkflows(safe, assets, replace);
    }

    async function backup(file, confirm) {
        const { transferWebBackup } = await import('./web-backup.js');
        return transferWebBackup({ file, confirm, documents, media, historyDirectory });
    }
    return { collect, importBatch, backup };
}
