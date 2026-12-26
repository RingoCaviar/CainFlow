import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';

test('a completely failed first group reopens with its final usage and each member error', { timeout: 60000 }, async t => {
    let requests = 0;
    const ark = createServer(async (req, res) => {
        for await (const chunk of req) void chunk;
        requests++;
        res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'all-failed' });
        res.end(JSON.stringify({ data: [{ error: { code: 'Rejected', message: '图片审核失败' } }],
            usage: { generated_images: 0 } }));
    });
    await new Promise(resolve => ark.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ark.close(resolve)));
    await withAppBrowser(bindFixtureModels({
        models: [{ id: 'm', modelId: 'doubao-seedream-4-0-260415', protocol: 'seedream', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'http://127.0.0.1:' + ark.address().port, apikey: 'test' }],
        nodes: [{ id: 'failedgroup', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p',
            prompt: '组图', protocolParams: { sequential_image_generation: 'auto', max_images: 2 } }], connections: []
    }), async app => {
        await app.evaluate(runWorkflowShortcut);
        const button = '#failedgroup-image-results:not([hidden]) details summary';
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(d=>d.value.nodes.find(n=>n.id==='failedgroup')?.seedreamLastFailure?.completed)");
        await reloadAppBrowser(app);
        await app.waitFor(`document.querySelector(${JSON.stringify(button)})?.textContent.includes('最近请求')`);
        await app.evaluate(`document.querySelector(${JSON.stringify(button)}).click()`);
        const details = await app.evaluate("document.querySelector('#failedgroup-image-results').innerText");
        for (const expected of ['已收到终态', '成员 1', 'Rejected', '图片审核失败', 'generated_images', 'all-failed']) {
            assert.ok(details.includes(expected), expected);
        }
        assert.equal(requests, 1);
    });
});

