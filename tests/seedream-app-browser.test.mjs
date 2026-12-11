import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

test('a dedicated Seedream model generates from the canvas and retains its image and response metadata on reopen', { timeout: 90000 }, async t => {
    const png = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    const requests = [];
    let status = 200;
    const ark = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization,
            body: JSON.parse(Buffer.concat(chunks)) });
        res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'local-request' });
        res.end(JSON.stringify(status === 200 ? { created: 42, model: 'doubao-seedream-5-5-261028',
            usage: { generated_images: 1 }, data: [{ b64_json: png, output_format: 'png', size: '1536x1536' }] }
            : { error: { code: String(status), message: { 403: '模型未开通', 429: 'Rate limit', 500: 'Server error' }[status] } }));
    });
    await new Promise(resolve => ark.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ark.close(resolve)));
    await withAppBrowser({
        models: [{ id: 'image', name: '方舟', modelId: 'ep-canvas', seedreamModelId: 'doubao-seedream-5-5-261028',
            protocol: 'seedream', taskType: 'image', providerIds: ['p'] },
            { id: 'legacy', name: '方舟 5.0', modelId: 'doubao-seedream-5-0-260128', protocol: 'seedream', taskType: 'image', providerIds: ['p'] },
            { id: 'four', name: '方舟 4.0', modelId: 'doubao-seedream-4-0-260415', protocol: 'seedream', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '模拟方舟', endpoint: `http://127.0.0.1:${ark.address().port}/api/v3`, apikey: 'test' }],
        nodes: [{ id: 'source', type: 'ImageGenerate', apiConfigId: 'image', providerId: 'p', x: 80, y: 90,
            prompt: '画一朵花', resolution: '1.5K', protocolParams: { watermark: 'false' } },
            { id: 'edit', type: 'ImageGenerate', apiConfigId: 'legacy', providerId: 'p', x: 560, y: 90,
                prompt: '改为蓝色', resolution: '3K', protocolParams: { response_format: 'b64_json' } }],
        connections: [{ id: 'reuse', from: { nodeId: 'source', port: 'image' },
            to: { nodeId: 'edit', port: 'referenceImages' }, type: 'image', order: 0 }]
    }, async app => {
        const select = (suffix, value) => app.evaluate(`(() => {
            const el = document.getElementById('source-' + ${JSON.stringify(suffix)});
            el.value = ${JSON.stringify(value)};
            el.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await select('apiconfig', 'four');
        await select('resolution', '4K');
        await select('param-watermark', 'true');
        await select('apiconfig', 'image');
        assert.equal(await app.evaluate("document.getElementById('source-resolution').value"), '1.5K');
        await select('apiconfig', 'four');
        assert.equal(await app.evaluate("document.getElementById('source-resolution').value"), '4K');
        assert.equal(await app.evaluate("document.getElementById('source-param-watermark').value"), 'true');
        await select('apiconfig', 'image');
        assert.equal(requests.length, 0);
        assert.equal(await app.evaluate("document.getElementById('source-param-watermark').value"), 'false');
        await app.evaluate(runWorkflowShortcut);
        const source = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value.nodes.find(n => n.id === 'source'))";
        await app.waitFor(`${source}.then(n => n?.mediaAssetKeys?.length === 1)`);
        await app.waitFor("fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value.nodes.find(n => n.id === 'edit')?.mediaAssetKeys?.length === 1)");
        assert.equal(requests.length, 2);
        assert.equal(requests[1].body.image, 'data:image/png;base64,' + png);
        assert.equal(requests[1].body.model, 'doubao-seedream-5-0-260128');
        assert.equal(requests[1].body.size, '3K');
        assert.equal(requests[1].body.response_format, 'b64_json');
        const [{ path, method, authorization, body }] = requests;
        assert.equal(path, '/api/v3/images/generations');
        assert.equal(method, 'POST');
        assert.equal(authorization, 'Bearer test');
        assert.equal(body.model, 'ep-canvas');
        assert.equal(body.watermark, false);
        assert.equal(body.size, '1.5K');
        const before = await app.evaluate(source);
        assert.equal(before.seedreamResults[0].requestId, 'local-request');
        assert.deepEqual(before.seedreamResults[0].usage, { generated_images: 1 });
        await reloadAppBrowser(app);
        await app.waitFor("Boolean(document.querySelector('#source-image-results .image-node-result-preview'))");
        const after = await app.evaluate(source);
        assert.deepEqual(after.mediaAssetKeys, before.mediaAssetKeys);
        assert.deepEqual(after.seedreamResults, before.seedreamResults);
        const edges = await app.evaluate("fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value.connections)");
        assert.equal(edges.find(edge => edge.to.nodeId === 'edit').from.nodeId, 'source');
        for (const code of [403, 429, 500]) {
            status = code;
            const count = requests.length;
            await app.evaluate(runWorkflowShortcut);
            await app.waitFor(() => requests.length > count);
            await app.waitFor("document.body.innerText.includes('执行失败')");
            if (code === 403) await app.waitFor("document.body.innerText.includes('被禁止访问')");
            if (code === 429) await app.waitFor("document.body.innerText.includes('请求过于频繁或额度不足')");
            await reloadAppBrowser(app);
            const failed = await app.evaluate(source);
            assert.deepEqual(failed.mediaAssetKeys, before.mediaAssetKeys);
            assert.deepEqual(failed.seedreamResults, before.seedreamResults);
        }
    });
});
