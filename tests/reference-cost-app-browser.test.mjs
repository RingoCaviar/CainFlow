import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';

test('reference price persists and the actual run range displays its estimate', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [{ id: 'priced', modelId: 'gpt-image-1', name: 'Priced image', protocol: 'openai', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id: 'p', name: 'Provider', type: 'openai', endpoint: 'https://fixture.test/v1', apikey: 'fixture' }],
        nodes: [{ id: 'image', type: 'ImageGenerate', x: 250, y: 200, apiConfigId: 'priced', providerId: 'p', generationCount: 2, prompt: '图像' }], connections: []
    }, async app => {
        await app.evaluate("document.getElementById('btn-settings').click()");
        await app.waitFor("document.querySelector('[data-model-id=priced] .model-reference-pricing')");
        await app.evaluate("(()=>{const card=document.querySelector('[data-model-id=priced]');if(card.classList.contains('is-collapsed'))card.querySelector('.card-btn-disclosure').click()})()");
        await app.evaluate("(()=>{const editor=document.querySelector('[data-model-id=priced] .model-reference-pricing');editor.open=true;editor.querySelector('button').click();const row=editor.querySelector('.reference-price-row');row.querySelector('select[aria-label=计价单位]').value='image';row.querySelector('input[aria-label=单价]').value='0.5';[...editor.children].find(e=>e.tagName==='BUTTON'&&e.textContent==='保存参考单价').click()})()");
        await app.waitFor("document.querySelector('.model-reference-pricing input[aria-label=单价]')?.value === '0.5'");
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await app.waitFor("document.querySelector('.canvas-run-scope-trigger')?.checkVisibility()");
        await app.evaluate("document.querySelector('.canvas-run-scope-trigger').click()");
        await app.waitFor("document.querySelector('#canvas-run-scope .canvas-run-scope-summary details')?.textContent.includes('CNY 1')");
        const summary = await app.evaluate("document.querySelector('#canvas-run-scope .canvas-run-scope-summary details summary').textContent");
        assert.match(summary, /2 次模型调用/);
        assert.match(summary, /CNY 1/);
        await app.evaluate("(()=>{window.guardRequests=0;const original=window.fetch;window.fetch=(url,options)=>{if(String(url)==='/proxy'){guardRequests++;return Promise.resolve(Response.json({error:'unexpected request'},{status:400}));}return original(url,options)};document.querySelector('.canvas-run-cost-limits').open=true;const input=document.querySelector('[data-cost-limits] input');input.value='1';input.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-confirm-run-scope]').click()})()");
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('确认运行成本')");
        assert.equal(await app.evaluate('window.guardRequests'), 0);
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=cancel]').click()");
        await app.waitFor("!document.querySelector('#app-action-dialog:not(.hidden)')");
        assert.equal(await app.evaluate('window.guardRequests'), 0);
    });
});
