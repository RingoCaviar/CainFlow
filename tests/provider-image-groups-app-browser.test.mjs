import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { protocolCatalog } from '../js/features/model-api/index.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { restartMediaApp } from './helpers/media-restart.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const prompt = '一张图片';
const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
const blue = await readFile(new URL('./fixtures/reference-blue.png', import.meta.url));
const saved = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value)";

async function site(t, id, calls, { rejectAt, interruptAt, emptyAt, captureEdits = false } = {}) {
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const authorized = req.headers.authorization === 'Bearer fixture-' + id;
        const payload = Buffer.concat(chunks);
        const form = req.url.endsWith('/edits') && await new Response(payload, {
            headers: { 'content-type': req.headers['content-type'] }
        }).formData();
        const body = form ? { model: form.get('model'), quality: form.get('quality'),
            ...(captureEdits ? { prompt: form.get('prompt'), size: form.get('size') } : {}),
            references: await Promise.all([...form.getAll('image[]'), ...form.getAll('image')].map(async file => Buffer.from(await file.arrayBuffer()))) }
            : JSON.parse(payload);
        calls.push({ id, path: req.url, authorized, body });
        const count = calls.filter(call => call.id === id).length;
        if (count === interruptAt) return req.socket.destroy();
        const rejected = count === rejectAt;
        res.writeHead(!authorized ? 401 : rejected ? 400 : 200, { 'content-type': 'application/json' });
        if (count === emptyAt) return res.end(JSON.stringify({ data: [],
            error: { message: 'https://example.invalid/file?sig=fixture' } }));
        res.end(JSON.stringify(rejected ? { error: { message: 'member rejected' } } :
            { data: [{ b64_json: (count > 2 ? blue : png).toString('base64') }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { id, type: 'openai', name: 'Site ' + id, endpoint: 'http://127.0.0.1:' + server.address().port,
        apikey: 'fixture-' + id };
}

test('the five generated nodes preview both reference branches immediately and after reopening without another submission', {
    skip: process.platform !== 'win32', timeout: 90000
}, async t => {
    const calls = [];
    const providers = [await site(t, 'offline', calls, { captureEdits: true })];
    const models = [{ id: 'photo', taskType: 'image', protocol: 'openai', name: 'Editor', modelId: 'Editor', providerIds: ['offline'] }];
    const branches = { hero: '', tea: 'hero', dance: 'hero', road: 'tea', room: 'dance' };
    const nodes = Object.keys(branches).map((id, index) => ({
        id, type: 'ImageGenerate', x: 60 + Math.ceil(index / 2) * 350, y: index % 2 ? 40 : 300,
        apiConfigId: 'photo', providerId: 'offline', prompt: id, quality: 'high', resolution: '1K', aspect: '1:1', generationCount: 1
    }));
    const connections = nodes.filter(n => branches[n.id]).map(({ id }) => ({ id: 'ref-' + id, type: 'image',
        from: { nodeId: branches[id], port: 'image' }, to: { nodeId: id, port: 'referenceImages' } }));
    await withAppBrowser({ providers, models, nodes, connections, autoCheckUpdatesOnLoad: false, autoRetry: false }, async app => {
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + '.then(s => s.nodes.every(n => n.mediaAssetKeys?.length) && s.models.some(m => m.lastSuccess))', 20000);
        assert.equal(calls.length, 5);
        const preview = async id => {
            await app.evaluate(`document.getElementById('${id}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:140}))`);
            await app.evaluate("document.getElementById('context-menu-preview-request-body').click()");
            const code = "document.querySelector('.node-request-body-preview-code code')";
            await app.waitFor(code + '?.checkVisibility()');
            const dialog = "document.getElementById('node-request-body-preview-dialog')";
            assert.match(await app.evaluate(dialog + '.innerText'), /当前草稿.*脱敏/);
            assert.match(await app.evaluate(dialog + '.innerText'), /按当前参数与连线解析.*\d{2}:\d{2}/);
            if (branches[id]) assert.match(await app.evaluate(dialog + ".querySelector('[data-preview-sources]')?.textContent"), /1 张/);
            const payload = await app.evaluate(code + '.textContent');
            assert.doesNotMatch(payload, /fixture-offline|data:image|base64|iVBOR/);
            await app.evaluate("document.getElementById('btn-toggle-full-request-body').click()");
            assert.doesNotMatch(await app.evaluate(dialog + '.innerText'), /fixture-offline|data:image|base64|iVBOR/);
            await app.evaluate("document.querySelector('[data-copy-request-preview]').click()");
            await app.waitFor('window.copiedPreview !== undefined');
            assert.equal(await app.evaluate('window.copiedPreview'), await app.evaluate(code + '.textContent'));
            await app.evaluate("delete window.copiedPreview");
            await app.evaluate("document.querySelector('button[data-close-request-body-preview]').click()");
            return JSON.parse(payload);
        };
        const plans = {};
        for (const { id } of nodes) {
            const plan = plans[id] = await preview(id);
            const actual = calls.find(call => call.body.prompt.startsWith(id));
            assert.ok(actual?.authorized);
            assert.equal(actual.path, new URL(plan.url).pathname);
            assert.equal(plan.contentType, branches[id] ? 'multipart/form-data' : 'application/json');
            for (const key of ['model', 'quality', 'size']) assert.equal(plan.requestBody[key], actual.body[key]);
            assert.equal(plan.generationCount, 1);
            assert.equal(plan.referenceCount, branches[id] ? 1 : 0);
            assert.equal(actual.body.references?.length || 0, plan.referenceCount);
        }
        const generators = nodes.filter(n => Object.values(branches).includes(n.id));
        for (const { id } of generators) {
            await app.evaluate(`document.querySelector('#${id} .node-mode-freeze-btn').click()`);
            await app.waitFor(`document.getElementById('${id}').dataset.executionMode === 'freeze'`);
        }
        await app.waitFor(saved + ".then(s => s.nodes.filter(n => n.executionMode === 'freeze').length === 3)");
        for (const { id } of nodes) {
            const locked = await preview(id);
            assert.deepEqual(locked.requestBody, plans[id].requestBody);
            assert.equal(locked.referenceCount, plans[id].referenceCount);
        }
        await reloadAppBrowser(app);
        for (const { id } of nodes) {
            const again = await preview(id);
            assert.deepEqual(again.requestBody, plans[id].requestBody);
            assert.equal(again.contentType, plans[id].contentType);
            assert.equal(again.referenceCount, plans[id].referenceCount);
        }
        assert.equal(calls.length, 5);
        const persisted = await app.evaluate(saved);
        assert.equal(persisted.nodes.filter(n => n.executionMode === 'freeze').length, 3);
        assert.equal(persisted.connections.length, 4);
        assert.ok(persisted.nodes.every(n => n.mediaAssetKeys?.length === 1));
        await app.evaluate(`document.getElementById('room').click()`);
        await app.waitFor("document.querySelector('#image-parameter-panel textarea')?.checkVisibility()");
        await app.evaluate(`(() => {
            const field = document.querySelector('#image-parameter-panel textarea');
            field.value = 'new room draft';
            field.dispatchEvent(new Event('input', { bubbles:true }));
            field.dispatchEvent(new Event('change', { bubbles:true }));
        })()`);
        const edited = await preview('room');
        assert.match(edited.requestBody.prompt, /^new room draft/);
        assert.equal(edited.retainedResult.position, 1);
        assert.equal(edited.retainedResult.draftChanged, true);
        assert.doesNotMatch(edited.retainedResult.prompt || '', /new room draft/);
        assert.equal(edited.referenceCount, 1);
        assert.equal(calls.length, 5);
    }, { initScript: `Object.defineProperty(navigator,'clipboard',{ value:{ writeText:async value=>{window.copiedPreview=value;} } })` });
});

test('numbered and ordered references keep every original position when a batch member disappears and returns', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [], providers = [await site(t, 'batch', calls, { captureEdits: true })];
    const models = [{ id: 'photo', taskType: 'image', protocol: 'openai', name: 'Editor', modelId: 'Editor', providerIds: ['batch'] }];
    const photo = { type: 'ImageGenerate', apiConfigId: 'photo', providerId: 'batch', prompt: 'batch' };
    const nodes = [
        { ...photo, id: 'source', x: 40, y: 70, generationCount: 3 },
        { id: 'batch', type: 'ImagePreview', customTitle: '图组', x: 390, y: 100 },
        { ...photo, id: 'sink', x: 730, y: 140, generationCount: 1, prompt: 'mixed' }
    ];
    const connections = [
        { id: 'display', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'batch', port: 'image' }, type: 'image' },
        { id: 'legacy', from: { nodeId: 'batch', port: 'image' }, to: { nodeId: 'sink', port: 'image_1' }, type: 'image' },
        { id: 'shared', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'sink', port: 'referenceImages' }, type: 'image', order: 1 }
    ];
    await withAppBrowser({ providers, models, nodes, connections, autoCheckUpdatesOnLoad: false, autoRetry: false }, async app => {
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + ".then(s => s.nodes.find(n => n.id==='sink').mediaAssetKeys?.length && s.nodes.find(n => n.id==='batch').mediaAssetKeys?.length===3)", 20000);
        assert.equal(calls.length, 4);
        const actual = calls.find(call => call.body.prompt.startsWith('mixed'));
        const batch = actual.body.references.slice(0, 3);
        assert.deepEqual(actual.body.references, [...batch, ...batch]);
        const position = batch.findIndex(image => image.equals(blue));
        assert.ok(position >= 0);
        const keys = await app.evaluate(saved + ".then(s => s.nodes.find(n => n.id === 'batch').mediaAssetKeys)");
        const digest = createHash('sha256').update(blue).digest('hex');
        const file = join(app.server.dataDir, 'assets', digest.slice(0, 2), digest + '.png');
        await unlink(file);
        await reloadAppBrowser(app);
        await app.evaluate("document.getElementById('sink').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:140}))");
        await app.evaluate("document.getElementById('context-menu-preview-request-body').click()");
        await app.waitFor("document.querySelector('[data-retry-request-preview]')?.checkVisibility()");
        assert.match(await app.evaluate("document.getElementById('node-request-body-preview-dialog').innerText"),
            new RegExp('第 ' + (position + 1) + ' 张.*恢复原图'));
        assert.equal(await app.evaluate("document.querySelector('.node-request-body-preview-code code')"), null);
        await writeFile(file, blue);
        await app.evaluate("document.querySelector('[data-retry-request-preview]').click()");
        const code = "document.querySelector('.node-request-body-preview-code code')";
        await app.waitFor(code + '?.checkVisibility()');
        const plan = JSON.parse(await app.evaluate(code + '.textContent'));
        assert.equal(plan.referenceCount, 6);
        assert.deepEqual(plan.referenceSources.map(slot => slot.count), [3, 3]);
        assert.equal(plan.requestBody.reference_images.length, 6);
        assert.equal(calls.length, 4);
        assert.deepEqual(await app.evaluate(saved + ".then(s => s.nodes.find(n => n.id === 'batch').mediaAssetKeys)"), keys);
    });
});

