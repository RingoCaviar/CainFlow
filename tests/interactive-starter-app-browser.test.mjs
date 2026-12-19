import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';

const configured = {
    autoCheckUpdatesOnLoad: false,
    models: [{ id: 'sample-model', modelId: 'gpt-image-1', name: 'Sample', protocol: 'openai', taskType: 'image', providerIds: ['sample-provider'] }],
    providers: [{ id: 'sample-provider', name: 'Sample', protocol: 'openai', endpoint: 'https://sample.invalid/v1', apikey: 'fixture' }]
};

test('starter opens a normal independent workflow and restores it after reload', { timeout: 45000 }, async () => {
    await withAppBrowser(configured, async app => {
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('开始体验')");
        await app.evaluate("[...document.querySelectorAll('#interactive-starter button')].find(b=>b.textContent==='开始体验').click()");
        await app.waitFor("document.getElementById('starter-generate') && document.getElementById('starter-preview') && document.querySelector('#interactive-starter')?.textContent.includes('编辑提示词')");
        assert.ok(await app.evaluate("document.getElementById('starter-prompt')"));
        await app.waitFor("document.getElementById('starter-reference') && document.querySelector('#starter-reference img[src]')");
        await app.evaluate("const input=document.getElementById('starter-prompt-text');input.value='我修改的示例';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));");
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await app.waitFor("document.getElementById('starter-generate') && document.querySelector('#starter-reference img[src]')");
        await app.evaluate("document.getElementById('btn-interactive-starter').click()");
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('继续体验')");
        await app.evaluate("[...document.querySelectorAll('#interactive-starter button')].find(b=>b.textContent==='继续体验').click()");
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('编辑提示词')");
        assert.equal(await app.evaluate("document.getElementById('starter-prompt-text').value"), '我修改的示例');
        await app.evaluate("document.getElementById('btn-interactive-starter').click()");
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('重新体验')");
        await app.evaluate("[...document.querySelectorAll('#interactive-starter button')].find(b=>b.textContent==='重新体验').click()");
        await app.waitFor("document.getElementById('starter-prompt-text')?.value.includes('暖色日出')");
    });
});

test('existing canvas is not automatically interrupted and text-only model opens compatible starter', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...configured,
        models: [{ ...configured.models[0], modelId: 'dall-e-3' }],
        nodes: [{ id: 'existing', type: 'Text', text: 'existing', x:100, y:100 }] }, async app => {
        await app.waitFor("document.getElementById('existing')");
        assert.equal(await app.evaluate("Boolean(document.getElementById('interactive-starter'))"), false);
        await app.evaluate("document.getElementById('btn-interactive-starter').click()");
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('开始体验')");
        assert.ok(await app.evaluate("document.getElementById('existing')"));
        await app.evaluate("[...document.querySelectorAll('#interactive-starter button')].find(b=>b.textContent==='开始体验').click()");
        await app.waitFor("document.getElementById('starter-generate')");
        assert.equal(await app.evaluate("Boolean(document.getElementById('starter-reference'))"), false);
    });
});

test('guidance resumes its real step, confirms cost, and completes only on explicit user action', { timeout: 45000 }, async () => {
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5E8AAAAASUVORK5CYII=';
    const initScript = `window.starterRequests=0; const original=window.fetch.bind(window); window.fetch=(url,options)=>String(url)==='/proxy' ? (starterRequests++,Promise.resolve(Response.json({data:[{b64_json:${JSON.stringify(pixel)}}]}))) : original(url,options);`;
    const click = (app, text) => app.evaluate(`[...document.querySelectorAll('#interactive-starter button')].find(button=>button.textContent===${JSON.stringify(text)}).click()`);
    await withAppBrowser({ ...configured, models: [{ ...configured.models[0], modelId: 'dall-e-3' }] }, async app => {
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('开始体验')");
        await click(app, '开始体验');
        await app.waitFor("document.querySelector('#starter-prompt.interactive-starter-highlight')");
        await click(app, '下一步');
        await app.waitFor("document.querySelector('#starter-generate.interactive-starter-highlight')");
        await click(app, '下一步');
        await click(app, '关闭');
        await reloadAppBrowser(app);
        await app.waitFor("document.getElementById('starter-generate')");
        await app.evaluate("document.getElementById('btn-interactive-starter').click()");
        await click(app, '继续体验');
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('认识连线')");
        await click(app, '下一步');
        assert.equal(await app.evaluate('starterRequests'), 0);
        await app.evaluate("document.querySelector('.canvas-run-scope-trigger').click(); document.querySelector('.canvas-run-cost-limits').open=true;const input=document.querySelector('[data-cost-limits] input');input.value='0';input.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-confirm-run-scope]').click()");
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('确认运行成本')");
        assert.equal(await app.evaluate('starterRequests'), 0);
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=cancel]').click()");
        await app.waitFor("!document.querySelector('#app-action-dialog:not(.hidden)')");
        assert.equal(await app.evaluate('starterRequests'), 0);
        assert.ok(await app.evaluate("document.querySelector('#interactive-starter')?.textContent.includes('运行估算')"));
        await app.waitFor("document.querySelector('#modal-error')?.checkVisibility() && document.getElementById('error-modal-msg').textContent.includes('取消')");
        await app.evaluate("document.querySelector('#modal-error .modal-close').click()");
        await app.evaluate("document.querySelector('.canvas-run-scope-trigger').click(); document.querySelector('.canvas-run-cost-limits').open=true;const retryLimit=document.querySelector('[data-cost-limits] input');retryLimit.value='0';retryLimit.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-confirm-run-scope]').click()");
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('确认运行成本')");
        await app.evaluate("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]').click()");
        await app.waitFor("starterRequests===1 && document.querySelector('#starter-preview img[src]')");
        await click(app, '下一步');
        await app.waitFor("document.querySelector('#interactive-starter [role=status]')?.textContent.includes('已获得实际预览结果')");
        await click(app, '下一步');
        await click(app, '打开 Agent');
        await app.waitFor("document.getElementById('btn-prompt-agent').getAttribute('aria-expanded') === 'true'");
        await click(app, '结束体验');
        await app.waitFor("!document.querySelector('#interactive-starter')");
    }, { initScript });
});
