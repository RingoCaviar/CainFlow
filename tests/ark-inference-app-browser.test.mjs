import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

test('legacy Ark inference nodes keep saved parameters and JSON output readable after reload', { timeout: 30000 }, async () => {
    const response = { data: [{ embedding: [0.25, -0.5] }] };
    await withAppBrowser({
        models: [{ id: 'model', name: '<向量模型>', modelId: 'ep-custom-embedding', taskType: 'inference',
            protocol: 'ark-text-embedding', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '模拟方舟', endpoint: 'http://127.0.0.1:9/api/v3', apikey: 'test-key' }],
        nodes: [{ id: 'embed', type: 'ArkInference', apiConfigId: 'model', providerId: 'p', x: 300, y: 150,
            prompt: '向量输入', arkParams: '{"dimensions":2}', lastText: JSON.stringify(response) }]
    }, async app => {
        const result = "document.getElementById('embed-ark-result')";
        assert.equal(await app.evaluate("document.getElementById('embed-apiconfig').options[0].textContent"), '缺失模型：model');
        assert.equal(await app.evaluate("document.getElementById('embed-ark-params').value"), '{"dimensions":2}');
        assert.deepEqual(JSON.parse(await app.evaluate(`${result}.value`)), response);
        await reloadAppBrowser(app);
        assert.equal(await app.evaluate("document.getElementById('embed-ark-params').value"), '{"dimensions":2}');
        assert.deepEqual(JSON.parse(await app.evaluate(`${result}.value`)), response);
    });
});