test('a denied reference stays an edit and an original restored during preview needs no model call', {
    skip: process.platform !== 'win32', timeout: 45000
}, async t => {
    const calls = [], providers = [await site(t, 'preview', calls)];
    const models = [{ id: 'image', taskType: 'image', protocol: 'openai', name: 'Draft', modelId: 'Draft', providerIds: ['preview'] }];
    const nodes = [{ id: 'local', type: 'ImageImport', x: 40, y: 100, customTitle: '角色原图',
        fileImport: { id: 'a'.repeat(32), kind: 'image', name: 'sketch.png' } },
        ...['edit', 'create'].map((id, i) => ({ id, type: 'ImageGenerate', apiConfigId: 'image', providerId: 'preview',
            prompt: id + ' C:/private/scene.png https://controlled.test/ref.png?signature=private-marker', x: 400, y: i * 270 }))];
    const connections = [{ id: 'wire', type: 'image', from: { nodeId: 'local', port: 'image' },
        to: { nodeId: 'edit', port: 'referenceImages' } }];
    await withAppBrowser({ providers, models, nodes, connections, autoCheckUpdatesOnLoad: false }, async app => {
        const open = id => app.evaluate(`(()=>{
            document.getElementById('${id}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:140}));
            document.getElementById('context-menu-preview-request-body').click();
        })()`);
        const code = "document.querySelector('.node-request-body-preview-code code')";
        const text = "document.getElementById('node-request-body-preview-dialog').innerText";
        const close = () => app.evaluate("document.querySelector('button[data-close-request-body-preview]').click()");
        await open('edit');
        await app.waitFor("document.querySelector('[data-retry-request-preview]')?.checkVisibility()");
        assert.match(await app.evaluate(text), /角色原图.*权限.*重新读取/);
        assert.doesNotMatch(await app.evaluate(text), /private|base64|secret/);
        assert.equal(await app.evaluate(code), null);
        await app.evaluate("window.originalMode='hold';document.querySelector('[data-retry-request-preview]').click()");
        await app.waitFor("window.releaseOriginal && document.querySelector('#node-request-body-preview-dialog [role=status]')?.innerText.includes('角色原图')");
        await close();
        await open('create');
        await app.evaluate("window.releaseOriginal()");
        await app.waitFor(code + '?.checkVisibility()');
        assert.equal(await app.evaluate("JSON.parse(" + code + ".textContent).referenceCount"), 0);
        await close();
        await app.evaluate("window.originalMode='allow'");
        await open('edit');
        await app.waitFor(code + '?.checkVisibility()');
        const json = await app.evaluate(code + '.textContent');
        assert.doesNotMatch(json, /private|fixture-preview|secret|iVBOR|file-imports|data:image/);
        assert.equal(JSON.parse(json).referenceCount, 1);
        assert.equal(JSON.parse(json).contentType, 'multipart/form-data');
        assert.equal(calls.length, 0);
        assert.equal(await app.evaluate('window.modelAttempts'), 0);
    }, { initScript: `(() => {
        const nativeFetch = window.fetch.bind(window);
        window.modelAttempts = 0;
        window.fetch = async (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                if (!window.originalMode) return Response.json({ code:'forbidden', error:'C:/private/secret.png' },{ status:403 });
                if (window.originalMode === 'hold') await new Promise(resolve=>{window.releaseOriginal=resolve;});
                return Response.json({kind:'image', mime:'image/png', version:'v1'});
            }
            if (String(url).startsWith('/api/storage/file-imports/content?')) {
                const bytes = Uint8Array.from(atob('${png.toString('base64')}'), c => c.charCodeAt(0));
                return new Response(bytes,{headers:{'Content-Type':'image/png'}});
            }
            if (String(url) === '/api/model/bridge' && JSON.parse(options.body).action === 'open') window.modelAttempts++;
            return nativeFetch(url, options);
        };
    })()` });
});