test('Ark 4.0 shows an early image before completion and reopens the ordered mixed group without another POST', { timeout: 90000 }, async t => {
    const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    let finish, calls = 0;
    const ark = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        calls++;
        if (!body.stream || body.sequential_image_generation_options?.max_images !== 4) {
            res.writeHead(400); res.end('wrong request'); return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'series-1' });
        const event = (name, fields) => res.write('data: ' + JSON.stringify({ type: 'image_generation.' + name, ...fields }) + '\n\n');
        event('partial_succeeded', { image_index: 2, b64_json: png, output_format: 'png' });
        if (calls < 3) await new Promise(resolve => { finish = resolve; res.once('close', resolve); });
        if (res.destroyed) return;
        event('partial_succeeded', { image_index: 2, b64_json: png, output_format: 'png' });
        event('partial_failed', { image_index: 1, error: { code: 'Rejected', message: 'member unavailable' } });
        event('partial_succeeded', { image_index: 0, b64_json: png, output_format: 'png' });
        event('completed', { usage: { generated_images: 2 } });
        res.end();
    });
    await new Promise(resolve => ark.listen(0, '127.0.0.1', resolve));
    t.after(() => { finish?.(); ark.closeAllConnections(); return new Promise(resolve => ark.close(resolve)); });
    await withAppBrowser(bindFixtureModels({
        models: [{ id: 'm', modelId: 'doubao-seedream-4-0-260415', protocol: 'seedream', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '方舟', endpoint: 'http://127.0.0.1:' + ark.address().port, apikey: 'test' }],
        nodes: [{ id: 'g', type: 'ImageGenerate', x: 50, y: 50, apiConfigId: 'm', providerId: 'p', prompt: '组图',
            protocolParams: { sequential_image_generation: 'auto', max_images: 4, stream: 'true' } }], connections: []
    }), async app => {
        const library = () => app.evaluate("fetch('/api/storage/library').then(r => r.json())");
        const node = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value.nodes.find(n => n.id === 'g'))";
        await app.evaluate(runWorkflowShortcut);
        try {
            await app.waitFor("!!document.querySelector('#g-image-results:not([hidden]) .image-node-result-preview img[src]')", 15000);
            assert.equal(calls, 1);
            const early = await library();
            assert.equal(early.count, 1, 'first visible member already has its directory original');
            assert.equal(early.items[0].prompt, '组图');
            assert.equal((await readFile(join(early.items[0].directory, early.items[0].relativePath))).toString('base64'), png);
        } finally { finish?.(); }
        await app.waitFor(node + '.then(n => n.seedreamResults?.length === 2 && n.seedreamResults[0]?.group.completed)');
        const before = await app.evaluate(node);
        assert.equal((await library()).count, 2, 'duplicate events do not create additional files');
        assert.deepEqual(before.seedreamResults.map(item => item.image_index), [0, 2]);
        assert.equal(before.seedreamResults[0].group.errors[0].code, 'Rejected');
        await reloadAppBrowser(app);
        const after = await app.evaluate(node);
        assert.deepEqual(after.mediaAssetKeys, before.mediaAssetKeys);
        assert.deepEqual(after.seedreamResults, before.seedreamResults);
        assert.equal(calls, 1);
        assert.match(await app.evaluate("document.querySelector('#g-image-results .image-node-group-details').textContent"), /部分失败.*Rejected/);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(() => calls === 2);
            await app.waitFor("document.querySelector('#g-image-results .image-node-group-details')?.textContent.includes('接收中')");
        const firstOwner = await app.evaluate("window.ownerActions.findLast(a => a.action === 'materialize-owner-list')?.ownerId");
        assert.ok(firstOwner);
        await app.evaluate('window.holdNextAsset = true');
        finish();
        await app.waitFor('!!window.releasePendingAsset');
        const pendingOwner = await app.evaluate("window.ownerActions.findLast(a => a.action === 'materialize-owner-list')?.ownerId");
        assert.notEqual(pendingOwner, firstOwner);
        const position = await app.evaluate("(() => { const r = document.querySelector('#g .node-run-cancel-btn').getBoundingClientRect(); return { x:r.x+r.width/2,y:r.y+r.height/2 }; })()");
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...position });
        await new Promise(resolve => setTimeout(resolve, 2200));
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...position });
        await app.evaluate('window.releasePendingAsset()');
        await app.waitFor(`window.ownerActions.some(a => ['unreference','cancel-operation-owner'].includes(a.action) && a.ownerId === ${JSON.stringify(pendingOwner)})`);
        assert.equal(await app.evaluate(`window.ownerActions.some(a => a.action === 'cancel-operation-owner' && a.ownerId === ${JSON.stringify(firstOwner)})`), false);
        try {
        await app.waitFor(node + ".then(n => n.seedreamLastFailure?.status === 'cancelled')", 12000);
            await reloadAppBrowser(app);
            const canceled = await app.evaluate(node);
        assert.deepEqual(canceled.mediaAssetKeys, before.mediaAssetKeys, 'stopping a replacement keeps the last published group');
        assert.deepEqual(canceled.seedreamResults, before.seedreamResults);
        assert.equal(canceled.seedreamLastFailure.result.publish, false);
        assert.ok(canceled.seedreamLastFailure.result.items.some(item => item.index === 2 && item.status === 'success'));
            assert.equal(calls, 2);
            assert.equal((await library()).count, 4, 'cancel leaves the two directory originals written before cache publication');
            await app.evaluate('window.failGroupArchive = true');
            await app.evaluate(runWorkflowShortcut);
            await app.waitFor(() => calls === 3);
            await app.waitFor("document.body.innerText.includes('执行失败')");
            assert.equal(await app.evaluate('window.rejectedWrites'), 1);
            await reloadAppBrowser(app);
            const diskFailure = await app.evaluate(node);
            assert.deepEqual(diskFailure.seedreamResults, canceled.seedreamResults);
            assert.deepEqual(diskFailure.mediaAssetKeys, canceled.mediaAssetKeys);
            assert.equal((await library()).count, 4);
        } finally { finish?.(); }
    }, { initScript: `window.rejectedWrites = 0; window.ownerActions = [];
        const original = window.fetch;
        window.fetch = function(url, options) {
            if (url === '/api/storage/media-assets' && options?.method === 'POST') {
                const {action, ownerId} = JSON.parse(options.body);
                window.ownerActions.push({action, ownerId});
                if (action === 'materialize-owner-list' && window.holdNextAsset) {
                    window.holdNextAsset = false;
                    return original.call(this, url, options).then(async res => {
                        await new Promise(resolve => { window.releasePendingAsset = resolve });
                        return res;
                    });
                }
            }
            if (window.failGroupArchive && url === '/api/storage/library' && options?.method === 'POST') {
                window.rejectedWrites++;
                return Promise.resolve(Response.json({ error: '保存目录写入失败' }, { status: 400 }));
            }
            return original.call(this, url, options);
        };` });
});
