import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';

test('Web Import follows edits and revocation, retaining only a relocation hint for temporary files', { timeout: 60000 }, async () => {
    await withSite('/preview/', async ({ evaluate, waitFor, send, click }) => {
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageImport]');
        await waitFor('document.querySelector(".node-import")');
        await evaluate(`(async () => {
            const dir = await navigator.storage.getDirectory();
            const handle = await dir.getFileHandle('source.md', { create: true });
            window.write = async text => {
                const writer = await handle.createWritable();
                await writer.write(text);
                await writer.close();
            };
            await write('sensitive original');
            window.showOpenFilePicker = async () => [{
                kind: 'file',
                getFile: () => window.denied ? Promise.reject(new Error('C:/hidden/name')) : handle.getFile()
            }];
            document.querySelector('.node-import .image-first-empty-action').click();
        })()`);
        const preview = 'document.querySelector("[data-file-import-preview]").value';
        const recover = '!document.querySelector("[data-file-import-recover]").hidden';
        await waitFor(preview + ' === "sensitive original"');
        await evaluate('write("changed document")');
        await waitFor(preview + ' === "changed document"');
        await evaluate('window.denied = true');
        await waitFor(recover);
        assert.equal(await evaluate(preview), '');
        assert.doesNotMatch(await evaluate('document.body.innerText'), /hidden\/name/);
        await evaluate('window.denied = false');
        await waitFor(preview + ' === "changed document"');
        await pause(1800);
        const saved = await evaluate(`(async () => {
            const db = await new Promise(resolve => indexedDB.open('cainflow:cainflow-web').onsuccess = e => resolve(e.target.result));
            const request = db.transaction('documents').objectStore('documents').getAll();
            return new Promise(resolve => request.onsuccess = () => resolve(JSON.stringify(request.result)));
        })()`);
        assert.match(saved, /source\.md/);
        assert.doesNotMatch(saved, /sensitive original|changed document|blob:|data:text/);
        await evaluate('window.wasOpen = true');
        await send('Page.reload');
        await waitFor('!window.wasOpen && window.__cainflowAppReady && document.querySelector("[data-file-import-recover]")');
        await waitFor(recover);
        await evaluate('window.showOpenFilePicker = async () => { throw new DOMException("cancel", "AbortError"); }');
        await click('[data-file-import-recover]');
        assert.equal(await evaluate('document.querySelector("[data-file-import-name]").textContent'), 'source.md');
        await evaluate(`window.showOpenFilePicker = async () => [await (await navigator.storage.getDirectory()).getFileHandle('source.md')]`);
        await click('[data-file-import-recover]');
        await waitFor(preview + ' === "changed document"');

        // No handle API: use only the temporary File picked by this page.
        await evaluate(`(() => {
            delete window.showOpenFilePicker;
            const click = HTMLInputElement.prototype.click;
            HTMLInputElement.prototype.click = function () {
                if (this.type !== 'file') return click.call(this);
                const transfer = new DataTransfer();
                transfer.items.add(new File(['fallback'], 'new.txt'));
                this.files = transfer.files;
                this.dispatchEvent(new Event('change'));
                HTMLInputElement.prototype.click = click;
            };
            document.querySelector('[data-file-import-replace]').click();
        })()`);
        await waitFor(preview + ' === "fallback"');
    });
});

test('Web restores an authorized original on reload without copying it into the workflow', async () => {
    await withSite('/preview/', async ({ evaluate, waitFor, send, click }) => {
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=ImageImport]');
        await waitFor('document.querySelector(".node-import")');
        await evaluate(`(async () => {
            const dir = await navigator.storage.getDirectory();
            const handle = await dir.getFileHandle('persisted.md', { create: true });
            const stream = await handle.createWritable();
            await stream.write('first text');
            await stream.close();
            window.showOpenFilePicker = async () => [handle];
            document.querySelector('.node-import .image-first-empty-action').click();
        })()`);
        const preview = 'document.querySelector("[data-file-import-preview]")?.value';
        await waitFor(preview + ' === "first text"');
        await waitFor(`(async () => {
            const {openWebDocuments} = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(window.__cainflowRuntime.siteId);
            const json = JSON.stringify((await db.read('session')).value || {});
            db.close();
            return json.includes('persisted.md') && !json.includes('first text');
        })()`);
        await evaluate(`(async () => {
            window.before = true;
            const dir = await navigator.storage.getDirectory();
            const stream = await (await dir.getFileHandle('persisted.md')).createWritable();
            await stream.write('new text');
            await stream.close();
        })()`);
        await send('Page.reload');
        await waitFor('!window.before && window.__cainflowAppReady');
        await waitFor(preview + ' === "new text"');
    });
});

