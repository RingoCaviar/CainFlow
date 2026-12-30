import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';

const png = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const setup = `(async () => {
    const { createWebHistory } = await import('./js/services/web-history.js');
    const { openWebDocuments, openOriginalsDirectory } = await import('./js/services/web-documents.js');
    const { siteId } = window.__cainflowRuntime;
    window.db = await openWebDocuments(siteId);
    window.folder = await openOriginalsDirectory(siteId);
    window.library = createWebHistory(folder, db);
    window.sample = ${JSON.stringify(png)};
    window.picture = { image: sample, prompt: 'Hello', model: 'Offline' };
    window.archive = createWebHistory;
})()`;

async function reopen({ send, evaluate, waitFor }) {
    await evaluate('window.beforeReopen = true');
    await send('Page.reload');
    await waitFor('!window.beforeReopen && window.__cainflowAppReady');
    await evaluate(setup);
}

test('Web export directory survives reload and keeps site originals when permission expires', async () => {
    await withSite('/history/', async app => {
        const { evaluate, click, waitFor } = app;
        const settings = async () => {
            await click('#btn-settings');
            await click('#settings-tab-button-general');
            await click('#general-settings-category-generation');
            await waitFor('document.querySelector("#web-dir-choose")?.disabled === false');
        };
        await evaluate(`window.showDirectoryPicker = async () => (await navigator.storage.getDirectory())
            .getDirectoryHandle('outputs', {create:true})`);
        await settings();
        assert.ok(await evaluate('["#web-dir-grant","#web-dir-clear"].every(s => !document.querySelector(s).checkVisibility())'));
        await click('#web-dir-choose');
        const ready = 'document.querySelector("#global-dir-badge").textContent.includes("自动保存到 outputs")';
        await waitFor(ready);
        await click('#setting-image-save-use-prompt-filename');
        await click('#settings-close');
        await evaluate(setup);
        await waitFor('db.read("session").then(s => s.value?.imageSaveUsePromptFilename)');
        await reopen(app);
        await settings();
        await waitFor(ready);
        assert.equal(await evaluate('document.querySelector("#setting-image-save-use-prompt-filename").checked'), true);
        await evaluate(`library.saveHistoryEntry({...picture, prompt:'Example/test', usePromptFilename:true})`);
        const names = `(async () => {
            const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('outputs');
            return Array.fromAsync(dir.keys());
        })()`;
        const [filename] = await evaluate(names);
        assert.match(filename, /^Example_test_.*\.png$/);
        await evaluate(`FileSystemDirectoryHandle.prototype.queryPermission = async () => 'denied';
            library.saveHistoryEntry({mediaType:'video', videoBlob: new Blob(['bytes'], {type:'video/mp4'})})`);
        await waitFor('document.body.innerText.includes("未能复制到指定目录")');
        assert.equal(await evaluate('library.getHistoryCount()'), 2);
        assert.deepEqual(await evaluate(names), [filename]);
        await click('#web-dir-clear');
        await waitFor('document.querySelector("#web-dir-clear").hidden');
        await evaluate('library.saveHistoryEntry(picture)');
        assert.deepEqual(await evaluate(names), [filename]);
    });
});

