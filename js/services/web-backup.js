import { checkCatalogue, checkGraph } from './web-workflows.js';
import { validateRecord } from './web-documents.js';
import { digest } from './web-archive.js';
import { cacheDirectory } from './web-media.js';
import { clearSiteGrants, managedMediaReferences, withExclusiveSite } from './web-maintenance.js';
import { webProviderConfiguration, clearWebModelGrants } from '../features/settings/provider-import.js';

// The manifest names logical records only. Credentials, external file handles,
// leases and temporary write intents never cross the backup boundary.
const portable = /^(?:session|viewport_state|ui_bootstrap|prompt_library|logs_state|request_statistics|notice_state|subflow_blueprints|asset-kit|workflow-catalogue|(?:snapshots|workflow|media-owners|recovery|history|media):.+)$/;
const mediaKey = /^media:[a-f0-9]{64}$/;
const original = /^[^/\\\0]+\.(?:png|jpe?g|webp|gif|avif|bmp|mp4|webm|mov|mkv)$/i;
const magic = 'CainFlow.Web.1\n';
const headerLength = magic.length + 16 + 64;
function check(valid, message = '备份损坏或版本不兼容') {
    if (!valid) throw new Error(message);
}

function redact(key, value) {
    const field = key.replace(/[-_]/g, '').toLowerCase();
    if (['__proto__', 'constructor', 'prototype'].includes(key) ||
        /^(?:proxy|modelaccess|headers|requestheaders|cookie|secret|auth|bearer|sessionkey|filehandle|directoryhandle|privatekey)$|(?:apikeys?|password|authorization|credentials?|accesstoken|refreshtoken)$/.test(field)) return;
    if (field === 'providers' && Array.isArray(value)) return value.map(webProviderConfiguration);
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
        try {
            const url = new URL(value);
            if (url.username || url.password || [...url.searchParams.keys()].some(k => /token|signature|credential|api[-_]?key|auth|^(?:key|sig)$/i.test(k))) return '';
        } catch { return ''; }
    }
    return value;
}

function snapshot(documents) {
    return new Promise((resolve, reject) => {
        const tx = documents.openTransaction('readonly');
        const store = tx.objectStore('documents');
        const keys = store.getAllKeys();
        const rows = store.getAll();
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve(new Map(keys.result.map((key, i) => [key, rows.result[i]])));
    });
}

function validate(records) {
    check(records.has('session'), '备份缺少会话');
    const session = validateRecord('session', records.get('session')).value;
    for (const field of ['providers', 'models', 'workflowTabs']) {
        check(session[field] == null || Array.isArray(session[field]));
    }
    clearWebModelGrants(session.models ?? []);
    const catalogue = records.get('workflow-catalogue');
    if (catalogue) {
        checkCatalogue(catalogue);
        for (const entry of catalogue.entries) {
            checkGraph(records.get('workflow:' + entry.workflowId)?.value, entry, catalogue.storageEpoch);
        }
    }
    for (const [key, record] of records) {
        check(typeof key === 'string' && portable.test(key) && record?.version === 1);
        if (key.startsWith('media:')) check(mediaKey.test(key) && !record.path && record.blob instanceof Blob);
        else if (key.startsWith('media-owners:')) check(Array.isArray(record.owners) && record.owners.every(owner =>
            Array.isArray(owner.assetKeys) && owner.assetKeys.every(asset => mediaKey.test(asset))));
        else if (key.startsWith('snapshots:')) check(Array.isArray(record.records));
        else if (key.startsWith('recovery:')) check(record.key === key && record.workflowId === record.data?.workflowId &&
            key === 'recovery:' + record.workflowId + ':' + record.owner);
        else if (key !== 'workflow-catalogue' && !key.startsWith('workflow:')) validateRecord(key, record);
    }
}

async function* originalsIn(directory, prefix = '') {
    for await (const [name, handle] of directory.entries()) {
        if (handle.kind === 'directory') yield* originalsIn(handle, prefix + name + '/');
        else if (original.test(name)) yield [prefix + name, handle];
    }
}

