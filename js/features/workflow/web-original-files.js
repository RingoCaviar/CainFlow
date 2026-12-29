import { readHandle, writeHandle } from '../../services/web-file-handles.js';

// Documents carry only the reference and relocation hints. Browser handles
// can be restored solely for their original site, workflow and node.
const grants = new Map();
export const isWebPage = (win = globalThis) => win?.__cainflowRuntime?.target === 'web';

function missing() {
    return Object.assign(new Error('原文件不可读或授权已失效，请重新定位原件。'), { code: 'missing', fileImportFailure: true });
}

function describe(file) {
    if (!file?.name || /[\\/]/.test(file.name)) throw missing();
    const mime = file.type || (/\.mp3$/i.test(file.name) ? 'audio/mpeg' : /\.wav$/i.test(file.name) ? 'audio/wav' : 'application/octet-stream');
    const kind = /\.(txt|md|markdown)$/i.test(file.name) ? 'text'
        : mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : /\.(mp3|wav)$/i.test(file.name) ? 'audio' : 'file';
    return { name: file.name, size: file.size, mime, kind };
}

function grantFor(workflowId, nodeId, reference) {
    const grant = grants.get(reference?.id);
    if (!grant || grant.workflowId !== workflowId || grant.nodeId !== nodeId) throw missing();
    return grant;
}

async function restore(workflowId, nodeId, reference) {
    const id = reference?.id;
    if (!id) throw missing();
    if (!grants.has(id)) {
        const saved = await readHandle('original:' + id).catch(() => null);
        if (saved?.workflowId !== workflowId || saved?.nodeId !== nodeId || saved?.handle?.kind !== 'file') {
            throw missing();
        }
        if (!grants.has(id)) grants.set(id, saved);
    }
    return grantFor(workflowId, nodeId, reference);
}

function release(grant) {
    if (grant.url) URL.revokeObjectURL(grant.url.split('#')[0]);
    grant.url = null;
    grant.file = null;
}

async function current(grant) {
    try {
        const file = grant.handle ? await grant.handle.getFile() : grant.selection;
        const info = describe(file);
        if (!grant.file || grant.file.lastModified !== file.lastModified ||
            grant.file.size !== file.size || grant.file.type !== file.type || grant.file.name !== file.name) {
            release(grant);
            grant.version = crypto.randomUUID();
            // Keep one immutable File snapshot per version, including when
            // preview polling and a run read the handle concurrently.
            grant.file = file;
        }
        return { ...info, version: grant.version };
    } catch {
        release(grant);
        throw missing();
    }
}

async function register(workflowId, nodeId, handle, selection) {
    if (handle && handle.kind !== 'file') throw missing();
    const grant = { workflowId, nodeId, handle, selection: handle ? null : selection };
    const { version, ...info } = await current(grant);
    const id = crypto.randomUUID().replaceAll('-', '');
    if (handle && typeof handle.queryPermission === 'function') {
        // File-only browsers and private profiles retain the current-page fallback.
        await writeHandle('original:' + id, { workflowId, nodeId, handle }).catch(() => {});
    }
    grants.set(id, grant);
    return { ...info, id };
}

export async function chooseWebFiles(multiple, imagesOnly = false) {
    try {
        if (window.showOpenFilePicker) {
            return (await window.showOpenFilePicker({ multiple, ...(imagesOnly ? {
                types: [{ description: '图片', accept: { 'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.gif'] } }]
            } : {}) })).map(handle => ({ handle }));
        }
        // Browsers without file handles grant a File, never a path.
        return await new Promise(resolve => {
            const input = document.createElement('input');
            input.type = 'file';
            input.multiple = multiple;
            if (imagesOnly) input.accept = 'image/png,image/jpeg,image/gif,image/webp';
            input.onchange = () => resolve([...input.files].map(selection => ({ selection })));
            input.oncancel = () => resolve([]);
            input.click();
        });
    } catch (error) {
        if (error.name === 'AbortError') return [];
        throw missing();
    }
}

