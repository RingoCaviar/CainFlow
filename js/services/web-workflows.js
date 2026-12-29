// Keep paths in a small catalogue. Moving a folder never rewrites its graphs.
import { collectWorkflowMediaOwnerLists } from '../features/media/workflow-media-ownership-commit.js';
import { createWebWorkflowAccess } from './web-workflow-access.js';
import { createWebMedia } from './web-media.js';
import { createWebSnapshots } from './web-snapshots.js';

const catalogueKey = 'workflow-catalogue';
const graphKey = id => 'workflow:' + id;
const baseName = path => path.split('/').at(-1).toLowerCase();
const isChild = (path, parent) => path.startsWith(parent + '/');

function requireState(valid, message, status = 409) {
    if (!valid) throw Object.assign(new Error(message), { status });
}

export function checkCatalogue(catalogue) {
    const { version, storageEpoch, folders, entries } = catalogue;
    requireState(version === 1 && typeof storageEpoch === 'string' && storageEpoch && Array.isArray(folders) && Array.isArray(entries),
        '工作流目录损坏或版本过新', 422);
    const names = new Set();
    const ids = new Set();
    const paths = new Set(folders);
    requireState(paths.size === folders.length && folders.every(path => typeof path === 'string' && path),
        '工作流文件夹异常', 422);
    for (const { name, workflowId, revision } of entries) {
        requireState(typeof name === 'string' && name && workflowId && Number.isSafeInteger(revision) && revision > 0,
            '工作流记录损坏', 422);
        requireState(!ids.has(workflowId) && !names.has(baseName(name)), '同名工作流已存在');
        requireState(!name.includes('/') || paths.has(name.slice(0, name.lastIndexOf('/'))), '目标文件夹不存在');
        names.add(baseName(name));
        ids.add(workflowId);
    }
}

