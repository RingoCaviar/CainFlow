import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createUiUtils } from '../js/features/ui/ui-utils.js';
import { getCurrentFullscreenImage } from '../js/features/media/media-controller.js';
import { createDisplayImageRenderer } from '../js/features/media/display-image-renderer.js';

test('copies image pixels through the native clipboard image API', async () => {
    const writes = [];
    const notices = [];
    class ClipboardItemMock {
        constructor(data) { this.data = data; }
    }
    const api = createUiUtils({
        showToast: (...args) => notices.push(args),
        documentRef: {},
        navigatorRef: { clipboard: { write: async (items) => writes.push(items) } },
        fetchRef: async () => ({ ok: true, blob: async () => new Blob(['pixels'], { type: 'image/png' }) }),
        clipboardItemCtor: ClipboardItemMock
    });

    assert.equal(await api.copyImageToClipboard('data:image/png;base64,cGl4ZWxz'), true);
    assert.equal(writes.length, 1);
    assert.equal((await writes[0][0].data['image/png']).type, 'image/png');
    assert.deepEqual(notices.at(-1), ['图片已复制到剪贴板', 'success']);
});

test('desktop copy writes pixels through the system clipboard bridge when WebView clipboard is unavailable', async () => {
    const copied = [];
    const notices = [];
    const api = createUiUtils({
        showToast: (...args) => notices.push(args),
        documentRef: {},
        navigatorRef: { clipboard: {} },
        fetchRef: async () => ({ ok: true, blob: async () => new Blob(['pixels'], { type: 'image/png' }) }),
        clipboardItemCtor: undefined,
        desktopRef: { copyImage: async (blob) => { copied.push(blob); return true; } }
    });

    assert.equal(await api.copyImageToClipboard('data:image/png;base64,cGl4ZWxz'), true);
    assert.equal(copied.length, 1);
    assert.equal(copied[0].type, 'image/png');
    assert.deepEqual(notices.at(-1), ['图片已复制到剪贴板', 'success']);
});

test('desktop copy reports a native clipboard failure', async () => {
    const notices = [];
    const api = createUiUtils({
        showToast: (...args) => notices.push(args),
        documentRef: {}, navigatorRef: { clipboard: {} }, clipboardItemCtor: undefined,
        fetchRef: async () => ({ ok: true, blob: async () => new Blob(['pixels'], { type: 'image/png' }) }),
        desktopRef: { copyImage: async () => { throw new Error('clipboard busy'); } }
    });
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
        assert.equal(await api.copyImageToClipboard('image.png'), false);
        assert.deepEqual(notices.at(-1), ['复制图片失败', 'error']);
    } finally {
        console.error = originalConsoleError;
    }
});

test('starts the image clipboard write in the click gesture before image loading finishes', async () => {
    let finishRead;
    const read = new Promise((resolve) => { finishRead = resolve; });
    let writes = 0;
    class ClipboardItemMock {
        constructor(data) { this.data = data; }
    }
    const api = createUiUtils({
        showToast() {}, documentRef: {},
        navigatorRef: { clipboard: { write: async (items) => {
            writes += 1;
            await items[0].data['image/png'];
        } } },
        fetchRef: () => read,
        clipboardItemCtor: ClipboardItemMock
    });

    const copying = api.copyImageToClipboard('data:image/png;base64,cGl4ZWxz');
    assert.equal(writes, 1);
    finishRead({ ok: true, blob: async () => new Blob(['pixels'], { type: 'image/png' }) });
    assert.equal(await copying, true);
});

test('image copy shows immediate progress while the image is loading', async () => {
    let finishRead;
    const read = new Promise((resolve) => { finishRead = resolve; });
    const notices = [];
    const api = createUiUtils({
        showToast: (...args) => { notices.push(args); return { dismiss() {} }; },
        documentRef: {}, navigatorRef: { clipboard: {} },
        fetchRef: () => read,
        desktopRef: { copyImage: async () => true }
    });
    const copying = api.copyImageToClipboard('image.png');
    assert.deepEqual(notices[0], ['正在复制图片…', 'info', 15000]);
    finishRead({ ok: true, blob: async () => new Blob(['pixels'], { type: 'image/png' }) });
    assert.equal(await copying, true);
    assert.deepEqual(notices.at(-1), ['图片已复制到剪贴板', 'success']);
});

test('thumbnail previews retain the full image source for context-menu copying', () => {
    const attributes = new Map();
    const image = {
        dataset: {}, style: { removeProperty() {} },
        getAttribute: (name) => attributes.get(name),
        set src(value) { attributes.set('src', value); },
        get src() { return attributes.get('src'); }
    };
    const renderer = createDisplayImageRenderer({
        documentRef: {},
        previewCache: { getCachedPreviewThumbnail: () => 'data:image/png;base64,dGh1bWI=' }
    });
    const original = 'data:image/png;base64,b3JpZ2luYWw=';
    renderer.setImageElementSource(image, original, '预览');
    assert.equal(image.src, 'data:image/png;base64,dGh1bWI=');
    assert.equal(image.dataset.originalSrc, original);

    renderer.setImageElementSource(image, 'https://example.com/image.png', '预览');
    assert.equal(image.dataset.originalSrc, undefined);
});

