import assert from 'node:assert/strict';
import test from 'node:test';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';

const dialog = '#workflow-delete-dialog:not(.hidden)';

async function choose(app, selector, action) {
    const button = JSON.stringify(`${selector} [data-dialog-style-1-action="${action}"]`);
    await app.waitFor(`document.querySelector(${button})?.checkVisibility()`);
    await app.evaluate(`document.querySelector(${button}).click()`);
}

async function openWorkflowMenu(app, name) {
    const more = JSON.stringify(`.workflow-item[data-name="${name}"] .workflow-item-more`);
    await app.waitFor(`document.querySelector(${more})`);
    await app.evaluate(`document.querySelector(${more}).click()`);
    await app.waitFor("document.querySelector('#workflow-context-menu:not(.hidden)')");
}

async function deleteFromMenu(app, name) {
    await openWorkflowMenu(app, name);
    await app.evaluate("document.getElementById('menu-delete-workflow').click()");
    await choose(app, dialog, 'confirm');
}

async function storedNames(app) {
    const list = await fetch(app.server.baseUrl + '/api/workflows').then(r => r.json());
    return list.workflows.sort();
}

function seedWorkflows(names, { oldEpoch = [], closed = [], nodes = [] } = {}) {
    return async baseUrl => {
        const tabs = [];
        for (const [index, name] of names.entries()) {
            const workflowId = 'delete-test-' + index;
            const data = { workflowId, nodes: typeof nodes === 'function' ? nodes(name) : nodes, connections: [], mediaOwnershipRevision: 1 };
            if (oldEpoch.includes(name)) data.mediaOwnershipStorageEpoch = 'previous-storage-epoch';
            const saved = await fetch(baseUrl + '/api/workflows/' + encodeURIComponent(name), {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
            });
            assert.ok(saved.ok, 'seed ' + name);
            if (!closed.includes(name)) tabs.push({ name, workflowId, data });
        }
        return { ...tabs[0].data, activeWorkflowName: tabs[0].name, activeWorkflowId: tabs[0].workflowId,
            workflowTabs: tabs, autoCheckUpdatesOnLoad: false };
    };
}

for (const [operation, action] of [['delete', 'save'], ['delete', 'cancel'], ['close', 'save']]) {
    test(`model warning after ${operation} accepts mouse click on ${action}`, async () => {
        const nodes = name => name === 'Next'
            ? [{ id: 'image', type: 'ImageGenerate', apiConfigId: 'missing-model', x: 100, y: 100 }] : [];
        await withAppBrowser(seedWorkflows(['Current', 'Next'], { nodes }), async app => {
            await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
            if (operation === 'delete') await deleteFromMenu(app, 'Current');
            else {
                await openWorkflowMenu(app, 'Current');
                await app.evaluate("document.getElementById('menu-close-workflow').click()");
            }
            const button = `document.querySelector('#workflow-confirm-dialog:not(.hidden) .dialog-style-1-footer button[data-dialog-style-1-action=${action}]')`;
            await app.waitFor(`${button}?.checkVisibility()`);
            const point = await app.evaluate(`(async () => {
                const button = ${button};
                await Promise.all(button.closest('#workflow-confirm-dialog').getAnimations({ subtree: true }).map(a => a.finished));
                const { left, top, width, height } = button.getBoundingClientRect();
                const x = left + width / 2, y = top + height / 2;
                return { x, y, clickable: button.contains(document.elementFromPoint(x, y)) };
            })()`);
            assert.ok(point.clickable, action + ' must receive pointer input');
            assert.ok(await app.evaluate("!!document.getElementById('canvas-container').closest('[inert]')"));
            for (const type of ['mousePressed', 'mouseReleased']) {
                await app.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 });
            }
            const expected = action === 'cancel' ? 'Current' : 'Next';
            await app.waitFor(`!${button} && !document.getElementById('canvas-container').closest('[inert]')
                && document.querySelector('.workflow-item.is-active')?.dataset.name === '${expected}'`);
            assert.deepEqual(await storedNames(app), operation === 'delete' && action === 'save' ? ['Next'] : ['Current', 'Next']);
        });
    });
}

