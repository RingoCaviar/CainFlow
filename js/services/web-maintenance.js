// Hold a shared lock for the editor's lifetime. Serialize attempts to upgrade it
// so two editors can never both temporarily release their reader locks.
const editorLock = id => 'cainflow:' + id + ':editor';
let releaseEditor;
export function enterSite(siteId) {
    if (!navigator.locks) return;
    return new Promise((resolve, reject) => {
        const held = navigator.locks.request(editorLock(siteId), { mode: 'shared' }, () => new Promise(release => {
            releaseEditor = () => { release(); return held; };
            resolve();
        }));
        held.catch(reject);
    });
}

export async function withExclusiveSite(siteId, action) {
    if (!navigator.locks) throw new Error('浏览器无法确认其他标签页是否正在使用数据，请使用支持 Web Locks 的浏览器。');
    return navigator.locks.request(editorLock(siteId) + ':maintenance', { ifAvailable: true }, async gate => {
        if (!gate) throw new Error('其他标签页正在维护数据。');
        await releaseEditor?.();
        try {
            return await navigator.locks.request(editorLock(siteId), { ifAvailable: true }, lock => {
                if (!lock) throw new Error('请保存并关闭本站其他标签页后重试。');
                return action();
            });
        } finally {
            await enterSite(siteId);
        }
    });
}

// Persistent owners only. External file references are reauthorised separately.
export function* managedMediaReferences(key, row) {
    if (key.startsWith('media-owners:')) {
        for (const owner of row.owners) {
            for (const asset of owner.assetKeys) yield { asset, workflowId: key.slice('media-owners:'.length) };
        }
    } else if (key.startsWith('snapshots:')) {
        for (const snapshot of row.records) {
            if (!Array.isArray(snapshot.assetKeys)) throw new Error('快照素材列表无效');
            for (const asset of snapshot.assetKeys) yield { asset, workflowId: key.slice('snapshots:'.length), snapshot };
        }
    } else if (key === 'asset-kit') {
        for (const item of row.value) {
            if (!item.reference) yield { asset: item.assetKey, item };
        }
    }
}

export function listCachedMedia(documents, { checkReferences = false } = {}) {
    return new Promise((resolve, reject) => {
        const tx = documents.openTransaction('readonly');
        const rows = new Map();
        const store = tx.objectStore('documents');
        const mediaKey = /^media:[a-f0-9]{64}$/;
        // Look for missing indexes only on explicit repair, not on each usage refresh.
        if (checkReferences) {
            function collect(range) {
                const request = store.openCursor(range);
                request.onsuccess = () => {
                    const ref = request.result;
                    if (!ref) return;
                    if (ref.value?.version === 1) {
                        for (const { asset: key } of managedMediaReferences(ref.key, ref.value)) {
                            if (mediaKey.test(key) && !rows.has(key)) rows.set(key, { key, size: 0 });
                        }
                    }
                    ref.continue();
                };
            }
            const prefix = name => IDBKeyRange.bound(name, name + '\uffff');
            collect(prefix('media-owners:'));
            collect(prefix('snapshots:'));
            collect('asset-kit');
        }
        const cursor = store.openCursor(IDBKeyRange.bound('media:', 'media:\uffff'));
        cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            if (mediaKey.test(row.key) && row.value?.version === 1) {
                rows.set(row.key, { key: row.key, size: row.value.size, inline: !!row.value.blob });
            }
            row.continue();
        };
        tx.oncomplete = () => resolve([...rows.values()]);
        tx.onabort = () => reject(tx.error);
    });
}

function deleteDatabase(name) {
    return new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
}

export async function clearSiteGrants(siteId) {
    for (const suffix of [':handles', ':credentials']) await deleteDatabase('cainflow:' + siteId + suffix);
}

// Only touch this app's private storage. Never traverse user-selected directories.
export async function resetSite(documents) {
    const { siteId } = documents;
    const prefix = 'cainflow:' + siteId;
    const root = await navigator.storage.getDirectory?.();
    documents.close();
    await clearSiteGrants(siteId);
    await deleteDatabase(prefix);
    localStorage.removeItem(prefix + ':appearance');
    if (root) {
        try { await root.removeEntry('cainflow-' + siteId, { recursive: true }); }
        catch (error) { if (error.name !== 'NotFoundError') throw error; }
    }
}

export async function quotaStatus() {
    const { usage, quota } = await navigator.storage.estimate?.().catch(() => ({})) || {};
    if (!quota || !Number.isFinite(usage)) return {};
    const remaining = Math.max(0, quota - usage);
    return { remaining, low: usage >= quota * 0.9 };
}