test('converts non-PNG images to PNG for clipboard compatibility', async () => {
    const writes = [];
    class ClipboardItemMock {
        constructor(data) { this.data = data; }
    }
    const image = {
        naturalWidth: 2,
        naturalHeight: 1,
        set src(_value) { queueMicrotask(() => this.onload()); }
    };
    const canvas = {
        getContext: () => ({ drawImage() {} }),
        toBlob: (callback) => callback(new Blob(['png-pixels'], { type: 'image/png' }))
    };
    const api = createUiUtils({
        showToast() {},
        documentRef: { createElement: (tagName) => tagName === 'img' ? image : canvas },
        navigatorRef: { clipboard: { write: async (items) => writes.push(items) } },
        fetchRef: async () => ({ ok: true, blob: async () => new Blob(['jpeg-pixels'], { type: 'image/jpeg' }) }),
        clipboardItemCtor: ClipboardItemMock,
        urlApi: { createObjectURL: () => 'blob:image', revokeObjectURL() {} }
    });

    assert.equal(await api.copyImageToClipboard('image.jpg'), true);
    assert.equal((await writes[0][0].data['image/png']).type, 'image/png');
});

test('reports a clipboard write failure', async () => {
    const notices = [];
    class ClipboardItemMock {
        constructor(data) { this.data = data; }
    }
    const api = createUiUtils({
        showToast: (...args) => notices.push(args),
        documentRef: {},
        navigatorRef: { clipboard: { write: async () => { throw new Error('blocked'); } } },
        fetchRef: async () => ({ ok: true, blob: async () => new Blob(['pixels'], { type: 'image/png' }) }),
        clipboardItemCtor: ClipboardItemMock
    });

    const originalConsoleError = console.error;
    console.error = () => {};
    try {
        assert.equal(await api.copyImageToClipboard('data:image/png;base64,cGl4ZWxz'), false);
        assert.deepEqual(notices.at(-1), ['复制图片失败', 'error']);
    } finally {
        console.error = originalConsoleError;
    }
});

test('reports image loading failure even when clipboard write resolves early', async () => {
    const notices = [];
    class ClipboardItemMock { constructor(data) { this.data = data; } }
    const api = createUiUtils({
        showToast: (...args) => notices.push(args), documentRef: {},
        navigatorRef: { clipboard: { write: async () => {} } },
        fetchRef: async () => { throw new Error('image unavailable'); },
        clipboardItemCtor: ClipboardItemMock
    });
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
        assert.equal(await api.copyImageToClipboard('image.png'), false);
        assert.deepEqual(notices.at(-1), ['复制图片失败', 'error']);
    } finally {
        console.error = originalConsoleError;
    }
});

test('copies the currently selected fullscreen image', () => {
    assert.equal(getCurrentFullscreenImage(['first.png', 'second.png'], 1, 'fallback.png'), 'second.png');
    assert.equal(getCurrentFullscreenImage(['first.png'], 3, 'fallback.png'), 'first.png');
    assert.equal(getCurrentFullscreenImage([], 0, 'fallback.png'), 'fallback.png');
});

test('fullscreen preview and node context menu expose image copy actions', async () => {
    const [html, media, contextMenu, bootstrap] = await Promise.all([
        readFile(new URL('../index.html', import.meta.url), 'utf8'),
        readFile(new URL('../js/features/media/media-controller.js', import.meta.url), 'utf8'),
        readFile(new URL('../js/features/ui/context-menu-controller.js', import.meta.url), 'utf8'),
        readFile(new URL('../js/app/bootstrap-impl.js', import.meta.url), 'utf8')
    ]);

    assert.match(html, /id="context-menu-copy-image"/);
    assert.match(media, /fullscreen-copy-btn/);
    assert.match(media, /copyImageToClipboard\(getCurrentFullscreenImage\(images, currentIndex, src\)\)/);
    assert.match(contextMenu, /copyNodeImageToClipboard/);
    assert.match(contextMenu, /state\.contextMenuHasImageTarget === true/);
    assert.match(contextMenu, /state\.contextMenuHasImageTarget = isImageContextTarget\(target, \{ clientX, clientY \}\)/);
    assert.match(bootstrap, /copyNodeImageToClipboard:\s*\(nodeId, source\)\s*=>\s*mediaControllerApi\.copyNodeImageToClipboard\(nodeId, source\)/);
});

test('application assembly injects the working clipboard writer into the media controller', async () => {
    const bootstrap = await readFile(new URL('../js/app/bootstrap-impl.js', import.meta.url), 'utf8');
    const mediaAssembly = bootstrap.match(/const mediaControllerApi = createMediaControllerApi\(\{([\s\S]*?)\n\}\);/);
    assert.ok(mediaAssembly, 'media controller assembly should be present');
    assert.match(mediaAssembly[1], /copyImageToClipboard:\s*uiUtils\.copyImageToClipboard\s*,/);
});
