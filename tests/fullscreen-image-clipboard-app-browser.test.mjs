import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/model-browser.mjs';
import { nativeClick } from './helpers/image-first-integrated-fixture.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const session = {
    autoCheckUpdatesOnLoad: false,
    models: [{ id: 'image', modelId: 'gpt-image-1', name: '测试图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] }],
    providers: [{ id: 'p', name: '测试供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'source', type: 'ImageGenerate', x: 40, y: 80, apiConfigId: 'image', providerId: 'p', prompt: 'blue' },
        { id: 'picture', type: 'ImagePreview', x: 540, y: 80 }
    ],
    connections: [{ id: 'edge', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'picture', port: 'image' }, type: 'image' }]
};

// Keep writes local to this test. The Windows bridge accepts PNG-encoded bytes.
const clipboard = `window.pywebview = { api: {
    get_runtime_info: async () => ({ platform: 'win32' }),
    clear_taskbar_status: async () => true,
    copy_image: async ({ data }) => {
        window.clipboardPayload = data;
        const accepted = await new Promise(resolve => window.finishClipboardWrite = resolve);
        return accepted && data.startsWith('iVBORw0KGgo');
    }
} };`;

async function rightClickImage(app, selector) {
    const point = await app.evaluate(`(() => {
        const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'right', buttons: 2, clickCount: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'right', buttons: 0, clickCount: 1 });
}

test('copying a generated original from fullscreen shows the actual clipboard result', async () => {
    await withAppBrowser(session, async app => {
        // This provider returns JPEG bytes without an output_format field.
        await app.evaluate(`(() => {
            const canvas = document.createElement('canvas');
            canvas.width = 802;
            canvas.height = 600;
            const context = canvas.getContext('2d');
            context.fillStyle = 'blue';
            context.fillRect(0, 0, canvas.width, canvas.height);
            const data = canvas.toDataURL('image/jpeg').split(',')[1];
            const originalFetch = window.fetch;
            window.fetch = (url, ...args) => String(url) === '/proxy'
                ? Promise.resolve(Response.json({ data: [{ b64_json: data }] }))
                : originalFetch(url, ...args);
        })()`);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.querySelector('#picture-preview img')?.naturalWidth > 0");
        await nativeClick(app, '#picture-preview', { count: 2 });
        await app.waitFor("document.querySelector('.fullscreen-overlay.active img')?.naturalWidth === 802");
        await rightClickImage(app, '.fullscreen-img-wrapper img');
        assert.equal(await app.evaluate("!!document.querySelector('.fullscreen-image-copy-menu-item svg')"), true);
        await nativeClick(app, '.fullscreen-image-copy-menu-item');
        await app.waitFor("typeof window.finishClipboardWrite === 'function'");
        const previewText = "document.querySelector('.fullscreen-overlay').innerText";
        assert.match(await app.evaluate(previewText), /正在复制图片/);
        await app.evaluate('window.finishClipboardWrite(true)');
        await app.waitFor(`${previewText}.includes('图片已复制到剪贴板')`);
        const pixels = await app.evaluate(`(async () => {
            const bytes = Uint8Array.from(atob(window.clipboardPayload), c => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
            const context = document.createElement('canvas').getContext('2d');
            context.drawImage(image, 0, 0);
            const sample = Array.from(context.getImageData(0, 0, 1, 1).data);
            const result = [image.width, image.height, ...sample];
            image.close();
            return result;
        })()`);
        assert.deepEqual(pixels.slice(0, 2), [802, 600]);
        assert.ok(pixels[2] < 3 && pixels[3] < 3 && pixels[4] > 252 && pixels[5] === 255);

        await app.evaluate('delete window.finishClipboardWrite');
        await nativeClick(app, '.fullscreen-action-dock .preview-action-reveal');
        await nativeClick(app, '.fullscreen-copy-btn');
        await app.waitFor("typeof window.finishClipboardWrite === 'function'");
        await app.evaluate('window.finishClipboardWrite(false)');
        await app.waitFor(`${previewText}.includes('复制图片失败')`);
        assert.doesNotMatch(await app.evaluate(previewText), /图片已复制到剪贴板/);
    }, { initScript: clipboard });
});

test('history preview reports a browser clipboard write inside the open preview', async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        await app.evaluate(`(async () => {
            const { createDiskStorageApi } = await import('/js/services/storage-disk.js');
            const canvas = document.createElement('canvas');
            canvas.width = 301;
            await createDiskStorageApi(() => ({})).saveHistoryEntry({ image: canvas.toDataURL() });
            Object.defineProperty(navigator, 'clipboard', { value: { write: async ([item]) => {
                const pixels = await createImageBitmap(await item.getType('image/png'));
                window.historyCopyWidth = pixels.width;
                pixels.close();
            } } });
            document.getElementById('btn-history').click();
        })()`);
        await app.waitFor("document.querySelector('#history-list .history-card')");
        await app.evaluate("document.querySelector('#history-list .history-card').click()");
        await app.waitFor("document.querySelector('#history-preview-img').naturalWidth === 301");
        await rightClickImage(app, '#history-preview-img');
        await nativeClick(app, '.history-image-context-menu .context-menu-item');
        await app.waitFor("document.querySelector('#history-preview-modal').innerText.includes('图片已复制到剪贴板')");
        assert.equal(await app.evaluate('window.historyCopyWidth'), 301);
    });
});