test('Web original drops and run inputs lock the chosen version and deliver matching text, image and video', { timeout: 60000 }, async () => {
    const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    await withSite('/', async ({ evaluate, waitFor }) => {
        await evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(new File(['drop text'], 'dropped.txt', { type: 'text/plain' }));
            document.getElementById('canvas-container').dispatchEvent(new DragEvent('drop', {
                dataTransfer: transfer, clientX: 200, clientY: 250, bubbles: true, cancelable: true
            }));
        })()`);
        await waitFor('document.querySelector("[data-file-import-preview]")?.value === "drop text"');
        const result = await evaluate(`(async () => {
            const { registerWebDrop } = await import('./js/features/workflow/web-original-files.js');
            const { createFileImportRunReader, stripOriginalFileCopies } = await import('./js/features/workflow/file-import.js');
            const read = createFileImportRunReader('active');
            let text = new File(['before'], 'secret.txt', { lastModified: 123 });
            const item = { getAsFileSystemHandle: () => ({ kind: 'file', getFile: () => text }) };
            const node = await registerWebDrop(item, text, 'active', 'text');
            const first = await read(node, 'text');
            text = new File(['after'], 'secret.txt', { lastModified: 456 });
            const second = await read(node, 'text');
            const rejected = p => p.then(() => false, e => e.fileImportFailure === true);
            const incompatible = await rejected(read(node, 'image'));
            const stale = await rejected(read(node, 'file'));
            const latest = await createFileImportRunReader('active')(node, 'text');
            const wrongScope = await rejected(createFileImportRunReader('other')(node, 'text'));
            const png = new File([Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))], 'red.png', { type: 'image/png' });
            const picture = await registerWebDrop(null, png, 'active', 'image');
            const bytes = await read(picture, 'image', { type: 'ImageGenerate' });
            const url = await read(picture, 'image', { type: 'ImagePreview' });
            const image = new Image();
            image.src = url;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 32;
            const stream = canvas.captureStream(10);
            const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
            const chunks = [];
            recorder.ondataavailable = event => chunks.push(event.data);
            const finished = new Promise(resolve => recorder.onstop = resolve);
            recorder.start();
            for (let i = 0; i < 5; i++) {
                canvas.getContext('2d').drawImage(image, i, i);
                await new Promise(resolve => setTimeout(resolve, 90));
            }
            recorder.stop();
            await finished;
            stream.getTracks().forEach(track => track.stop());
            const file = new File(chunks, 'video.webm', { type: 'video/webm' });
            const video = await read(await registerWebDrop(null, file, 'active', 'video'), 'video');
            const player = document.createElement('video');
            await new Promise((resolve, reject) => {
                player.onloadeddata = resolve;
                player.onerror = () => reject(new Error('Cannot play the original video'));
                player.src = video.url;
            });
            const saved = stripOriginalFileCopies({ data: { video, image: url } }, { imageData: url, video });
            return [first, second, latest, incompatible, stale, wrongScope, bytes, image.naturalWidth > 0,
                video.mimeType, player.videoWidth, video.size === file.size, saved];
        })()`);
        assert.deepEqual(result, ['before', 'before', 'after', true, true, true, 'data:image/png;base64,' + png,
            true, 'video/webm', 32, true, {}]);
    });
});

test('Web original attachments use opt-in signed links and never publish the local URL', async () => {
    await withSite('/preview/', async ({ evaluate }) => {
        const result = await evaluate(`(async () => {
            const { registerWebDrop } = await import('./js/features/workflow/web-original-files.js');
            const { createFileImportRunReader } = await import('./js/features/workflow/file-import.js');
            const { configureStorage } = await import('./js/features/media/object-storage.js');
            const { prepareModelFileAttachments } = await import('./js/features/execution/model-file-attachments.js');
            const provider = { id: 'test', endpoint: 'https://model.invalid' };
            await configureStorage(provider, { endpoint: 'https://objects.invalid', region:'auto', bucket:'testing', prefix:'web',
                accessKey:'example', secretKey:'local-only', ttl:30, files:true });
            const original = new File(['PDF sample'], 'private.pdf', { type: 'application/pdf' });
            const node = await registerWebDrop(null, original, 'active', 'file');
            const input = await createFileImportRunReader('active')(node, 'file');
            let content;
            const originalFetch = window.fetch;
            window.fetch = async (url, init) => {
                if (!String(url).startsWith('https://objects.invalid/')) return originalFetch(url, init);
                if (init.method === 'PUT') content = await init.body.text();
                return new Response('x', { status: content ? 200 : 404 });
            };
            try {
                const [file] = await prepareModelFileAttachments(input, { provider, task:'image', protocol:'google' });
                return { content, url:file.fileUri };
            } finally { window.fetch = originalFetch; await configureStorage(provider, null); }
        })()`);
        assert.equal(result.content, 'PDF sample');
        assert.equal(new URL(result.url).origin, 'https://objects.invalid');
        assert.doesNotMatch(result.url, /private.pdf|local-only|blob:/);
    });
});
