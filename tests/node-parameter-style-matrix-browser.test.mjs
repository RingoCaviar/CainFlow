import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { openParameters, key } from './helpers/image-first-integrated-fixture.mjs';
import { checkSelectorStyles, id, session } from './helpers/node-parameter-style-fixture.mjs';

test('inline, floating and docked selectors share seven theme palettes', () => checkSelectorStyles(true));

test('all grouped menus enter in both panel sizes and both kinds of field picker follow motion preferences', async () => {
    await withAppBrowser(session, async app => {
        const emulate = value => app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
        await emulate('no-preference');
        const shortcut = await app.evaluate(`(() => {
            document.querySelector('#sample-ColorReset .image-first-summary button').click();
            const p = document.querySelector('#image-parameter-panel');
            return [p.dataset.nodeType, p.getAnimations().map(a => a.id), p.querySelector('[data-parameter-group=input]').hidden];
        })()`);
        assert.deepEqual(shortcut, ['ColorReset', ['node-parameter-entrance'], false], 'direct group shortcut');
        for (const type of ['ImageGenerate', 'TextChat']) {
            await openParameters(app, id(type));
            const groups = await app.evaluate("[...document.querySelectorAll('#image-parameter-panel [data-parameter-group-toggle]')].map(b => b.dataset.parameterGroupToggle)");
            assert.deepEqual([...groups].sort(), type === 'ImageGenerate' ? ['model', 'more', 'size'] : ['answer', 'model']);
            for (const size of ['normal', 'expanded']) {
                await app.evaluate(`(() => { const p = document.querySelector('#image-parameter-panel'); if (p.dataset.mode !== '${size}') p.querySelector('[data-parameter-action=expand]').click(); })()`);
                for (const group of groups) {
                    const result = await app.evaluate(`(() => {
                        const p = document.querySelector('#image-parameter-panel');
                        p.querySelector('[data-parameter-group-toggle="${group}"]').click();
                        const menu = p.querySelector('.image-parameter-settings-popup:popover-open');
                        return [p.dataset.mode, menu?.getAnimations().map(a => [a.id, a.effect.getTiming().duration])];
                    })()`);
                    assert.deepEqual(result, [size, [['node-parameter-menu-entrance', 140]]], type + ' ' + group);
                    await key(app, 'Escape');
                }
            }
            await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        }
        const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 };
        const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
        for (const [preference, duration] of [['no-preference', '0.14s'], ['reduce', '0s']]) {
            await emulate(preference);
            const disclosure = await app.evaluate(`(() => {
                const d = document.querySelector('#sample-VideoGenerate .node-video-advanced');
                document.querySelector('#sample-VideoGenerate').click();
                d.open = false;
                getComputedStyle(d, '::details-content').opacity;
                d.querySelector('summary').click();
                const s = getComputedStyle(d, '::details-content');
                return [d.open, s.transitionProperty, s.transitionDuration];
            })()`);
            assert.deepEqual(disclosure, [true, 'opacity', duration], 'inline advanced settings');
            await openParameters(app, id('TextChat'), 'model');
            const custom = await app.evaluate(`(() => {
                document.querySelector('#sample-TextChat-apiconfig + .node-select .node-select-trigger').click();
                const list = document.querySelector('.node-select-panel:popover-open');
                return [getComputedStyle(list).animationName, getComputedStyle(list).animationDuration, list.dataset.placement];
            })()`);
            assert.deepEqual(custom.slice(0, 2), ['surface-menu-hinge', duration]);
            assert.ok(['above', 'below'].includes(custom[2]));
            await key(app, 'Escape');
            await key(app, 'Escape');
            await openParameters(app, id('ECommerceImageSet'));
            const field = "document.querySelector('#image-parameter-panel [data-commerce-field=platformId]')";
            await app.evaluate(field + '.focus()');
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...space, text: ' ' });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
            await app.waitFor(field + ".matches(':open')");
            assert.deepEqual(await app.evaluate(`(() => { const s = getComputedStyle(${field}, '::picker(select)'); return [s.animationName, s.animationDuration]; })()`),
                ['surface-menu-hinge', duration], 'docked picker');
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...escape });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape });
        }
    });
});
