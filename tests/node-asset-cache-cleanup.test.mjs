import assert from 'node:assert/strict';
import test from 'node:test';
import { createUiControllerApi } from '../js/features/ui/ui-controller.js';

function drawer(t, { clean, caches, beforeRetry, undoStack = ['record'], release } = {}) {
    const elements = new Map();
    const listeners = new Map();
    for (const id of [
        'btn-clear-unused-assets', 'btn-clear-temporary-cache', 'btn-clear-cache-undo', 'btn-toggle-cache', 'cache-sidebar',
        'cache-assets-result', 'cache-temp-result', 'cache-undo-result', 'cache-undo-hint', 'cache-temp-hint'
    ]) {
        elements.set(id, { textContent: '', disabled: false, classList: { contains: () => true },
            addEventListener(type, handler) { this[type] = handler; } });
    }
    const actions = [];
    const state = { nodes: new Map(), undoStack, redoStack: [] };
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
        if (url.endsWith('safety-status')) return Response.json({ safety: { state: 'healthy' } });
        if (url.endsWith('integrity-report')) return new Response('', { status: 404 });
        assert.equal(url, '/api/storage/maintenance');
        const body = JSON.parse(options.body);
        actions.push(body.action);
        if (body.action === 'scan-media-integrity') {
            assert.equal('workflows' in body, false);
            beforeRetry?.();
            return Response.json({ complete: true });
        }
        assert.deepEqual(body, body.action === 'clear-assets'
            ? { action: 'clear-assets', mode: 'unused' } : { action: 'clear-temporary-files' });
        return Response.json({ success: true, ...(await clean?.(body.action)) });
    });
    const api = createUiControllerApi({
        state, clearUndoStack: async () => {
            await release?.();
            state.undoStack.length = state.redoStack.length = 0;
        },
        documentRef: { getElementById: id => elements.get(id), defaultView: { caches },
            addEventListener: (name, handler) => listeners.set(name, handler),
            createElement: () => ({ classList: { add() {}, remove() {} }, querySelector: () => null }),
            body: { appendChild(dialog) { elements.set(dialog.id, dialog); } } },
        localStorageRef: {}, indexedDbRef: {}, locationRef: {}, confirmRef: () => true, alertRef() {},
        settingsControllerApi: { updateCacheUsage() {} }
    });
    api.initCache();
    function chooseUndo(choice) {
        const click = elements.get('btn-clear-cache-undo').click();
        elements.get('cache-clear-undo-dialog').onclick({ preventDefault() {},
            target: { closest: () => ({ getAttribute: () => choice }) } });
        return click;
    }
    return { actions, state, chooseUndo, get: id => elements.get(id),
        updateHistory: () => listeners.get('cainflow:undo-records-changed')() };
}

test('asset cleanup deletes unused assets only and blocks overlapping actions', async t => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const { actions, get } = drawer(t, { clean: () => pending, caches: { keys: () => assert.fail() } });
    const assets = get('btn-clear-unused-assets');
    const click = assets.click();
    assert.equal(assets.disabled, true);
    await Promise.all([assets.click(), get('btn-clear-temporary-cache').click(), get('btn-clear-cache-undo').click()]);
    finish({ assetsDeleted: 2, orphanFilesDeleted: 1 });
    await click;
    assert.deepEqual(actions, ['clear-assets']);
    assert.equal(assets.disabled, false);
    assert.equal(get('cache-assets-result').textContent, '已清理 3 项素材。');
    assert.equal(get('cache-temp-result').textContent, '');
});

test('asset checks distinguish an empty result from partial cleanup', async t => {
    let response = {};
    const { get } = drawer(t, { clean: () => response });
    await get('btn-clear-unused-assets').click();
    assert.match(get('cache-assets-result').textContent, /没有闲置素材/);
    response = { assetsDeleted: 1, candidatesRetained: 2, orphanFilesFailed: 1 };
    await get('btn-clear-unused-assets').click();
    assert.equal(get('cache-assets-result').textContent, '已清理 1 项素材。还有 3 项未清理，请稍后再试。');
});

test('temporary cleanup removes temporary files and browser caches independently of assets and undo', async t => {
    const { get, state, actions } = drawer(t, { clean: () => ({ temporaryDeleted: 2 }),
        caches: { keys: async () => ['cache'], delete: async () => true } });
    await get('btn-clear-temporary-cache').click();
    assert.deepEqual(actions, ['clear-temporary-files']);
    assert.match(get('cache-temp-result').textContent, /已清理 3 项/);
    assert.equal(get('cache-assets-result').textContent, '');
    assert.equal(state.undoStack.length, 1);
});

test('temporary cleanup reports empty, partial and failed browser deletions in its own row', async t => {
    let keys = [], failed = 0;
    const { get } = drawer(t, { clean: () => ({ temporaryFailed: failed }),
        caches: { keys: async () => keys, delete: async key => key === 'removed' } });
    await get('btn-clear-temporary-cache').click();
    assert.match(get('cache-temp-result').textContent, /没有需要清理的临时文件/);
    keys = ['removed', 'blocked'];
    failed = 2;
    await get('btn-clear-temporary-cache').click();
    const result = get('cache-temp-result').textContent;
    assert.match(result, /已清理 1 项/);
    assert.match(result, /2 个临时文件未能删除/);
    assert.match(result, /浏览器缓存未清理完/);
});

test('asset cleanup retries guarded files after checking saved canvases', async t => {
    let checked = false;
    const { actions, get } = drawer(t, {
        clean: () => checked ? { assetsDeleted: 1 } : { gcSuspended: true, orphanFilesDeleted: 2 },
        beforeRetry: () => { checked = true; }
    });
    await get('btn-clear-unused-assets').click();
    assert.deepEqual(actions, ['clear-assets', 'scan-media-integrity', 'clear-assets']);
    assert.equal(get('cache-assets-result').textContent, '已清理 3 项素材。');
});

test('undo cleanup waits for release and disables the action until there are new undo or redo records', async t => {
    let released = false;
    const { get, state, actions, chooseUndo, updateHistory } = drawer(t, {
        release: async () => { await Promise.resolve(); released = true; }
    });
    await chooseUndo('confirm');
    assert.equal(released, true);
    assert.equal(get('btn-clear-cache-undo').disabled, true);
    assert.match(get('cache-undo-result').textContent, /已清空当前画布的撤销记录/);
    assert.match(get('cache-undo-hint').textContent, /没有/);
    state.redoStack.push('text-only snapshot');
    updateHistory();
    assert.equal(get('btn-clear-cache-undo').disabled, false);
    assert.match(get('cache-undo-hint').textContent, /1 条/);
    assert.equal(get('cache-undo-result').textContent, '');
    assert.deepEqual(actions, []);
});

test('cancelling preserves the undo stack and does not start a cleanup', async t => {
    const { get, state, actions, chooseUndo } = drawer(t, { release: () => assert.fail() });
    await chooseUndo('cancel');
    assert.equal(state.undoStack.length, 1);
    assert.equal(get('cache-undo-result').textContent, '');
    assert.deepEqual(actions, []);
});
