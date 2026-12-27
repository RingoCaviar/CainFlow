import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

const confirmName = '#workflow-name-dialog [data-dialog-style-1-action="confirm"]';

test('one interrupted reference write finishes in the background at the original revision', async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const pending = await app.evaluate(`(async () => {
            const { workflowManagerApi: manager } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const id = manager.getActiveWorkflowId();
            const native = window.fetch;
            let interrupted = false, writes = 0;
            window.fetch = (url, options = {}) => {
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST') writes++;
                if (!interrupted && url === '/api/storage/media-assets' && options.method === 'POST'
                    && JSON.parse(options.body).action === 'record-workflow-revision') {
                    interrupted = true;
                    return Promise.resolve(Response.json({error: 'temporarily offline'}, {status: 503}));
                }
                return native(url, options);
            };
            manager.markActiveWorkflowDirty();
            const [first] = (await manager.flushAutosave([id])).results;
            window.referenceRecovery = () => ({ ...manager.getWorkflowSaveState(id), writes });
            return { first, toast: Boolean(document.querySelector('.toast .workflow-save-retry, .toast button[aria-label*=重试]')) };
        })()`);
        assert.equal(pending.first.documentPersisted, true);
        assert.equal(pending.first.mediaStatus, 'pending-references');
        assert.equal(pending.toast, false);
        await app.waitFor("referenceRecovery().mediaStatus === 'committed'");
        const done = await app.evaluate('referenceRecovery()');
        assert.equal(done.documentRevision, pending.first.documentRevision);
        assert.equal(done.writes, 1);
    });
});

// Preview hydration queues a card fit for the next animation frame. Start the
// edit after the fitted dimensions have been committed to the canvas.
async function finishCanvasLayout(app) {
    await app.evaluate(`document.fonts.ready.then(() => new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))`);
}

async function clickControl(app, selector, count = 1) {
    await app.waitFor(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled) return false;
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })()`);
    const point = await app.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'nearest' });
        const bounds = el.getBoundingClientRect();
        return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    })()`);
    for (let clickCount = 1; clickCount <= count; clickCount++) {
        for (const type of ['mousePressed', 'mouseReleased']) {
            await app.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount });
        }
    }
}

async function enterName(app, name) {
    await app.evaluate("document.getElementById('btn-new-workflow').click()");
    await app.waitFor("document.activeElement?.id === 'workflow-name-input'");
    await app.send('Input.insertText', { text: name });
}