async function discardReplacedCache(siteId, replaced) {
    if (!replaced.size) return;
    const directory = await cacheDirectory(siteId).catch(() => null);
    if (!directory) return;
    for (const [path, key] of replaced) {
        try {
            const file = await (await directory.getFileHandle(path)).getFile();
            if ('media:' + await digest(file) === key) await directory.removeEntry(path);
        } catch { /* A missing or changed file is never grounds to scan other paths. */ }
    }
}

function missingMedia(records, available, unreadable = []) {
    const names = new Map(records.get('workflow-catalogue')?.entries.map(entry => [entry.workflowId, entry.name]));
    const missing = new Set();
    const sources = new Map();
    for (const [key, row] of records) {
        for (const { asset, workflowId, snapshot, item } of managedMediaReferences(key, row)) {
            check(typeof asset === 'string' && mediaKey.test(asset), '素材引用格式无效');
            if (available.has(asset)) continue;
            missing.add(asset);
            const workflow = '工作流「' + (names.get(workflowId) || workflowId) + '」';
            const source = item ? '素材夹「' + item.name + '」'
                : snapshot ? workflow + ' · 快照「' + snapshot.name + '」' : workflow;
            if (!sources.has(source)) sources.set(source, new Set());
            sources.get(source).add(asset);
        }
    }
    if (!missing.size && !unreadable.length) return null;
    const items = Array.from(sources, ([source, keys]) => source + ' 缺少 ' + keys.size + ' 个素材');
    const other = unreadable.filter(key => !missing.has(key));
    if (other.length) items.push('另有 ' + other.length + ' 个媒体副本无法读取');
    return { count: missing.size + other.length, details: { label: '查看缺失详情', items } };
}

// Slice binary payloads separately so a large history never requires a single
// array buffer containing all videos or an oversized base64 JSON string.
async function pack({ documents, media, historyDirectory, confirm }) {
    const rows = await snapshot(documents);
    const records = new Map(), files = [], blobs = [];
    const available = new Set(), unreadable = [];
    for (const [key, row] of rows) {
        if (!portable.test(key) || key.startsWith('history:')) continue;
        if (mediaKey.test(key)) {
            check(row.version === 1);
            const blob = await media.getImageAssetBlob(key);
            if (!blob) {
                unreadable.push(key);
                continue;
            }
            available.add(key);
            files.push({ key, size: blob.size, type: blob.type, hash: key.slice(6) });
            blobs.push(blob);
        } else records.set(key, row);
    }
    check(historyDirectory, '无法读取站点原件目录，已停止备份');
    for await (const [path, handle] of originalsIn(historyDirectory)) {
        const key = 'history:' + path;
        const file = await handle.getFile();
        const hash = await digest(file);
        const row = rows.get(key);
        if (row?.value?.checksum === hash) records.set(key, row);
        files.push({ key, size: file.size, hash });
        blobs.push(file);
    }
    check(records.has('session'), '当前站点会话尚未保存，已停止备份');
    const missing = missingMedia(records, available, unreadable);
    if (missing && !await confirm({
        title: '部分素材缺失', details: missing.details,
        message: '检测到 ' + missing.count + ' 个素材缺失，导出的备份将不包含这些素材。是否继续导出？'
    })) return false;
    const manifest = new Blob([JSON.stringify({ records: [...records], files }, redact)]);
    const header = magic + String(manifest.size).padStart(16, '0') + await digest(manifest);
    return new Blob([header, manifest, ...blobs], { type: 'application/octet-stream' });
}

