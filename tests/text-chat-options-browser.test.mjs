import test from 'node:test';
import assert from 'node:assert/strict';
import { runUiFixture } from './helpers/ui-browser-fixture.mjs';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { runNode } from './helpers/image-first-integrated-fixture.mjs';

test('TextChat search switch controls the outgoing compatible Chat request', async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'gpt-5.6-sol', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://relay.test/', autoComplete: true, apikey: 'test' }],
        nodes: [{ id: 'chat', type: 'TextChat', x: 120, y: 160, prompt: '查询新闻', apiConfigId: 'model', providerId: 'p', search: false }],
        connections: []
    }, async app => {
        for (const count of [1, 2]) {
            await app.evaluate("document.getElementById('chat-search').click()");
            await runNode(app, 'chat', true);
            await app.waitFor(`chatRequests.length === ${count}`);
            await app.waitFor(`document.getElementById('chat-response').textContent.includes('${count === 1 ? '搜索回答' : '测试回答'}')`);
        }
        const [enabled, disabled] = await app.evaluate('chatRequests');
        assert.deepEqual(enabled.tools, [{ type: 'web_search' }]);
        assert.equal(enabled.tool_choice, 'required');
        assert.ok(disabled.messages);
        assert.equal(disabled.tools, undefined);
        assert.equal('web_search_options' in disabled, false);
    }, { initScript: `(() => {
        window.chatRequests = [];
        const original = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (url !== '/proxy') return original(url, options);
            const body = JSON.parse(options.body);
            chatRequests.push(body);
            if (body.input) return Promise.resolve(Response.json({
                output: [{ type: 'message', content: [{ type: 'output_text', text: '搜索回答', annotations: [] }] }]
            }));
            return Promise.resolve(Response.json({ choices: [{ message: { role: 'assistant', content: '测试回答' } }] }));
        };
    })()` });
});

test('chat options explain their behavior, remain usable at narrow widths, and preserve search preference across interfaces', async () => {
    const result = await runUiFixture('tests/fixtures/text-chat-options.html');
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.themes.length, 7);
    for (const theme of result.themes) {
        assert.equal(theme.namedSwitches, true, theme.theme);
        assert.equal(theme.visibleDescriptions, true, theme.theme);
        assert.equal(theme.contained, true, theme.theme);
        assert.equal(theme.labelTogglesSwitch, true, theme.theme);
        assert.equal(theme.focusVisible, true, theme.theme);
    }
    assert.deepEqual(result.initial, { disabled: false, checked: true, help: '查询网页补充回答，需接口支持' });
    assert.deepEqual(result.openaiOff, { disabled: false, checked: false, saved: false });
    assert.deepEqual(result.openaiOn, { disabled: false, checked: true, saved: true });
    assert.deepEqual(result.google, { disabled: false, checked: true, saved: true });
    assert.deepEqual(result.openai, { disabled: false, checked: true, saved: true, help: '查询网页补充回答，需接口支持' });
    assert.deepEqual(result.restoredGoogle, { disabled: false, checked: true, saved: true });
    assert.deepEqual(result.offPreference, { disabled: false, checked: false, saved: false });
    assert.deepEqual(result.googleProvider, { disabled: false, checked: true, saved: true });
    assert.deepEqual(result.openaiProvider, { disabled: false, checked: true, saved: true });
    assert.equal(result.runningLockDisabled, true);
    assert.equal(result.unlockedSearchEnabled, true);
    assert.equal(result.cloneSearchDisabled, true);
});
