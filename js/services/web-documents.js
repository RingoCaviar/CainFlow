// Storage identity belongs to the site, never to an asset version or URL path.
const appearanceKey = siteId => `cainflow:${siteId}:appearance`;

export function applyWebAppearance(siteId) {
    try {
        const appearance = JSON.parse(localStorage.getItem(appearanceKey(siteId)));
        if (typeof appearance?.themeId !== 'string') return;
        document.documentElement.dataset.appTheme = appearance.themeId;
        document.documentElement.classList.toggle('animations-disabled', appearance.globalAnimationEnabled === false);
    } catch { /* The authoritative settings load with the session. */ }
}

function validateRecord(name, record) {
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

export async function openWebDocuments(siteId) {
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(`cainflow:${siteId}`, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('documents');
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('请关闭其他使用此站点的标签页后重试'));
        request.onsuccess = () => resolve(request.result);
    });
    db.onversionchange = () => db.close();

    // Resolve only after commit, including when quota checks fail after put().
    function access(name, update) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction('documents', update ? 'readwrite' : 'readonly');
            const store = tx.objectStore('documents');
            const request = store.get(name);
            let result;
            tx.onabort = () => reject(tx.error || new Error('网页文档事务中止'));
            tx.oncomplete = () => resolve(result);
            request.onsuccess = () => {
                try {
                    const current = validateRecord(name, request.result);
                    result = update ? update(current, store) : current;
                } catch (error) {
                    tx.abort();
                    reject(error);
                }
            };
        });
    }

    return {
        read: name => access(name),
        async write(name, value, { expectedUpdatedAt, isCurrent }) {
            const saved = await access(name, (current, store) => {
                if (!isCurrent()) throw new Error('请求所属会话已变化');
                if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) return false;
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
