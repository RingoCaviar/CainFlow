import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

async function site(t, id, calls, { rejectAt, interruptAt } = {}) {
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const authorized = req.headers.authorization === 'Bearer fixture-' + id;
        const payload = Buffer.concat(chunks);
        const form = req.url.endsWith('/edits') && await new Response(payload, {
            headers: { 'content-type': req.headers['content-type'] }
        }).formData();
        const body = form ? { model: form.get('model'), quality: form.get('quality'),
            references: await Promise.all(form.getAll('image[]').map(async file => Buffer.from(await file.arrayBuffer()))) }
            : JSON.parse(payload);
        calls.push({ id, path: req.url, authorized, body });
        const count = calls.filter(call => call.id === id).length;
        if (count === interruptAt) return req.socket.destroy();
        const rejected = count === rejectAt;
        res.writeHead(!authorized ? 401 : rejected ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rejected ? { error: { message: 'member rejected' } } :
            { data: [{ b64_json: (count > 2 ? blue : png).toString('base64') }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { id, type: 'openai', name: 'Site ' + id, endpoint: 'http://127.0.0.1:' + server.address().port,
        apikey: 'fixture-' + id };
}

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

test('ordered URL references reach only the editing endpoint and docked and inline pickers respect their task', {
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
        await app.evaluate("document.querySelector('#clip #clip-model-picker [data-site=b]').click()");
        assert.equal(await app.evaluate("document.querySelectorAll('#clip #clip-model-picker [data-choice]').length"), 0);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + ".then(s => s.models.some(m => m.lastSuccess))", 15000);
        assert.deepEqual(calls, [{ id: 'b', authorized: true, path: '/v1/images/edits',
            body: { model: 'Editor', quality: 'high', references: [blue, png] } }]);
        assert.ok(downloads.some(item => item.path === '/blue.png') && downloads.some(item => item.path === '/red.png'));
        assert.ok(downloads.every(item => !item.authorized));
    });
});