test('image choices follow the protocol and a partial provider batch keeps its original members on reload', {
    skip: process.platform !== 'win32', timeout: 90000
}, async t => {
    const calls = [];
    const providers = await Promise.all([site(t, 'a', calls, { rejectAt: 2 }), site(t, 'b', calls)]);
    const models = providers.flatMap(({ id }) => ['image', 'chat'].map(taskType => ({
        id: id + taskType, taskType, name: 'Shared', protocol: 'openai', modelId: 'Shared', providerIds: [id]
    })));
    models.push({ ...models[0], name: 'Other', modelId: 'Other', id: 'other' });
    const nodes = providers.map(({ id }, index) => ({
        id: 'photo' + id, type: 'ImageGenerate', x: 80 + 340 * index, y: 100, prompt, providerId: id,
        apiConfigId: id + 'image', quality: 'high', resolution: '1K', aspect: '1:1', generationCount: index ? 1 : 3
    }));
    await withAppBrowser({ providers, models, nodes, connections: [], autoCheckUpdatesOnLoad: false,
        concurrentRequestMode: true, autoRetry: true, maxRetries: 2 }, async app => {
        const before = await app.evaluate(saved);
        const image = before.models.find(m => m.id === 'aimage');
        const chat = before.models.find(m => m.id === 'achat');
        assert.ok(image.providerModelId);
        assert.equal(image.providerModelId, chat.providerModelId);
        assert.deepEqual([image.protocolId, chat.protocolId], ['openai', 'openai-chat']);
        const open = async id => {
            await app.evaluate(`document.getElementById('photo${id}').click()`);
            await app.waitFor(`document.querySelector('#image-parameter-panel[data-mode=normal][data-node-id=photo${id}]')?.checkVisibility()`);
        };
        const options = id => app.evaluate(`Object.fromEntries(['quality','resolution','background','moderation'].map(field => [
            field, [...document.getElementById('photo${id}-'+field).options].map(o => o.value).filter(Boolean)
        ]))`);
        await open('a');
        const first = await options('a');
        assert.ok(first.resolution.length > 1);
        for (const [name, values] of Object.entries(protocolCatalog.get('openai').parameters)) {
            assert.deepEqual(first[name], values);
        }
        const choose = choice => app.evaluate(`document.querySelector('#photoa-model-picker [data-choice="${choice}"]').click()`);
        await choose('other');
        assert.deepEqual(await options('a'), first);
        await choose('aimage');
        await open('b');
        assert.deepEqual(await options('b'), first);
        assert.deepEqual(calls, []);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + '.then(s => s.nodes.every(n => n.mediaResult?.items.length) && s.models.some(m => m.lastSuccess))', 20000);
        const session = await app.evaluate(saved);
        assert.deepEqual(session.models.filter(m => m.lastSuccess).map(m => m.id), ['bimage']);
        for (const provider of session.providers) {
            const model = session.models.find(m => m.id === provider.id + 'image');
            const node = session.nodes.find(n => n.id === 'photo' + provider.id);
            const preview = createImageRequestPlan({ provider, model, settings: node, prompt, inputs: {} }).preview();
            const requests = calls.filter(call => call.id === provider.id);
            assert.equal(requests.length, provider.id === 'a' ? 3 : 1);
            for (const request of requests) {
                assert.ok(request.authorized);
                assert.equal(request.path, new URL(preview.url).pathname);
                assert.equal(request.body.size, '1024x1024');
                assert.equal(request.body.quality, 'high');
                assert.deepEqual(request.body, preview.requestBody);
            }
            assert.equal(node.mediaResult.origin.providerId, provider.id);
            assert.equal(node.mediaResult.origin.providerModelId, model.providerModelId);
            assert.equal(node.mediaResult.origin.protocolVersion, protocolCatalog.get('openai').version);
        }
        const partial = session.nodes.find(n => n.id === 'photoa');
        assert.equal(partial.mediaResult.partial, true);
        assert.deepEqual(partial.mediaResult.items.map(m => m.index), [0, 1, 2]);
        assert.deepEqual(partial.mediaResult.items.filter(m => m.status === 'success').map(m => m.assetId), partial.mediaAssetKeys);
        assert.equal(partial.mediaAssetKeys.length, 2);
        assert.equal(partial.mediaResult.items.filter(m => m.status === 'failed').length, 1);
        await reloadAppBrowser(app);
        const after = await app.evaluate(saved);
        assert.deepEqual(after.nodes.find(n => n.id === 'photoa').mediaResult, partial.mediaResult);
        assert.equal(calls.length, 4);
    });
});