async function pressEnter(app) {
    for (const type of ['keyDown', 'keyUp']) {
        await app.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
}

test('a failed source write and duplicate labels leave the typed name ready for a single retry', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        nodes: [{ id: 'text', type: 'Text', x: 100, y: 100, text: 'before' }], connections: []
    }, async app => {
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        const original = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const manager = (await bootstrapCainFlowApp()).workflowManagerApi;
            const source = manager.getActiveWorkflow();
            const native = window.fetch;
            window.allowWrite = false;
            window.fetch = (url, options = {}) => {
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST'
                    && !allowWrite && JSON.parse(options.body).workflowId === source.workflowId) {
                    return Promise.resolve(Response.json({ error: 'controlled source failure' }, { status: 500 }));
                }
                return native(url, options);
            };
            const input = document.getElementById('text-text');
            input.value = 'edited draft';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return source;
        })()`);
        const note = "document.querySelector('#workflow-name-dialog [data-dialog-style-1-note]').textContent";
        await enterName(app, ' ');
        await pressEnter(app);
        await app.waitFor(note + ".includes('名称')");
        assert.equal(await app.evaluate("document.activeElement.id"), 'workflow-name-input');
        await app.send('Input.insertText', { text: original.label });
        assert.equal(await app.evaluate(note), '', 'editing the empty name clears the previous validation error');
        await pressEnter(app);
        await app.waitFor(note + ".includes('已存在')");
        assert.equal(await app.evaluate("document.querySelector('#workflow-name-input')?.value"), original.label);
        await app.send('Input.insertText', { text: 'Name retained' });
        assert.equal(await app.evaluate(note), '', 'correcting a duplicate restores the initial hint');
        await clickControl(app, confirmName);
        await app.waitFor("document.querySelector('#workflow-name-dialog').textContent.includes('保存失败')");
        assert.equal(await app.evaluate("document.querySelector('#workflow-name-input')?.value"), 'Name retained');
        assert.equal(await app.evaluate("document.querySelector('#text textarea').value"), 'edited draft');
        await app.evaluate('window.allowWrite = true');
        await clickControl(app, confirmName, 2);
        await app.waitFor("document.querySelector('#toolbar-workflow-name').textContent === 'Name retained'");
        const files = await app.evaluate("fetch('/api/workflows').then(r => r.json()).then(data => data.workflows)");
        assert.equal(files.filter(file => file === 'Name retained').length, 1);
    });
});

test('cancel fences a delayed attempt and a failed activation leaves one named entry that opens from the list', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const original = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const manager = (await bootstrapCainFlowApp()).workflowManagerApi;
            const native = fetch;
            const writes = [];
            const gate = Promise.withResolvers();
            window.creation = { manager, writes, gate, cancelled: manager.createNewWorkflow() };
            window.fetch = async (url, options = {}) => {
                if (String(url).endsWith('?protection=1') && !creation.waiting) {
                    creation.waiting = true;
                    await gate.promise;
                }
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST') {
                    writes.push(JSON.parse(options.body).workflowId);
                }
                if (url === '/api/workflows/Published' && !options.method && !creation.blocked) {
                    creation.blocked = true;
                    return Response.json({ error: 'interrupted activation' }, { status: 503 });
                }
                return native(url, options);
            };
            return manager.getActiveWorkflow();
        })()`);
        await app.send('Input.insertText', { text: 'Expired' });
        await pressEnter(app);
        await app.waitFor('creation.waiting');
        await clickControl(app, '#workflow-name-dialog button[data-dialog-style-1-action="cancel"]');
        assert.equal(await app.evaluate("creation.cancelled"), false);
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await enterName(app, 'Published');
        await clickControl(app, confirmName);
        // Keep the cancelled lookup blocked until the next name has actually been handled.
        await app.waitFor("creation.blocked || document.querySelector('#workflow-name-dialog [data-dialog-style-1-note]')?.textContent");
        await app.evaluate("creation.gate.resolve()");
        assert.equal(await app.evaluate("creation.blocked || document.querySelector('#workflow-name-dialog [data-dialog-style-1-note]').textContent"), true,
            'a cancelled directory lookup cannot block the next name');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('「Published」已保存')");
        assert.equal(await app.evaluate('creation.manager.getActiveWorkflowId()'), original.workflowId);
        await app.waitFor("Boolean(document.querySelector('.workflow-item[data-name=Published]'))");
        await clickControl(app, '.workflow-item[data-name=Published]');
        await app.waitFor("creation.manager.getActiveWorkflowName() === 'Published'");
        const destination = await app.evaluate('creation.manager.getActiveWorkflowId()');
        assert.deepEqual(await app.evaluate('creation.writes'), [destination]);
        assert.notEqual(destination, original.workflowId);
    });
});

