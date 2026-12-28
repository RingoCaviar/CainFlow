// Storage identity belongs to the site, never to an asset version or URL path.
const databaseVersion = 1;
const appearanceKey = siteId => `cainflow:${siteId}:appearance`;

// OPFS presence alone does not guarantee writable originals (private mode, quota).
export async function openOriginalsDirectory(siteId, { readOnly = false } = {}) {
    try {
        const root = await navigator.storage.getDirectory();
        const site = await root.getDirectoryHandle(`cainflow-${siteId}`, { create: !readOnly });
        const directory = await site.getDirectoryHandle('originals', { create: !readOnly });
        if (readOnly) return directory;
        const probe = '.probe-' + crypto.randomUUID();
        const file = await directory.getFileHandle(probe, { create: true });
        try {
            const writer = await file.createWritable();
            try {
                await writer.write(probe);
                await writer.close();
            } catch (error) {
                await writer.abort().catch(() => {});
                throw error;
            }
            return await (await file.getFile()).text() === probe ? directory : null;
        } finally {
            await directory.removeEntry(probe);
        }
    } catch {
        return null;
    }
}

function documentError(error) {
    if (error.name === 'QuotaExceededError') {
        return new Error('浏览器存储空间不足。请释放磁盘空间，保留此页面等待自动重试。', { cause: error });
    }
    if (error.name === 'SecurityError' || error.name === 'NotAllowedError') {
        return new Error('浏览器拒绝访问站点存储，请允许此站点保存数据后重试。', { cause: error });
    }
    if (error.name === 'VersionError') {
        return new Error('浏览器中的数据版本过新，请使用新版站点打开。', { cause: error });
    }
    if (error.name === 'AbortError') {
        return new Error('站点存储操作中断，请重试。', { cause: error });
    }
    return error;
}

export function applyWebAppearance(siteId) {
    try {
        const appearance = JSON.parse(localStorage.getItem(appearanceKey(siteId)));
        if (typeof appearance?.themeId !== 'string') return;
        document.documentElement.dataset.appTheme = appearance.themeId;
        document.documentElement.classList.toggle('animations-disabled', appearance.globalAnimationEnabled === false);
    } catch { /* The authoritative settings load with the session. */ }
}

export function validateRecord(name, record) {
    if (record === undefined) return { value: null, updatedAt: 0 };
    if (record?.version !== 1 || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 1
        || record.value === undefined) throw new Error('网页文档格式无效或版本过新');
    const { value } = record;
    if (name === 'session' && (!Array.isArray(value?.nodes) || !Array.isArray(value.connections)
        || !value.canvas || value.nodes.some(node => !node?.id || !node.type)
        || value.connections.some(link => !link?.from?.nodeId || !link.to?.nodeId))) {
        throw new Error('网页草稿损坏，已停止写入');
    }
    return record;
}

export async function openWebDocuments(siteId, { onBlocked, onUpgradeRequested } = {}) {
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(`cainflow:${siteId}`, databaseVersion);
        request.onupgradeneeded = event => {
            // Run future migrations in this atomic upgrade transaction.
            if (event.oldVersion === 0) request.result.createObjectStore('documents');
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => onBlocked?.();
        request.onsuccess = () => resolve(request.result);
    }).catch(error => { throw documentError(error); });
    db.onversionchange = event => {
        // Keep the editor writable until the user has saved and closed it.
        // Auxiliary readers without an editor can release their connection now.
        if (event.newVersion !== null && onUpgradeRequested) onUpgradeRequested();
        else db.close();
    };

    // Resolve only after commit, including when quota checks fail after put().
    function access(name, update) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction('documents', update ? 'readwrite' : 'readonly');
            const store = tx.objectStore('documents');
            const request = store.get(name);
            let result;
            tx.onabort = () => reject(tx.error || new Error('网页文档事务中止'));
            tx.oncomplete = () => resolve(result);
            request.onsuccess = async () => {
                try {
                    const current = validateRecord(name, request.result);
                    result = update ? await update(current, store) : current;
                } catch (error) {
                    tx.abort();
                    reject(error);
                }
            };
        }).catch(error => { throw documentError(error); });
    }

    let closed = false;
    return {
        siteId,
        get closed() { return closed; },
        close() { closed = true; db.close(); },
        openTransaction: mode => db.transaction('documents', mode),
        read: name => access(name),
        async write(name, value, { expectedUpdatedAt, isCurrent, stage }) {
            const saved = await access(name, async (current, store) => {
                if (!isCurrent()) throw new Error('请求所属会话已变化');
                if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) return false;
                if (stage && !await stage(store)) return true;
                const next = { value, updatedAt: current.updatedAt + 1, version: 1 };
                store.put(validateRecord(name, next), name);
                return true;
            });
            if (saved && name === 'ui_bootstrap') {
                try {
                    localStorage.setItem(appearanceKey(siteId), JSON.stringify({
                        themeId: value.themeId,
                        globalAnimationEnabled: value.globalAnimationEnabled !== false
                    }));
                } catch { /* A missing first-paint hint must not invalidate a committed save. */ }
            }
            return saved;
        }
    };
}