for (const [cause, reason] of [['disconnected', '连接中断'], ['empty', '没有图片或下载链接']])
test(`a lost generation receipt (${cause}) requires explicit approval of the current site and never replays the old batch`, {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [];
    const providers = [await site(t, 'a', calls, cause === 'empty' ? { emptyAt: 1 } : { interruptAt: 1 }), await site(t, 'b', calls)];
    const models = providers.map(({ id }) => ({ id: id + 'image', taskType: 'image',
        protocol: 'openai', name: 'Editor', modelId: 'Editor', providerIds: [id] }));
    const nodes = [{ id: 'target', type: 'ImageGenerate', x: 200, y: 100, apiConfigId: 'aimage',
        providerId: 'a', prompt, generationCount: 1 }];
    await withAppBrowser({ providers, models, nodes, connections: [], autoCheckUpdatesOnLoad: false,
        autoRetry: true, maxRetries: 2 }, async app => {
        const panel = '#image-parameter-panel';
        const row = panel + ' [data-image-batch-slot="0"]';
        const generate = `document.querySelector('${panel} [data-parameter-action=generate]')`;
        await app.evaluate("document.getElementById('target').click()");
        await app.waitFor(`${generate}?.checkVisibility()`);
        await app.evaluate(generate + '.click()');
        await app.waitFor(saved + '.then(s => s.nodes[0].mediaResult?.terminal === "interrupted")', 15000);
        await app.evaluate("document.querySelector('#modal-error.active [data-close]')?.click()");
        const detail = await app.evaluate(`document.querySelector('${row}').textContent`);
        for (const fact of [reason, '可能已扣费']) assert.ok(detail.includes(fact), detail);
        assert.equal(await app.evaluate(`document.querySelector('${row} [data-image-batch-retry]').hidden`), true);
        assert.deepEqual(calls.map(item => item.id), ['a']);
        await app.evaluate("document.querySelector('#target-model-picker [data-site=b]').click()");
        await app.evaluate("document.querySelector('#target-model-picker [data-choice=bimage]').click()");
        await app.evaluate(generate + '.click()');
        const dialog = "document.querySelector('#app-action-dialog:not(.hidden)')";
        await app.waitFor(dialog);
        assert.deepEqual(calls.map(item => item.id), ['a']);
        const question = await app.evaluate(dialog + '.innerText');
        assert.match(question, /可能会再次扣费.*Site a.*Site b.*重新生成 1 张/s);
        for (const fact of [reason, 'Editor']) assert.ok(question.includes(fact), question);
        assert.doesNotMatch(question, /第 1 次尝试|送达未知|结果未知|HTTP/);
        assert.equal(await app.evaluate("document.activeElement.getAttribute('data-dialog-style-1-action')"), 'cancel');
        const themes = await app.evaluate("[...document.querySelectorAll('#theme-menu [data-theme-id]')].map(item=>item.dataset.themeId)");
        assert.ok(themes.length > 1);
        for (const width of [1280, 360]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 640, deviceScaleFactor: 1, mobile: false });
            for (const theme of themes) {
                const fits = await app.evaluate(`(() => {
                    document.querySelector('#theme-menu [data-theme-id="${theme}"]').click();
                    const panel = ${dialog}.querySelector('.dialog-style-1-panel');
                    const box = panel.getBoundingClientRect();
                    return document.documentElement.dataset.appTheme === '${theme}'
                        && box.left >= 0 && box.right <= innerWidth && panel.scrollWidth === panel.clientWidth
                        && [...panel.querySelectorAll('button')].every(button => button.checkVisibility());
                })()`);
                assert.ok(fits, theme + ' ' + width);
            }
        }
        await app.send('Emulation.clearDeviceMetricsOverride');
        const persisted = await app.evaluate(saved + '.then(s => JSON.stringify(s.nodes[0]))');
        assert.doesNotMatch(question + detail + persisted, /fixture-|127\.0\.0\.1|Bearer|data:image|example\.invalid|sig=fixture/i);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor(`!${dialog} && !${generate}.disabled`);
        assert.deepEqual(calls.map(item => item.id), ['a']);
        await app.evaluate(`${generate}.click();${generate}.click()`);
        await app.waitFor(dialog);
        await app.evaluate(`${dialog}.querySelector('button[data-dialog-style-1-action=confirm]').click()`);
        await app.waitFor(saved + '.then(s => s.nodes[0].mediaResult?.origin.providerId === "b" && s.nodes[0].mediaAssetKeys?.length === 1)');
        assert.deepEqual(calls.map(item => item.id), ['a', 'b']);
        assert.deepEqual(calls.map(item => item.body.prompt), [prompt, prompt]);
    }, { initScript: "window.confirm=()=>{throw Error('unexpected native dialog')}" });
});

