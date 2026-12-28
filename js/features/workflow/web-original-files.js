// A grant belongs to this document, workflow and node. Only its opaque ID
// and relocation hints can enter the saved graph. Reload requires reselecting.
const grants = new Map();
export const isWebPage = (win = globalThis) => win?.__cainflowRuntime?.target === 'web';

function missing() {
    return Object.assign(new Error('原文件不可读或授权已失效，请重新定位原件。'), { code: 'missing', fileImportFailure: true });
}

function describe(file) {
    if (!file?.name || /[\\/]/.test(file.name)) throw missing();
    const mime = file.type || 'application/octet-stream';
    const kind = /\.(txt|md|markdown)$/i.test(file.name) ? 'text'
        : mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
    return { name: file.name, size: file.size, mime, kind };
}

function grantFor(workflowId, nodeId, reference) {
    const grant = grants.get(reference?.id);
    if (!grant || grant.workflowId !== workflowId || grant.nodeId !== nodeId) throw missing();
    return grant;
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
    grants.set(id, grant);
    return { ...info, id };
}

export async function chooseWebFiles(multiple) {
    try {
        if (window.showOpenFilePicker) {
            return (await window.showOpenFilePicker({ multiple })).map(handle => ({ handle }));
        }
        // Browsers without file handles grant a File, never a path.
        return await new Promise(resolve => {
            const input = document.createElement('input');
            input.type = 'file';
            input.multiple = multiple;
            input.onchange = () => resolve([...input.files].map(selection => ({ selection })));
            input.oncancel = () => resolve([]);
            input.click();
        });
    } catch (error) {
        if (error.name === 'AbortError') return [];
        throw missing();
    }
}

async function choose(workflowId, nodeId) {
    const [picked] = await chooseWebFiles(false);
    return picked && register(workflowId, nodeId, picked.handle, picked.selection);
}

// Give each destination its own grant and preview lifetime. The underlying
// handle or selected File remains in this document and is never serialized.
export function webKitOriginals() {
    const scope = 'asset-kit';
    return {
        fromNode({ workflowId, nodeId, referenceId }) {
            const { handle, selection } = grantFor(workflowId, nodeId, { id: referenceId });
            return { handle, selection };
        },
        async matches(entry, source) {
            const grant = grants.get(entry.reference?.id);
            if (grant?.workflowId !== scope || grant.nodeId !== entry.id) return false;
            if (source.handle && grant.handle) return source.handle === grant.handle
                || Boolean(await source.handle.isSameEntry?.(grant.handle));
            return Boolean(source.selection && source.selection === grant.selection);
        },
        add: (id, source) => register(scope, id, source.handle, source.selection),
        info: entry => webFileInfo(scope, entry.id, entry.reference),
        preview: (entry, version) => webOriginalUrl(scope, entry.id, entry.reference, version),
        insert(entry, workflowId, nodeId) {
            const source = grantFor(scope, entry.id, entry.reference);
            return register(workflowId, nodeId, source.handle, source.selection);
        },
        remove(entry) {
            const grant = grants.get(entry.reference?.id);
            if (grant?.workflowId === scope && grant.nodeId === entry.id) {
                release(grant);
                grants.delete(entry.reference.id);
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
    const grant = grantFor(workflowId, nodeId, reference);
    const info = await current(grant);
    verify(grant, version);
    return info;
}

export async function webFileText(workflowId, nodeId, reference, version) {
    const grant = grantFor(workflowId, nodeId, reference);
    await webFileInfo(workflowId, nodeId, reference, version);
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
