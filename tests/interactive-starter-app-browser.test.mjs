import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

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
        await reloadAppBrowser(app);
        await app.waitFor("document.getElementById('starter-generate') && document.querySelector('#starter-reference img[src]')");
        await app.evaluate("document.getElementById('btn-interactive-starter').click()");
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('继续体验')");
        await app.evaluate("[...document.querySelectorAll('#interactive-starter button')].find(b=>b.textContent==='继续体验').click()");
        await app.waitFor("document.querySelector('#interactive-starter')?.textContent.includes('编辑提示词')");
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
