import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';

for (const prefix of ['/', '/preview/']) {
    test('static draft edits and restores the shared editor under ' + prefix, async () => {
        await withSite(prefix, async ({ evaluate, waitFor, send, click, point, mouse, drag }) => {
            assert.match(await evaluate('document.body.innerText'), /换域名或设备.*清除站点数据/);
            await click('#canvas-add-first-node');
            await click('.node-picker-result[data-type=Text]');
            await waitFor('document.querySelector(".node-text")?.getBoundingClientRect().width > 0');
            await drag('.node-text', { x: 398, y: 246 });
            await waitFor('parseFloat(document.querySelector(".node-text").style.left) < 400');
            await evaluate(`(() => {
                const input = document.querySelector('.text-node-editor');
                input.value = 'web-note';
                input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`);
            const target = { x: 820, y: 244 };
            await mouse('mousePressed', target, 'right');
            await mouse('mouseReleased', target, 'right');
            await click('.context-menu-item[data-type=TextMerge]');
            await waitFor('document.querySelector(".node-text-merge .node-port.input .port-dot")?.getBoundingClientRect().width > 0');
            await drag('.node-text .node-port.output .port-dot', await point('.node-text-merge .node-port.input .port-dot'));
            await waitFor('document.querySelector("#connections-svg path[data-conn-id]")');
            await click('#btn-theme-toggle');
            await click('.theme-menu-item[data-theme-id=dark]');
            await click('[data-nav=minus]');
            await waitFor('document.querySelector("#zoom-level").textContent !== "100%"');
            await pause(1800);
            const snapshot = `[
                document.querySelector('.text-node-editor').value,
                document.documentElement.dataset.appTheme,
                document.querySelector('#zoom-level').textContent,
                document.querySelector('.node-text').style.left,
                document.querySelector('.node-text').style.top,
                document.querySelector('#connections-svg path[data-conn-id]').dataset.connId
            ]`;
            const before = await evaluate(snapshot);
            assert.deepEqual(before.slice(0, 2), ['web-note', 'dark']);
            assert.deepEqual(await evaluate('Object.values(localStorage).map(value => JSON.parse(value))'),
                [{ themeId: 'dark', globalAnimationEnabled: true }]);
            await evaluate('window.wasOpen = true');
            await send('Page.reload');
            await waitFor('!window.wasOpen && window.__cainflowAppReady');
            await waitFor('document.querySelector("#connections-svg path[data-conn-id]")');
            assert.deepEqual(await evaluate(snapshot), before);
            // Covers the delayed network, proxy, diagnostic and auto-update checks.
            await pause(5500);
        });
    });
}

test('unreadable IndexedDB blocks startup without replacing a saved draft', async () => {
    await withSite('/', async ({ evaluate, waitFor, send, click }) => {
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=Text]');
        await waitFor('localStorage.length > 0');
        const id = await evaluate('document.querySelector(".node-text").id');
        const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `IDBObjectStore.prototype.get = () => { throw new Error('blocked read'); };`
        });
        await send('Page.reload');
        await waitFor('window.__cainflowAppReady === false');
        assert.match(await evaluate('document.querySelector("#startup-status").textContent'), /已停止写入/);
        assert.equal(await evaluate('document.querySelector("#canvas-container")'), null);
        await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
        await click('#web-startup button');
        await waitFor('window.__cainflowAppReady');
        assert.equal(await evaluate('document.querySelector(".node-text").id'), id);
    });
});

test('Web keeps edits through quota failure, retries, and never opens legacy storage', async () => {
    await withSite('/', async ({ evaluate, waitFor, send, click }) => {
        await evaluate(`localStorage.setItem('nodeflow_ai_state', 'legacy');
            localStorage.setItem('cainflow_ui_bootstrap', '{"themeId":"pink"}');
            window.firstPage = true;`);
        await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `window.legacyAccess = [];
                for (const [target, methods] of [[Storage.prototype, ['getItem','setItem','removeItem','clear']],
                    [IDBFactory.prototype, ['open','deleteDatabase']]]) {
                    for (const method of methods) {
                        const original = target[method];
                        target[method] = function(...args) {
                            if (!String(args[0]).startsWith('cainflow:')) legacyAccess.push([method, args[0]]);
                            return original.apply(this, args);
                        };
                    }
                }
                navigator.storage.getDirectory = async () => { throw new DOMException('denied', 'NotAllowedError'); };`
        });
        await send('Page.reload');
        await waitFor('!window.firstPage && window.__cainflowAppReady');
        await evaluate(`document.querySelector('#canvas-container').focus();
            document.querySelector('#canvas-container').dispatchEvent(
            new KeyboardEvent('keydown', {key:'Enter', ctrlKey:true, bubbles:true, cancelable:true}))`);
        await waitFor('document.body.innerText.includes("原件目录不可写")');
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=Text]');
        await evaluate(`window.readDraft = async () => {
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const backend = await openWebDocuments(__cainflowRuntime.siteId);
            window.readDraft = async () => JSON.stringify((await backend.read('session')).value);
            return window.readDraft();
        }`);
        await waitFor('readDraft().then(value => value.includes(document.querySelector(".node-text").id))');
        await evaluate(`window.originalPut = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function(value, key) {
                if (key === 'session') throw new DOMException('full', 'QuotaExceededError');
                return originalPut.apply(this, arguments);
            };
            const editor = document.querySelector('.text-node-editor');
            editor.value = 'quota-recovery';
            editor.dispatchEvent(new Event('input', { bubbles: true }));`);
        await waitFor('document.body.innerText.includes("存储空间不足")');
        assert.equal(await evaluate('document.querySelector(".text-node-editor").value'), 'quota-recovery');
        assert.doesNotMatch(await evaluate('readDraft()'), /quota-recovery/);
        await evaluate('IDBObjectStore.prototype.put = originalPut; void 0');
        await waitFor('readDraft().then(value => value.includes("quota-recovery"))');
        assert.deepEqual(await evaluate('legacyAccess'), []);
        assert.equal(await evaluate('localStorage.nodeflow_ai_state'), 'legacy');
    });
});

test('newer or broken records stop Web startup and remain intact on retry', async () => {
    await withSite('/', async ({ evaluate, waitFor, send, click }) => {
        const access = `async (next) => {
            const db = await new Promise(resolve => {
                const request = indexedDB.open('cainflow:' + __cainflowRuntime.siteId);
                request.onsuccess = () => resolve(request.result);
            });
            const tx = db.transaction('documents', next ? 'readwrite' : 'readonly');
            const store = tx.objectStore('documents');
            const request = next ? store.put(next, 'session') : store.get('session');
            await new Promise(resolve => tx.oncomplete = resolve);
            db.close();
            return request.result;
        }`;
        for (const [version, expected] of [[99, /版本过新/], [1, /草稿损坏/]]) {
            const record = { version, value: { nodes: 'bad' }, updatedAt: 1 };
            await evaluate(`(${access})(${JSON.stringify(record)})`);
            await evaluate('window.oldPage = true');
            await send('Page.reload');
            await waitFor('!window.oldPage && window.__cainflowAppReady === false');
            assert.match(await evaluate('document.querySelector("#startup-status").textContent'), expected);
            await evaluate('window.oldPage = true');
            await click('#web-startup button');
            await waitFor('!window.oldPage && window.__cainflowAppReady === false');
            assert.deepEqual(await evaluate(`(${access})()`), record);
        }
    });
});