test('confirmed deletion removes a workflow whose media references are pending', async () => {
    const name = 'Delete pending';
    const graph = { workflowId: 'delete-pending', nodes: [], connections: [] };
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const pending = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { workflowManagerApi: manager } = await bootstrapCainFlowApp();
            const nativeFetch = window.fetch;
            window.deleteRequests = [];
            window.fetch = (url, options = {}) => {
                if (url === '/api/workflows/' + encodeURIComponent(${JSON.stringify(name)}) && options.method) {
                    window.deleteRequests.push(options.method);
                }
                if (url === '/api/storage/media-assets' && options.method === 'POST'
                    && JSON.parse(options.body).action === 'record-workflow-revision') {
                    return Promise.resolve(Response.json({ error: 'media references unavailable' }, { status: 503 }));
                }
                if (url === '/api/storage/maintenance' && options.method === 'POST'
                    && JSON.parse(options.body).action === 'release-workflow-media') {
                    return Promise.resolve(Response.json({ error: 'release unavailable' }, { status: 503 }));
                }
                return nativeFetch(url, options);
            };
            manager.markActiveWorkflowDirty();
            const saved = await manager.flushAutosave([manager.getActiveWorkflowId()]);
            window.deleteRequests.length = 0;
            return saved.results[0];
        })()`);
        assert.equal(pending.documentPersisted, true);
        assert.equal(pending.mediaStatus, 'pending-references');
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('.workflow-item .workflow-save-retry')?.textContent.includes('素材同步未完成')");
        await app.waitFor(`(() => {
            const retry = document.querySelector('.workflow-item .workflow-save-retry');
            const item = retry.closest('.workflow-item');
            const name = item.querySelector('.workflow-item-name').getBoundingClientRect();
            const menu = item.querySelector('.workflow-item-more').getBoundingClientRect();
            const action = retry.getBoundingClientRect();
            return name.width > 40 && name.right <= menu.left && action.top >= Math.max(name.bottom, menu.bottom)
                && action.bottom <= item.getBoundingClientRect().bottom && retry.scrollWidth <= retry.clientWidth;
        })()`);
        await deleteFromMenu(app, name);
        await app.waitFor(`!document.querySelector('${dialog}') && !document.body.inert`);
        assert.deepEqual(await app.evaluate('window.deleteRequests'), ['DELETE']);
        assert.deepEqual(await storedNames(app), []);
        await app.waitFor("!document.querySelector('.workflow-item') && !document.querySelector('.toast button[aria-label*=重试]')");
        assert.equal(await app.evaluate("document.getElementById('toolbar-workflow-name').textContent"), '未打开工作流');
        const queuedReleases = `fetch('/api/storage/documents/notice_state', {cache: 'no-store'})
            .then(r => r.json()).then(doc => JSON.parse(doc.value?.cainflow_pending_workflow_media_releases || '[]'))`;
        await app.waitFor(`${queuedReleases}.then(ids => ids.includes(${JSON.stringify(graph.workflowId)}))`);
        await reloadAppBrowser(app);
        await app.waitFor(`${queuedReleases}.then(ids => ids.length === 0)`);
        assert.ok(!(await storedNames(app)).includes(name));
    });
});

test('folder deletion removes open and closed files when a saved workflow belongs to an earlier storage epoch', async () => {
    const active = 'Drafts/Old', archived = 'Drafts/Nested/Archived', survivor = 'Keep';
    await withAppBrowser(seedWorkflows([active, archived, survivor], { oldEpoch: [active], closed: [archived] }), async app => {
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('.workflow-item.is-active .workflow-save-retry')?.textContent.includes('素材库待核对')");
        await app.evaluate(`document.querySelector('.workflow-folder[data-folder-id="Drafts"]')
            .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
        await app.waitFor("document.querySelector('#workflow-folder-context-menu:not(.hidden)')");
        await app.evaluate("document.getElementById('menu-delete-workflow-folder').click()");
        await choose(app, '#workflow-folder-delete-dialog:not(.hidden)', 'delete-contents');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('已删除文件夹')");
        assert.deepEqual(await storedNames(app), [survivor]);
        assert.deepEqual(await app.evaluate(`import('/js/app/bootstrap.js').then(async m => {
            const { workflowManagerApi: manager } = await m.bootstrapCainFlowApp();
            return [manager.getActiveWorkflowName(), ...manager.workflowDesk.snapshot().open.map(record => record.label)];
        })`), [survivor, survivor]);
        await app.waitFor("!document.querySelector('.workflow-folder, .workflow-save-retry')");
    });
});