async function unpack(file) {
    const header = await file.slice(0, headerLength).text();
    check(header.startsWith(magic));
    let offset = headerLength + Number(header.slice(magic.length, -64));
    check(Number.isSafeInteger(offset) && offset > headerLength && offset <= file.size);
    const manifest = file.slice(headerLength, offset);
    check(await digest(manifest) === header.slice(-64));
    const data = JSON.parse(await manifest.text(), redact);
    check(Array.isArray(data.records) && Array.isArray(data.files));
    const records = new Map(data.records);
    check(records.size === data.records.length);
    const originals = new Map();
    for (const { key, type, size, hash } of data.files) {
        check(Number.isSafeInteger(size) && size > 0 && offset + size <= file.size);
        const blob = file.slice(offset, offset + size, type);
        offset += size;
        check(await digest(blob) === hash, '备份媒体校验失败');
        if (mediaKey.test(key)) {
            check(!records.has(key) && key === 'media:' + hash && /^(image|video)\//.test(type));
            records.set(key, { version: 1, size, mime_type: type, path: '', blob });
        } else {
            const path = key.slice(8);
            const parts = path.split('/');
            check(key.startsWith('history:') && original.test(parts.pop()) && !originals.has(path));
            check(parts.length < 64 && parts.every(part => part && part !== '.' && part !== '..' && !/[\\\0]/.test(part)));
            originals.set(path, { blob, hash });
        }
    }
    check(offset === file.size);
    validate(records);
    return { records, originals };
}

async function restore({ documents, historyDirectory }, { records, originals }) {
    check(historyDirectory || !originals.size, '请允许浏览器写入站点原件');
    const created = [], replaced = new Map();
    try {
        for (const [path, { blob, hash }] of originals) {
            const parts = path.split('/');
            const name = parts.pop();
            let directory = historyDirectory;
            for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
            let file;
            try { file = await (await directory.getFileHandle(name)).getFile(); }
            catch (error) { if (error.name !== 'NotFoundError') throw error; }
            if (!file) {
                const handle = await directory.getFileHandle(name, { create: true });
                created.push({ directory, name });
                const writer = await handle.createWritable();
                try {
                    await writer.write(blob);
                    await writer.close();
                } catch (error) {
                    await writer.abort().catch(() => {});
                    throw error;
                }
                file = await handle.getFile();
            }
            check(await digest(file) === hash, '原件同名但内容不同，已取消恢复');
            const metadata = records.get('history:' + path)?.value;
            if (metadata) metadata.fileVersion = file.size + ':' + file.lastModified + ':' + hash;
        }
        // Preserve existing history files and their annotations. Publish every
        // other logical record in a single transaction, including media blobs.
        await new Promise((resolve, reject) => {
            const tx = documents.openTransaction('readwrite');
            const store = tx.objectStore('documents');
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error || new Error('恢复事务失败'));
            const range = IDBKeyRange.bound('media:', 'media:\uffff');
            const oldKeys = store.getAllKeys(range);
            const oldRecords = store.getAll(range);
            const keys = store.getAllKeys();
            keys.onsuccess = () => {
                try {
                    oldRecords.result.forEach((record, index) => {
                        const key = oldKeys.result[index];
                        if (record?.version === 1 && mediaKey.test(key) && /^[a-f0-9-]{36}$/.test(record.path)) {
                            replaced.set(record.path, key);
                        }
                    });
                    for (const key of keys.result) {
                        if (!key.startsWith('history:')) store.delete(key);
                    }
                    for (const [key, record] of records) store.put(record, key);
                } catch (error) { tx.abort(); reject(error); }
            };
        });
    } catch (error) {
        for (const { directory, name } of created) await directory.removeEntry(name).catch(() => {});
        throw error;
    }
    documents.close();
    await clearSiteGrants(documents.siteId);
    await discardReplacedCache(documents.siteId, replaced);
}

export async function transferWebBackup(options) {
    const { file, confirm: confirmRestore, documents } = options;
    if (!file) return pack(options);
    const data = await unpack(file);
    const count = data.records.get('workflow-catalogue')?.entries.length ?? 0;
    const missing = missingMedia(data.records, data.records);
    const warning = missing ? '备份缺少 ' + missing.count + ' 个素材，恢复后这些素材将无法显示。\n' : '';
    if (!await confirmRestore({
        title: '恢复站点备份', danger: true, confirmLabel: '替换并重新加载',
        details: missing?.details,
        message: warning + '将恢复 ' + count + ' 个工作流和 ' + data.originals.size + ' 个历史原件，替换当前工作流、设置、素材及对话。已有历史原件会保留。',
        note: '请先导出当前站点备份。只恢复可信文件，恢复后需重新填写密钥和授权外部文件。'
    })) return false;
    await withExclusiveSite(documents.siteId, () => restore(options, data));
    return true;
}