test('Web history downloads a verified original after cache removal and checks deletion against the confirmed version', async () => {
    await withSite('/history/', async app => {
        const { evaluate, click, waitFor } = app;
        await evaluate(setup);
        const id = await evaluate(`(async () => {
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const { media } = createWebWorkflows(db);
            const file = (await fetch(sample)).blob();
            await media.putMediaAsset(await file, 'history-test', 'example');
            const { fileId } = await library.saveHistoryEntry(picture);
            const root = await navigator.storage.getDirectory();
            const site = await root.getDirectoryHandle('cainflow-' + db.siteId);
            await site.removeEntry('cache', { recursive: true });
            return fileId;
        })()`);
        await reopen(app);
        assert.equal(await evaluate('library.getHistoryEntry(' + id + ').then(entry => entry.image)'), png);
        await click('#btn-history');
        await waitFor('!!document.querySelector("#history-list .history-card")');
        await click('#history-list .history-card');
        await waitFor('document.querySelector("#history-preview-img").naturalWidth > 0');
        await evaluate(`window.showSaveFilePicker = async () => ({ createWritable: async () => ({
            write: async blob => { window.saved = Array.from(new Uint8Array(await blob.arrayBuffer())) },
            close: async () => {}
        }) })`);
        await click('#btn-download-preview');
        await waitFor('window.saved?.length');
        assert.deepEqual(await evaluate('saved'), [...Buffer.from(png.split(',')[1], 'base64')]);
        await click('#btn-close-preview');
        const dialog = '#app-action-dialog:not(.hidden)';
        const remove = async () => {
            await click('#history-list .delete-btn');
            await waitFor('!!document.querySelector("' + dialog + '")');
            assert.match(await evaluate('document.querySelector("' + dialog + '").innerText'), /永久删除当前浏览器/);
        };
        await remove();
        await click(dialog + ' [data-dialog-style-1-action=cancel]');
        assert.equal(await evaluate('library.getHistoryCount()'), 1);
        await remove();
        await evaluate(`(async () => {
            const [item] = await library.getHistoryMetadata();
            const handle = await folder.getFileHandle(item.relativePath);
            const writer = await handle.createWritable();
            await writer.write(new Blob([await (await fetch(sample)).blob(), 'modified']));
            await writer.close();
        })()`);
        await click(dialog + ' [data-dialog-style-1-action=confirm]');
        await waitFor('document.body.innerText.includes("文件已变化")');
        assert.equal(await evaluate('library.getHistoryMetadata().then(rows => rows[0].prompt ?? null)'), null);
        await remove();
        await click(dialog + ' [data-dialog-style-1-action=confirm]');
        await waitFor('document.querySelector("#history-list").innerText.includes("暂无历史记录")');
        assert.equal(await evaluate('library.getHistoryCount()'), 0);
    });
});

test('Web history never substitutes a cached Blob for an original or publishes a failed save', async () => {
    await withSite('/', async app => {
        const { evaluate } = app;
        await evaluate(setup);
        const id = await evaluate('library.saveHistoryEntry(picture).then(x => x.fileId)');
        const results = await evaluate(`(async () => {
            const attempts = [];
            const capture = async api => {
                try { await api.saveHistoryEntry(picture); attempts.push('published'); }
                catch (error) { attempts.push(error.name + ':' + error.message); }
            };
            await capture(archive(null, db));
            const target = { getFileHandle(name, options) {
                if (!options) return folder.getFileHandle(name);
                return { createWritable: async () => ({
                    write() { throw new DOMException('Quota', 'QuotaExceededError') }, abort: async () => {}
                }) };
            } };
            await capture(archive(target, db));
            await capture(archive({ getFileHandle: async (name, options) => {
                if (!options) return folder.getFileHandle(name);
                return { createWritable: async () => ({ write() {}, close() {} }),
                    getFile: async () => new Blob(['corrupt']) };
            } }, db));
            await capture(archive(folder, { ...db, write(...args) {
                if (args[1].pending) return db.write(...args);
                throw new Error('interrupted after write');
            } }));
            await capture(archive({ getFileHandle: async (name, options) => {
                if (!options) return folder.getFileHandle(name);
                return { createWritable: async () => ({
                    write() {},
                    close() { throw new Error('close failed'); },
                    abort() { attempts.push('aborted'); throw new Error('already closed'); }
                }), getFile() { attempts.push('unexpected read'); } };
            } }, db));
            return attempts;
        })()`);
        assert.match(results[0], /目录不可用/);
        assert.match(results[1], /QuotaExceededError/);
        assert.match(results[2], /校验失败/);
        assert.match(results[3], /interrupted after write/);
        assert.deepEqual(results.slice(4), ['aborted', 'Error:close failed']);
        for (let n = 0; n < 2; n++) {
            await reopen(app);
            assert.equal(await evaluate('library.getHistoryCount()'), 2);
            assert.equal(await evaluate('library.getHistoryEntry(' + id + ').then(x => x.image)'), png);
        }
    });
});

