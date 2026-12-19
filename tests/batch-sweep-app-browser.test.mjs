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

test('batch matrix uses the ordinary run entry and publishes results only after confirmation', { timeout: 45000 }, async () => {
    const batchSweep = { models: [{ modelId: 'model', providerId: 'provider', axes: {} }], prompts: ['one', 'two'], axes: {}, excluded: [] };
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5E8AAAAASUVORK5CYII=';
    const initScript = `window.batchTestRequests=[];const originalBatchFetch=window.fetch.bind(window);window.fetch=(url,options)=>{if(String(url)==='/proxy'){const prompt=JSON.parse(options.body).prompt;const firstFailure=prompt==='two'&&!batchTestRequests.includes(prompt);batchTestRequests.push(prompt);return Promise.resolve(firstFailure?Response.json({error:'fixture failure'},{status:500}):Response.json({data:[{b64_json:${JSON.stringify(pixel)}}]}));}return originalBatchFetch(url,options)}`;
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'gpt-image-1', name: 'Model', protocol: 'openai', taskType: 'image', providerIds: ['provider'] }],
        providers: [{ id: 'provider', name: 'Provider', type: 'openai', endpoint: 'https://fixture.test/v1', apikey: 'fixture' }],
        nodes: [{ id: 'matrix', type: 'BatchSweep', x: 250, y: 200, batchSweep }], connections: []
    }, async app => {
        await app.waitFor("document.querySelector('.canvas-run-scope-trigger')?.checkVisibility()");
        await app.evaluate("document.querySelector('.canvas-run-scope-trigger').click()");
        await app.waitFor("document.querySelector('#canvas-run-scope details summary')");
        await app.evaluate("document.querySelector('[data-confirm-run-scope]').click()");
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('确认运行成本')");
        assert.equal(await app.evaluate('window.batchTestRequests.length'), 0);
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-results]')?.textContent.includes('1/2 已完成')");
        assert.equal(await app.evaluate('window.batchTestRequests.length'), 2);
        await app.waitFor("[...document.querySelectorAll('#matrix [data-batch-sweep-results] button')].some(button=>button.textContent==='继续未完成组合'&&!button.disabled)");
        await app.evaluate("[...document.querySelectorAll('#matrix [data-batch-sweep-results] button')].find(button=>button.textContent==='继续未完成组合').click()");
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('确认运行成本')");
        assert.equal(await app.evaluate('window.batchTestRequests.length'), 2);
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-results]')?.textContent.includes('2/2 已完成')");
        assert.equal(await app.evaluate('window.batchTestRequests.length'), 3);
        await app.evaluate("document.querySelector('#matrix [data-batch-contact-open]').click()");
        await app.waitFor("document.querySelector('.batch-contact-sheet[open] .batch-contact-grid')?.children.length === 2");
        await app.evaluate("document.querySelector('.batch-contact-image').click()");
        await app.waitFor("document.querySelector('.batch-contact-grid.is-zoomed')?.children.length===1");
        await app.evaluate("document.querySelector('.batch-contact-image').click()");
        await app.evaluate("[...document.querySelectorAll('.batch-contact-card button')].find(button=>button.textContent==='星标').click();[...document.querySelectorAll('.batch-contact-card button')].find(button=>button.textContent==='淘汰').click()");
        await app.evaluate("{const filter=document.querySelector('.batch-contact-toolbar select');filter.value='rejected';filter.dispatchEvent(new Event('change'))}");
        await app.waitFor("document.querySelectorAll('.batch-contact-grid .batch-contact-card').length===1");
        await app.evaluate("[...document.querySelectorAll('.batch-contact-card button')].find(button=>button.textContent==='取消淘汰').click()");
        await app.waitFor("document.querySelector('.batch-contact-grid').children.length===0");
        await app.evaluate("{const filter=document.querySelector('.batch-contact-toolbar select');filter.value='all';filter.dispatchEvent(new Event('change'))}");
        await app.evaluate("document.querySelectorAll('.batch-contact-sheet .batch-contact-card input[type=checkbox]')[1].click();document.querySelectorAll('.batch-contact-sheet .batch-contact-card input[type=checkbox]')[0].click()");
        await app.evaluate("[...document.querySelectorAll('.batch-contact-sheet button')].find(button=>button.textContent==='并排对比').click()");
        await app.waitFor("document.querySelector('.batch-contact-grid.is-comparison')?.children.length===2");
        await app.evaluate("[...document.querySelectorAll('.batch-contact-toolbar button')].find(button=>button.textContent==='Agent 对比审图').click()");
        await app.waitFor("document.querySelectorAll('#prompt-agent-references .prompt-agent-reference').length===2");
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#prompt-agent-references .prompt-agent-reference img')].map(image=>image.alt.split('：').at(-1))"), ['two', 'one']);
        await app.waitFor("!document.querySelector('.batch-contact-sheet[open]')");
        await app.evaluate("document.querySelector('#matrix [data-batch-contact-open]').click()");
        await app.waitFor("document.querySelectorAll('.batch-contact-sheet .batch-contact-card input[type=checkbox]').length===2");
        assert.equal(await app.evaluate("document.querySelectorAll('.batch-contact-sheet .batch-contact-card input:checked').length"), 0, 'visual review does not confirm downstream selection');
        await app.evaluate("document.querySelectorAll('.batch-contact-sheet .batch-contact-card input[type=checkbox]')[1].click();document.querySelectorAll('.batch-contact-sheet .batch-contact-card input[type=checkbox]')[0].click()");
        await app.evaluate("[...document.querySelectorAll('.batch-contact-sheet button')].find(button=>button.textContent==='确认选图').click()");
        await app.waitFor("!document.querySelector('.batch-contact-sheet[open]')");
        await app.evaluate("document.querySelector('#matrix [data-batch-contact-open]').click()");
        await app.waitFor("document.querySelectorAll('.batch-contact-sheet .batch-contact-card input:checked').length===2");
        assert.match(await app.evaluate("document.querySelector('.batch-contact-sheet [role=status]').textContent"), /已选 2 张/);
        await app.evaluate("[...document.querySelectorAll('.batch-contact-sheet button')].find(button=>button.textContent==='关闭').click()");
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await app.waitFor("document.querySelector('#matrix [data-batch-sweep-results]')?.textContent.includes('2/2 已完成')");
        await app.evaluate("document.querySelector('#matrix [data-batch-contact-open]').click()");
        await app.waitFor("document.querySelectorAll('.batch-contact-sheet .batch-contact-card input:checked').length===2");
        assert.equal(await app.evaluate('window.batchTestRequests.length'), 0);
        await app.evaluate("[...document.querySelectorAll('.batch-contact-sheet button')].find(button=>button.textContent==='关闭').click();document.getElementById('btn-toggle-statistics').click()");
        await app.waitFor("document.getElementById('statistics-total-requests').textContent==='3'");
        assert.match(await app.evaluate("document.getElementById('statistics-source-counts').textContent"), /画布 3/);
    }, { initScript });
});