function read(store, key) {
    return new Promise((resolve, reject) => {
        const request = store.get(key);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}

async function readGraph(store, entry, storageEpoch) {
    requireState(entry, '找不到该工作流', 404);
    const record = await read(store, graphKey(entry.workflowId));
    requireState(record?.version === 1, '工作流损坏或版本过新，已停止读写', 422);
    checkGraph(record.value, entry, storageEpoch);
    return record.value;
}

export function checkGraph(graph, entry, storageEpoch) {
    requireState(graph?.workflowId === entry.workflowId
        && graph.mediaOwnershipRevision === entry.revision && graph.mediaOwnershipStorageEpoch === storageEpoch
        && graph.canvas && Array.isArray(graph.nodes) && graph.nodes.every(node => node?.id && node.type)
        && Array.isArray(graph.connections) && graph.connections.every(link => link?.from?.nodeId && link.to?.nodeId),
        '工作流损坏或版本过新，已停止读写', 422);
}

export function createWebWorkflows(documents) {
    const { openTransaction } = documents;
    const initialEpoch = crypto.randomUUID();
    // The transaction remains active only across IndexedDB requests. Never wait
    // for UI or network work here. A successful put is not yet a durable commit.
    async function transact(mode, action) {
        const tx = openTransaction(mode);
        const store = tx.objectStore('documents');
        const committed = new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error || new Error('工作流事务已中止'));
        });
        try {
            const saved = await read(store, catalogueKey);
            const catalogue = saved === undefined
                ? { version: 1, storageEpoch: initialEpoch, folders: [], entries: [] }
                : saved;
            checkCatalogue(catalogue);
            const result = await action(catalogue, store);
            if (mode === 'readwrite') {
                checkCatalogue(catalogue);
                store.put(catalogue, catalogueKey);
            }
            await committed;
            return result;
        } catch (error) {
            try { tx.abort(); } catch { /* Already aborted by the browser. */ }
            await committed.catch(() => {});
            throw error;
        }
    }

    const inspect = action => transact('readonly', action);
    // An aborted local transaction is a definite failure, never an unknown publication.
    const update = action => transact('readwrite', action).catch(error => ({
        ok: false, status: error.status || 503, message: error.message
    }));
    const find = (catalogue, name) => catalogue.entries.find(entry => entry.name === name);
    const fetchWorkflows = () => inspect(({ entries }) => entries.map(entry => entry.name)).catch(() => null);
    const loadWorkflowFromFile = name => inspect((catalogue, store) =>
        readGraph(store, find(catalogue, name), catalogue.storageEpoch))
        .catch(error => ({ ok: false, status: error.status || 503, message: error.message }));

    const access = createWebWorkflowAccess({ inspect, transact, read, readGraph, documents });
    const ownership = createWebMedia({ siteId: documents.siteId, inspect, transact, read });
    const { media } = ownership;

    function saveWorkflowToFile(name, data, { createOnly, expectedMediaOwnershipRevision, expectedStorageEpoch }) {
        return update(async (catalogue, store) => {
            const entry = find(catalogue, name);
            const { workflowId, mediaOwnershipRevision: revision } = data;
            requireState(expectedStorageEpoch === catalogue.storageEpoch
                && data.mediaOwnershipStorageEpoch === expectedStorageEpoch, '站点存储已变化，请重新打开');
            requireState(revision === expectedMediaOwnershipRevision + 1, '工作流版本不匹配');
            if (entry) {
                requireState(!createOnly && entry.workflowId === workflowId && entry.revision === expectedMediaOwnershipRevision,
                    '工作流已变化，请重新打开或另存为');
                await readGraph(store, entry, catalogue.storageEpoch);
                await access.guardWrite(store, entry, catalogue.storageEpoch);
                entry.revision = revision;
            } else {
                requireState(revision === 1, '工作流已移动或删除');
                catalogue.entries.push({ name, workflowId, revision });
            }
            checkGraph(data, { workflowId, revision }, catalogue.storageEpoch);
            await ownership.publish(store, data);
            const record = { version: 1, value: data };
            if (entry) store.put(record, graphKey(workflowId));
            else store.add(record, graphKey(workflowId));
            access.publish(store, data);
            return true;
        });
    }

    async function derive(catalogue, store, name, document) {
        const workflowId = crypto.randomUUID();
        const graph = { ...document, workflowId, mediaOwnershipRevision: 1,
            mediaOwnershipStorageEpoch: catalogue.storageEpoch };
        const entry = { workflowId, name, revision: 1 };
        catalogue.entries.push(entry);
        checkGraph(graph, entry, catalogue.storageEpoch);
        await ownership.publish(store, graph);
        store.add({ version: 1, value: graph }, graphKey(workflowId));
        return { workflowId, name };
    }
    const snapshots = createWebSnapshots({ transact, read, access, derive });

    // All graphs, asset references and catalogue changes commit together.
    async function importWorkflows(items, assets, replace) {
        return transact('readwrite', async (catalogue, store) => {
            if (replace) {
                for (const { workflowId } of catalogue.entries) {
                    await access.guardRemoval(store, workflowId);
                    store.delete(graphKey(workflowId));
                    ownership.remove(store, workflowId);
                    snapshots.remove(store, workflowId);
                }
                catalogue.entries = [];
                catalogue.folders = [];
            }
            for (const [key, blob] of assets) {
                if (!await read(store, key)) {
                    store.add({ version: 1, size: blob.size, mime_type: blob.type, path: '', blob }, key);
                }
            }
            const names = new Set(catalogue.entries.map(entry => baseName(entry.name)));
            const imported = [];
            for (const { name, data } of items) {
                const parts = name.split('/');
                const base = parts.pop();
                let path = '';
                for (const part of parts) {
                    path = path ? path + '/' + part : part;
                    if (!catalogue.folders.includes(path)) catalogue.folders.push(path);
                }
                let label = base;
                for (let i = 2; names.has(baseName(label)); i++) label = base + ' (' + i + ')';
                names.add(baseName(label));
                imported.push(await derive(catalogue, store, path ? path + '/' + label : label, data));
            }
            return imported;
        });
    }

    const workflowServices = {
        importWorkflows,
        snapshotRequest: snapshots.request,
        fetchWorkflows,
        fetchWorkflowEntries: () => inspect(({ entries, folders }) => ({
            workflows: entries.map(entry => entry.name), folders
        })),
        saveWorkflowToFile,
        loadWorkflowFromFile,
        async readWorkflowProtection(name) {
            const graph = await loadWorkflowFromFile(name);
            if (graph.ok === false) return null;
            return {
                workflowId: graph.workflowId, documentRevision: graph.mediaOwnershipRevision,
                storageEpoch: graph.mediaOwnershipStorageEpoch,
                protected: await media.recordMediaWorkflowRevision(graph.workflowId, graph.mediaOwnershipRevision,
                    graph.mediaOwnershipStorageEpoch, collectWorkflowMediaOwnerLists(graph))
            };
        },
        renameWorkflowFile: (name, next) => update(catalogue => {
            const entry = find(catalogue, name);
            requireState(entry, '工作流已移动或删除');
            entry.name = next;
            return true;
        }),
        deleteWorkflowFile: (name, id) => update(async (catalogue, store) => {
            const entry = find(catalogue, name);
            requireState(entry && entry.workflowId === id, '工作流已更换或移除，未执行删除。请刷新网页，核对工作流后再删除。');
            await access.guardRemoval(store, id);
            store.delete(graphKey(id));
            ownership.remove(store, id);
            snapshots.remove(store, id);
            catalogue.entries.splice(catalogue.entries.indexOf(entry), 1);
            return true;
        }),
        createWorkflowFolder: name => update(({ folders }) => {
            requireState(!folders.includes(name), '同名文件夹已存在');
            folders.push(name);
            return true;
        }),
        renameWorkflowFolder: (name, next) => update(catalogue => {
            requireState(catalogue.folders.includes(name) && !catalogue.folders.includes(next), '文件夹已变化或重名');
            const rename = path => next + path.slice(name.length);
            catalogue.folders = catalogue.folders.map(path => path === name || isChild(path, name) ? rename(path) : path);
            const moved = [];
            for (const entry of catalogue.entries.filter(entry => isChild(entry.name, name))) {
                moved.push({ old: entry.name, new: rename(entry.name) });
                entry.name = rename(entry.name);
            }
            return { moved };
        }),
        deleteWorkflowFolder: (name, { deleteContents, expectedWorkflowIds }) => update(async (catalogue, store) => {
            requireState(catalogue.folders.includes(name), '找不到文件夹');
            catalogue.folders = catalogue.folders.filter(path => path !== name && !isChild(path, name));
            const moved = [], deleted = [];
            if (deleteContents) {
                for (const entry of catalogue.entries.filter(entry => isChild(entry.name, name))) {
                    await access.guardRemoval(store, entry.workflowId);
                }
            }
            catalogue.entries = catalogue.entries.filter(entry => {
                if (!isChild(entry.name, name)) return true;
                if (deleteContents) {
                    requireState(expectedWorkflowIds?.[entry.name] === entry.workflowId, '文件夹内容已变化');
                    store.delete(graphKey(entry.workflowId));
                    ownership.remove(store, entry.workflowId);
                    snapshots.remove(store, entry.workflowId);
                    deleted.push(entry.name);
                    return false;
                }
                const next = entry.name.split('/').at(-1);
                moved.push({ old: entry.name, new: next });
                entry.name = next;
                return true;
            });
            return { moved, deleted };
        })
    };

    return { workflowServices, media, access };
}