test('a background workflow keeps its own recovery action after switching, even when the visible canvas has edits', { timeout: 45000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        nodes: [{ id: 'text', type: 'Text', x: 100, y: 100, text: 'initial' }], connections: []
    }, async app => {
        const name = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const manager = (await bootstrapCainFlowApp()).workflowManagerApi;
            const a = manager.getActiveWorkflow();
            const b = await manager.createEmptyWorkflow({ name: 'Independent B' });
            await manager.openWorkflow(a.label);
            const native = window.fetch;
            const writes = [];
            window.fetch = async (url, options = {}) => {
                if (String(url).startsWith('/api/workflows/') && window.lostAck && options.method !== 'POST') {
                    throw new TypeError('lost readback');
                }
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST') {
                    const id = JSON.parse(options.body).workflowId;
                    writes.push(id);
                    if (id === a.workflowId && !window.allowA) {
                        if (window.conflictA) return Response.json({ error: 'controlled conflict' }, { status: 409 });
                        return Response.json({ error: 'offline write denied' }, { status: 500 });
                    }
                    if (id === a.workflowId && window.lostAck) {
                        await native(url, options);
                        throw new TypeError('lost acknowledgement');
                    }
                }
                return native(url, options);
            };
            const input = document.querySelector('#text textarea');
            input.value = 'recover my edit';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            await manager.flushAutosave([a.workflowId]);
            await manager.openWorkflow(b.name);
            manager.markActiveWorkflowDirty();
            await manager.refreshWorkflowList();
            window.recoveryCase = { a, b, manager, writes };
            return a.label;
        })()`);
        assert.equal(await app.evaluate("document.getElementById('toolbar-workflow-name').textContent"), 'Independent B');
        assert.equal(await app.evaluate("Boolean(document.querySelector('.toast button'))"), false);
        const selector = '.workflow-item[data-name=' + JSON.stringify(name) + '] .workflow-save-retry';
        const action = `document.querySelector(${JSON.stringify(selector)})`;
        assert.match(await app.evaluate(action + '.textContent'), /写入|保存/);
        await app.evaluate('window.conflictA=true');
        await app.evaluate(action + '.click()');
        await app.waitFor("recoveryCase.writes.length === 2");
        await app.waitFor(action + ' && !' + action + '.disabled');
        await app.waitFor(action + '.textContent.includes("冲突")');
        assert.equal(await app.evaluate("Boolean(document.querySelector('.toast button'))"), false);
        await app.evaluate('window.allowA=true; window.lostAck=true; ' + action + '.click()');
        await app.waitFor(action + '?.textContent.includes("待确认")');
        await app.evaluate('window.lostAck=false; ' + action + '.click()');
        await app.waitFor('!' + action);
        const saved = await app.evaluate(`(async () => {
            const { a, manager, writes } = recoveryCase;
            const data = await fetch('/api/workflows/' + encodeURIComponent(a.label)).then(r => r.json());
            return { saved: data.nodes[0].text, active: manager.getActiveWorkflow().label, ids: [...new Set(writes)] };
        })()`);
        assert.equal(saved.saved, 'recover my edit');
        assert.equal(saved.active, 'Independent B');
        assert.equal(saved.ids.length, 1);
        assert.equal(await app.evaluate('recoveryCase.manager.getWorkflowSaveState(recoveryCase.b.workflowId).pendingEdits'), true);
        assert.equal(await app.evaluate('recoveryCase.writes.length'), 3, 'readback resumes the lost publication');
    });
});

test('a unique automatic model match still requires confirmation for its named target', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const activeId = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { state, workflowManagerApi: manager } = await bootstrapCainFlowApp();
            const source = manager.getActiveWorkflow();
            await manager.createEmptyWorkflow({ name: 'Before match' });
            const target = manager.getWorkflowTabSnapshot(source.label);
            target.nodes = [{ id: 'old', type: 'ArkInference', apiConfigId: 'ep-local', providerId: 'site' }];
            manager.updateWorkflowTabDataById(source.workflowId, target);
            state.modelMigration = null;
            state.models = [{ id: 'local-config', providerIds: ['site'], modelId: 'ep-local',
                protocol: 'ark-text-embedding', taskType: 'inference' }];
            window.matching = { manager, source, loading: manager.openWorkflow(source.label) };
            return manager.getActiveWorkflowId();
        })()`);
        const dialog = '#workflow-confirm-dialog';
        await app.waitFor(`document.querySelector('${dialog}').textContent.includes('ep-local → local-config')`);
        assert.equal(await app.evaluate("matching.manager.getActiveWorkflowId()"), activeId);
        await clickControl(app, dialog + ' button[data-dialog-style-1-action="cancel"]');
        assert.equal(await app.evaluate("matching.loading"), false);
        assert.equal(await app.evaluate("matching.manager.getActiveWorkflowId()"), activeId);
        assert.equal(await app.evaluate("matching.manager.getWorkflowTabSnapshot(matching.source.label).nodes[0].apiConfigId"), 'ep-local');
    });
});