// Only a direct Agent command can reach this picker. No path or selection ID
// from a plan or the model is ever accepted.
export async function pickWebAgentImages(workflowId, check, confirmAction, name) {
    if (!await confirmAction({ title: '选择本机原图', message: '为当前工作流「' + name + '」选择 1 至 20 张图片。',
        confirmLabel: '选择图片' })) throw new Error('已取消选择本机原图。');
    check();
    const picked = await chooseWebFiles(true, true);
    if (!picked.length) throw new Error('已取消选择本机原图。');
    if (picked.length > 20) throw new Error('一次最多选择 20 张原图。');
    const files = [];
    for (const { handle, selection } of picked) {
        check();
        const file = handle ? await handle.getFile() : selection;
        const invalid = new Error('第 ' + (files.length + 1) + ' 张原图过大或无法解码。');
        if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type) || file.size > 24 * 1024 * 1024) throw invalid;
        const bitmap = await createImageBitmap(file).catch(() => { throw invalid; });
        const pixels = bitmap.width * bitmap.height;
        bitmap.close();
        if (pixels > 40000000) throw invalid;
        files.push(file);
    }
    check();
    if (!await confirmAction({ title: '导入原图到「' + name + '」', confirmLabel: '按此顺序导入',
        message: files.map((file, i) => (i + 1) + '. ' + file.name).join('\n'),
        note: '画布将引用原文件。重开后浏览器可能要求重新授权。' })) throw new Error('已取消导入。');
    const items = [];
    async function finish(committed) {
        if (committed) return;
        for (const { fileImport: { id } } of items) {
            const grant = grants.get(id);
            if (grant) release(grant);
            grants.delete(id);
            await writeHandle('original:' + id, null).catch(() => {});
        }
    }
    async function verifySelection() {
        for (const [index, item] of items.entries()) {
            const grant = grantFor(workflowId, item.nodeId, item.fileImport);
            const file = files[index];
            await current(grant);
            if (grant.file.lastModified !== file.lastModified || grant.file.size !== file.size ||
                grant.file.type !== file.type || grant.file.name !== file.name) throw new Error('原图已变化，请重新选择。');
        }
    }
    try {
        for (const { handle, selection } of picked) {
            check();
            const nodeId = 'node_' + crypto.randomUUID();
            items.push({ nodeId, fileImport: await register(workflowId, nodeId, handle, selection) });
        }
        await verifySelection();
        return { items, verify: verifySelection, finish };
    } catch (error) {
        await finish(false);
        throw error;
    }
}

async function choose(workflowId, nodeId) {
    const [picked] = await chooseWebFiles(false);
    return picked && register(workflowId, nodeId, picked.handle, picked.selection);
}

// Give each destination its own grant and preview lifetime.
export function webKitOriginals() {
    const scope = 'asset-kit';
    return {
        async fromNode({ workflowId, nodeId, referenceId }) {
            const { handle, selection } = await restore(workflowId, nodeId, { id: referenceId });
            return { handle, selection };
        },
        async matches(entry, source) {
            const grant = await restore(scope, entry.id, entry.reference).catch(() => null);
            if (grant?.workflowId !== scope || grant.nodeId !== entry.id) return false;
            if (source.handle && grant.handle) return source.handle === grant.handle
                || Boolean(await source.handle.isSameEntry?.(grant.handle));
            return Boolean(source.selection && source.selection === grant.selection);
        },
        add: (id, source) => register(scope, id, source.handle, source.selection),
        info: entry => webFileInfo(scope, entry.id, entry.reference),
        preview: (entry, version) => webOriginalUrl(scope, entry.id, entry.reference, version),
        async insert(entry, workflowId, nodeId) {
            const source = await restore(scope, entry.id, entry.reference);
            return register(workflowId, nodeId, source.handle, source.selection);
        },
        async remove(entry) {
            const grant = await restore(scope, entry.id, entry.reference).catch(() => null);
            if (grant?.workflowId === scope && grant.nodeId === entry.id) {
                release(grant);
                grants.delete(entry.reference.id);
                await writeHandle('original:' + entry.reference.id, null).catch(() => {});
            }
        }
    };
}

export function originalPicker(win) {
    return isWebPage(win) ? choose : win?.__cainflowDesktop?.chooseFileImport;
}

export async function registerWebDrop(item, file, workflowId, nodeId) {
    try {
        // Capture the handle during the drop event, before its data store expires.
        const handle = await item?.getAsFileSystemHandle?.();
        return { id: nodeId, fileImport: await register(workflowId, nodeId, handle, file) };
    } catch {
        return { error: missing().message };
    }
}

function verify(grant, version) {
    if (version && version !== grant.version) {
        throw Object.assign(new Error('原文件已变化，请重新运行。'), { fileImportFailure: true });
    }
}

export async function webFileInfo(workflowId, nodeId, reference, version) {
    const grant = await restore(workflowId, nodeId, reference);
    const info = await current(grant);
    verify(grant, version);
    return info;
}

export async function webFileText(workflowId, nodeId, reference, version) {
    await webFileInfo(workflowId, nodeId, reference, version);
    const grant = grantFor(workflowId, nodeId, reference);
    verify(grant, version);
    if (grant.file.size > 4 * 1024 * 1024) throw new Error('原文件超过 4 MiB 的文本读取上限。');
    let bytes;
    try { bytes = new Uint8Array(await grant.file.arrayBuffer()); }
    catch { throw missing(); }
    const encodings = bytes[0] === 255 && bytes[1] === 254 ? ['utf-16le']
        : bytes[0] === 254 && bytes[1] === 255 ? ['utf-16be'] : ['utf-8', 'gb18030'];
    for (const encoding of encodings) {
        try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
        catch { /* Try the next supported text encoding. */ }
    }
    throw Object.assign(new Error('无法读取文本编码。'), { code: 'text_encoding' });
}

export function webOriginalUrl(workflowId, nodeId, reference, version) {
    const grant = grantFor(workflowId, nodeId, reference);
    verify(grant, version);
    if (!grant.file) throw missing();
    // The fragment carries the same identity as a Local preview without
    // changing the Blob URL used by media elements and range requests.
    const query = new URLSearchParams({ workflowId, nodeId, referenceId: reference.id, v: grant.version });
    grant.url ??= URL.createObjectURL(grant.file) + '#cainflow-original?' + query;
    return grant.url;
}
