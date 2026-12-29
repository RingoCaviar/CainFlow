import { storageSettings, storeReference } from '../media/object-storage.js';
import { isOriginalFileUrl } from '../workflow/file-import.js';

export const FILE_ATTACHMENTS_PORT = 'fileAttachments';
export const FILE_ATTACHMENT_NODE_TYPES = new Set(['TextChat', 'ImageGenerate']);
export const FILE_ATTACHMENT_INPUT = { name: FILE_ATTACHMENTS_PORT, type: 'file', label: '文件附件', multiple: true };

export function fileAttachmentError(message) {
    return Object.assign(new Error(message), { fileImportFailure: true });
}

export function modelFileMime({ mimeType, mime, name } = {}) {
    const value = String(mimeType || mime || '').split(';')[0].trim().toLowerCase();
    if ((!value || value === 'application/octet-stream') && /\.pdf$/i.test(name || '')) return 'application/pdf';
    return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value) ? value : 'application/octet-stream';
}

export function checkModelFileAttachments(files, { task, protocol, imageInput }) {
    if (!files.length) return;
    if (task === 'image' && protocol !== 'google') {
        throw fileAttachmentError(`当前生图接口不支持原件附件「${files[0].name}」。请选择支持文件输入的 Gemini 生图接口，图片也可连接参考图。`);
    }
    const empty = files.find(file => file?.size === 0);
    if (empty) throw fileAttachmentError(`文件附件「${empty.name}」为空。`);
    if (task === 'chat' && imageInput === false) {
        const visualFile = files.find(file => {
            const mimeType = modelFileMime(file);
            return mimeType === 'application/pdf' || mimeType.startsWith('image/');
        });
        if (visualFile) throw fileAttachmentError(`当前模型无法读取附件「${visualFile.name}」，请选择支持图像输入的对话模型。`);
    }
}

export function modelFileRejection(files, status) {
    if (!files?.length || ![400, 413, 415, 422].includes(status)) return '';
    const names = files.map(file => `「${file.name}」`).join('、');
    return `供应商拒绝了带附件 ${names} 的请求（HTTP ${status}）。请核对文件格式、大小和所选模型。`;
}

export function googleFileAttachmentParts(files) {
    return files.map(({ mimeType, data, fileUri }) => fileUri ? { fileData: { mimeType, fileUri } } : { inlineData: { mimeType, data } });
}

export function previewFileAttachments(files) {
    return files.map(({ name, mimeType, size }) => ({ name, mimeType, size }));
}

async function readLocalBytes(file, signal) {
    if (!isOriginalFileUrl(file.url)) throw fileAttachmentError('文件附件没有可用的原文件引用，请重新定位原件。');
    const response = await fetch(file.url, { cache: 'no-store', signal });
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw fileAttachmentError(error.error || '无法读取原文件。');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== file.size) throw fileAttachmentError('原文件在读取期间发生变化，请重新运行。');
    return bytes;
}

async function readLocalAttachment(file, signal) {
    const bytes = await readLocalBytes(file, signal);
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
    let binary = '';
    for (let start = 0; start < bytes.length; start += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    }
    return btoa(binary);
}

export async function prepareModelFileAttachments(input, options, { signal, read = readLocalAttachment } = {}) {
    const files = Array.isArray(input) ? input : input ? [input] : [];
    checkModelFileAttachments(files, options);
    const { provider, protocol } = options;
    const useStorage = files.length && provider && ['google', 'responses'].includes(protocol) && (await storageSettings(provider))?.files;
    const prepared = [];
    for (const file of files) {
        if (!file?.fileImport?.id || !file.version || !file.name || !Number.isSafeInteger(file.size)) {
            throw fileAttachmentError('文件附件缺少原文件引用，请重新定位原件。');
        }
        try {
            if (useStorage) {
                const mimeType = modelFileMime(file);
                const bytes = await readLocalBytes(file, signal);
                const fileUri = await storeReference(provider, new Blob([bytes], { type: mimeType }), signal);
                prepared.push({ name: file.name, mimeType, size: bytes.byteLength, fileUri });
                continue;
            }
            const data = await read(file, signal);
            if (!data) throw fileAttachmentError('未读取到原件数据。');
            prepared.push({ name: file.name, mimeType: modelFileMime(file), size: file.size, data });
        } catch (error) {
            signal?.throwIfAborted();
            throw fileAttachmentError(`无法读取附件「${file.name}」${error?.message ? `，${error.message}` : '。'}`);
        }
    }
    return prepared;
}