test('Enter creates a blank workflow during an interrupted four-input handoff and model cancellation keeps the blank active', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const sample = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { createDiskStorageApi } = await import('/js/services/storage-disk.js');
            const { workflowManagerApi: manager, state } = await bootstrapCainFlowApp();
            const storage = createDiskStorageApi(() => state);
            const a = manager.getActiveWorkflow();
            await manager.createEmptyWorkflow({ name: 'Fixture setup' });
            const data = manager.getWorkflowTabSnapshot(a.label);
            const keys = [], originals = [];
            for (const [i, color] of ['#f00', '#0f0', '#00f', '#ff0'].entries()) {
                const canvas = document.createElement('canvas');
                canvas.width = 20 + i;
                canvas.height = 16;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = color; ctx.fillRect(0, 0, canvas.width, canvas.height);
                const id = 'source-' + i;
                const image = canvas.toDataURL();
                const [asset] = await storage.saveWorkflowNodeMediaAssets([image], a.workflowId, id);
                originals.push(image);
                keys.push(asset.asset_key);
                data.nodes.push({ id, type: 'ImageImport', x: 50, y: 40 + 240 * i,
                    imageImportAssetKey: asset.asset_key, mediaAssetKeys: [asset.asset_key],
                    data: { mediaOwnershipTemporaryOwners: [{ ownerId: asset.mediaTemporaryOwnerId, assetKeys: [asset.asset_key] }] }
                });
                data.connections.push({ id: 'edge-' + i, order: i, type: 'image',
                    from: { nodeId: id, port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' } });
            }
            data.nodes.push({ id: 'target', type: 'ImageGenerate', apiConfigId: 'offline-legacy', x: 500, y: 60 });
            const native = fetch;
            const writes = [];
            let interrupted = true, providerCalls = 0;
            window.fetch = (url, options = {}) => {
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST') {
                    writes.push(JSON.parse(options.body).workflowId);
                }
                if (interrupted && String(url) === '/api/storage/media-assets' && options.method === 'POST'
                    && JSON.parse(options.body).action === 'replace-owner-reference-list') {
                    return Promise.resolve(Response.json({ error: 'controlled handoff interruption' }, { status: 503 }));
                }
                if (options.method === 'POST' && /generate|inference|completions/.test(String(url))) {
                    providerCalls++;
                    throw new Error('No provider calls in workflow switching');
                }
                return native(url, options);
            };
            manager.updateWorkflowTabDataById(a.workflowId, data);
            window.handoff = { manager, a, state, storage, writes, resume: () => { interrupted = false; }, calls: () => providerCalls };
            return { a, originals, keys };
        })()`);
        assert.equal(sample.keys.length, 4);
        const source = '.workflow-item[data-name=' + JSON.stringify(sample.a.label) + ']';
        const openA = async () => {
            await app.evaluate(`document.querySelector(${JSON.stringify(source)}).click()`);
            await app.waitFor(`document.querySelector('#workflow-confirm-dialog:not(.hidden) [data-dialog-style-1-action=save]')?.checkVisibility()
                && document.getElementById('workflow-confirm-dialog').textContent.includes(${JSON.stringify(sample.a.label)})`, 15000);
        };
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor(`Boolean(document.querySelector(${JSON.stringify(source)}))`);
        await openA();
        await clickControl(app, '#workflow-confirm-dialog button[data-dialog-style-1-action="save"]');
        await app.waitFor("document.getElementById('workflow-confirm-dialog').classList.contains('hidden')");
        await app.waitFor("handoff.manager.getActiveWorkflowId() === handoff.a.workflowId");
        await app.waitFor("Array.from(handoff.state.nodes.values()).filter(node => node.type === 'ImageImport' && node.data.imagePreviewThumbnail).length === 4");
        await finishCanvasLayout(app);
        const pending = await app.evaluate(`(async () => {
            const { manager, a } = handoff;
            manager.markActiveWorkflowDirty();
            return (await manager.flushAutosave([a.workflowId])).results[0];
        })()`);
        assert.equal(pending.mediaStatus, 'pending-references');
        assert.equal(pending.pendingEdits, false);
        await enterName(app, 'Four inputs B');
        await pressEnter(app);
        // The tab becomes active before the naming dialog finishes saving and releases the canvas.
        await app.waitFor(`handoff.manager.getActiveWorkflowName() === 'Four inputs B'
            && document.getElementById('workflow-name-dialog').classList.contains('hidden')`);
        const b = await app.evaluate("handoff.manager.getActiveWorkflow()");
        assert.notEqual(b.workflowId, sample.a.workflowId);
        const blank = await app.evaluate("handoff.manager.getActiveWorkflowSnapshot()");
        assert.deepEqual(blank.nodes, []);
        assert.deepEqual(blank.connections, []);
        assert.deepEqual(await app.evaluate('handoff.writes'), [sample.a.workflowId, b.workflowId]);
        await app.evaluate(`(async () => {
            const { registry } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            registry.nodeLifecycleApi.addNode('Text', 200, 150, { id: 'only-b', text: 'independent B' });
        })()`);
        await finishCanvasLayout(app);
        const bSave = await app.evaluate(`(async () => {
            const { manager } = handoff;
            manager.markActiveWorkflowDirty();
            return (await manager.flushAutosave([manager.getActiveWorkflowId()])).results[0];
        })()`);
        assert.equal(bSave.status, 'committed');
        assert.equal(bSave.pendingEdits, false);
        await openA();
        assert.ok(await app.evaluate(`document.getElementById('workflow-confirm-dialog').textContent.includes(${JSON.stringify(sample.a.label)})`));
        await clickControl(app, '#workflow-confirm-dialog button[data-dialog-style-1-action="cancel"]');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('已取消加载')");
        assert.equal(await app.evaluate("handoff.manager.getActiveWorkflowId()"), b.workflowId);
        assert.equal(await app.evaluate("handoff.manager.getActiveWorkflowSnapshot().nodes[0].text"), 'independent B');
        assert.equal(await app.evaluate("handoff.manager.getWorkflowTabSnapshot(handoff.a.label).nodes.at(-1).apiConfigId"), 'offline-legacy');
        const restored = await app.evaluate(`(async () => {
            const { a, manager, resume, calls, writes, storage } = handoff;
            resume();
            const status = (await manager.flushAutosave([a.workflowId])).results[0];
            const owners = await storage.listMediaOwnerReferenceLists(a.workflowId);
            const disk = await fetch('/api/workflows/' + encodeURIComponent(a.label)).then(r => r.json());
            return { status, writes, calls: calls(), disk, owners };
        })()`);
        assert.equal(restored.status.status, 'committed');
        assert.equal(restored.disk.workflowId, sample.a.workflowId);
        assert.equal(restored.disk.connections.length, 4);
        assert.equal(restored.disk.nodes.at(-1).apiConfigId, 'offline-legacy');
        assert.deepEqual(restored.owners.filter(owner => owner.ownerType === 'workflow-import').flatMap(owner => owner.assetKeys), sample.keys);
        assert.deepEqual(restored.writes, [sample.a.workflowId, b.workflowId, b.workflowId]);
        assert.equal(restored.calls, 0);
        await openA();
        await clickControl(app, '#workflow-confirm-dialog button[data-dialog-style-1-action="save"]');
        await app.waitFor("handoff.manager.getActiveWorkflowId() === handoff.a.workflowId");
        await reloadAppBrowser(app);
        const reopened = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const manager = (await bootstrapCainFlowApp()).workflowManagerApi;
            const a = await manager.loadWorkflowFromFile(${JSON.stringify(sample.a.label)});
            const originals = await Promise.all(a.nodes.slice(0, 4).map(async node => {
                const url = '/api/storage/assets/' + encodeURIComponent(node.mediaAssetKeys[0]);
                const blob = await fetch(url).then(response => response.blob());
                return new Promise(resolve => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.readAsDataURL(blob);
                });
            }));
            return { a, originals, b: await manager.loadWorkflowFromFile('Four inputs B') };
        })()`);
        assert.equal(reopened.a.workflowId, sample.a.workflowId);
        assert.deepEqual(reopened.originals, sample.originals);
        assert.deepEqual(reopened.a.nodes.slice(0, 4).flatMap(node => node.mediaAssetKeys), sample.keys);
        assert.equal(reopened.b.workflowId, b.workflowId);
        assert.deepEqual(reopened.b.nodes.map(node => node.text), ['independent B']);
    });
});

