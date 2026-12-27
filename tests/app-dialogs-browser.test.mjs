import test from 'node:test';
import assert from 'node:assert/strict';
import { runUiFixture } from './helpers/ui-browser-fixture.mjs';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('project dialogs wait for a decision, cancel safely and preserve input defaults', async () => {
    const result = await runUiFixture('tests/fixtures/app-dialogs.html');
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.pending, true);
    assert.equal(result.cancelled, false);
    assert.equal(result.confirmed, true);
    assert.equal(result.duplicate, false);
    assert.equal(result.defaultValue, 'my-protocol-copy');
    assert.equal(result.inputLabel, '输入 ID');
    assert.equal(result.input, 'new-protocol');
    assert.equal(result.cancelledInput, null);
    assert.equal(result.escaped, true);
    assert.equal(result.danger, true);
    assert.equal(result.longContentFits, true);
    assert.equal(result.themes.length, 7);
    assert.ok(new Set(result.themes.map(theme => theme.background)).size >= 4);
    assert.ok(result.themes.every(theme => theme.background !== 'rgba(0, 0, 0, 0)' && theme.color !== theme.background));
});

test('conversation edits, permanent deletion and factory reset use in-app decisions', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const click = selector => app.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const cancel = () => click('#app-action-dialog:not(.hidden) .btn-secondary');
        await click('#conversation-new');
        await app.waitFor("!!document.querySelector('#conversation-list .is-selected')");
        await click('#conversation-rename');
        assert.equal(await app.evaluate("document.querySelector('#app-action-dialog input').value"), '新对话');
        await app.evaluate("document.querySelector('#app-action-dialog input').value = '新名称'");
        await click('#app-action-dialog .btn-primary');
        await app.waitFor("document.querySelector('#conversation-title').textContent === '新名称'");
        await click('#conversation-trash');
        await app.waitFor("document.querySelector('#conversation-trash').textContent === '永久删除'");
        await click('#conversation-trash');
        assert.match(await app.evaluate("document.querySelector('#app-action-dialog').textContent"), /新名称.*不可恢复/);
        await cancel();
        await click('#conversation-trash');
        await click('#app-action-dialog:not(.hidden) .btn-danger');
        await app.waitFor("document.querySelector('#conversation-title').textContent === '新对话'");
        await click('#btn-factory-reset');
        assert.match(await app.evaluate("document.querySelector('#app-action-dialog .btn-danger').textContent"), /恢复出厂设置/);
        await cancel();
        await app.evaluate(`window.fetch = () => Promise.reject(new Error('Simulated cleanup failure'))`);
        await click('#btn-factory-reset');
        await click('#app-action-dialog:not(.hidden) .btn-danger');
        await app.waitFor("!!document.querySelector('#factory-reset-notice:not(.hidden) .btn-primary')");
        assert.match(await app.evaluate("document.querySelector('#factory-reset-notice').textContent"), /未清理|失败/);
        assert.deepEqual(await app.evaluate('window.nativeDialogs'), []);
    }, { initScript: `window.nativeDialogs = [];
        for (const name of ['alert', 'confirm', 'prompt']) window[name] = () => { nativeDialogs.push(name); return null; };` });
});