test('a disconnected replacement retains distinct delivered and interrupted receipts through a restart', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [];
    const providers = [await site(t, 'a', calls, { interruptAt: 4 }), await site(t, 'b', calls)];
    const models = providers.map(({ id }) => ({ id: id === 'a' ? 'photo' : 'other', taskType: 'image',
        protocol: 'openai', name: 'Editor', modelId: 'Editor', providerIds: [id] }));
    const nodes = [{ id: 'target', type: 'ImageGenerate', x: 200, y: 100, apiConfigId: 'photo', providerId: 'a', prompt,
        generationCount: 2 }];
    await withAppBrowser({ providers, models, nodes, connections: [], autoCheckUpdatesOnLoad: false,
        concurrentRequestMode: false, autoRetry: true, maxRetries: 2 }, async app => {
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + '.then(s => s.models[0].lastSuccess && s.nodes[0].mediaAssetKeys?.length === 2)');
        const first = await app.evaluate(saved);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + '.then(s => s.nodes[0].interruptedMediaResult?.terminal === "interrupted")', 15000);
        const second = await app.evaluate(saved);
        const { interruptedMediaResult: interrupted } = second.nodes[0];
        assert.deepEqual(second.models[0].lastSuccess, first.models[0].lastSuccess);
        assert.deepEqual(second.nodes[0].mediaResult, first.nodes[0].mediaResult);
        assert.notEqual(interrupted.requestId, first.nodes[0].mediaResult.requestId);
        assert.equal(interrupted.publish, false);
        assert.deepEqual(interrupted.items.map(item => item.status), ['success', 'unknown']);
        assert.ok(interrupted.items[0].assetId);
        assert.ok(!first.nodes[0].mediaAssetKeys.includes(interrupted.items[0].assetId));
        assert.deepEqual(interrupted.origin, first.nodes[0].mediaResult.origin);
        assert.equal(interrupted.origin.providerId, 'a');
        await app.evaluate("document.querySelector('#target-model-picker [data-site=b]').click()");
        await app.evaluate("document.querySelector('#target-model-picker [data-choice=other]').click()");
        await restartMediaApp(app);
        assert.equal((await app.evaluate(saved)).nodes[0].providerId, 'b');
        const restored = await app.evaluate(`(async () => {
            const {state} = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const {mediaResult, interruptedMediaResult} = state.nodes.get('target').data;
            return {mediaResult, interruptedMediaResult};
        })()`);
        assert.deepEqual(restored, { mediaResult: first.nodes[0].mediaResult, interruptedMediaResult: interrupted });
        const bytes = await app.evaluate(`fetch('/api/storage/assets/' + encodeURIComponent('${interrupted.items[0].assetId}'))
            .then(r => r.arrayBuffer()).then(b => Array.from(new Uint8Array(b)))`);
        assert.deepEqual(Buffer.from(bytes), blue);
        assert.equal(calls.length, 4);
        assert.ok(calls.every(c => c.id === 'a' && c.authorized));
    });
});

