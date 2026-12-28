// Browser capabilities stay outside the document store, project ZIPs and backups.
// Each transaction releases its connection so a site reset can remove all grants.
async function access(mode, operation) {
    const site = globalThis.__cainflowRuntime?.siteId;
    if (!site) throw new Error('当前站点不可用');
    const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('cainflow:' + site + ':handles', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('handles');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => resolve(open.result);
    });
    db.onversionchange = () => db.close();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction('handles', mode);
            const request = operation(tx.objectStore('handles'));
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => resolve(request.result);
        });
    } finally {
        db.close();
    }
}

export const readHandle = key => access('readonly', store => store.get(key));
export const writeHandle = (key, value) => access('readwrite', store =>
    value == null ? store.delete(key) : store.put(value, key));

const permission = { mode: 'readwrite' };
const destination = 'generation-directory';
export const getExportDirectory = () => readHandle(destination);
export const clearExportDirectory = () => writeHandle(destination, null);

export async function setExportDirectory(directory) {
    if (directory.kind !== 'directory' || await directory.requestPermission(permission) !== 'granted') {
        throw new Error('未获写入权限');
    }
    await writeHandle(destination, directory);
}

export async function exportGeneration(filename, blob) {
    const directory = await getExportDirectory();
    if (!directory) return;
    // Never trigger a permission prompt during a background run.
    if (await directory.queryPermission(permission) !== 'granted') throw new Error('需要重新授权');
    try {
        await directory.getFileHandle(filename);
        throw new Error('文件已存在');
    } catch (error) {
        if (error.name !== 'NotFoundError') throw error;
    }
    const handle = await directory.getFileHandle(filename, { create: true });
    const writer = await handle.createWritable();
    try {
        await writer.write(blob);
        await writer.close();
    } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
    }
}
