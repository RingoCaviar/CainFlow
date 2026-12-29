import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';
import { createWorkflowOccupancy } from '../js/features/workflow/workflow-occupancy.js';

test('editor heartbeats renew unchanged tabs, check on wake before saving and stop after pagehide', async t => {
    let now = 100;
    t.mock.method(Date, 'now', () => now);
    let heartbeat;
    const listeners = {};
    const registrations = [];
    const windowRef = {
        crypto: { randomUUID: () => 'window-registration' },
        setInterval(callback, delay) { heartbeat = callback; assert.equal(delay, 30000); },
        addEventListener(name, callback) { listeners[name] = callback; },
        async fetch(path, options) {
            const body = JSON.parse(options.body);
            registrations.push(body);
            return { ok: true, json: async () => ({ sequence: body.sequence }) };
        }
    };
    const tabs = [{ workflowId: 'saved', dirty: true }];
    const verified = [];
    const occupancy = createWorkflowOccupancy(windowRef, () => tabs, async tabs => { verified.push(...tabs); });
    await occupancy.sync();
    await occupancy.sync();
    heartbeat();
    await occupancy.sync();
    now += 151000;
    assert.equal(await occupancy.beforeSave(), true);
    assert.deepEqual(verified, tabs);
    listeners.pagehide();
    heartbeat();
    assert.deepEqual(registrations.map(({ sequence, tabs }) => [sequence, tabs]), [[1, tabs], [2, tabs], [3, tabs], [4, []]]);
});

function restoredWorkflow(name, data, settings = {}) {
    return {
        ...data, autoCheckUpdatesOnLoad: false, ...settings,
        activeWorkflowName: name, activeWorkflowId: data.workflowId,
        workflowTabs: [{ name, workflowId: data.workflowId, data }]
    };
}

async function withMcpBrowser(session, task) {
    const token = randomBytes(32).toString('hex');
    const previousToken = process.env.CAINFLOW_MCP_TOKEN;
    process.env.CAINFLOW_MCP_TOKEN = token;
    try {
        await withAppBrowser(session, async app => {
            const request = async (method, args = {}) => {
                const response = await fetch(app.server.baseUrl + '/api/canvas-mcp/call', {
                    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                    body: JSON.stringify({ method, args })
                });
                return { status: response.status, ...await response.json() };
            };
            const call = async (method, args = {}) => {
                const reply = await request(method, args);
                assert.equal(reply.status, 200, reply.error);
                assert.equal(reply.error, undefined, reply.error);
                return reply.result;
            };
            await task(app, call, request);
        });
    } finally {
        if (previousToken === undefined) delete process.env.CAINFLOW_MCP_TOKEN;
        else process.env.CAINFLOW_MCP_TOKEN = previousToken;
    }
}

const scope = ({ workflowId, revision }) => ({ workflowId, revision });

async function switchAway(app, { close = true } = {}) {
    await app.evaluate(`(async () => {
        const { workflowManagerApi: manager } = await import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp());
        await manager.createEmptyWorkflow();
        if (${close} && !await manager.closeOtherWorkflows()) throw new Error('Could not close workflow');
    })()`);
}

async function reopen(app, name) {
    assert.equal(await app.evaluate(`(async () => {
        const { workflowManagerApi: manager } = await import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp());
        return manager.openWorkflow(${JSON.stringify(name)});
    })()`), true);
}

// Simulate a legacy writer that does not participate in editor registration.
async function legacyWrite(app, name, mutate) {
    const path = join(app.server.workflowsDir, name + '.json');
    const saved = JSON.parse(await readFile(path, 'utf8'));
    saved.canvasMcpWriteRevision = ++saved.mediaOwnershipRevision;
    mutate(saved);
    await writeFile(path, JSON.stringify(saved));
}

async function seedSavedWorkflow(server, name, document) {
    const response = await fetch(server.baseUrl + '/api/workflows/' + encodeURIComponent(name), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(document)
    });
    assert.equal(response.status, 200);
}