test('a protected local image batch recovers on disk and after reopening at the same revision', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const pending = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { createDiskStorageApi } = await import('/js/services/storage-disk.js');
            const { workflowManagerApi: manager, state } = await bootstrapCainFlowApp();
            const storage = createDiskStorageApi(() => state);
            const a = manager.getActiveWorkflow();
            await manager.createEmptyWorkflow({ name: 'Visible B' });
            const originals = ['#f00', '#0f0', '#00f'].map(color => {
                const canvas = document.createElement('canvas');
                canvas.width = 12; canvas.height = 10;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = color; ctx.fillRect(0, 0, 12, 10);
                return canvas.toDataURL('image/png');
            });
            const assets = await storage.saveWorkflowNodeMediaAssets(originals, a.workflowId, 'batch');
            const history = [];
            for (const [index, image] of originals.entries()) {
                const entry = await storage.saveHistoryEntry({ image, generated: true, nodeId: 'batch', prompt: 'batch-' + index });
                history.push(entry.fileId);
            }
            const keys = assets.map(asset => asset.asset_key);
            const temporary = { ownerId: assets[0].mediaTemporaryOwnerId, assetKeys: keys };
            const data = manager.getWorkflowTabSnapshot(a.label);
            data.nodes = [{ id: 'batch', type: 'ImageGenerate', x: 100, y: 80, mediaAssetKeys: keys,
                imageCount: keys.length, data: { mediaOwnershipTemporaryOwners: [temporary] } }];
            let stage = 'references', writes = 0;
            const native = fetch;
            window.fetch = (url, options = {}) => {
                if (String(url).startsWith('/api/workflows/') && options.method === 'POST'
                    && JSON.parse(options.body).workflowId === a.workflowId) writes++;
                if (String(url) === '/api/storage/media-assets' && options.method === 'POST') {
                    const { action } = JSON.parse(options.body);
                    if ((stage === 'references' && action === 'replace-owner-reference-list') ||
                        (stage === 'release' && action === 'unreference')) {
                        return Promise.resolve(Response.json({ error: 'controlled interruption' }, { status: 503 }));
                    }
                }
                return native(url, options);
            };
            manager.updateWorkflowTabDataById(a.workflowId, data, { dirty: true });
            const flush = async () => (await manager.flushAutosave([a.workflowId])).results[0];
            const references = await flush();
            const available = async () => Promise.all(keys.map(async key => {
                const response = await fetch('/api/storage/assets/' + encodeURIComponent(key));
                return await new Promise(resolve => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    response.blob().then(blob => reader.readAsDataURL(blob));
                });
            }));
            const protectedBatch = await available();
            stage = 'release';
            const release = await flush();
            const owner = () => storage.getMediaOwnerReferenceList(a.workflowId, 'workflow-node', 'batch');
            const before = await owner();
            window.batchRecovery = { a, manager, owner, flush, available, history, storage,
                resume: () => { stage = ''; }, total: () => writes };
            return { references, release, before, protectedBatch, keys, originals, writes };
        })()`);
        assert.equal(pending.keys.length, 3);
        assert.equal(pending.references.mediaStatus, 'pending-references');
        assert.equal(pending.release.mediaStatus, 'pending-release');
        assert.deepEqual(pending.before.assetKeys, pending.keys);
        assert.deepEqual(pending.protectedBatch, pending.originals);
        assert.equal(pending.writes, 1);
        const restored = await app.evaluate(`(async () => {
            const { a, manager, owner, flush, available, resume, total, history, storage } = batchRecovery;
            await manager.openWorkflow(a.label, { reloadFromFile: true });
            const phase = manager.getWorkflowSaveState(a.workflowId).mediaStatus;
            const stateBefore = manager.getWorkflowSaveState(a.workflowId);
            const warning = document.querySelector('.toast button')?.closest('.toast')?.textContent;
            resume();
            const recovered = await flush();
            const disk = await fetch('/api/workflows/' + encodeURIComponent(a.label)).then(r => r.json());
            return { phase, warning, recovered, stateBefore, revision: disk.mediaOwnershipRevision, writes: total(),
                archive: await Promise.all(history.map(async id => (await storage.getHistoryEntry(id)).image)),
                historyCount: await storage.getHistoryCount(),
                images: await available(), current: await owner(), id: disk.nodes[0].id };
        })()`);
        assert.equal(restored.phase, 'pending-release');
        assert.match(restored.warning, /文档已保存.*临时保护/);
        assert.equal(restored.recovered.status, 'committed');
        assert.equal(restored.stateBefore.pendingEdits, false);
        assert.equal(restored.writes, 1);
        assert.equal(restored.revision, pending.references.documentRevision);
        assert.equal(restored.id, 'batch');
        assert.deepEqual(restored.current.assetKeys, pending.keys);
        assert.equal(restored.current.generation, pending.before.generation);
        assert.deepEqual(restored.images, pending.originals);
        assert.equal(restored.historyCount, 3);
        assert.deepEqual(restored.archive, pending.originals);
    });
});

test('the shared new-workflow action creates a persisted blank graph and preserves the old unsaved canvas', { timeout: 45000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        nodes: [{ id: 'text', type: 'Text', x: 100, y: 100, text: 'before' }],
        connections: []
    }, async app => {
        await finishCanvasLayout(app);
        const result = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const manager = (await bootstrapCainFlowApp()).workflowManagerApi;
            const original = manager.getActiveWorkflow();
            const input = document.getElementById('text-text');
            input.value = 'still here';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));

            const creation = manager.createEmptyWorkflow();
            let busy;
            try { await manager.createEmptyWorkflow({ name: 'Second in flight' }); }
            catch (error) { busy = error.message; }
            const created = await creation;
            const persisted = await fetch('/api/workflows/' + encodeURIComponent(created.name)).then(response => response.json());
            const visible = manager.getActiveWorkflow();
            const activeGraph = manager.getActiveWorkflowSnapshot();
            const reject = async name => {
                try { await manager.createEmptyWorkflow({ name }); return ''; }
                catch (error) { return error.message; }
            };
            const duplicate = await reject(created.name);
            const invalid = await reject('../outside');
            const reserved = await reject('NUL');
            await manager.openWorkflow(original.label);
            const preserved = manager.getActiveWorkflowSnapshot();
            let current = true;
            let abandoned;
            const nativeFetch = window.fetch;
            window.fetch = async (url, options) => {
                const response = await nativeFetch(url, options);
                if (url === '/api/workflows/Saved%20without%20switching' && options?.method === 'POST') current = false;
                return response;
            };
            try {
                await manager.createEmptyWorkflow({ name: 'Saved without switching', isCurrent: () => current });
            } catch (error) { abandoned = error.message; }
            finally { window.fetch = nativeFetch; }
            const stillVisible = manager.getActiveWorkflow();
            const abandonedFile = await fetch('/api/workflows/Saved%20without%20switching').then(response => response.json());
            return { original, created, persisted, activeGraph, visible, duplicate, invalid, reserved, busy, preserved,
                abandoned, stillVisible, abandonedFile };
        })()`);
        assert.match(result.created.name, /^未命名工作流(?: \d+)?$/);
        assert.notEqual(result.created.workflowId, result.original.workflowId);
        assert.equal(result.visible.workflowId, result.created.workflowId);
        assert.equal(result.persisted.workflowId, result.created.workflowId);
        assert.deepEqual(result.persisted.nodes, []);
        assert.deepEqual(result.persisted.connections, []);
        assert.deepEqual(result.activeGraph.nodes, []);
        assert.equal(result.preserved.nodes[0].text, 'still here');
        assert.match(result.duplicate, /已存在/);
        assert.match(result.invalid, /有效/);
        assert.match(result.reserved, /有效/);
        assert.match(result.busy, /正在/);
        assert.match(result.abandoned, /已保存/);
        assert.deepEqual(result.abandonedFile.nodes, []);
        assert.equal(result.stillVisible.workflowId, result.original.workflowId);
    });
});

