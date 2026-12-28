import { createHistoryImageList, blobToDataUrl, dataUrlToBlob, createThumbnail, createVideoThumbnail } from './storage-disk.js';
import { exportGeneration } from './web-file-handles.js';

const extensions = new Map([
    ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif'],
    ['image/avif', 'avif'], ['image/bmp', 'bmp'], ['video/mp4', 'mp4'], ['video/webm', 'webm'],
    ['video/quicktime', 'mov'], ['video/x-matroska', 'mkv']
]);
const mimeTypes = new Map([...extensions].map(([mime, extension]) => [extension, mime]));
mimeTypes.set('jpeg', 'image/jpeg');
const current = () => true;
const stale = () => new Error('保存目录中的文件已变化，请刷新历史后重试');

async function digest(blob) {
    const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

async function fileId(path) {
    // The shared history UI and canvas projection use safe integer IDs.
    return parseInt((await digest(new Blob([path]))).slice(0, 13), 16) || 1;
}

function report(error) {
    globalThis.dispatchEvent(new CustomEvent('cainflow:storage-error', { detail: { message: error.message } }));
}

async function* files(directory, prefix = '') {
    for await (const [name, handle] of directory.entries()) {
        if (handle.kind === 'directory') {
            yield* files(handle, prefix + name + '/');
        } else {
            const mimeType = mimeTypes.get(name.split('.').pop().toLowerCase());
            if (mimeType) yield { directory, handle, path: prefix + name, mimeType };
        }
    }
}

export function createWebHistory(directory, documents, { writable = true } = {}) {
    const refs = new Map();
    const key = path => 'history:' + path;

    async function saveHistoryEntry(data) {
        if (!directory || !writable) throw new Error('浏览器保存目录不可用，请检查站点存储权限和空间');
        const video = data.mediaType === 'video' || data.videoBlob || data.video instanceof Blob;
        const source = video ? data.videoBlob || data.video : data.image;
        const blob = source instanceof Blob ? source : dataUrlToBlob(source);
        const mime = (blob?.type || data.videoMimeType || '').split(';')[0].toLowerCase();
        const extension = extensions.get(mime);
        if (!blob?.size || !extension || !mime.startsWith(video ? 'video/' : 'image/')) {
            throw new Error('生成结果为空或媒体格式不支持');
        }
        // Match Local naming, leaving room for the random suffix under a 255-byte limit.
        const prefix = data.usePromptFilename
            ? Array.from(String(data.prompt || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
                .replace(/^[ .]+|[ .]+$/g, '')).slice(0, 50).join('') : '';
        const path = (prefix ? prefix + '_' : '') + crypto.randomUUID() + '.' + extension;
        const id = await fileId(path);
        const checksum = await digest(blob);
        const metadata = { checksum, prompt: data.prompt, model: data.model, nodeId: data.nodeId,
            generationDurationSeconds: data.generationDurationSeconds };
        // A unique intent precedes creation. OPFS close swaps the bytes; a
        // restarted scan can finish verification if the final IDB write failed.
        if (!await documents.write(key(path), { pending: true, ...metadata }, { expectedUpdatedAt: 0, isCurrent: current })) {
            throw new Error('保存目标已存在');
        }
        try {
            await directory.getFileHandle(path);
            throw new Error('保存目标已存在');
        } catch (error) {
            if (error.name !== 'NotFoundError') throw error;
        }
        const handle = await directory.getFileHandle(path, { create: true });
        const writer = await handle.createWritable();
        try {
            await writer.write(blob);
            await writer.close();
        } catch (error) {
            await writer.abort().catch(() => {});
            throw error;
        }
        const file = await handle.getFile();
        if (file.size !== blob.size || await digest(file) !== checksum) throw new Error('保存目录原件校验失败');
        const ref = { path, handle, directory, mimeType: mime, id };
        if (!await finishIntent(ref, file, metadata)) {
            const latest = await describe(ref);
            if (latest?.item.fileVersion !== version(file, checksum)) throw stale();
        }
        refs.set(id, ref);
        // A failed secondary copy must never retry generation or lose the site original.
        try {
            await exportGeneration(path, blob);
        } catch {
            report(new Error('原件已保存在浏览器，未能复制到指定目录。请在「生成与运行」检查权限，并从历史记录下载。'));
        }
        return { success: true, assetKey: data.mediaAssetKey || '', fileId: id };
    }

    const version = (file, checksum) => file.size + ':' + file.lastModified + ':' + checksum;
    function finishIntent(ref, file, metadata) {
        return documents.write(key(ref.path), { ...metadata, pending: false, fileVersion: version(file, metadata.checksum) },
            { expectedUpdatedAt: 1, isCurrent: current });
    }

    async function describe(ref, listing = false) {
        let file;
        try { file = await ref.handle.getFile(); }
        catch (error) {
            if (error.name === 'NotFoundError') return null;
            throw error;
        }
        if (!file.size) return null;
        const record = await documents.read(key(ref.path));
        // Listing need not load every archived video into memory. A read,
        // annotation or deletion always verifies the bytes again.
        const cached = record.value?.fileVersion;
        const fileVersion = listing && cached?.startsWith(file.size + ':' + file.lastModified + ':')
            ? cached : version(file, await digest(file));
        if (record.value?.pending) {
            if (version(file, record.value.checksum) !== fileVersion) return null;
            if (writable && await finishIntent(ref, file, record.value).catch(() => false)) {
                return describe(ref, listing);
            }
        }
        const metadata = record.value?.fileVersion === fileVersion ? record.value : {};
        const video = ref.mimeType.startsWith('video/');
        const item = {
            id: ref.id, relativePath: ref.path, fileVersion, timestamp: file.lastModified,
            mediaType: video ? 'video' : 'image', mimeType: ref.mimeType, hasVideo: video, hasImage: !video,
            ...(video ? { videoMimeType: ref.mimeType, videoSizeBytes: file.size } : {}),
            model: metadata.model, prompt: metadata.prompt, note: metadata.note, nodeId: metadata.nodeId,
            generationDurationSeconds: metadata.generationDurationSeconds,
            thumb: metadata.thumb, thumbSizeBytes: metadata.thumb?.length
        };
        return { item, file, metadata, updatedAt: record.updatedAt, ref };
    }

    async function scan() {
        const next = new Map();
        if (directory) for await (const ref of files(directory)) {
            ref.id = await fileId(ref.path);
            if (next.has(ref.id)) throw new Error('保存目录文件标识冲突');
            next.set(ref.id, ref);
        }
        refs.clear();
        for (const [id, ref] of next) refs.set(id, ref);
        return [...next.values()];
    }

    async function getHistoryPage({ id, imagesOnly, offset = 0, limit, includeThumbs = true, throwOnError } = {}) {
        const items = [];
        try {
            for (const ref of await scan()) {
                if ((id !== undefined && id !== ref.id) || (imagesOnly && !ref.mimeType.startsWith('image/'))) continue;
                const info = await describe(ref, true);
                if (!info) continue;
                if (!includeThumbs) delete info.item.thumb;
                items.push(info.item);
            }
        } catch (error) {
            report(error);
            if (throwOnError) throw error;
        }
        items.sort((a, b) => b.timestamp - a.timestamp || a.id - b.id);
        const end = limit > 0 ? offset + limit : items.length;
        return { items: items.slice(offset, end), count: items.length, nextOffset: end < items.length ? end : null };
    }

    async function lookup(id, fileVersion) {
        // Agent references and drag data carry the public integer ID as text.
        if (typeof id === 'string' && /^[1-9]\d*$/.test(id)) id = Number(id);
        if (!refs.has(id)) await scan();
        const ref = refs.get(id);
        const info = ref && await describe(ref);
        return info && (fileVersion === undefined || fileVersion === info.item.fileVersion) ? info : null;
    }

    async function getHistoryEntry(id, { fileVersion, metadataOnly } = {}) {
        const info = await lookup(id, fileVersion);
        if (!info) return null;
        const { item, file } = info;
        if (metadataOnly) return item;
        return item.hasVideo ? { ...item, video: file, videoBlob: file } : { ...item, image: await blobToDataUrl(file) };
    }

    async function update(id, fileVersion, fields, isCurrent = current) {
        const info = fileVersion && await lookup(id, fileVersion);
        if (!info || !await documents.write(key(info.ref.path), { ...info.metadata, ...fields, fileVersion },
            { expectedUpdatedAt: info.updatedAt, isCurrent })) throw stale();
        return { ...info.item, ...fields };
    }

    async function deleteHistoryEntry(id, entry) {
        try {
            const info = entry?.id === id && entry.fileVersion && await lookup(id, entry.fileVersion);
            if (!info) throw stale();
            const { ref } = info;
            await ref.directory.removeEntry(ref.handle.name);
            refs.delete(id);
            await documents.write(key(ref.path), null, { expectedUpdatedAt: info.updatedAt, isCurrent: current }).catch(report);
            return true;
        } catch (error) {
            report(error);
            throw error;
        }
    }

    const getHistoryMetadata = async options => (await getHistoryPage(options)).items;
    return {
        listHistoryImages: createHistoryImageList(getHistoryPage),
        saveHistoryEntry, getHistoryPage, getHistoryMetadata, getHistoryEntry, deleteHistoryEntry,
        createThumbnail, createVideoThumbnail,
        getHistoryCount: async () => (await getHistoryPage()).count,
        getHistory: async () => Promise.all((await getHistoryMetadata()).map(item => getHistoryEntry(item.id, item))),
        getHistoryImageBlob: async (id, { fileVersion } = {}) => {
            const info = await lookup(id, fileVersion);
            return info?.item.hasImage ? info.file : null;
        },
        async updateHistoryThumb(id, thumb, entry) {
            await update(id, entry?.fileVersion, { thumb });
            return true;
        },
        async annotateHistoryImage({ id, fileVersion, note }, { isCurrent } = {}) {
            if (typeof note !== 'string' || [...note.trim()].length > 80 || /[\x00-\x1f\x7f]/.test(note)) {
                throw new Error('备注必须是 80 字以内的单行文字');
            }
            return update(id, fileVersion, { note: note.trim() }, isCurrent);
        },
        async clearHistory(entries) {
            if (!Array.isArray(entries)) throw stale();
            for (const entry of entries) await deleteHistoryEntry(entry.id, entry);
            return { historyDeleted: entries.length };
        }
    };
}
