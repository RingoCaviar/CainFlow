import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';

test('batch experiment editor creates a matrix and preserves its configuration on reopening', { timeout: 45000 }, async () => {
    const batchSweep = { models: [{ modelId: 'model', providerId: 'provider', axes: { count: [1, 2] } }], prompts: ['one', 'two'], axes: {}, excluded: [] };
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'gpt-image-1', name: 'Model', protocol: 'openai', taskType: 'image', providerIds: ['provider'] }],
        providers: [{ id: 'provider', name: 'Provider', protocol: 'openai' }],
        canvas: { x: 0, y: 0, zoom: 1 }, nodes: [{ id: 'matrix', type: 'BatchSweep', x: 250, y: 200, batchSweep }], connections: []
    }, async app => {
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-summary]')?.textContent.includes('4 个实验组合')");
        await app.evaluate("document.querySelector('#matrix').click()");
        await app.waitFor("document.querySelector('#image-parameter-panel [data-batch-sweep-settings]')");
        await app.evaluate("(()=>{const select=document.querySelector('#image-parameter-panel select[aria-label=参数布局]');select.value='docked';select.dispatchEvent(new Event('change',{bubbles:true}))})()");
        await app.waitFor("document.querySelector('#image-parameter-panel').dataset.mode === 'docked'");
        await app.evaluate("(()=>{const select=document.querySelector('#image-parameter-panel select[aria-label=参数布局]');select.value='inline';select.dispatchEvent(new Event('change',{bubbles:true}))})()");
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-settings]') && document.querySelector('#image-parameter-panel').hidden");
        await app.evaluate("(()=>{const select=document.querySelector('#matrix select[aria-label=参数布局]');select.value='floating';select.dispatchEvent(new Event('change',{bubbles:true}))})()");
        await app.waitFor("document.querySelector('#image-parameter-panel [data-batch-sweep-settings]')");
        await app.evaluate("(()=>{const control=document.querySelector('#image-parameter-panel [data-batch-sweep-settings] textarea');control.value='one\\ntwo\\nthree';control.dispatchEvent(new Event('change',{bubbles:true}))})()");
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-summary]').textContent.includes('6 个实验组合')");
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-summary]')?.textContent.includes('6 个实验组合')");
        assert.match(await app.evaluate("document.querySelector('#matrix [data-batch-sweep-summary]').textContent"), /6 个实验组合/);
    });
});

test('batch experiment is discoverable and creatable through the normal node picker', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        await app.evaluate("document.getElementById('canvas-add-first-node').click()");
        await app.waitFor("document.querySelector('.node-picker-result[data-type=BatchSweep]')");
        await app.evaluate("document.querySelector('.node-picker-result[data-type=BatchSweep]').click()");
        await app.waitFor("document.querySelector('#nodes-layer .node-batch-sweep [data-batch-sweep-summary]')");
        assert.match(await app.evaluate("document.querySelector('#nodes-layer .node-batch-sweep [data-batch-sweep-summary]').textContent"), /0 个实验组合/);
    });
});