test('canvas edits autosave, new workflows require a name, copies activate and closing the last workflow creates no file', { timeout: 60000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [{ id: 'chat', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://example.test', apikey: 'test' }],
        nodes: [{ id: 'text', type: 'Text', x: 100, y: 100, text: 'before' }], connections: []
    }, async app => {
        assert.equal(await app.evaluate("Boolean(document.getElementById('btn-save') || document.getElementById('btn-save-workflow'))"), false);
        const original = await app.evaluate("document.getElementById('toolbar-workflow-name').textContent");
        await app.evaluate("(()=>{const input=document.querySelector('#text textarea');input.value='autosaved text';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));})()");
        await app.waitFor(`fetch('/api/workflows/'+encodeURIComponent(${JSON.stringify(original)})).then(r=>r.json()).then(data=>data.nodes?.[0]?.text==='autosaved text')`);
        assert.equal(await app.evaluate("document.getElementById('toolbar-workflow-status').hidden"), true);
        await reloadAppBrowser(app);
        assert.equal(await app.evaluate("document.querySelector('#text textarea').value"), 'autosaved text');
        await app.evaluate("window.autosaveNativeFetch=window.fetch;window.fetch=(url,options={})=>String(url).startsWith('/api/workflows/')&&options.method==='POST'?Promise.resolve(new Response(JSON.stringify({error:'controlled save failure'}),{status:500,headers:{'Content-Type':'application/json'}})):autosaveNativeFetch(url,options);const input=document.querySelector('#text textarea');input.value='retained after failure';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}))");
        await app.waitFor("[...document.querySelectorAll('.toast button')].some(button=>button.textContent==='重试')");
        assert.equal(await app.evaluate("[...document.querySelectorAll('.toast')].some(toast=>toast.textContent.includes('自动保存失败') && toast.textContent.includes('controlled save failure'))"), true);
        await app.evaluate(`document.getElementById('workflow-context-menu').dataset.targetName=${JSON.stringify(original)};document.getElementById('menu-close-workflow').click()`);
        await app.waitFor("!document.body.inert");
        assert.equal(await app.evaluate("document.querySelector('#text textarea').value"), 'retained after failure');
        await app.evaluate("window.fetch=autosaveNativeFetch;[...document.querySelectorAll('.toast button')].find(button=>button.textContent==='重试').click()");
        await app.waitFor(`fetch('/api/workflows/'+encodeURIComponent(${JSON.stringify(original)})).then(r=>r.json()).then(data=>data.nodes?.[0]?.text==='retained after failure')`);
        await app.evaluate("document.getElementById('btn-toggle-workflow').click();document.getElementById('btn-new-workflow').click()");
        await app.waitFor("Boolean(document.getElementById('workflow-name-input'))");
        await app.evaluate("document.getElementById('workflow-name-input').value='Named autosave';document.getElementById('workflow-name-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
        await app.waitFor("document.getElementById('toolbar-workflow-name').textContent==='Named autosave'");
        await app.evaluate("const menu=document.getElementById('workflow-context-menu');menu.dataset.targetName='Named autosave';document.getElementById('menu-copy-workflow').click()");
        await app.waitFor("Boolean(document.getElementById('workflow-name-input'))");
        await app.evaluate("document.getElementById('workflow-name-input').value='Experiment copy';document.getElementById('workflow-name-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
        await app.waitFor("document.getElementById('toolbar-workflow-name').textContent==='Experiment copy'");
        await app.evaluate("document.getElementById('btn-close-other-workflows').click()");
        await app.waitFor("document.querySelectorAll('.workflow-item.is-open').length===1");
        const files = await app.evaluate("fetch('/api/workflows').then(r=>r.json()).then(data=>data.workflows)");
        await app.evaluate("document.getElementById('workflow-context-menu').dataset.targetName='Experiment copy';document.getElementById('menu-close-workflow').click()");
        await app.waitFor("document.getElementById('toolbar-workflow-name').textContent==='未打开工作流'");
        assert.deepEqual(await app.evaluate("fetch('/api/workflows').then(r=>r.json()).then(data=>data.workflows)"), files);
    });
});