async function sendLocalAgentCommand(app, text) {
    await app.evaluate(`(() => {
        if (!document.getElementById('prompt-agent-panel').classList.contains('active')) document.getElementById('btn-prompt-agent').click();
        const input = document.getElementById('prompt-agent-input');
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await app.evaluate("document.getElementById('prompt-agent-send').disabled"), false);
    await app.evaluate("document.getElementById('prompt-agent-send').click()");
}

test('a clean editor restores newer MCP changes and cannot overwrite the next saved version with a stale draft', { timeout: 45000 }, async () => {
    const name = 'Shared saved workflow';
    const document = {
        workflowId: 'headless-shared', mediaOwnershipRevision: 1,
        nodes: [{ id: 'note', type: 'Text', text: 'Before MCP', x: 100, y: 120 }], connections: []
    };
    await withMcpBrowser(restoredWorkflow(name, document), async (app, call, request) => {
        const read = () => call('read_canvas', { workflowId: document.workflowId });
        const change = (canvas, text) => call('edit_canvas', { ...scope(canvas), plan: { version: 1, steps: [
            { id: 'note-edit', type: 'Text', nodeId: 'note', execute: false, parameters: { text } }
        ] } });
        const visibleText = () => app.evaluate("document.getElementById('note-text').value");
        await seedSavedWorkflow(app.server, name, document);
        const before = await read();
        assert.equal(before.nodes[0].parameters.text, 'Before MCP');
        assert.equal(before.editorStatus, 'open');
        await switchAway(app, { close: false });
        const background = await read();
        assert.equal(background.editorStatus, 'open', 'background tabs remain protected');
        const blocked = await request('edit_canvas', { ...scope(background), plan: { version: 1, steps: [
            { id: 'note-edit', type: 'Text', nodeId: 'note', execute: false, parameters: { text: 'Blocked edit' } }
        ] } });
        assert.equal(blocked.errorCode, 'workflow_open');
        assert.equal((await read()).revision, background.revision);
        await app.evaluate("import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp()).then(a => a.workflowManagerApi.closeOtherWorkflows())");
        assert.equal((await read()).editorStatus, 'closed');
        // Pause between identity lookup and registration, while a writer can still win.
        await app.evaluate(`(async () => {
            const { workflowManagerApi: manager } = await import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp());
            const originalFetch = window.fetch;
            window.fetch = async (path, options) => {
                if (path === '/api/workflow-occupancy' && options.body.includes('headless-shared')) {
                    window.fetch = originalFetch;
                    await new Promise(resolve => { window.resumeRegistration = resolve; });
                }
                return originalFetch(path, options);
            };
            window.opening = manager.openWorkflow(${JSON.stringify(name)});
        })()`);
        await app.waitFor('!!window.resumeRegistration');
        const edited = await change(await read(), 'MCP saved A');
        assert.notEqual(edited.revision, before.revision);
        assert.equal((await read()).nodes[0].parameters.text, 'MCP saved A');
        const stale = await request('edit_canvas', { ...scope(before), plan: { version: 1, steps: [
            { id: 'note-edit', type: 'Text', nodeId: 'note', execute: false, parameters: { text: 'Stale MCP edit' } }
        ] } });
        assert.equal(stale.status, 409);
        assert.equal(stale.errorCode, 'stale_revision');
        assert.equal(await app.evaluate('window.resumeRegistration(); window.opening'), true);
        assert.equal(await visibleText(), 'MCP saved A');
        await legacyWrite(app, name, saved => { saved.nodes[0].text = 'MCP recovery'; });
        await reloadAppBrowser(app);
        assert.equal(await visibleText(), 'MCP recovery', 'the previously clean recovery tab reads the current saved graph');

        // Suspend the next registration while the user creates a draft.
        await app.evaluate(`(() => {
            const original = window.fetch;
            window.asleep = new Promise(resolve => { window.wake = resolve; });
            window.fetch = async (path, options) => {
                if (path === '/api/workflow-occupancy' || (String(path).startsWith('/api/workflows/') && options?.method === 'POST')) {
                    await window.asleep;
                }
                return original(path, options);
            };
            const input = document.getElementById('note-text');
            input.value = 'Local draft before sleep';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const leases = join(app.server.workflowsDir, '.cainflow-editor-leases');
        const windows = JSON.parse(await readFile(leases, 'utf8'));
        for (const row of Object.values(windows)) row.expires = 0;
        await writeFile(leases, JSON.stringify(windows));
        assert.equal((await read()).editorStatus, 'closed');
        await change(await read(), 'MCP saved B');
        const latest = await read();
        await app.evaluate("window.wake(); document.dispatchEvent(new Event('visibilitychange'))");
        await app.waitFor("[...document.querySelectorAll('.toast')].some(toast => toast.textContent.includes('磁盘版本已变化'))");
        assert.equal(await visibleText(), 'Local draft before sleep');
        await app.evaluate(`(() => {
            const input = document.getElementById('note-text');
            input.value = 'Local draft after MCP saved B';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await app.waitFor("[...document.querySelectorAll('.toast')].some(toast => toast.textContent.includes('自动保存失败') && toast.textContent.includes('修改已保留'))");
        assert.equal(await visibleText(), 'Local draft after MCP saved B');
        const after = await read();
        assert.equal(after.editorStatus, 'dirty');
        assert.equal((await request('undo_canvas', scope(after))).errorCode, 'workflow_dirty');
        assert.equal(after.nodes[0].parameters.text, 'MCP saved B');
        assert.equal(after.revision, latest.revision, 'the normal stale editor retry cannot publish its draft over MCP');
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json()).then(({ value }) =>
            value?.workflowTabs?.some(tab => tab.workflowId === 'headless-shared'
                && tab.dirty && tab.data.nodes.some(node => node.id === 'note' && node.text === 'Local draft after MCP saved B')))`);
        const recover = '.toast button[aria-label*="重新打开"]';
        const dialog = '#workflow-delete-dialog:not(.hidden)';
        assert.equal(await app.evaluate(`!!document.querySelector('${recover}')`), true, 'offer reload instead of retry');
        const click = selector => app.evaluate(`document.querySelector('${selector}').click()`);
        await click(recover);
        await app.waitFor(`document.querySelector('${dialog}')`);
        await click(dialog + ' [data-dialog-style-1-action=decline]');
        assert.equal(await visibleText(), 'Local draft after MCP saved B');
        // Simulate a restart with the dirty session. The normal reload helper waits for a successful save.
        const origin = await app.evaluate('performance.timeOrigin');
        await app.evaluate("window.addEventListener('beforeunload', e => e.stopImmediatePropagation(), true)");
        await app.send('Page.reload', { ignoreCache: true });
        await app.waitFor(`performance.timeOrigin !== ${origin} && window.__cainflowAppReady === true`);
        assert.equal(await visibleText(), 'Local draft after MCP saved B');
        await app.evaluate(`(async () => {
            window.manager = (await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp()).workflowManagerApi;
            window.handle = manager.workflowDesk.workflow('headless-shared');
            window.reopening = handle.reload();
        })()`);
        await app.waitFor(`document.querySelector('${dialog}')`);
        await app.evaluate(`(() => {
            const original = window.fetch;
            window.fetch = (path, options) => {
                if (String(path).startsWith('/api/workflows/') && (options?.method || 'GET') === 'GET') {
                    return Promise.resolve(Response.json({ error: 'Read failed' }, { status: 503 }));
                }
                return original(path, options);
            };
            window.restoreFetch = () => { window.fetch = original; };
        })()`);
        await click(dialog + ' [data-dialog-style-1-action=confirm]');
        assert.equal(await app.evaluate('window.reopening.then(r => !!r)'), false);
        await app.evaluate('window.restoreFetch()');
        assert.equal(await visibleText(), 'Local draft after MCP saved B');
        assert.equal(await app.evaluate('manager.hasPendingAutosave()'), true);
        assert.equal(await app.evaluate(`(async () => {
            let exported;
            await handle.saveAs('Draft', { registerOpen: false, persist: async ({ data }) => {
                exported = data.nodes[0].text;
                return true;
            } });
            return exported;
        })()`), 'Local draft after MCP saved B');
        await app.evaluate('window.reopening = handle.reload(); true');
        await app.waitFor(`document.querySelector('${dialog}')`);
        await click(dialog + ' [data-dialog-style-1-action=confirm]');
        assert.equal(await app.evaluate('window.reopening.then(r => r.status)'), 'committed');
        assert.equal(await visibleText(), 'MCP saved B');
        assert.equal(await app.evaluate('manager.hasPendingAutosave()'), false);
        await app.waitFor(`!document.querySelector('${recover}')`);
        assert.equal(await app.evaluate('handle.reload().then(r => r.status)'), 'committed');
        await reloadAppBrowser(app);
        assert.equal(await visibleText(), 'MCP saved B');
        await app.evaluate(`(() => {
            const input = document.getElementById('note-text');
            input.value = 'Saved after recovery';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await reloadAppBrowser(app);
        assert.equal((await read()).nodes[0].parameters.text, 'Saved after recovery');
        assert.equal(await app.evaluate(`(async () => {
            const { workflowManagerApi: manager } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            await manager.createEmptyWorkflow({ name: 'After conflict' });
            return document.querySelector('#toolbar-workflow-name').textContent;
        })()`), 'After conflict');
    });
});

test('Agent requires a desktop choice and saves ordered original images visible in the MCP projection', { timeout: 60000 }, async () => {
    const workflowId = 'local-image-import';
    const data = { workflowId, mediaOwnershipRevision: 1, nodes: [], connections: [] };
    await withMcpBrowser(restoredWorkflow('Local original', data), async (app, call) => {
        await seedSavedWorkflow(app.server, 'Local original', data);
        await sendLocalAgentCommand(app, '导入本机原图');
        const messages = "document.getElementById('prompt-agent-messages').textContent";
        await app.waitFor(messages + ".includes('桌面版选择本机原图')");
        await app.evaluate(`window.__cainflowDesktop = {
            chooseAgentImages: async workflow => workflow === 'local-image-import' && ({ selectionId: 'a'.repeat(48) }),
            stageAgentImages: async () => Array.from({ length: window.pickCount }, (_, i) => ({
                nodeId: 'node_' + crypto.randomUUID(),
                fileImport: { id: crypto.randomUUID().replaceAll('-', ''), name: 'picked-' + i + '.png', mime: 'image/png', kind: 'image', size: 67 }
            })),
            verifyAgentImages() { window.verified = true; },
            finishAgentImages(token, saved) { window.completedImport = saved && window.verified && token === 'a'.repeat(48); }
        }; window.pickCount = 21; true`);
        await sendLocalAgentCommand(app, '导入本机原图');
        await app.waitFor(messages + ".includes('请选择 1 至 20 张本机原图')");
        assert.equal(await app.evaluate('window.completedImport'), false);
        await app.evaluate('window.pickCount = 20');
        await sendLocalAgentCommand(app, '导入本机原图');
        await app.waitFor(messages + ".includes('已导入 20 张本机原图')");
        assert.equal(await app.evaluate('window.completedImport'), true);
        const { nodes } = await call('read_canvas', { workflowId });
        assert.deepEqual(nodes.map(node => node.fileImport.name), Array.from({ length: 20 }, (_, i) => 'picked-' + i + '.png'));
        assert.ok(nodes.every(node => node.type === 'ImageImport'));
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length > 0");
        await app.evaluate(`document.getElementById('canvas-container').dispatchEvent(
            new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`);
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 0");
    });
});

test('Agent and saved-workflow MCP import history originals and apply the correct saved prompt fields', { timeout: 60000 }, async () => {
    const name = 'History preset';
    const document = {
        workflowId: 'scoped-history-preset', mediaOwnershipRevision: 1,
        nodes: [
            { id: 'prompt-text', type: 'Text', text: 'Before preset', x: 40, y: 80 },
            { id: 'hero', type: 'ImageGenerate', customTitle: '主图', prompt: 'Local fallback',
                apiConfigId: 'gpt', providerId: 'provider', x: 400, y: 80 }
        ],
        connections: [{ id: 'keep-prompt-edge', from: { nodeId: 'prompt-text', port: 'text' },
            to: { nodeId: 'hero', port: 'prompt' }, type: 'text' }]
    };
    await withMcpBrowser(restoredWorkflow(name, document, {
        models: [{ id: 'gpt', modelId: 'gpt-image-1', name: 'Image', taskType: 'image', protocol: 'openai', providerIds: ['provider'] }],
        providers: [{ id: 'provider', name: 'Test', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
    }), async (app, call) => {
        const read = () => call('read_canvas', { workflowId: document.workflowId });
        await seedSavedWorkflow(app.server, name, document);
        const { fileId, original } = await app.evaluate(`(async () => {
            const { createDiskStorageApi } = await import('/js/services/storage-disk.js');
            const original = document.createElement('canvas').toDataURL();
            const saved = await createDiskStorageApi(() => ({})).saveHistoryEntry({ image: original });
            return { fileId: saved.fileId, original };
        })()`);
        const { items: [history] } = await call('list_history', { id: fileId });
        await switchAway(app);
        const before = await read();
        const imported = await call('import_history', { ...scope(before), items: [{ id: history.id, fileVersion: history.fileVersion }] });
        const importedNode = imported.imported[0].nodeId;
        assert.ok((await read()).nodes.some(node => node.id === importedNode && node.assets.length === 1));
        assert.equal((await call('undo_canvas', scope(imported))).changed, true);
        const undone = await read();
        assert.ok(!undone.nodes.some(node => node.id === importedNode));
        assert.equal((await call('redo_canvas', scope(undone))).changed, true);

        await reopen(app, name);
        const restoredPixels = await app.evaluate(`(async () => {
            const app = await import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp());
            const node = app.state.nodes.get(${JSON.stringify(importedNode)});
            const { createDiskStorageApi } = await import('/js/services/storage-disk.js');
            return createDiskStorageApi(() => ({})).getImageAsset(node.data.imageImportAssetKey);
        })()`);
        assert.equal(restoredPixels, original);

        await sendLocalAgentCommand(app, `把历史图片 ID ${history.id} 导入当前画布`);
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('已导入 1 张历史原图')");
        const twoImports = await read();
        assert.equal(twoImports.nodes.filter(node => node.type === 'ImageImport').length, 2);

        const preset = await call('save_prompt', { name: '白底规则', content: '保留标签，使用白底' });
        await sendLocalAgentCommand(app, '把库里的「白底规则」套用到「主图」的普通提示词');
        await app.waitFor("!!document.querySelector('.prompt-agent-canvas-plan')");
        assert.equal(await app.evaluate("document.getElementById('prompt-text-text').value"), 'Before preset');
        await app.evaluate("[...document.querySelectorAll('.prompt-agent-canvas-plan button')].find(button=>button.textContent==='仅应用').click()");
        await app.waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已应用并保存')");
        const afterOrdinary = await read();
        assert.equal(afterOrdinary.nodes.find(node => node.id === 'prompt-text').parameters.text, preset.content);
        assert.equal(afterOrdinary.nodes.find(node => node.id === 'hero').parameters.prompt, 'Local fallback');
        assert.deepEqual(afterOrdinary.connections, twoImports.connections);

        await switchAway(app);
        const applied = await call('apply_prompt', { ...scope(await read()), nodeId: 'hero', promptId: preset.id, target: 'system' });
        assert.equal(applied.appliedNodeId, 'hero');
        assert.equal((await read()).nodes.find(node => node.id === 'hero').parameters.protocolParams.systemPrompt, preset.content);
    });
});

test('Agent and MCP share blueprints, preview before confirmation and persist independent copies', { timeout: 45000 }, async () => {
    const name = 'Blueprint exchange';
    const document = { workflowId: 'blueprint-exchange', mediaOwnershipRevision: 1, connections: [],
        nodes: [{ id: 'original', type: 'Text', text: 'Private prompt', x: 40, y: 50 }] };
    await withMcpBrowser(restoredWorkflow(name, document, { models: [], providers: [] }), async (app, call) => {
        await seedSavedWorkflow(app.server, name, document);
        const read = () => call('read_canvas', { workflowId: document.workflowId });
        const message = text => app.waitFor(`document.getElementById('prompt-agent-messages').textContent.includes(${JSON.stringify(text)})`);
        await sendLocalAgentCommand(app, '把节点 ID original 保存为工作流片段「文案」');
        await message('已新建工作流片段「文案」');
        const [saved] = (await call('list_blueprints', { query: '文案' })).blueprints;
        assert.equal(saved.summary.nodeCount, 1);
        const copy = await call('save_blueprint', { ...scope(await read()), nodeIds: ['original'], name: '副本' });
        await sendLocalAgentCommand(app, '列出工作流片段');
        await message(copy.id);
        await sendLocalAgentCommand(app, '查看工作流片段 ID ' + copy.id);
        await message('n1 · Text');
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-messages').textContent.includes('Private prompt')"), false);
        await sendLocalAgentCommand(app, '预览插入工作流片段 ID ' + copy.id);
        await message('确认插入');
        assert.equal((await read()).totalNodes, 1);
        await app.evaluate("document.querySelector('#prompt-agent-messages .prompt-agent-canvas-plan button').click()");
        await message('已插入工作流片段「副本」');
        const inserted = await read();
        assert.equal(inserted.totalNodes, 2);
        assert.equal(inserted.nodes[1].parameters.text, 'Private prompt');
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node.selected').length"), 1);
        await sendLocalAgentCommand(app, '撤销上一步');
        await message('已撤销上一步画布操作');
        assert.equal((await read()).totalNodes, 1);
        await sendLocalAgentCommand(app, '直接插入工作流片段 ID ' + saved.id);
        await message('已插入工作流片段「文案」');
        const local = await read();
        assert.equal(local.totalNodes, 2);

        await legacyWrite(app, name, saved => { saved.nodes.push({ ...document.nodes[0], id: 'legacy' }); });
        const remote = await read();
        await sendLocalAgentCommand(app, '插入工作流片段 ID ' + saved.id);
        await message('方案保存失败');
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 2);
        const current = await read();
        assert.equal(current.revision, remote.revision);
        assert.ok(current.nodes.some(node => node.id === 'legacy'));
        const destination = await call('create_workflow', { name: 'Blueprint destination' });
        const insertedRemote = await call('insert_blueprint', { ...scope(destination), blueprintId: copy.id });
        const remoteCopy = await call('read_canvas', { workflowId: destination.workflowId });
        assert.ok(remoteCopy.nodes.some(node => node.id === insertedRemote.nodeIds[0]));
    });
});

test('snapshot Agent and MCP share checkpoints and require a fresh confirmation before restoring', { timeout: 45000 }, async () => {
    const name = 'Snapshot exchange';
    const document = { workflowId: 'snapshot-exchange', mediaOwnershipRevision: 1, connections: [],
        nodes: [{ id: 'source', type: 'Text', text: 'first', x: 40, y: 50 }] };
    await withMcpBrowser(restoredWorkflow(name, document, { models: [], providers: [] }), async (app, call) => {
        await seedSavedWorkflow(app.server, name, document);
        const read = () => call('read_canvas', { workflowId: document.workflowId });
        const message = text => app.waitFor(`document.getElementById('prompt-agent-messages').textContent.includes(${JSON.stringify(text)})`);
        await sendLocalAgentCommand(app, '创建工作流快照「Agent 检查点」');
        await message('已创建工作流快照「Agent 检查点」');
        const page = await call('list_snapshots', scope(await read()));
        assert.equal(page.snapshots.length, 1);
        const first = page.snapshots[0];
        const second = await call('create_snapshot', { ...scope(await read()), name: 'MCP 检查点' });
        await sendLocalAgentCommand(app, '列出工作流快照');
        await message(second.id);
        const changeText = value => app.evaluate(`(() => {
            const input = document.getElementById('source-text');
            input.value = ${JSON.stringify(value)};
            input.dispatchEvent(new Event('input', {bubbles:true}));
        })()`);
        await changeText('second');
        await sendLocalAgentCommand(app, '直接恢复工作流快照 ID ' + first.id);
        await message('确认恢复');
        assert.equal(await app.evaluate("document.getElementById('source-text').value"), 'second');
        await message('还原 1 个变更节点');
        assert.equal(await app.evaluate("document.activeElement.textContent"), '取消');
        await app.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
        await message('已取消恢复');
        assert.equal(await app.evaluate("document.getElementById('source-text').value"), 'second');
        await sendLocalAgentCommand(app, '恢复工作流快照 ID ' + first.id);
        await app.waitFor("document.querySelectorAll('#prompt-agent-messages .prompt-agent-canvas-plan').length === 2");
        await changeText('third');
        const confirm = () => app.evaluate("[...document.querySelectorAll('#prompt-agent-messages .prompt-agent-canvas-plan button')].filter(button=>button.textContent==='确认恢复').at(-1).click()");
        await confirm();
        await message('画布内容已变化');
        assert.equal(await app.evaluate("document.getElementById('source-text').value"), 'third');
        await sendLocalAgentCommand(app, '恢复工作流快照 ID ' + first.id);
        await app.waitFor("document.querySelectorAll('#prompt-agent-messages .prompt-agent-canvas-plan').length === 3");
        await confirm();
        await message('已恢复工作流快照');
        assert.equal((await read()).nodes[0].parameters.text, 'first');
        const after = await call('list_snapshots', scope(await read()));
        assert.equal(after.snapshots.filter(item => item.kind === 'auto_safety').length, 1);
        await sendLocalAgentCommand(app, '基于工作流快照 ID ' + second.id + ' 新建副本「Agent 副本」');
        await message('已新建工作流「Agent 副本」');
        const copy = await call('derive_snapshot', { ...scope(await read()), snapshotId: first.id, name: 'MCP 副本' });
        assert.equal((await call('read_canvas', { workflowId: copy.workflowId })).nodes[0].parameters.text, 'first');
        await sendLocalAgentCommand(app, '撤销上一步');
        await message('已撤销上一步画布操作');
        assert.equal((await read()).nodes[0].parameters.text, 'third');
    });
});

test('editing during snapshot protection does not get overwritten by Agent recovery', { timeout: 45000 }, async () => {
    const name = 'Snapshot protection race';
    const document = { workflowId: 'snapshot-protection-race', mediaOwnershipRevision: 1, connections: [],
        nodes: [{ id: 'race-text', type: 'Text', text: 'first', x: 50, y: 50 }] };
    await withMcpBrowser(restoredWorkflow(name, document, { models: [], providers: [] }), async (app, call) => {
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const original = window.fetch.bind(window);
            window.fetch = async (url, options = {}) => {
                const response = await original(url, options);
                if (String(url) === '/api/workflow-snapshots' && options.body && JSON.parse(options.body).action === 'protect') {
                    window.snapshotProtectionPending = true;
                    await new Promise(resolve => { window.resumeSnapshotProtection = resolve; });
                }
                return response;
            };
        })()` });
        await reloadAppBrowser(app);
        await seedSavedWorkflow(app.server, name, document);
        const saved = await call('read_canvas', { workflowId: document.workflowId });
        const checkpoint = await call('create_snapshot', { ...scope(saved), name: '检查点' });
        const edit = text => app.evaluate(`(() => {
            const input = document.getElementById('race-text-text');
            input.value = ${JSON.stringify(text)};
            input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await edit('second');
        await sendLocalAgentCommand(app, '恢复工作流快照 ID ' + checkpoint.id);
        await app.waitFor("document.querySelector('#prompt-agent-messages .prompt-agent-canvas-plan button.btn-danger')");
        await app.evaluate("document.querySelector('#prompt-agent-messages .prompt-agent-canvas-plan button.btn-danger').click()");
        await app.waitFor("window.snapshotProtectionPending === true");
        await edit('third');
        await app.evaluate("window.resumeSnapshotProtection()");
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('画布内容已变化')");
        assert.equal(await app.evaluate("document.getElementById('race-text-text').value"), 'third');
    });
});

test('snapshot copies from Agent and MCP retain independently owned frozen media', { timeout: 30000 }, async () => {
    const name = 'Snapshot frozen exchange';
    const document = { workflowId: 'snapshot-frozen-exchange', mediaOwnershipRevision: 1, connections: [], nodes: [] };
    await withMcpBrowser(restoredWorkflow(name, document, { models: [], providers: [] }), async (app, call) => {
        const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
        const response = await fetch(app.server.baseUrl + '/api/storage/media-assets', {
            method: 'PUT', body: png, headers: { 'Content-Type': 'image/png', 'X-CainFlow-Media-Owner-Type': 'test-fixture',
                'X-CainFlow-Media-Owner-Id': 'frozen-exchange' }
        });
        assert.equal(response.ok, true);
        const key = (await response.json()).asset.asset_key;
        await seedSavedWorkflow(app.server, name, { ...document, nodes: [
            { id: 'frozen', type: 'ImageGenerate', executionMode: 'freeze', mediaAssetKeys: [key], imageCount: 1 }
        ] });
        const saved = await call('read_canvas', { workflowId: document.workflowId });
        const checkpoint = await call('create_snapshot', { ...scope(saved), name: '冻结结果' });
        assert.equal(checkpoint.summary.resultCount, 1);
        const remote = await call('derive_snapshot', { ...scope(saved), snapshotId: checkpoint.id, name: '冻结 MCP 副本' });
        await sendLocalAgentCommand(app, '基于工作流快照 ID ' + checkpoint.id + ' 新建副本「冻结 Agent 副本」');
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('已新建工作流「冻结 Agent 副本」')");
        for (const copyName of [remote.name, '冻结 Agent 副本']) {
            const copy = await fetch(app.server.baseUrl + '/api/workflows/' + encodeURIComponent(copyName)).then(res => res.json());
            assert.equal(copy.nodes[0].executionMode, 'freeze');
            assert.deepEqual(copy.nodes[0].mediaAssetKeys, [key]);
            const stats = await fetch(app.server.baseUrl + '/api/storage/maintenance?workflowId=' + copy.workflowId).then(res => res.json());
            assert.equal(stats.mediaReferenceDistribution['workflow-node'].assets, 1);
        }
        assert.equal((await call('read_canvas', { workflowId: document.workflowId })).revision, saved.revision);
    });
});

test('Agent and saved-workflow MCP share workflow files, history notes and prompt presets without a model', { timeout: 45000 }, async () => {
    const name = 'Original';
    const document = { workflowId: 'app-actions-original', mediaOwnershipRevision: 1, connections: [],
        nodes: [{ id: 'keep-me', type: 'Text', text: 'Existing content', x: 40, y: 50 }] };
    await withMcpBrowser(restoredWorkflow(name, document, { models: [], providers: [] }), async (app, call) => {
        await seedSavedWorkflow(app.server, name, document);
        const fileId = await app.evaluate(`(async () => {
            const { createDiskStorageApi } = await import('/js/services/storage-disk.js');
            const image = document.createElement('canvas').toDataURL();
            return (await createDiskStorageApi(() => ({})).saveHistoryEntry({ image, prompt: 'Image prompt' })).fileId;
        })()`);
        const { items: [image] } = await call('list_history', { id: fileId });
        assert.ok(image.fileVersion);
        assert.equal(image.prompt, 'Image prompt');
        assert.ok(!Object.hasOwn(image, 'fileUrl') && !Object.hasOwn(image, 'relativePath'));
        await sendLocalAgentCommand(app, '给最新一张历史图片加备注：正面样片');
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('已保存历史图片备注')");
        assert.equal((await call('list_history', { id: image.id })).items[0].note, '正面样片');
        await call('annotate_history', { id: image.id, fileVersion: image.fileVersion, note: '由 MCP 更新' });

        await sendLocalAgentCommand(app, '保存提示词『白底规则』：保留包装文字');
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('已保存到提示词库')");
        const saved = (await call('list_prompts', { query: '白底规则' })).prompts[0];
        assert.equal(saved.content, '保留包装文字');
        const updated = await call('save_prompt', { name: '白底规则', content: '保留标签并使用柔光' });
        assert.equal(updated.id, saved.id);

        const blank = await call('create_workflow', { name: 'MCP blank' });
        const newCanvas = await call('read_canvas', { workflowId: blank.workflowId });
        assert.equal(newCanvas.totalNodes, 0);
        assert.equal(newCanvas.totalConnections, 0);
        assert.equal(await app.evaluate("document.getElementById('keep-me-text').value"), 'Existing content');
        await sendLocalAgentCommand(app, '新建空白工作流，命名为『Agent blank』');
        await app.waitFor("document.body.textContent.includes('已新建空白工作流「Agent blank」')");
        const agentBlank = (await call('list_workflows')).items.find(item => item.name === 'Agent blank');
        assert.ok(agentBlank && agentBlank.workflowId !== blank.workflowId);
        assert.equal((await call('read_canvas', { workflowId: agentBlank.workflowId })).totalNodes, 0);
        assert.equal((await call('list_prompts', { query: '白底规则' })).prompts[0].content, '保留标签并使用柔光');
        assert.equal((await call('list_history', { id: image.id })).items[0].note, '由 MCP 更新');
    });
});

test('MCP disconnects one saved image reference after browser upload and preserves survivor order', { timeout: 45000 }, async () => {
    const name = 'Exact reference edits';
    const colors = ['red', 'blue', 'green'];
    const document = {
        workflowId: 'exact-reference-edit', mediaOwnershipRevision: 1,
        nodes: [
            ...colors.map((id, index) => ({ id, type: 'ImageImport', x: 100, y: 100 + index * 300 })),
            { id: 'prompt', type: 'Text', text: 'Keep the original colors', x: 100, y: 1000 },
            { id: 'generator', type: 'ImageGenerate', x: 520, y: 120 }
        ],
        connections: [
            ...colors.map((nodeId, order) => ({
                id: `reference-${nodeId}`, order, type: 'image',
                from: { nodeId, port: 'image' }, to: { nodeId: 'generator', port: 'referenceImages' }
            })),
            { id: 'prompt-edge', from: { nodeId: 'prompt', port: 'text' },
                to: { nodeId: 'generator', port: 'prompt' }, type: 'text' }
        ]
    };
    await withMcpBrowser(restoredWorkflow(name, document), async (app, call) => {
        const read = () => call('read_canvas', { workflowId: document.workflowId });
        await seedSavedWorkflow(app.server, name, document);
        for (const color of colors) {
            const image = await readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url));
            await uploadImageOriginal(app, color, `data:image/png;base64,${image.toString('base64')}`);
        }
        const referenceOrder = canvas => canvas.connections
            .filter(link => link.to.nodeId === 'generator' && link.to.port === 'referenceImages')
            .sort((left, right) => left.order - right.order)
            .map(link => [link.id, link.from.nodeId, link.order]);
        await switchAway(app);
        const before = await read();
        assert.deepEqual(referenceOrder(before), colors.map((color, order) => [`reference-${color}`, color, order]));
        await call('edit_canvas', { ...scope(before), plan: { version: 1,
            steps: [{ id: 'edit-generator', type: 'ImageGenerate', nodeId: 'generator', execute: false }],
            disconnects: [{ ref: 'edit-generator', port: 'referenceImages', connectionId: 'reference-blue' }]
        } });
        const edited = await read();
        assert.deepEqual(referenceOrder(edited), [['reference-red', 'red', 0], ['reference-green', 'green', 2]]);
        assert.deepEqual(edited.connections.find(link => link.id === 'prompt-edge'), before.connections.find(link => link.id === 'prompt-edge'));
        assert.deepEqual(edited.nodes.map(node => node.id).sort(), before.nodes.map(node => node.id).sort());
        assert.equal((await call('undo_canvas', scope(edited))).changed, true);
        assert.deepEqual(referenceOrder(await read()), referenceOrder(before));
    });
});
