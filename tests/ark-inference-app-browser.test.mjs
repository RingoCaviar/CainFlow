import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

test('Ark inference runs from the editor and restores its parameters and JSON result', { timeout: 60000 }, async t => {
    const calls = [];
    const response = { data: [{ embedding: [0.25, -0.5] }] };
    const server = createServer(async (request, reply) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        calls.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
        reply.writeHead(200, { 'content-type': 'application/json' });
        reply.end(JSON.stringify(response));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));

    await withAppBrowser({
        models: [{ id: 'model', name: '<向量模型>', modelId: 'ep-custom-embedding', taskType: 'inference',
            protocol: 'ark-text-embedding', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '模拟方舟', endpoint: `http://127.0.0.1:${server.address().port}/api/v3`, apikey: 'test-key' }],
        nodes: [{ id: 'embed', type: 'ArkInference', apiConfigId: 'model', providerId: 'p', x: 300, y: 150,
            prompt: '向量输入', arkParams: '{"dimensions":2}' }]
    }, async app => {
        const result = "document.getElementById('embed-ark-result')";
        assert.equal(await app.evaluate("document.getElementById('embed-apiconfig').options[0].textContent"), '<向量模型>');
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(`${result}?.value.includes('embedding')`);
        assert.deepEqual(calls, [{ url: '/api/v3/embeddings', authorization: 'Bearer test-key',
            body: { model: 'ep-custom-embedding', input: ['向量输入'], dimensions: 2 } }]);
        const saved = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value.nodes.find(n => n.id === 'embed'))";
        await app.waitFor(`${saved}.then(n => n?.isSucceeded && n.lastText?.includes('embedding'))`);
        await reloadAppBrowser(app);
        await app.waitFor(`${result}?.value.includes('embedding')`);
        assert.deepEqual(JSON.parse(await app.evaluate(`${result}.value`)), response);
        assert.equal(await app.evaluate("document.getElementById('embed-ark-params').value"), '{"dimensions":2}');
    });
});
