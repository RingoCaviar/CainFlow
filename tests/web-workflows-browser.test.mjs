import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';

const active = 'document.querySelector("#toolbar-workflow-name").textContent';
const editor = 'document.querySelector(".text-node-editor")';

async function watchStorage({ evaluate }) {
    await evaluate(`(async () => {
        const { createWebWorkflows } = await import('./js/services/web-workflows.js');
        const { openWebDocuments } = await import('./js/services/web-documents.js');
        window.files = createWebWorkflows(await openWebDocuments(window.__cainflowRuntime.siteId)).workflowServices;
    })()`);
}

async function confirm({ evaluate, waitFor }, label, id = 'workflow-name') {
    await waitFor(`document.activeElement?.id === "${id}-input"`);
    await evaluate(`(() => {
        const input = document.activeElement;
        input.value = ${JSON.stringify(label)};
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
}

async function create(app, label) {
    await app.click('#btn-new-workflow');
    await confirm(app, label);
    await app.waitFor(`${active} === "${label}"`);
}

async function edit({ evaluate }, value) {
    await evaluate(`(() => {
        const input = ${editor};
        input.value = ${JSON.stringify(value)};
        for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
    })()`);
}

test('Web names before creating, rejects duplicates and restores an independent copy', async () => {
    await withSite('/preview/', async app => {
        const { click, waitFor, evaluate, send } = app;
        await watchStorage(app);
        await click('#btn-toggle-workflow');
        await waitFor("document.querySelector('#workflow-sidebar.active')");
        await click('#btn-new-workflow');
        await waitFor('document.activeElement?.id === "workflow-name-input"');
        assert.deepEqual(await evaluate('files.fetchWorkflows()'), []);
        await confirm(app, 'Original');
        await waitFor(`${active} === 'Original'`);
        await waitFor("document.querySelector('#workflow-name-dialog').classList.contains('hidden')");
        await click('#canvas-add-first-node');
        await waitFor('document.querySelector(".node-picker-result[data-type=Text]")');
        await click('.node-picker-result[data-type=Text]');
        await waitFor(editor);
        await edit(app, 'first');
        await pause(1800);
        assert.equal(await evaluate("files.loadWorkflowFromFile('Original').then(data => data.nodes.length)"), 0);
        await waitFor("files.loadWorkflowFromFile('Original').then(data => data.nodes[0]?.text === 'first')");
        await click('#btn-new-workflow');
        await confirm(app, 'original');
        await waitFor("document.querySelector('#workflow-name-dialog').textContent.includes('已存在')");
        await click('#workflow-name-dialog [data-dialog-style-1-action="cancel"]');
        await evaluate("document.getElementById('workflow-context-menu').dataset.targetName = 'Original'");
        await click('#menu-copy-workflow');
        await confirm(app, 'Copy');
        await waitFor(`${active} === 'Copy'`);
        await edit(app, 'second');
        await waitFor("files.loadWorkflowFromFile('Copy').then(data => data.nodes[0]?.text === 'second')");
        const [original, copy] = await evaluate("Promise.all(['Original', 'Copy'].map(name => files.loadWorkflowFromFile(name)))");
        assert.notEqual(original.workflowId, copy.workflowId);
        assert.equal(original.nodes[0].text, 'first');
        await evaluate('window.wasOpen = true');
        await send('Page.reload');
        await waitFor('!window.wasOpen && window.__cainflowAppReady');
        await waitFor(`${active} === 'Copy' && ${editor}?.value === 'second'`);
        await click('#btn-toggle-workflow');
        await waitFor('document.querySelector(".workflow-item[data-name=Original]")');
        await click('.workflow-item[data-name=Original]');
        await waitFor(`${active} === 'Original' && ${editor}?.value === 'first'`);
    });
});

test('Web folder creation, rename and removal use the shared workflow panel', async () => {
    await withSite('/', async app => {
        const { click, waitFor, evaluate } = app;
        await watchStorage(app);
        await click('#btn-toggle-workflow');
        await click('#btn-new-workflow-folder');
        await waitFor("document.querySelector('.workflow-folder-name')");
        const menu = "document.getElementById('workflow-folder-context-menu')";
        await evaluate(`${menu}.dataset.folderId = document.querySelector('.workflow-folder-name').textContent`);
        await click('#menu-rename-workflow-folder');
        await confirm(app, 'Samples', 'workflow-folder-rename');
        await waitFor("files.fetchWorkflowEntries().then(data => data.folders[0] === 'Samples')");
        await evaluate(`${menu}.dataset.folderId = 'Samples'`);
        await click('#menu-delete-workflow-folder');
        await waitFor("document.querySelector('#workflow-folder-delete-dialog [data-dialog-style-1-action=move-out]')");
        await click('#workflow-folder-delete-dialog [data-dialog-style-1-action=move-out]');
        await waitFor("files.fetchWorkflowEntries().then(data => data.folders.length === 0)");
    });
});

test('Web undo and redo autosave the graph and an aborted write can be retried', async () => {
    await withSite('/', async app => {
        const { click, waitFor, evaluate } = app;
        await watchStorage(app);
        await click('#btn-toggle-workflow');
        await create(app, 'Autosave');
        await waitFor("document.querySelector('#workflow-name-dialog').classList.contains('hidden')");
        await click('#canvas-add-first-node');
        await waitFor('document.querySelector(".node-picker-result[data-type=Text]")');
        await click('.node-picker-result[data-type=Text]');
        const count = "files.loadWorkflowFromFile('Autosave').then(data => data.nodes.length)";
        await waitFor(count + '.then(n => n === 1)');
        for (const [key, expected] of [['z', 0], ['y', 1]]) {
            await evaluate(`document.activeElement.blur(); window.getSelection().removeAllRanges();
                document.querySelector('#canvas-container').dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, key: '${key}', bubbles: true, cancelable: true }))`);
            await waitFor(`document.querySelectorAll('.text-node-editor').length === ${expected}`);
            assert.equal(await evaluate(count), 1 - expected);
            await waitFor(`${count}.then(n => n === ${expected})`);
        }
        await evaluate(`window.savedPut = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (record, ...args) {
                const request = savedPut.call(this, record, ...args);
                if (record?.value?.nodes?.[0]?.text === 'retry me' && record.value.workflowId) this.transaction.abort();
                return request;
            }; void 0`);
        await edit(app, 'retry me');
        const retry = "[...document.querySelectorAll('.toast button')].find(button => button.textContent === '重试')";
        await waitFor(retry);
        assert.equal(await evaluate(`${editor}.value`), 'retry me');
        assert.notEqual(await evaluate("files.loadWorkflowFromFile('Autosave').then(data => data.nodes[0].text)"), 'retry me');
        await evaluate(`IDBObjectStore.prototype.put = savedPut; ${retry}.click()`);
        await waitFor("files.loadWorkflowFromFile('Autosave').then(data => data.nodes[0].text === 'retry me')");
    });
});

test('Web retains a first draft and a failed switch leaves the visible workflow intact', async () => {
    await withSite('/', async app => {
        const { evaluate, waitFor, click } = app;
        await watchStorage(app);
        await click('#canvas-add-first-node');
        await waitFor('document.querySelector(".node-picker-result[data-type=Text]")');
        await click('.node-picker-result[data-type=Text]');
        await waitFor(editor);
        await edit(app, 'untitled');
        await click('#btn-toggle-workflow');
        await create(app, 'Next');
        await waitFor(`!${editor}`);
        const source = await evaluate("files.loadWorkflowFromFile('未命名工作流')");
        assert.equal(source.nodes[0].text, 'untitled');
        const item = '.workflow-item[data-name="未命名工作流"]';
        await waitFor('document.querySelector(' + JSON.stringify(item) + ')');
        await evaluate(`window.readFile = IDBObjectStore.prototype.get;
            IDBObjectStore.prototype.get = function (key) {
                if (String(key).includes(${JSON.stringify(source.workflowId)})) throw new Error('读取目标失败');
                return readFile.call(this, key);
            }; void 0`);
        await click(item);
        await waitFor("document.body.innerText.includes('读取目标失败')");
        assert.equal(await evaluate(active), 'Next');
        assert.equal(await evaluate(editor), null);
        await evaluate('IDBObjectStore.prototype.get = readFile; void 0');
        await click(item);
        await waitFor(`${editor}?.value === 'untitled'`);
    });
});

test('Web catalogue rejects a racing creation and moves a folder without changing identity', async () => {
    await withSite('/', async app => {
        const { evaluate, click } = app;
        await watchStorage(app);
        await click('#btn-toggle-workflow');
        await create(app, 'Seed');
        const graph = await evaluate("files.loadWorkflowFromFile('Seed')");
        const contenders = await evaluate(`(async () => {
            const data = await files.loadWorkflowFromFile('Seed');
            const options = { createOnly: true, expectedMediaOwnershipRevision: 0,
                expectedStorageEpoch: data.mediaOwnershipStorageEpoch };
            return Promise.all(['Race','race'].map(name => files.saveWorkflowToFile(name,
                { ...data, workflowId: crypto.randomUUID(), mediaOwnershipRevision: 1 }, options)));
        })()`);
        assert.equal(contenders.filter(item => item === true).length, 1);
        assert.equal(contenders.filter(item => item.status === 409).length, 1);
        assert.equal(await evaluate("files.createWorkflowFolder('Work')"), true);
        assert.equal(await evaluate("files.renameWorkflowFile('Seed','Work/Seed')"), true);
        assert.deepEqual(await evaluate("files.renameWorkflowFolder('Work','Projects')"),
            { moved: [{ old: 'Work/Seed', new: 'Projects/Seed' }] });
        const failed = await evaluate("files.deleteWorkflowFolder('Projects',{deleteContents:true,expectedWorkflowIds:{}})");
        assert.equal(failed.status, 409);
        assert.deepEqual(await evaluate("files.loadWorkflowFromFile('Projects/Seed')"), graph);
        assert.deepEqual(await evaluate("files.deleteWorkflowFolder('Projects',{deleteContents:false})"),
            { moved: [{ old: 'Projects/Seed', new: 'Seed' }], deleted: [] });
        assert.deepEqual(await evaluate("files.loadWorkflowFromFile('Seed')"), graph);
    });
});

test('running a Web draft keeps one editable workflow through autosave and reload', async () => {
    await withSite('/', async app => {
        const { evaluate, waitFor, send, click } = app;
        await watchStorage(app);
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=Text]');
        await waitFor(editor);
        await edit(app, 'first');
        await evaluate(`document.querySelector('.node-text').dispatchEvent(new MouseEvent('contextmenu',
            { bubbles: true, cancelable: true, clientX: 200, clientY: 180 }));
            document.getElementById('context-menu-run-to-here').click()`);
        await waitFor("document.body.innerText.includes('工作流运行完成')");
        assert.equal(await evaluate('document.querySelector("#web-workflow-notice").open'), false);
        const read = "files.loadWorkflowFromFile('未命名工作流')";
        const id = await evaluate(read + '.then(graph => graph.workflowId)');
        assert.ok(id);
        await edit(app, 'second');
        await waitFor(read + ".then(graph => graph.nodes[0]?.text === 'second')");
        assert.equal(await evaluate(read + '.then(graph => graph.workflowId)'), id);
        assert.deepEqual(await evaluate('files.fetchWorkflows()'), ['未命名工作流']);
        await send('Page.reload');
        await waitFor('!window.files && window.__cainflowAppReady && ' + editor + '?.value === "second"');
        assert.equal(await evaluate('document.querySelector("#web-workflow-notice").open'), false);
    });
});
