import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { startRelay, alias, prompt, answer, route } from './fixtures/model-api/relay.mjs';

async function authorize(app, path, extra = '') {
    await app.evaluate("document.getElementById('model-cutover').open=true");
    await app.waitFor("document.getElementById('cutover-provider').options.length===" + (extra ? 3 : 2));
    const output = "document.getElementById('cutover-result').textContent";
    if (extra) {
        await app.evaluate(`(() => {
            const select = document.getElementById('cutover-provider');
            select.value = ${JSON.stringify(extra)};
            select.dispatchEvent(new Event('change'));
            document.getElementById('cutover-secret').value = 'fixture-relay';
        })()`);
    }
    await app.evaluate("document.getElementById('cutover-preview').click()");
    const preview = await app.evaluate(output);
    assert.ok(preview.includes(path), preview);
    assert.doesNotMatch(preview, /fixture-relay|fixture-prior/);
    if (extra) assert.doesNotMatch(preview, /chat\/completions/);
    await app.evaluate("document.getElementById('cutover-apply').click()");
    await app.waitFor(output + ' !== ' + JSON.stringify(preview));
    assert.match(await app.evaluate(output), /已完成/);
    await app.evaluate("document.getElementById('model-cutover').open=false");
}

test('settings can add a relay to an already migrated model and select it after reload', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, origin, originalOrigin, session } = await startRelay(t);
    session.nodes = [{ id: 'chat', type: 'TextChat', apiConfigId: 'text', providerId: 'prior', prompt, x: 300, y: 150 }];
    await withAppBrowser(session, async app => {
        await app.evaluate("document.getElementById('btn-settings').click()");
        await authorize(app, originalOrigin + '/v1/chat/completions');
        const id = await app.evaluate(`(() => {
            document.getElementById('btn-add-provider').click();
            const card = document.querySelector('.provider-config-card:not([data-provider-id="prior"])');
            const input = field => card.querySelector('[data-field="'+field+'"]');
            for (const [field, value] of [['name', 'Blue'], ['endpoint', ${JSON.stringify(origin + route)}]]) {
                input(field).value = value;
                input(field).dispatchEvent(new Event('change', { bubbles: true }));
            }
            input('autoComplete').click();
            const button = document.querySelector('.model-config-card .card-btn-disclosure');
            if (button.getAttribute('aria-expanded') === 'false') button.click();
            document.querySelector('.provider-multiselect-trigger').click();
            return card.dataset.providerId;
        })()`);
        assert.ok(id && id !== 'prior');
        const option = `document.querySelector('.provider-multiselect-option[data-provider-id="${id}"]')`;
        await app.waitFor(option);
        await app.evaluate(option + '.click()');
        await authorize(app, origin + route, id);
        assert.equal(calls.length, 0);
        await app.evaluate("document.getElementById('settings-close').click()");
        await reloadAppBrowser(app);
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        assert.doesNotMatch(JSON.stringify(saved), /fixture-prior|fixture-relay/);
        const bindings = saved.models[0].modelApi.bindings;
        assert.equal(bindings[id].authorization.targets[0].url, origin + route);
        assert.equal(bindings.prior.authorization.targets[0].url, originalOrigin + '/v1/chat/completions');
        await app.evaluate(`(() => {
            const select = document.getElementById('chat-provider');
            select.value = ${JSON.stringify(id)};
            select.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(`document.querySelector('#chat-response')?.textContent.includes('${answer}')`);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].path, route);
        assert.equal(calls[0].body.model, alias);
        assert.ok(calls[0].authorized);
    });
});
