import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { startHistoryDownload } from '../js/features/history/history-download.js';
import { downloadPreviewImage } from '../js/features/media/preview-image-download.js';
import { saveZipArchive } from '../js/features/media/zip-download.js';

test('preview saves original bytes and format through desktop and browser pickers', async () => {
    const blob = new Blob(['original jpeg bytes'], { type: 'image/jpeg' });
    const notices = [];
    const options = { documentRef: {}, showToast: (...args) => notices.push(args) };
    let saved;
    assert.equal(await downloadPreviewImage(blob, { ...options, windowRef: {
        __cainflowDesktop: { saveFile: async (...args) => { saved = args; return 'chosen/image.jpg'; } }
    } }), 'saved');
    assert.deepEqual(saved.slice(0, 2), ['cainflow_export.jpg', 'image/jpeg']);
    assert.equal(saved[2], blob);
    let pickerOpened = false, closed = false;
    assert.equal(await downloadPreviewImage('data:image/jpeg;base64,eA==', { ...options,
        fetchRef: async () => { assert.equal(pickerOpened, true); return { ok: true, blob: async () => blob }; },
        windowRef: { showSaveFilePicker: async ({ suggestedName }) => {
            assert.equal(suggestedName, 'cainflow_export.jpg'); pickerOpened = true;
            return { createWritable: async () => ({ write: async value => { assert.equal(value, blob); }, close: async () => { closed = true; } }) };
        } }
    }), 'saved');
    assert.equal(closed, true);
});

test('preview cancellation is quiet and write failures are reported', async () => {
    const blob = new Blob(['original'], { type: 'image/png' });
    const notices = [];
    const options = { documentRef: {}, showToast: (...args) => notices.push(args) };
    assert.equal(await downloadPreviewImage(blob, { ...options, windowRef: {
        showSaveFilePicker: async () => { throw new DOMException('Cancelled', 'AbortError'); }
    } }), 'cancelled');
    assert.equal(await downloadPreviewImage(blob, { ...options, windowRef: {
        __cainflowDesktop: { saveFile: async () => null }
    } }), 'cancelled');
    assert.equal(notices.length, 0);
    let aborted = false;
    assert.equal(await downloadPreviewImage(blob, { ...options, windowRef: {
        showSaveFilePicker: async () => ({ createWritable: async () => ({
            write: async () => { throw new Error('disk full'); }, abort: async () => { aborted = true; }
        }) })
    } }), 'failed');
    assert.equal(aborted, true);
    assert.match(notices[0][0], /disk full/);
    assert.equal(notices[0][1], 'error');
});

test('preview falls back to a blob download with the original extension', async () => {
    const link = { click() { this.clicked = true; }, remove() {} };
    assert.equal(await downloadPreviewImage(new Blob(['webp'], { type: 'image/webp' }), {
        documentRef: { createElement: () => link, body: { appendChild() {} } },
        windowRef: { setTimeout: task => task() }
    }), 'started');
    assert.equal(link.download, 'cainflow_export.webp');
    assert.equal(link.clicked, true);
    assert.match(link.href, /^blob:/);
});

