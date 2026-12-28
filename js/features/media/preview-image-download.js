import {
    getExtensionFromSource,
    getPickerTypesForFile,
    resolveSaveFilename
} from '../../core/save-filename.js';

export function getImageExtension(source) {
    return getExtensionFromSource(source);
}

export function generatedImageDownloadId(node, slot) {
    // Reserve room for the prefix, slot and extension even on UTF-8 filesystems.
    const title = String(node.customTitle || '').trim().replace(/[^\p{L}\p{N}._-]/gu, '_');
    const stem = Array.from(title).slice(0, 55).join('');
    return `${/[\p{L}\p{N}]/u.test(stem) ? stem : '生成结果'}_${slot + 1}`;
}

/** Save original bytes; reserve the browser picker during the click's user activation. */
export async function downloadPreviewImage(source, {
    windowRef = window, documentRef = document, fetchRef = fetch,
    showToast = () => {}, filename = 'cainflow_export'
} = {}) {
    let writable;
    try {
        if (!source) throw new Error('原图尚未加载，请稍后重试');
        const suggestedName = resolveSaveFilename(filename, { source });
        const knownExtension = getImageExtension(source);
        const desktop = windowRef.__cainflowDesktop;
        const pickerTypes = getPickerTypesForFile(suggestedName, {
            mime: typeof Blob !== 'undefined' && source instanceof Blob ? source.type : ''
        });
        // Unknown formats deliberately have no guessed extension: never label JPEG bytes as PNG.
        const handle = !desktop?.saveFile && typeof windowRef.showSaveFilePicker === 'function'
            ? await windowRef.showSaveFilePicker({
                suggestedName,
                ...(pickerTypes ? { types: pickerTypes } : {})
            })
            : null;
        let blob = source;
        if (!(blob instanceof Blob)) {
            const response = await fetchRef(source);
            if (!response.ok) throw new Error(`读取原图失败（HTTP ${response.status}）`);
            blob = await response.blob();
        }
        if (!blob.type.startsWith('image/')) throw new Error('无法识别原图格式');
        const name = resolveSaveFilename(filename, {
            source,
            mime: blob.type,
            fallbackExtension: knownExtension
        });
        if (desktop?.saveFile) {
            if (!await desktop.saveFile(name, blob.type, blob)) return 'cancelled';
        } else if (handle) {
            writable = await handle.createWritable();
            await writable.write(blob);
            await writable.close();
            writable = null;
        } else {
            const url = URL.createObjectURL(blob);
            try {
                const link = documentRef.createElement('a');
                link.href = url;
                link.download = name;
                documentRef.body.appendChild(link);
                try { link.click(); } finally { link.remove(); }
            } finally {
                windowRef.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
            showToast('已开始下载图片', 'success');
            return 'started';
        }
        showToast('图片已保存到本地', 'success');
        return 'saved';
    } catch (error) {
        if (writable) await writable.abort().catch(() => {});
        if (error?.name === 'AbortError' && !writable) return 'cancelled';
        showToast(`保存图片失败：${error.message || error}`, 'error');
        return 'failed';
    }
}
