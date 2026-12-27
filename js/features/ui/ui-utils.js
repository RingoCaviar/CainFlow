/**
 * 提供通用 UI 辅助函数，例如图片下载与剪贴板复制。
 */
export function createUiUtils({
    showToast,
    onNativeClipboardWrite = null,
    documentRef = document,
    navigatorRef = navigator,
    fetchRef = fetch,
    desktopRef = globalThis.__cainflowDesktop,
    clipboardItemCtor = globalThis.ClipboardItem,
    urlApi = globalThis.URL
}) {
    function downloadImage(dataUrl, filename) {
        try {
            const link = documentRef.createElement('a');
            link.href = dataUrl;
            link.download = filename || 'cainflow_export.png';
            documentRef.body.appendChild(link);
            link.click();
            documentRef.body.removeChild(link);
            return true;
        } catch (error) {
            return false;
        }
    }

    function copyToClipboard(text) {
        navigatorRef.clipboard.writeText(text).then(() => {
            onNativeClipboardWrite?.();
            showToast('已复制到剪贴板', 'success');
        }).catch((err) => {
            console.error('Copy failed:', err);
            showToast('复制失败', 'error');
        });
    }

    async function readClipboardPng(source) {
        const response = await fetchRef(source);
        if (!response.ok) throw new Error('无法读取图片');
        const blob = await response.blob();
        // A generated JPEG can have a PNG MIME label. Both clipboard APIs require actual PNG bytes.
        const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        const header = new Uint8Array(await blob.slice(0, signature.length).arrayBuffer());
        if (signature.every((byte, index) => header[index] === byte)) {
            return blob.type === 'image/png' ? blob : blob.slice(0, blob.size, 'image/png');
        }
        return convertImageToPng(blob);
    }

    async function copyImageToClipboard(source, notify = showToast) {
        const nativeCopy = desktopRef?.copyImage;
        if (!source || (typeof nativeCopy !== 'function' &&
            (typeof navigatorRef.clipboard?.write !== 'function' || typeof clipboardItemCtor !== 'function'))) {
            notify('当前环境不支持复制图片', 'error');
            return false;
        }
        const progress = notify('正在复制图片…', 'info', 15000);
        try {
            const png = readClipboardPng(source);
            if (typeof nativeCopy === 'function') {
                if (!await nativeCopy(await png)) throw new Error('系统剪贴板写入失败');
            } else {
                // Start the write in the click gesture. Construction or write can throw before consuming the promise.
                void png.catch(() => {});
                const item = new clipboardItemCtor({ 'image/png': png });
                await Promise.all([navigatorRef.clipboard.write([item]), png]);
            }
            onNativeClipboardWrite?.();
            notify('图片已复制到剪贴板', 'success');
            return true;
        } catch (error) {
            console.error('Copy image failed:', error);
            notify('复制图片失败', 'error');
            return false;
        } finally {
            progress?.dismiss?.();
        }
    }

    async function convertImageToPng(blob) {
        const image = documentRef.createElement('img');
        const objectUrl = urlApi.createObjectURL(blob);
        try {
            await new Promise((resolve, reject) => {
                image.onload = resolve;
                image.onerror = () => reject(new Error('图片转换失败'));
                image.src = objectUrl;
            });
            const canvas = documentRef.createElement('canvas');
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            const context = canvas.getContext('2d');
            if (!canvas.width || !canvas.height || !context) throw new Error('图片转换失败');
            context.drawImage(image, 0, 0);
            const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
            if (!png) throw new Error('图片转换失败');
            return png;
        } finally {
            urlApi.revokeObjectURL(objectUrl);
        }
    }

    return {
        downloadImage,
        copyToClipboard,
        copyImageToClipboard
    };
}
