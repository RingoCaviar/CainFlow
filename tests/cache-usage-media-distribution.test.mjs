import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeneralSettings } from '../js/features/settings/general-settings.js';

test('physical media size uses MB for zero, small, large and unknown amounts', async t => {
    const display = {};
    let actualMediaBytes;
    t.mock.method(globalThis, 'fetch', async () => Response.json({ actualMediaBytes }));
    const api = createGeneralSettings({
        ctx: { state: { cacheSizes: {} }, documentRef: { getElementById: id => id === 'cache-size-display' ? display : null } },
        dialogs: {}
    });
    for (const [bytes, label] of [[0, '0 MB'], [7, '< 0.01 MB'], [1.25 * 1024 ** 2, '1.25 MB'],
        [1024 ** 3, '1,024 MB'], [undefined, '暂时读不到']]) {
        actualMediaBytes = bytes;
        await api.updateCacheUsage();
        assert.equal(display.textContent, label);
    }
});

test('cache usage coalesces background polls and keeps the newest forced refresh', async () => {
    const originalFetch = globalThis.fetch;
    const responses = [];
    const display = { textContent: '' };
    globalThis.fetch = () => new Promise((resolve) => responses.push(resolve));
    try {
        const api = createGeneralSettings({
            ctx: { state: { cacheSizes: {} }, storeHistoryName: 'history', storeAssetsName: 'assets',
                getActiveWorkflowId: () => '', documentRef: { getElementById: (id) => id === 'cache-size-display' ? display : null } },
            dialogs: {}
        });
        const first = api.updateCacheUsage();
        const duplicate = api.updateCacheUsage();
        assert.equal(responses.length, 1);
        const latest = api.updateCacheUsage(true);
        assert.equal(responses.length, 2);
        responses[1]({ ok: true, json: async () => ({ actualMediaBytes: 2 * 1024 * 1024 }) });
        await latest;
        responses[0]({ ok: true, json: async () => ({ actualMediaBytes: 1024 * 1024 }) });
        await Promise.all([first, duplicate]);
        assert.equal(display.textContent, '2 MB');
    } finally { globalThis.fetch = originalFetch; }
});

test('switching workflows starts a new usage request instead of reusing the previous one', async () => {
    const originalFetch = globalThis.fetch;
    const responses = [];
    const display = { textContent: '' };
    let workflowId = 'first';
    globalThis.fetch = (url) => new Promise((resolve) => responses.push({ url, resolve }));
    try {
        const api = createGeneralSettings({
            ctx: { state: { cacheSizes: {} }, storeHistoryName: 'history', storeAssetsName: 'assets',
                getActiveWorkflowId: () => workflowId, documentRef: { getElementById: (id) => id === 'cache-size-display' ? display : null } },
            dialogs: {}
        });
        const first = api.updateCacheUsage();
        workflowId = 'second';
        const second = api.updateCacheUsage();
        assert.equal(responses.length, 2);
        assert.match(responses[1].url, /workflowId=second/);
        responses[1].resolve({ ok: true, json: async () => ({ actualMediaBytes: 3 * 1024 * 1024 }) });
        await second;
        responses[0].resolve({ ok: true, json: async () => ({ actualMediaBytes: 1024 * 1024 }) });
        await first;
        assert.equal(display.textContent, '3 MB');
    } finally { globalThis.fetch = originalFetch; }
});

test('background cache changes skip the closed drawer and opening forces a fresh audit', async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    const display = { textContent: '' };
    const sidebar = { classList: { contains: () => false } };
    globalThis.fetch = async () => {
        requests += 1;
        return { ok: true, json: async () => ({ actualMediaBytes: 1024 * 1024 }) };
    };
    try {
        const api = createGeneralSettings({
            ctx: { state: { cacheSizes: {} }, storeHistoryName: 'history', storeAssetsName: 'assets',
                getActiveWorkflowId: () => '', documentRef: { getElementById: (id) => ({
                    'cache-sidebar': sidebar, 'cache-size-display': display
                })[id] || null } },
            dialogs: {}
        });
        await api.updateCacheUsage();
        assert.equal(requests, 0);
        await api.updateCacheUsage(true);
        assert.equal(requests, 1);
        assert.equal(display.textContent, '1 MB');
    } finally { globalThis.fetch = originalFetch; }
});
