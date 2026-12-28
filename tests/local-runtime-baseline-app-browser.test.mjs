import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser, waitForAutosave, reloadAppBrowser } from './helpers/app-browser.mjs';

const legacy = {
    autoCheckUpdatesOnLoad: false,
    models: [{ id: 'chat', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
    providers: [{ id: 'p', endpoint: 'https://example.test', apikey: 'P0dummy' }],
    nodes: [{ id: 'legacy', type: 'Text', x: 50, y: 100, text: 'old' }],
    connections: []
};
const sessionPath = '/api/storage/documents/session';

test('Python browser guards a pending legacy edit during write failure and restores after retry', async () => {
    await withAppBrowser(legacy, async app => {
        const { evaluate, waitFor } = app;
        await waitForAutosave(app);
        assert.equal(await evaluate("document.getElementById('legacy-text').value"), 'old');
        assert.equal(await evaluate('!!window.pywebview?.api'), false);
        const guarded = await evaluate(`(async () => {
            const { workflowManagerApi } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const native = window.fetch;
            window.failedWrites = 0;
            window.fetch = (url, options = {}) => {
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST') {
                    window.failedWrites++;
                    return Promise.resolve(Response.json({error:'test write failure'}, {status:503}));
                }
                return native(url, options);
            };
            window.restoreWrites = () => { window.fetch = native; return workflowManagerApi.flushAutosave().then(() => true); };
            const field = document.getElementById('legacy-text');
            field.value = 'edited';
            field.dispatchEvent(new Event('input', {bubbles:true}));
            workflowManagerApi.markActiveWorkflowDirty();
            return !window.dispatchEvent(new Event('beforeunload', {cancelable:true}));
        })()`);
        assert.equal(guarded, true);
        await waitFor('window.failedWrites > 0');
        await evaluate('restoreWrites()');
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `
            window.webStorageRequests = [];
            for (const [target, key] of [[navigator.storage, 'getDirectory'], [navigator.storage, 'persist'],
                [window, 'showDirectoryPicker']]) {
                target[key] = async () => {
                    webStorageRequests.push(key);
                    throw new DOMException('denied', 'NotAllowedError');
                };
            }
        ` });
        await reloadAppBrowser(app);
        assert.equal(await evaluate("document.getElementById('legacy-text').value"), 'edited');
        assert.deepEqual(await evaluate('window.webStorageRequests'), []);
        const session = await (await fetch(app.server.baseUrl + sessionPath)).json();
        assert.equal(session.value.nodes.find(node => node.id === 'legacy').text, 'edited');
        assert.equal(JSON.stringify(session).includes('P0dummy'), false);
    });
});

test('Python browser stops on session read failure without replacing the persisted project', async () => {
    await withAppBrowser(legacy, async app => {
        await waitForAutosave(app);
        const read = async () => (await fetch(app.server.baseUrl + sessionPath)).json();
        const before = await read();
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `
            const nativeFetch = window.fetch;
            window.fetch = (url, options = {}) => String(url) === '${sessionPath}' && (!options.method || options.method === 'GET')
                ? Promise.resolve(Response.json({error:'test read failure'}, {status:503}))
                : nativeFetch(url, options);
        ` });
        await app.send('Page.reload', { ignoreCache: true });
        await app.waitFor("window.__cainflowBootstrapError?.includes('已停止写入')");
        assert.equal(await app.evaluate('window.__cainflowAppReady'), false);
        const after = await read();
        assert.deepEqual(after.value.nodes, before.value.nodes);
        assert.equal(after.value.activeWorkflowId, before.value.activeWorkflowId);
    });
});
