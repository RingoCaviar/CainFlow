import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('import and export share five labeled, keyboard-operable scope switches', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const click = id => app.evaluate(`document.getElementById('${id}').click()`);
        await click('btn-settings');
        await click('btn-export-config');
        assert.equal(await app.evaluate("!!document.getElementById('web-backup-action')"), false);
        await app.waitFor("document.getElementById('config-modal').checkVisibility()");
        const controls = await app.evaluate(`Array.from(document.querySelectorAll('#config-modal .config-check'), label => {
            const input = label.control;
            const track = input.parentElement;
            return {
                id: input.id, label: label.innerText.trim(), role: input.getAttribute('role'), checked: input.checked,
                leading: track.getBoundingClientRect().right <= label.lastElementChild.getBoundingClientRect().left,
                size: [track.offsetWidth, track.offsetHeight]
            };
        })`);
        assert.deepEqual(controls.map(control => control.id), ['providers', 'models', 'settings', 'prompts', 'workflows']
            .map(key => 'config-export-' + key));
        assert.deepEqual(controls.map(control => control.label), ['供应商数据', '模型数据', '通用设置', '提示词库', '工作流数据']);
        assert.ok(controls.every(control => control.role === 'switch' && control.checked && control.leading));
        assert.ok(controls.every(control => control.size[0] === 26 && control.size[1] === 16));

        const workflows = "document.getElementById('config-export-workflows')";
        await app.evaluate(`${workflows}.labels[0].lastElementChild.click()`);
        assert.equal(await app.evaluate(`${workflows}.checked`), false);
        await click('btn-close-config-modal');
        await click('btn-import-config');
        assert.equal(await app.evaluate("!!document.getElementById('web-backup-action')"), false);
        await app.waitFor("document.getElementById('config-import-mode-group').checkVisibility()");
        assert.equal(await app.evaluate(`${workflows}.checked`), false);
        await app.evaluate(`${workflows}.focus()`);
        for (const type of ['keyDown', 'keyUp']) {
            await app.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        }
        assert.equal(await app.evaluate(`${workflows}.checked`), true);
    });
});

test('import mode switches keep exactly one native radio selected', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const click = id => app.evaluate(`document.getElementById('${id}').click()`);
        await click('btn-settings');
        await click('btn-import-config');
        const group = "document.querySelector('#config-import-mode-group[role=radiogroup]')";
        await app.waitFor(`${group}.checkVisibility()`);
        const values = () => app.evaluate(`[...${group}.querySelectorAll('input:checked')].map(input => input.value)`);
        assert.deepEqual(await values(), ['replace']);
        assert.equal(await app.evaluate(`[...${group}.querySelectorAll('.config-radio')].every(label => {
            const track = label.control.parentElement;
            return label.control.type === 'radio' && label.control.name === 'config-import-mode'
                && track.classList.contains('toggle-switch-compact') && track.offsetWidth === 26
                && track.getBoundingClientRect().right <= label.lastElementChild.getBoundingClientRect().left;
        })`), true);
        const append = "document.getElementById('config-import-mode-append')";
        await app.evaluate(`${append}.labels[0].lastElementChild.click()`);
        assert.deepEqual(await values(), ['append']);
        await click('config-import-mode-append');
        assert.deepEqual(await values(), ['append']);
        await app.evaluate(`${append}.focus()`);
        for (const type of ['keyDown', 'keyUp']) {
            await app.send('Input.dispatchKeyEvent', { type, key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
        }
        assert.deepEqual(await values(), ['replace']);
        await click('btn-close-config-modal');
        await click('btn-export-config');
        assert.equal(await app.evaluate(`${group}.checkVisibility()`), false);
    });
});
