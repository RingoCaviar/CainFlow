import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { fixture } from './fixtures/model-api/runtime.mjs';

function bridge(agent = false) {
    const original = window.fetch;
    let reads = 0;
    window.fetch = async (url, opts) => {
        if (url !== '/api/model/bridge') return original(url, opts);
        const { action, data } = JSON.parse(opts.body);
        const reply = result => Response.json({ result });
        if (action === 'open') {
            window.sent = data.body;
            return reply({ status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (action !== 'read' || reads === 2) return reply({ done: true });
        if (reads++) {
            window.draft = document.querySelector('#chat-response .chat-response-placeholder')?.textContent;
        }
        const last = reads === 2;
        const content = agent ? (last ? ' done"}' : '{"intent":"chat","message":"draft') : (last ? ' done' : 'draft');
        const choices = [{ delta: { content }, finish_reason: last ? 'stop' : null }];
        return reply({ chunk: btoa('data: ' + JSON.stringify({ choices }) + '\n\n' + (last ? 'data: [DONE]\n\n' : '')) });
    };
}

test('keyless text node only publishes after terminal validation', { timeout: 60000 }, async () => {
    const { model, provider } = fixture();
    await withAppBrowser({ models: [model], providers: [provider], nodes: [
        { id: 'chat', type: 'TextChat', apiConfigId: 'm', providerId: 'p', prompt: '输入', x: 300, y: 150,
            modelDrafts: { d: { temperature: 0.25 } } }
    ] }, async app => {
        await app.evaluate("document.querySelector('.node-chat-answer-section .thinking-control > summary').click()");
        assert.deepEqual(await app.evaluate(`(() => {
            const control = document.querySelector('.node-chat-answer-section .thinking-control select');
            const choices = [...control.options].map(o => o.value).filter(v => v.startsWith('level:'));
            control.value = 'level:high';
            control.dispatchEvent(new Event('change', { bubbles: true }));
            return choices;
        })()`), ['level:low', 'level:high']);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.querySelector('#chat-response')?.textContent.includes('draft done')");
        assert.equal(await app.evaluate('window.draft'), 'draft');
        assert.equal(await app.evaluate('window.sent.model'), 'Alias.01');
        assert.equal(await app.evaluate('window.sent.reasoning_effort'), 'high');
        assert.equal(await app.evaluate('window.sent.temperature'), 0.25);
        assert.equal(await app.evaluate("!!document.querySelector('#chat-response .chat-response-placeholder')"), false);
    }, { initScript: '(' + bridge.toString() + ')()' });
});

test('Agent renders validated message and cannot claim search on a text-only stream', { timeout: 60000 }, async () => {
    const { model, provider } = fixture();
    await withAppBrowser({ models: [model], providers: [provider] }, async app => {
        await app.evaluate(`document.querySelector('#btn-prompt-agent').click();
          document.querySelector('#prompt-agent-model + button').click();
          document.querySelector('#prompt-agent-model-menu [data-provider-id="p"]').click();
          document.querySelector('#prompt-agent-input').value='hello';
          document.querySelector('#prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
        await app.waitFor("document.body.innerText.includes('draft done')");
        assert.equal(await app.evaluate("document.body.innerText.includes('已联网搜索')"), false);
        assert.equal(await app.evaluate("window.sent.model"), 'Alias.01');
    }, { initScript: '(' + bridge.toString() + ')(true)' });
});
