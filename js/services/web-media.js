import { collectWorkflowMediaOwnerLists } from '../features/media/workflow-media-ownership-commit.js';
import { createWebUndo } from './web-undo.js';

const intentPrefix = 'media-intent:';
const ownersKey = id => 'media-owners:' + id;
const temporaryKey = (type, id) => 'media-protection:' + JSON.stringify([type, id]);
const sameOwner = (a, b) => a.ownerType === b.ownerType && a.ownerId === b.ownerId;
const sameKeys = (a, b) => a.length === b.length && a.every((key, i) => b[i] === key);
const validKey = key => /^media:[a-f0-9]{64}$/.test(key);

async function identity(blob) {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return 'media:' + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

async function asBlob(value) {
    if (value instanceof Blob) return value;
    if (typeof value !== 'string' || !/^data:(image|video)\//i.test(value)) throw new Error('无效的媒体副本');
    return (await fetch(value)).blob();
}

export async function cacheDirectory(siteId) {
    if (!navigator.storage?.getDirectory) return null;
    try {
        const root = await navigator.storage.getDirectory();
        const site = await root.getDirectoryHandle('cainflow-' + siteId, { create: true });
        return await site.getDirectoryHandle('cache', { create: true });
    } catch (error) {
        if (['SecurityError', 'NotAllowedError', 'NotSupportedError'].includes(error.name)) return null;
        throw error;
    }
}

function validate(record) {
    if (record !== undefined && record?.version !== 1) throw new Error('媒体记录损坏或版本过新');
    return record;
}

// All mutations take the same IndexedDB transaction as the workflow catalogue.
// File I/O happens outside it, between intent registration and publication.
export function createWebMedia({ siteId, inspect, transact, read }) {
    const undo = createWebUndo(siteId);
    const write = action => transact('readwrite', action);
    const lookup = (store, key) => read(store, key).then(validate);
    const withWriter = (id, recover, action) => {
        if (!navigator.locks) return action();
        return navigator.locks.request('cainflow:' + siteId + ':' + id, { ifAvailable: recover },
            lock => lock ? action() : undefined);
    };

    async function recover() {
        const pending = await inspect((_, store) => new Promise((resolve, reject) => {
            const request = store.getAllKeys(IDBKeyRange.bound(intentPrefix, intentPrefix + '\uffff'));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        }));
        for (const id of pending) {
            await withWriter(id, true, () => write(async (_, store) => {
                const intent = await lookup(store, id);
                if (!intent || (!navigator.locks && Date.now() - intent.created < 60000)) return;
                // An interrupted copy has no confirmed consumer. Keep the file
                // for inspection, never revive a cancelled owner or collect it.
                store.put(intent, 'quarantine:' + id);
                store.delete(id);
            }));
        }
    }

    async function getImageAssetBlob(key) {
        if (!validKey(key)) return null;
        const record = await inspect((_, store) => lookup(store, key));
        if (!record) return null;
        let file = record.blob;
        if (record.path) {
            const directory = await cacheDirectory(siteId);
            if (!directory) return null;
            try {
                file = await (await directory.getFileHandle(record.path)).getFile();
            } catch (error) {
                if (error.name === 'NotFoundError') return null;
                throw error;
            }
        }
        if (!file || file.size !== record.size || await identity(file) !== key) return null;
        return file.slice(0, file.size, record.mime_type);
    }

    async function getImageAsset(key) {
        const blob = await getImageAssetBlob(key);
        if (!blob || !blob.type.startsWith('image/')) return null;
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    }

    async function protect(store, type, id, keys) {
        // Forwarded previews also use the workflow-node label. Keep these
        // transient protections entirely separate from the document index.
        if (!type || !id) throw new Error('媒体副本缺少归属');
        const key = temporaryKey(type, id);
        const existing = await lookup(store, key);
        store.put({ version: 1, assetKeys: [...new Set([...(existing?.assetKeys || []), ...keys])] }, key);
    }

    async function materialize(values, type, id, isCurrent = () => true) {
        const assets = [];
        const unique = new Map();
        for (const value of values) {
            const blob = await asBlob(value);
            if (!blob.size || !/^(image|video)\//.test(blob.type)) throw new Error('请选择图片或视频');
            const asset_key = await identity(blob);
            assets.push({ asset_key, mime_type: blob.type, size: blob.size });
            unique.set(asset_key, blob);
        }
        if (!assets.length || !isCurrent()) return [];
        const operation = intentPrefix + crypto.randomUUID();
        return withWriter(operation, false, async () => {
            const directory = await cacheDirectory(siteId);
            const next = [];
            for (const [key, blob] of unique) {
                if (await getImageAssetBlob(key)) continue;
                next.push({ key, size: blob.size, mime_type: blob.type, path: directory ? crypto.randomUUID() : '' });
            }
            await write((_, store) => store.add({ version: 1, created: Date.now(), next, type, id }, operation));
            for (const { key, path } of next) {
                if (!directory) continue;
                const file = await directory.getFileHandle(path, { create: true });
                const writer = await file.createWritable();
                try {
                    await writer.write(unique.get(key));
                    await writer.close();
                } catch (error) {
                    await writer.abort().catch(() => {});
                    throw error;
                }
                if (await identity(await file.getFile()) !== key) throw new Error('媒体副本校验失败');
            }
            return write(async (_, store) => {
                const intent = await lookup(store, operation);
                if (!intent || !isCurrent()) throw new Error('媒体写入已中止');
                for (const { key, ...item } of next) {
                    const prior = await lookup(store, key);
                    if (prior?.path && !directory) throw new Error('请先恢复站点存储权限');
                    if (prior?.path) store.put(prior, 'quarantine:replaced:' + prior.path);
                    if (!directory) item.blob = unique.get(key);
                    store.put({ ...item, version: 1 }, key);
                }
                for (const key of unique.keys()) {
                    if (!await lookup(store, key)) throw new Error('媒体索引已变化');
                }
                await protect(store, type, id, [...unique.keys()]);
                store.delete(operation);
                return assets;
            });
        });
    }

    async function saveWorkflowNodeMediaAssets(values, workflowId, nodeId, operationId, options = {}) {
        const operation = operationId || crypto.randomUUID();
        const owner = JSON.stringify([workflowId, nodeId, operation]);
        const assets = await materialize(values, 'workflow-operation', owner, options.isCurrent);
        return assets.map(asset => ({ ...asset, mediaOperationId: operation, mediaTemporaryOwnerId: owner }));
    }

    const saveOne = async (value, ...args) => (await saveWorkflowNodeMediaAssets([value], ...args))[0] || null;
    const ownerList = async (store, id) => (await lookup(store, ownersKey(id)))?.owners || [];
    const listMediaOwnerReferenceLists = id => inspect((_, store) => ownerList(store, id));
    const getMediaOwnerReferenceList = async (id, ownerType, ownerId) =>
        (await listMediaOwnerReferenceLists(id)).find(owner => sameOwner(owner, { ownerType, ownerId }));

    // Publish the ordered lists alongside the graph. The shared committer
    // subsequently verifies this exact receipt before releasing operations.
    async function publish(store, graph) {
        const { workflowId, mediaOwnershipRevision: documentRevision, mediaOwnershipStorageEpoch: storageEpoch } = graph;
        const previous = await ownerList(store, workflowId);
        const owners = collectWorkflowMediaOwnerLists(graph).map(owner => ({
            ...owner, documentRevision, storageEpoch,
            generation: (previous.find(row => sameOwner(row, owner))?.generation || 0) + 1
        }));
        for (const key of new Set(owners.flatMap(row => row.assetKeys))) {
            if (!validKey(key) || !await lookup(store, key)) throw new Error('缺少媒体副本，请重新选择文件');
        }
        store.put({ version: 1, owners }, ownersKey(workflowId));
    }

    function removeMediaReference(type, id, assetKey, guard) {
        return write(async ({ storageEpoch, entries }, store) => {
            if (guard && (guard.storageEpoch !== storageEpoch || !entries.some(row =>
                row.workflowId === guard.workflowId && row.revision === guard.documentRevision))) return false;
            const key = temporaryKey(type, id);
            const record = await lookup(store, key);
            if (!record) return true;
            record.assetKeys = record.assetKeys.filter(item => item !== assetKey);
            if (record.assetKeys.length) store.put(record, key);
            else store.delete(key);
            return true;
        });
    }

    // Explicit, one-asset cleanup only. Never sweep the file system. A draft,
    // interrupted write, snapshot or any other consumer vetoes deletion in
    // the same transaction as the index removal. Retain uncertain files.
    async function removeUnusedMediaAsset(key) {
        if (!validKey(key)) return false;
        return undo.whenUnprotected(key, async () => {
            const directory = await cacheDirectory(siteId);
            const removed = await write(async (_, store) => {
                const asset = await lookup(store, key);
                if (!asset || (asset.path && (!directory || !/^[a-f0-9-]{36}$/.test(asset.path)))) return;
                const retained = await new Promise((resolve, reject) => {
                    const cursor = store.openCursor();
                    cursor.onerror = () => reject(cursor.error);
                    cursor.onsuccess = () => {
                        const row = cursor.result;
                        if (!row) return resolve(false);
                        // A future document format may use a different index.
                        // Never interpret unrecognised records as proof of non-use.
                        try {
                            if (row.key !== key && !String(row.key).startsWith('editor:')
                                && (row.value?.version !== 1 || JSON.stringify(row.value).includes(key)
                                || (asset.path && row.value?.path === asset.path))) return resolve(true);
                        } catch { return resolve(true); }
                        row.continue();
                    };
                });
                if (retained) return;
                store.delete(key);
                return asset;
            });
            if (!removed) return false;
            // Published paths are unique and never reused, even for reimports.
            if (removed.path) await directory.removeEntry(removed.path);
            return true;
        });
    }

    // Move a verified fallback Blob to the private file store, or replace a lost
    // copy from user input. Publish only after the new file verifies byte-for-byte.
    async function restoreCacheFile(key, supplied) {
        if (!validKey(key)) return false;
        const prior = await inspect((_, store) => lookup(store, key));
        if (!supplied && !prior?.blob) return false;
        const blob = supplied || prior.blob;
        if (prior ? blob.size !== prior.size : !/^(image|video)\//.test(blob.type)) return false;
        if (await identity(blob) !== key) return false;
        const directory = await cacheDirectory(siteId);
        if (!directory && !supplied) return false;
        const path = directory ? crypto.randomUUID() : '';
        let published = false;
        try {
            if (directory) {
                const handle = await directory.getFileHandle(path, { create: true });
                const writer = await handle.createWritable();
                try { await writer.write(blob); await writer.close(); }
                catch (error) { await writer.abort().catch(() => {}); throw error; }
                if (await identity(await handle.getFile()) !== key) throw new Error('迁移副本校验失败');
            }
            published = await write(async (_, store) => {
                const current = await lookup(store, key);
                if (current?.path !== prior?.path || current?.size !== prior?.size) return false;
                const next = { version: 1, key, size: blob.size, mime_type: blob.type, ...current, path };
                if (path) delete next.blob;
                else next.blob = blob;
                store.put(next, key);
                return true;
            });
            return published;
        } finally {
            if (path && !published) await directory.removeEntry(path).catch(() => {});
        }
    }

    const media = {
        restoreCacheFile,
        undoProtection: undo.protection, removeUnusedMediaAsset,
        recover, getImageAssetBlob, getImageAsset,
        getImageAssetList: async key => [await getImageAsset(key)].filter(Boolean),
        mediaAssetExists: async key => !!await getImageAssetBlob(key),
        saveWorkflowNodeMediaAsset: saveOne, saveWorkflowImportMediaAsset: saveOne, saveWorkflowNodeMediaAssets,
        putMediaAsset: async (value, type, id) => (await materialize([value], type, id))[0],
        referenceMediaAsset: (type, id, key) => write(async (_, store) => {
            if (!validKey(key) || !await lookup(store, key)) return false;
            await protect(store, type, id, [key]);
            return true;
        }),
        removeMediaReference,
        cancelWorkflowNodeMediaOperation: (workflowId, nodeId, operationId) => write((_, store) => {
            store.delete(temporaryKey('workflow-operation', JSON.stringify([workflowId, nodeId, operationId])));
            return true;
        }),
        releaseWorkflowNodeMediaAssets: async items => (await Promise.all(items.map(item =>
            item.mediaTemporaryOwnerId ? removeMediaReference('workflow-operation', item.mediaTemporaryOwnerId, item.asset_key) : true
        ))).every(Boolean),
        releaseWorkflowMediaAssets: id => inspect(({ entries }) => !entries.some(entry => entry.workflowId === id)),
        getStorageSafetyStatus: () => inspect(({ storageEpoch }) => ({ storageEpoch })),
        getMediaOwnerReferenceList, listMediaOwnerReferenceLists,
        recordMediaWorkflowRevision: (id, revision, epoch, owners) => inspect(async ({ storageEpoch, entries }, store) => {
            if (storageEpoch !== epoch || !entries.some(entry => entry.workflowId === id && entry.revision === revision)) return false;
            const current = await ownerList(store, id);
            // A pre-media workflow may have empty import nodes and no index.
            if (!current.length && owners.every(owner => !owner.assetKeys.length)) return true;
            return current.length === owners.length && owners.every(owner => current.some(row =>
                sameOwner(owner, row) && row.documentRevision === revision && sameKeys(row.assetKeys, owner.assetKeys)));
        }),
        async replaceMediaOwnerReferenceList(request) {
            const { workflowId, ownerType, ownerId, storageEpoch, documentRevision, expectedGeneration, nextAssetKeys } = request;
            const row = await getMediaOwnerReferenceList(workflowId, ownerType, ownerId);
            if (!row && !nextAssetKeys.length && !expectedGeneration &&
                await media.recordMediaWorkflowRevision(workflowId, documentRevision, storageEpoch, [])) {
                return { status: 'already-committed' };
            }
            return row && row.storageEpoch === storageEpoch && row.documentRevision === documentRevision &&
                row.generation === expectedGeneration + 1 && sameKeys(row.assetKeys, nextAssetKeys)
                ? { status: 'already-committed' } : { status: 'conflict' };
        }
    };
    return { media, publish, remove: (store, id) => store.delete(ownersKey(id)) };
}
