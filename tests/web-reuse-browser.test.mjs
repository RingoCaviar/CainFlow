import test from 'node:test';
import assert from 'node:assert/strict';
import { withSite } from './helpers/web-site.mjs';

async function createWorkflow({ click, evaluate, waitFor }, name) {
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = '${name}';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor(`document.querySelector("#toolbar-workflow-name").textContent === "${name}"
        && document.querySelector('#workflow-name-dialog').classList.contains('hidden')`);
}

async function openGroupEditor({ evaluate, waitFor }) {
    await evaluate(`(() => {
        const group = document.getElementById('group');
        const box = group.getBoundingClientRect();
        group.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 14
        }));
        document.querySelector('#context-menu [data-org-action="save-group-blueprint"]').click();
    })()`);
    await waitFor('document.querySelector("#blueprint-editor:not(.hidden)")');
    await evaluate('document.querySelector("#blueprint-name-input").value = "双节点"');
}

test('Web reopens reusable templates, remaps edges and inserts independent copies in another workflow', async () => {
    await withSite('/preview/', async app => {
        const { evaluate, waitFor, click, send } = app;
        await createWorkflow(app, 'Source');
        await evaluate(`(() => {
            const graph = {
                nodes: [{ id: 'start', type: 'Text', x: 120, y: 160, text: 'blueprint text' },
                    { id: 'end', type: 'TextMerge', x: 450, y: 160, inputCount: 2 }],
                connections: [{ id: 'wire', type: 'text', from: { nodeId: 'start', port: 'text' },
                    to: { nodeId: 'end', port: 'text_1' } }],
                groups: [{ id: 'group', title: '模板', color: 'teal', x: 80, y: 90,
                    width: 760, height: 460, nodeIds: ['start', 'end'], noteIds: [] }]
            };
            const input = document.querySelector('#import-file');
            const files = new DataTransfer();
            files.items.add(new File([JSON.stringify(graph)], 'source.json', { type: 'application/json' }));
            input.files = files.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const confirm = '#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]';
        await waitFor(`document.querySelector('${confirm}')`);
        await click(confirm);
        await waitFor('document.getElementById("group") && document.body.innerText.includes("导入成功")');
        await openGroupEditor(app);
        await evaluate(`(() => {
            const put = IDBObjectStore.prototype.put;
            const failOnce = new Set(['subflow_blueprints', 'prompt_library']);
            IDBObjectStore.prototype.put = function (value, key) {
                if (failOnce.delete(key)) {
                    if (!failOnce.size) IDBObjectStore.prototype.put = put;
                    throw new DOMException('full', 'QuotaExceededError');
                }
                return put.apply(this, arguments);
            };
        })()`);
        await click('#btn-save-blueprint-editor');
        await waitFor('document.body.innerText.includes("存储空间不足")');
        assert.equal(await evaluate('document.querySelector("#blueprint-name-input").value'), '双节点');
        await click('#btn-save-blueprint-editor');
        await waitFor('document.querySelector(".blueprint-card")');
        await click('#btn-close-blueprint-library');
        await openGroupEditor(app);
        await click('#btn-save-blueprint-editor');
        await waitFor('document.body.innerText.includes("已有同名工作流片段")');
        await click('#btn-close-blueprint-library');

        await click('#btn-prompt-library');
        await waitFor('document.querySelector("#prompt-library-modal:not(.hidden)")');
        await click('#btn-new-prompt');
        await evaluate(`document.querySelector('#prompt-name-input').value = '随笔';
            document.querySelector('#prompt-content-input').value = 'prompt text'`);
        await click('#btn-save-prompt');
        await waitFor('document.body.innerText.includes("保存提示词失败")');
        assert.equal(await evaluate('document.querySelector("#prompt-content-input").value'), 'prompt text');
        await click('#btn-save-prompt');
        await waitFor('document.querySelector(".prompt-card")');
        await click('#btn-new-prompt');
        await evaluate(`document.querySelector('#prompt-name-input').value = '随笔';
            document.querySelector('#prompt-content-input').value = 'unwanted'`);
        await click('#btn-save-prompt');
        await waitFor('document.body.innerText.includes("已有同名提示词")');
        await click('#btn-close-prompt-library');
        await evaluate('window.wasOpen = true');
        await send('Page.reload');
        await waitFor('!window.wasOpen && window.__cainflowAppReady');
        await createWorkflow(app, 'Target');
        const insert = '[data-blueprint-action="insert"]';
        async function insertCopy(count) {
            await click('#btn-blueprint-library');
            await waitFor(`document.querySelector('${insert}')`);
            await click(insert);
            await waitFor(`new Set(Array.from(document.querySelectorAll('#connections-svg path[data-conn-id]'),
                el => el.dataset.connId)).size === ${count} && document.body.innerText.includes('已插入工作流片段')`);
        }
        await insertCopy(1);
        assert.equal(await evaluate('document.getElementById("start")'), null);
        await evaluate(`(() => {
            const input = document.querySelector('.text-node-editor');
            input.value = 'edited';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await insertCopy(2);
        await click('#btn-prompt-library');
        await waitFor('document.querySelector(".prompt-import-btn")');
        await click('.prompt-import-btn');
        assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".text-node-editor"), el => el.value).sort()'),
            ['blueprint text', 'edited', 'prompt text']);
    });
});

test('a Web visitor can insert an imported blueprint before naming the first draft', async () => {
    await withSite('/', async ({ click, waitFor, evaluate, send }) => {
        await click('#btn-blueprint-library');
        await waitFor('document.querySelector("#blueprint-library-modal:not(.hidden)")');
        await evaluate(`(() => {
            const input = document.querySelector('#blueprint-import-file-input');
            const data = { format: 'cainflow-subflow-blueprints', version: 1,
                blueprints: [{ name: 'Draft', graph: { nodes: [{ id: 'one', type: 'Text', text: 'from blueprint' }] } }] };
            const files = new DataTransfer();
            files.items.add(new File([JSON.stringify(data)], 'sample.json', { type: 'application/json' }));
            input.files = files.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor('document.querySelector("[data-blueprint-action=insert]")');
        await click('[data-blueprint-action=insert]');
        await waitFor('document.body.innerText.includes("已插入工作流片段")');
        await evaluate(`window.documents = import('./js/services/web-documents.js')
            .then(m => m.openWebDocuments(window.__cainflowRuntime.siteId)); void 0`);
        await waitFor('documents.then(store => store.read("session")).then(record => record.value?.nodes[0]?.text === "from blueprint")');
        await send('Page.reload');
        await waitFor('!window.documents && window.__cainflowAppReady');
        assert.equal(await evaluate('document.querySelector(".text-node-editor").value'), 'from blueprint');
    });
});