test('ordered URL references reach only the editing endpoint and docked and video pickers respect their task', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [], downloads = [];
    const assets = createServer((req, res) => {
        downloads.push({ path: req.url, authorized: !!(req.headers.authorization || req.headers['x-api-key']) });
        res.writeHead(200, { 'content-type': 'image/png', 'access-control-allow-origin': '*' });
        res.end(req.url === '/red.png' ? png : blue);
    });
    await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
    t.after(() => { assets.closeAllConnections(); assets.close(); });
    const refs = ['red', 'blue'].map((id, index) => ({ id, type: 'ImageImport', x: 20, y: index * 250,
        importMode: 'url', imageUrl: 'http://127.0.0.1:' + assets.address().port + '/' + id + '.png' }));
    const providers = [await site(t, 'b', calls)];
    const models = [{ id: 'photo', taskType: 'image', protocol: 'openai', name: 'Editor', modelId: 'Editor', providerIds: ['b'] }];
    const nodes = [...refs,
        { id: 'target', type: 'ImageGenerate', x: 420, y: 100, apiConfigId: 'photo', providerId: 'b', prompt, quality: 'high' },
        { id: 'set', type: 'ECommerceImageSet', x: 700, y: 100, enabled: false },
        { id: 'clip', type: 'VideoGenerate', x: 900, y: 300, enabled: false }];
    const connections = refs.map(({ id }, i) => ({ id: 'ref-' + id, type: 'image', order: 1 - i,
        from: { nodeId: id, port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' } }));
    await withAppBrowser({ providers, models, nodes, connections, autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate("document.getElementById('set').click()");
        const dock = '#image-parameter-panel[data-mode=docked][data-node-id=set]';
        await app.waitFor(`document.querySelector('${dock}')?.checkVisibility()`);
        assert.deepEqual(await app.evaluate(`[...document.querySelector('${dock} [data-commerce-field=imageModelId]').options]
            .map(option => option.value).filter(Boolean)`), ['photo']);
        await app.evaluate("document.getElementById('clip').click()");
        await app.waitFor("document.querySelector('#image-parameter-panel[data-node-id=clip] #clip-model-picker')");
        await app.evaluate("document.querySelector('#clip-model-picker [data-site=b]').click()");
        assert.equal(await app.evaluate("document.querySelectorAll('#clip-model-picker [data-choice]').length"), 0);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + ".then(s => s.models.some(m => m.lastSuccess))", 15000);
        assert.deepEqual(calls, [{ id: 'b', authorized: true, path: '/v1/images/edits',
            body: { model: 'Editor', quality: 'high', references: [blue, png] } }]);
        assert.ok(downloads.some(item => item.path === '/blue.png') && downloads.some(item => item.path === '/red.png'));
        assert.ok(downloads.every(item => !item.authorized));
    });
});