test('batch deletion retains the active file and its retry when only its delete request fails', async () => {
    const names = ['Retained', 'Removed', 'Untouched'];
    await withAppBrowser(seedWorkflows(names, { oldEpoch: [names[0]] }), async app => {
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('.workflow-item.is-active .workflow-save-retry')");
        await app.evaluate(`(() => {
            const original = window.fetch;
            window.releasedIds = [];
            window.fetch = (url, options = {}) => {
                if (url === '/api/workflows/Retained' && options.method === 'DELETE')
                    return Promise.resolve(Response.json({ error: 'delete failed' }, { status: 503 }));
                if (url === '/api/storage/maintenance' && options.method === 'POST') {
                    const { action, workflowId } = JSON.parse(options.body);
                    if (action === 'release-workflow-media') window.releasedIds.push(workflowId);
                }
                return original(url, options);
            };
            document.getElementById('btn-workflow-batch').click();
            for (const name of ['Retained', 'Removed']) document.querySelector('.workflow-item[data-name="' + name + '"]').click();
            document.getElementById('btn-delete-active-workflow').click();
        })()`);
        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('.workflow-header-menu button')].map(button =>
            [button.textContent.trim(), button.querySelector('svg use')?.getAttribute('href')])`), [
            ['新建文件夹', '#icon-folder-add'], ['关闭其他工作流', '#icon-close-other-tabs'], ['退出批量管理', '#icon-check-square'],
            ['导出当前项目包', '#icon-download'], ['导入项目包', '#icon-download']
        ]);
        await choose(app, dialog, 'confirm');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('1 个删除失败')");
        assert.deepEqual(await storedNames(app), ['Retained', 'Untouched']);
        assert.deepEqual(await app.evaluate('window.releasedIds'), ['delete-test-1']);
        assert.deepEqual(await app.evaluate(`import('/js/app/bootstrap.js').then(async m => {
            const { workflowManagerApi: manager } = await m.bootstrapCainFlowApp();
            return [manager.getActiveWorkflowName(), ...manager.workflowDesk.snapshot().open.map(r => r.label).sort()];
        })`), ['Retained', 'Retained', 'Untouched']);
        await app.waitFor("document.querySelector('.workflow-item[data-name=Retained] .workflow-save-retry')");
    });
});

test('confirmed deletion preserves a different workflow that took the same path', async () => {
    const name = 'Drafts/Original';
    await withAppBrowser(seedWorkflows([name], { oldEpoch: [name] }), async app => {
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('.workflow-item .workflow-save-retry')");
        const path = app.server.baseUrl + '/api/workflows/' + encodeURIComponent(name);
        const replacement = { workflowId: 'external-replacement', mediaOwnershipRevision: 1, nodes: [], connections: [] };
        assert.ok((await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(replacement) })).ok);
        await deleteFromMenu(app, name);
        await app.waitFor(`!document.querySelector('${dialog}') && !document.body.inert`);
        assert.deepEqual(await storedNames(app), [name]);
        await app.evaluate(`document.querySelector('.workflow-folder[data-folder-id="Drafts"]')
            .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
        await app.evaluate("document.getElementById('menu-delete-workflow-folder').click()");
        await choose(app, '#workflow-folder-delete-dialog:not(.hidden)', 'delete-contents');
        await app.waitFor("!document.querySelector('#workflow-folder-delete-dialog:not(.hidden)') && !document.body.inert");
        assert.deepEqual(await (await fetch(path)).json(), replacement);
        assert.equal(await app.evaluate("document.querySelector('.workflow-item.is-active')?.dataset.name"), name);
    });
});

test('discard confirmation waits for an in-flight write without publishing newer edits after deletion', async () => {
    const nodes = [{ id: 'draft', type: 'Text', x: 100, y: 100, text: 'Original' }];
    await withAppBrowser(seedWorkflows(['Editing'], { nodes }), async app => {
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('.workflow-item[data-name=Editing]')");
        await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { workflowManagerApi: manager } = await bootstrapCainFlowApp();
            const original = window.fetch;
            window.fileRequests = [];
            window.fetch = async (url, options = {}) => {
                if (url === '/api/workflows/Editing' && options.method) {
                    window.fileRequests.push(options.method);
                    if (options.method === 'POST' && window.fileRequests.length === 1)
                        await new Promise(resolve => { window.finishWrite = resolve; });
                }
                return original(url, options);
            };
            window.editDraft = value => {
                const input = document.getElementById('draft-text');
                input.value = value;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                manager.markActiveWorkflowDirty();
            };
            window.editDraft('In flight');
            window.saving = manager.flushAutosave([manager.getActiveWorkflowId()]);
        })()`);
        await app.waitFor('typeof window.finishWrite === "function"');
        await app.evaluate("window.editDraft('Newer edit')");
        await deleteFromMenu(app, 'Editing');
        await choose(app, dialog, 'decline');
        assert.deepEqual(await storedNames(app), ['Editing']);
        assert.equal(await app.evaluate("document.getElementById('draft-text').value"), 'Newer edit');
        assert.deepEqual(await app.evaluate('window.fileRequests'), ['POST']);
        await deleteFromMenu(app, 'Editing');
        await choose(app, dialog, 'confirm');
        await app.waitFor('document.body.inert');
        assert.deepEqual(await app.evaluate('window.fileRequests'), ['POST']);
        await app.evaluate('window.finishWrite(); window.saving');
        await app.waitFor("!document.body.inert && document.getElementById('toolbar-workflow-name').textContent === '未打开工作流'");
        assert.deepEqual(await storedNames(app), []);
        assert.deepEqual(await app.evaluate('window.fileRequests'), ['POST', 'DELETE']);
        assert.equal(await app.evaluate(`import('/js/app/bootstrap.js').then(async m =>
            (await m.bootstrapCainFlowApp()).workflowManagerApi.hasPendingAutosave())`), false);
    });
});