test('directory history discovers nested files and reopens original video independently of the metadata index', async () => {
    await withSite('/', async app => {
        const { evaluate, click, waitFor } = app;
        await evaluate(setup);
        const [id, bytes] = await evaluate(`(async () => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 32;
            const stream = canvas.captureStream(10);
            const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
            const chunks = [];
            recorder.ondataavailable = event => chunks.push(event.data);
            const finished = new Promise(resolve => recorder.onstop = resolve);
            recorder.start();
            for (let n = 0; n < 4; n++) {
                canvas.getContext('2d').fillRect(n, n, 16, 16);
                await new Promise(resolve => setTimeout(resolve, 120));
            }
            recorder.stop();
            await finished;
            stream.getTracks().forEach(track => track.stop());
            const videoBlob = new Blob(chunks, { type: 'video/webm' });
            const result = await library.saveHistoryEntry({ mediaType: 'video', videoBlob, prompt: 'clip' });
            const [video] = await library.getHistoryMetadata();
            await db.write('history:' + video.relativePath, null, { isCurrent: () => true });
            const nested = await folder.getDirectoryHandle('nested', { create: true });
            const handle = await nested.getFileHandle('manual.png', { create: true });
            const writer = await handle.createWritable();
            await writer.write(await (await fetch(sample)).blob());
            await writer.close();
            return [result.fileId, Array.from(new Uint8Array(await videoBlob.arrayBuffer()))];
        })()`);
        await reopen(app);
        assert.deepEqual(await evaluate('library.getHistoryMetadata({imagesOnly:true}).then(rows => rows.map(x => x.relativePath))'),
            ['nested/manual.png']);
        await click('#btn-history');
        await waitFor('document.querySelectorAll("#history-list .history-card").length === 2');
        assert.equal(await evaluate(`(() => {
            const grid = document.getElementById('history-list');
            return grid.scrollWidth <= grid.clientWidth && grid.querySelector('.history-card').offsetWidth === 145;
        })()`), true, 'both fixed history tiles fit without horizontal scrolling');
        assert.equal(await evaluate("document.getElementById('btn-col-decrease').disabled"), true);
        for (let i = 2; i < 5; i++) await click('#btn-col-increase');
        assert.equal(await evaluate("document.getElementById('btn-col-increase').disabled"), true);
        for (let i = 5; i > 2; i--) await click('#btn-col-decrease');
        assert.equal(await evaluate("document.getElementById('btn-col-decrease').disabled"), true);
        await click('#history-list .history-card[data-id="' + id + '"]');
        await waitFor('document.querySelector("#history-preview-video")?.videoWidth === 32');
        await evaluate(`document.addEventListener('click', event => {
            if (!event.target.matches('a[download]')) return;
            event.preventDefault();
            window.saved = fetch(event.target.href).then(r => r.arrayBuffer()).then(data => Array.from(new Uint8Array(data)));
        }, true)`);
        await click('#btn-download-preview');
        await waitFor('!!window.saved');
        assert.deepEqual(await evaluate('saved'), bytes);
        await evaluate("folder.removeEntry('nested', { recursive: true })");
        assert.equal(await evaluate('library.getHistoryCount()'), 1);
    });
});

test('Web keeps history available for download when the writable directory probe hits quota', async () => {
    await withSite('/', async app => {
        const { evaluate, send, waitFor, click } = app;
        await evaluate(setup);
        await evaluate('library.saveHistoryEntry(picture)');
        await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `FileSystemFileHandle.prototype.createWritable = async () => {
                throw new DOMException('No space', 'QuotaExceededError');
            }`
        });
        await evaluate('window.beforeReopen = true');
        await send('Page.reload');
        await waitFor('!window.beforeReopen && window.__cainflowAppReady');
        await click('#btn-history');
        await waitFor('!!document.querySelector("#history-list .history-card")');
        await click('#history-list .history-card');
        await waitFor('document.querySelector("#history-preview-img").naturalWidth > 0');
        assert.equal(await evaluate('document.querySelector("#btn-download-preview").disabled'), false);
    });
});