test('preview downloads GIF and SVG output using its native format and untouched bytes', async () => {
    for (const [format, mime, original] of [
        ['gif', 'image/gif', Buffer.from('GIF89a')],
        ['svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]
    ]) {
        const source = `data:${mime};base64,${original.toString('base64')}`;
        const windowRef = { __cainflowDesktop: { async saveFile(name, type, blob) {
            assert.equal(name, `cainflow_export.${format}`);
            assert.equal(type, mime);
            assert.deepEqual(Buffer.from(await blob.arrayBuffer()), original);
            return true;
        } } };
        assert.equal(await downloadPreviewImage(source, { windowRef, documentRef: {} }), 'saved');
    }
});

test('ZIP export passes ordered Unicode entries and their original bytes to native save', async () => {
    const entries = [
        { path: '01_主图.jpg', bytes: Buffer.from('unmodified JPEG') },
        { path: '03_详情图.webp', bytes: Buffer.from('unmodified WebP') }
    ];
    let savedArchive;
    const windowRef = {
        __cainflowDesktop: { saveFile: async (filename, mime, blob) => {
            assert.equal(filename, '商品套图.zip');
            assert.equal(mime, 'application/zip');
            savedArchive = Buffer.from(await blob.arrayBuffer());
            return 'chosen/商品套图.zip';
        } },
        showSaveFilePicker: () => assert.fail('desktop should use native save')
    };

    assert.equal(await saveZipArchive('商品套图.zip', async () => entries, { windowRef, documentRef: {} }), 'saved');
    assert.equal(savedArchive.readUInt32LE(0), 0x04034b50);
    assert.ok(savedArchive.readUInt16LE(6) & 0x0800, 'ZIP entry names use UTF-8');
    for (const entry of entries) assert.ok(savedArchive.includes(Buffer.concat([Buffer.from(entry.path), entry.bytes])));
    assert.ok(savedArchive.indexOf(entries[0].path) < savedArchive.indexOf(entries[1].path));
});

test('browser ZIP export reserves its picker before reading and skips reading on cancel', async () => {
    const events = [];
    const options = { documentRef: {}, windowRef: {
        showSaveFilePicker: async ({ suggestedName }) => {
            assert.equal(suggestedName, 'suite.zip');
            events.push('picker');
            return { createWritable: async () => ({
                write: async blob => events.push(blob.type),
                close: async () => events.push('close')
            }) };
        }
    } };
    const readEntries = async () => {
        events.push('read');
        return [{ path: 'main.png', bytes: Buffer.from('image') }];
    };
    assert.equal(await saveZipArchive('suite.zip', readEntries, options), 'saved');
    assert.deepEqual(events, ['picker', 'read', 'application/zip', 'close']);

    options.windowRef.showSaveFilePicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
    assert.equal(await saveZipArchive('suite.zip', () => assert.fail('cancel must skip reads'), options), 'cancelled');
});

test('failed ZIP writes abort their writable stream and preserve the original error', async () => {
    let aborted = false;
    const failure = new Error('disk full');
    await assert.rejects(saveZipArchive('suite.zip', async () => [{ path: 'main.png', bytes: Buffer.from('image') }], {
        documentRef: {}, windowRef: { showSaveFilePicker: async () => ({
            createWritable: async () => ({
                write: async () => { throw failure; },
                abort: async () => { aborted = true; }
            })
        }) }
    }), failure);
    assert.equal(aborted, true);
});

test('ZIP export preserves original Blob bytes when the archive worker cannot start', async () => {
    const original = new Blob(['original image bytes'], { type: 'image/jpeg' });
    let terminated = false;
    let saved;
    class UnavailableWorker extends EventTarget {
        postMessage() {
            this.dispatchEvent(new Event('error', { cancelable: true }));
        }

        terminate() {
            terminated = true;
        }
    }
    const windowRef = { Worker: UnavailableWorker, __cainflowDesktop: { async saveFile(_name, _type, blob) {
        saved = Buffer.from(await blob.arrayBuffer());
        return true;
    } } };
    const entries = [{ path: '主图.jpg', blob: original }];
    assert.equal(await saveZipArchive('suite.zip', async () => entries, { windowRef, documentRef: {} }), 'saved');
    assert.ok(terminated);
    assert.ok(saved.includes(Buffer.from('主图.jpgoriginal image bytes')));
});

test('closing the export owner terminates an active ZIP worker and skips native save', async () => {
    const controller = new AbortController();
    let terminated = false;
    class PendingWorker extends EventTarget {
        postMessage() {
            controller.abort();
        }

        terminate() {
            terminated = true;
        }
    }
    const windowRef = { Worker: PendingWorker, __cainflowDesktop: { saveFile: () => assert.fail('cancelled export must not save') } };
    const entries = [{ path: 'main.png', blob: new Blob(['image']) }];
    await assert.rejects(saveZipArchive('suite.zip', async () => entries, {
        windowRef, documentRef: {}, signal: controller.signal
    }), { name: 'AbortError' });
    assert.ok(terminated);
});

test('history image download reports a started request', async () => {
    const downloaded = [];
    const started = await startHistoryDownload(
        { id: 7, image: 'data:image/png;base64,image' },
        { downloadImage: (...args) => { downloaded.push(args); return true; } }
    );

    assert.equal(started, true);
    assert.deepEqual(downloaded, [['data:image/png;base64,image', 'cainflow_7.png']]);
});

test('history download reports failure for missing media and rejected download requests', async () => {
    assert.equal(await startHistoryDownload({ id: 8 }, { downloadImage: () => true }), false);
    assert.equal(await startHistoryDownload(
        { id: 9, image: 'data:image/png;base64,image' },
        { downloadImage: () => false }
    ), false);
});

test('desktop history downloads wait for the native save result', async () => {
    const saves = [];
    const windowRef = { __cainflowDesktop: {
        saveFile: async (...args) => { saves.push(args); return 'C:/exports/media'; }
    } };
    assert.equal(await startHistoryDownload({ id: 10, image: 'data:image/png;base64,AAAA' }, { windowRef }), true);
    assert.equal(await startHistoryDownload({ id: 11, mediaType: 'video', videoUrl: '/api/video/11' }, { windowRef }), true);
    assert.deepEqual(saves.map(([name, , source]) => [name, source]), [
        ['cainflow_10.png', 'data:image/png;base64,AAAA'],
        ['cainflow_11.mp4', '/api/video/11']
    ]);
    windowRef.__cainflowDesktop.saveFile = async () => null;
    assert.equal(await startHistoryDownload({ id: 12, image: 'data:image/png;base64,AAAA' }, { windowRef }), false);
});

test('the history preview uses the single-file save result', async () => {
    const source = await readFile(new URL('../js/features/history/history-preview.js', import.meta.url), 'utf8');

    assert.match(source, /startHistoryDownload/);
    assert.match(source, /已开始保存到本地/);
});

test('download feedback stays visible above an open history preview', async () => {
    const css = await readFile(new URL('../css/modules/13-drawers-history-log.css', import.meta.url), 'utf8');

    assert.match(css, /#history-preview-modal:not\(\.hidden\)\s*~\s*#toast-container\s*\{[\s\S]*?z-index:\s*calc\(var\(--layer-modal\)\s*\+\s*1\)/);
});

test('preview picker receives types filter and preserves versioned stems and explicit extensions', async () => {
    const blob = new Blob(['webp'], { type: 'image/webp' });
    const pickerCalls = [];
    const windowRef = {
        showSaveFilePicker: async (opts) => {
            pickerCalls.push(opts);
            return { createWritable: async () => ({ write: async () => {}, close: async () => {} }) };
        }
    };
    assert.equal(await downloadPreviewImage(blob, {
        filename: 'poster_v4.3.5',
        windowRef,
        documentRef: {},
        showToast: () => {}
    }), 'saved');
    assert.equal(pickerCalls[0].suggestedName, 'poster_v4.3.5.webp');
    assert.deepEqual(pickerCalls[0].types, [{ description: 'WebP 图片', accept: { 'image/webp': ['.webp'] } }]);
});

test('history image download infers real extension instead of hardcoding png', async () => {
    const downloaded = [];
    assert.equal(await startHistoryDownload(
        { id: 21, image: 'data:image/webp;base64,UklGRg==' },
        { downloadImage: (...args) => { downloaded.push(args); return true; } }
    ), true);
    assert.deepEqual(downloaded, [['data:image/webp;base64,UklGRg==', 'cainflow_21.webp']]);

    const saves = [];
    assert.equal(await startHistoryDownload(
        { id: 22, image: 'https://cdn.example.com/out/render.jpg?v=1' },
        { windowRef: { __cainflowDesktop: { saveFile: async (...args) => { saves.push(args); return 'ok'; } } } }
    ), true);
    assert.equal(saves[0][0], 'cainflow_22.jpg');
    assert.equal(saves[0][1], 'image/jpeg');
});
