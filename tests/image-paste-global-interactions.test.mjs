import assert from 'node:assert/strict';
import test from 'node:test';
import { createClipboardControllerApi } from '../js/features/ui/clipboard-controller.js';
import { createGlobalInteractionsApi } from '../js/features/ui/global-interactions.js';

function createPasteHarness() {
    const handlers = new Map();
    const imported = [];
    let nextId = 0;
    const canvasContainer = { addEventListener() {}, contains: () => true, closest: () => null, nodeType: 1 };
    const documentRef = {
        activeElement: null,
        addEventListener(type, handler) { handlers.set(type, handler); },
        querySelectorAll() { return []; },
        getElementById() { return null; }
    };
    const state = {
        nodes: new Map([['generator', { id: 'generator', type: 'ImageGenerate', x: 0, y: 0, data: {} }]]),
        selectedNodes: new Set(['generator']), connections: [], runningNodeIds: new Set(),
        isMouseOverCanvas: true, mouseCanvas: { x: 10, y: 20 }, canvas: { x: 0, y: 0, zoom: 1 }
    };
    const clipboard = createClipboardControllerApi({ state, documentRef, showToast() {} });
    const api = createGlobalInteractionsApi({
        state, canvasContainer, documentRef,
        windowRef: { addEventListener() {}, innerWidth: 100, innerHeight: 100 },
        clipboardControllerApi: clipboard,
        addNode: () => `node-${++nextId}`,
        loadImageFile: (id, file) => imported.push([id, file]),
        pasteNode: () => imported.push(['internal']),
        showToast() {}, scheduleSave() {}
    });
    api.initGlobalInteractions();
    return {
        imported, clipboard,
        paste(file, { useFiles = false, omitItemType = false, omitFileType = false } = {}) {
            const clipboardFile = omitFileType ? new Blob([file], { type: '' }) : file;
            const clipboardData = {
                items: useFiles ? [] : [{ kind: 'file', type: omitItemType ? '' : file.type, getAsFile: () => clipboardFile }],
                files: useFiles ? [clipboardFile] : [],
                getData: () => ''
            };
            handlers.get('paste')({ target: canvasContainer, clipboardData, preventDefault() {}, stopImmediatePropagation() {} });
        }
    };
}

test('two deliberate image paste events both import images', () => {
    const harness = createPasteHarness();
    harness.paste(new Blob(['first'], { type: 'image/png' }));
    harness.paste(new Blob(['second'], { type: 'image/png' }));
    assert.equal(harness.imported.length, 2);
});

test('actual clipboard image wins over an older internal node clipboard', () => {
    const harness = createPasteHarness();
    harness.clipboard.copySelectedNode();
    harness.clipboard.markNativeClipboardWrite();
    const file = new Blob(['pixels'], { type: 'image/png' });
    harness.paste(file);
    assert.deepEqual(harness.imported, [['node-1', file]]);
});

test('a WebView without native copy support pastes the latest node over stale pixels until a native copy occurs', () => {
    const harness = createPasteHarness();
    const file = new Blob(['pixels'], { type: 'image/png' });
    harness.clipboard.copySelectedNode();
    harness.paste(file, { useFiles: true });
    harness.paste(file);
    harness.clipboard.markNativeClipboardEvent();
    harness.paste(file);
    assert.deepEqual(harness.imported, [['internal'], ['internal'], ['node-1', file]]);
});

test('image paste accepts a WebView file when clipboard items are empty', () => {
    const harness = createPasteHarness();
    harness.paste(new Blob(['pixels'], { type: 'image/png' }), { useFiles: true });
    assert.equal(harness.imported.length, 1);
});

test('image paste accepts a file item whose MIME type exists only on the file', () => {
    const harness = createPasteHarness();
    harness.paste(new Blob(['pixels'], { type: 'image/png' }), { omitItemType: true });
    assert.equal(harness.imported.length, 1);
});

test('image paste accepts a file item whose MIME type exists only on the clipboard item', () => {
    const harness = createPasteHarness();
    harness.paste(new Blob(['pixels'], { type: 'image/png' }), { omitFileType: true });
    assert.equal(harness.imported.length, 1);
});

test('internal node paste still works when the native event has no image', () => {
    const harness = createPasteHarness();
    harness.clipboard.copySelectedNode();
    harness.paste({ type: 'text/plain' });
    assert.deepEqual(harness.imported, [['internal']]);
});
