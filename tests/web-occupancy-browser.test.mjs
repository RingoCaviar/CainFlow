import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';

const editor = 'document.querySelector(".text-node-editor")';
const notice = 'document.querySelector("#web-workflow-notice")';
const savedText = "files.loadWorkflowFromFile('Shared').then(data => data.nodes[0]?.text)";

function edit(text, page = 'window') {
    return `(() => {
        const input = ${page}.${editor};
        input.value = ${JSON.stringify(text)};
        for (const type of ['input', 'change']) input.dispatchEvent(new ${page}.Event(type, { bubbles: true }));
    })()`;
}

async function create({ evaluate, waitFor, click }) {
    await evaluate(`(async () => {
        const { createWebWorkflows } = await import('./js/services/web-workflows.js');
        const { openWebDocuments } = await import('./js/services/web-documents.js');
        window.documents = await openWebDocuments(window.__cainflowRuntime.siteId);
        window.files = createWebWorkflows(documents).workflowServices;
    })()`);
    await click('#btn-toggle-workflow');
    await click('#btn-new-workflow');
    await waitFor('document.activeElement.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Shared';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Shared"');
    await waitFor("document.querySelector('#workflow-name-dialog').classList.contains('hidden')");
    await click('#canvas-add-first-node');
    await waitFor('document.querySelector(".node-picker-result[data-type=Text]")');
    await click('.node-picker-result[data-type=Text]');
    await waitFor(editor);
    await evaluate(edit('committed'));
    await waitFor(savedText + '.then(text => text === "committed")');
    await waitFor("documents.read('session').then(s => !s.value.workflowTabs[0].dirty)");
}

test('a second Web page is read-only until expiry and a stale editor can keep a copy', async () => {
    await withSite('/preview/', async app => {
        const { evaluate, waitFor, click } = app;
        await create(app);
        const popup = await app.send('Runtime.evaluate', {
            expression: 'window.second = window.open(location.href); !!second', userGesture: true
        });
        assert.equal(popup.result.value, true);
        await waitFor('second.__cainflowAppReady || second.__cainflowBootstrapError');
        assert.equal(await evaluate('second.__cainflowBootstrapError || null'), null);
        await waitFor('second.' + notice + '.open');
        assert.equal(await evaluate('second.' + editor + '.value'), 'committed');
        await evaluate('second.' + notice + '.querySelector("[data-action=retry]").click()');
        await waitFor('second.' + notice + '.innerText.includes("其他页面仍在编辑")');
        // No timer, notification or visibility event on the old page is needed.
        await evaluate(`(async () => {
            const graph = await files.loadWorkflowFromFile('Shared');
            const tx = documents.openTransaction('readwrite');
            const store = tx.objectStore('documents');
            const key = 'editor:' + graph.workflowId;
            const request = store.get(key);
            request.onsuccess = () => store.put({ ...request.result, expires: 1 }, key);
            await new Promise(resolve => tx.oncomplete = resolve);
        })()`);
        await evaluate('second.' + notice + '.querySelector("[data-action=retry]").click()');
        await waitFor('!second.' + notice + '.open');
        await evaluate(edit('stale'));
        await waitFor(notice + '.open');
        await evaluate(edit('newer', 'second'));
        await waitFor(savedText + '.then(text => text === "newer")');
        await click('#web-workflow-notice [data-action=copy]');
        await waitFor("files.fetchWorkflows().then(names => names.includes('Shared 副本'))");
        assert.equal(await evaluate("files.loadWorkflowFromFile('Shared 副本').then(data => data.nodes[0].text)"), 'stale');
        assert.equal(await evaluate(savedText), 'newer');
    });
});

test('a Web page guards dirty navigation and recovers an interrupted edit as a separate copy', async () => {
    await withSite('/', async app => {
        const { evaluate, waitFor, send, click } = app;
        await create(app);
        await evaluate(edit('uncommitted'));
        await waitFor("documents.read('session').then(s => s.value.workflowTabs[0].dirty)");
        // Interrupt graph publication but leave the recovery record intact.
        await evaluate(`const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (record, key) {
                if (String(key).startsWith('workflow:')) throw Error('interrupted');
                return put.call(this, record, key);
            }; void 0`);
        assert.equal(await evaluate('!dispatchEvent(new Event("beforeunload", { cancelable:true }))'), true);
        await send('Page.reload', { ignoreCache: true });
        await pause(350);
        await waitFor('window.__cainflowAppReady && ' + notice + '?.open');
        assert.equal(await evaluate(editor + '.value'), 'committed');
        assert.match(await evaluate(notice + '.innerText'), /未提交的草稿/);
        await click('#web-workflow-notice [data-action=copy]');
        await waitFor('!' + notice + '.open');
        assert.equal(await evaluate(`(async () => {
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const { workflowServices } = createWebWorkflows(await openWebDocuments(__cainflowRuntime.siteId));
            return (await workflowServices.loadWorkflowFromFile('Shared 副本')).nodes[0].text;
        })()`), 'uncommitted');
    });
});

test('deferring a Web draft survives reload and keeps it recoverable without muting new edits', async () => {
    await withSite('/', async ({ evaluate, waitFor, click, send }) => {
        const reload = async () => {
            await evaluate('window.leaving = true');
            await send('Page.reload');
            await waitFor('!window.leaving && window.__cainflowAppReady');
        };
        const seed = text => evaluate(`(async () => {
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(__cainflowRuntime.siteId);
            const key = 'recovery:old:page';
            const tx = db.openTransaction('readwrite');
            const data = { workflowId: 'old', canvas: {}, connections: [],
                nodes: [{ id: 'note', type: 'Text', text: ${JSON.stringify(text)} }] };
            tx.objectStore('documents').put({ version: 1, owner: 'page', key, updatedAt: Date.now(),
                workflowId: 'old', name: '未命名工作流', dirty: true, data }, key);
            await new Promise(resolve => tx.oncomplete = resolve);
            db.close();
        })()`);
        await seed('keep this');
        await reload();
        await waitFor(notice + '.open');
        assert.match(await evaluate(notice + '.innerText'), /未命名工作流.*未提交的草稿/);
        await click('#web-workflow-notice [data-action=later]');
        await waitFor('!' + notice + '.open');
        await reload();
        await waitFor(notice + '.open || document.querySelector("#btn-recover-workflow-drafts")');
        assert.equal(await evaluate(notice + '.open'), false, await evaluate(notice + '.innerText'));
        await click('#btn-toggle-workflow');
        await click('#workflow-header-more summary');
        await waitFor('document.querySelector("#btn-recover-workflow-drafts").checkVisibility()');
        await click('#btn-recover-workflow-drafts');
        await waitFor(notice + '.open');
        await click('#web-workflow-notice [data-action=copy]');
        await waitFor('!' + notice + '.open');
        assert.equal(await evaluate('!!document.querySelector("#btn-recover-workflow-drafts")'), false);
        assert.equal(await evaluate(`(async () => {
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const { workflowServices } = createWebWorkflows(await openWebDocuments(__cainflowRuntime.siteId));
            return (await workflowServices.loadWorkflowFromFile('未命名工作流 副本')).nodes[0].text;
        })()`), 'keep this');
        await seed('new edit');
        await reload();
        await waitFor(notice + '.open');
        // A newer write from the same owner must survive an outdated dialog.
        await seed('newer edit');
        await click('#web-workflow-notice [data-action=later]');
        await waitFor('!' + notice + '.open');
        await reload();
        await waitFor(notice + '.open');
        assert.match(await evaluate(notice + '.innerText'), /未命名工作流.*未提交的草稿/);
    });
});

test('hiding a Web page commits changes before the usual three-second debounce', async () => {
    await withSite('/', async app => {
        const { evaluate, waitFor } = app;
        await create(app);
        await evaluate(edit('background'));
        await waitFor("documents.read('session').then(s => s.value.workflowTabs[0].dirty)");
        const started = Date.now();
        await evaluate(`Object.defineProperty(document, 'hidden', { value:true });
            document.dispatchEvent(new Event('visibilitychange'))`);
        await waitFor(savedText + '.then(text => text === "background")');
        assert.ok(Date.now() - started < 2200);
    });
});

test('Web transactions reject a different owner, stale revisions and a replaced store without any notification', async () => {
    await withSite('/', async ({ evaluate }) => {
        const result = await evaluate(`(async () => {
            const { createWebWorkflows } = await import('./js/services/web-workflows.js');
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(__cainflowRuntime.siteId);
            const { workflowServices: editor, media } = createWebWorkflows(db);
            const viewer = createWebWorkflows(db).workflowServices;
            const { storageEpoch } = await media.getStorageSafetyStatus();
            const id = crypto.randomUUID();
            const graph = { workflowId: id, mediaOwnershipStorageEpoch: storageEpoch, mediaOwnershipRevision: 1,
                canvas: { x: 0, y: 0, zoom: 1 }, nodes: [], connections: [] };
            const options = { expectedStorageEpoch: storageEpoch, expectedMediaOwnershipRevision: 1 };
            const create = await editor.saveWorkflowToFile('Fence', graph, { ...options,
                createOnly: true, expectedMediaOwnershipRevision: 0 });
            const next = { ...graph, mediaOwnershipRevision: 2 };
            const write = async (service, data = next, checks = options) =>
                (await service.saveWorkflowToFile('Fence', data, checks)).status;
            const stale = await editor.deleteWorkflowFile('Fence', 'old-id');
            if (stale.status !== 409 || !stale.message.includes('刷新网页')) throw Error('Missing delete protection');
            const foreign = await write(viewer);
            const remove = (await viewer.deleteWorkflowFile('Fence', id)).status;
            const epoch = await write(editor, { ...next, mediaOwnershipStorageEpoch: 'changed' },
                { ...options, expectedStorageEpoch: 'changed' });
            const ownership = await write(editor, { ...next, mediaOwnershipRevision: 3 });
            const saved = await editor.saveWorkflowToFile('Fence', next, options);
            const oldRevision = await write(editor);
            const { mediaOwnershipRevision } = await editor.loadWorkflowFromFile('Fence');
            return [create, foreign, remove, epoch, ownership, saved, oldRevision, mediaOwnershipRevision];
        })()`);
        assert.deepEqual(result, [true, 409, 409, 409, 409, true, 409, 2]);
    });
});

for (const source of ['recovery', 'session']) {
    test(`a never-published Web draft from ${source} can be copied and its saved namesake deleted after reload`, async () => {
        await withSite('/', async app => {
            const { evaluate, waitFor, send, click } = app;
            await create(app);
            await evaluate(`(async () => {
                const data = await files.loadWorkflowFromFile('Shared');
                data.workflowId = crypto.randomUUID();
                delete data.mediaOwnershipRevision;
                delete data.mediaOwnershipStorageEpoch;
                data.nodes[0].text = 'recovered';
                const key = 'recovery:' + data.workflowId + ':old';
                // Older first runs also wrote the unpublished ID into the session on pagehide.
                const put = IDBObjectStore.prototype.put;
                IDBObjectStore.prototype.put = function(record, name) {
                    if (name === 'session') {
                        record.value.activeWorkflowId = data.workflowId;
                        Object.assign(record.value.workflowTabs[0], {
                            workflowId: data.workflowId, data, dirty: ${source === 'session'}, recoveryOwner: 'old'
                        });
                    }
                    return put.apply(this, arguments);
                };
                const session = await documents.read('session');
                await documents.write('session', session.value, { isCurrent: () => true });
                if (${source === 'session'}) return;
                const tx = documents.openTransaction('readwrite');
                tx.objectStore('documents').put({ version: 1, owner: 'old', key, updatedAt: Date.now(),
                    workflowId: data.workflowId, name: 'Shared', dirty: true, data }, key);
                await new Promise(resolve => tx.oncomplete = resolve);
            })()`);
            await send('Page.reload');
            await waitFor('!window.files && window.__cainflowAppReady && ' + notice + '?.open');
            await click('#web-workflow-notice [data-action=copy]');
            await waitFor('!' + notice + '.open || ' + notice + '.innerText.includes("操作未完成")');
            assert.equal(await evaluate(notice + '.open'), false, await evaluate(notice + '.innerText'));
            assert.deepEqual(await evaluate(`(async () => {
                const { createWebWorkflows } = await import('./js/services/web-workflows.js');
                const { openWebDocuments } = await import('./js/services/web-documents.js');
                const { workflowServices } = createWebWorkflows(await openWebDocuments(__cainflowRuntime.siteId));
                return Promise.all(['Shared', 'Shared 副本'].map(async name =>
                    (await workflowServices.loadWorkflowFromFile(name)).nodes[0].text));
            })()`), ['committed', 'recovered']);
            await click('#btn-toggle-workflow');
            const row = '.workflow-item[data-name="Shared"]';
            await waitFor(`document.querySelector('${row}')`);
            await click(row + ' .workflow-item-more');
            await click('#menu-delete-workflow');
            const confirm = '#workflow-delete-dialog:not(.hidden) [data-dialog-style-1-action="confirm"]';
            await waitFor(`document.querySelector('${confirm}')?.checkVisibility()`);
            await click(confirm);
            await waitFor(`!document.querySelector('${confirm}') && !document.body.inert`);
            assert.equal(await evaluate(`!!document.querySelector('${row}')`), false,
                await evaluate("document.getElementById('toast-container').textContent"));
            const origin = await evaluate('performance.timeOrigin');
            await send('Page.reload');
            await waitFor(`performance.timeOrigin !== ${origin} && window.__cainflowAppReady`);
            await click('#btn-toggle-workflow');
            await waitFor(`document.querySelector('.workflow-item[data-name="Shared 副本"]')`);
            assert.equal(await evaluate(`!!document.querySelector('${row}')`), false);
        });
    });
}
