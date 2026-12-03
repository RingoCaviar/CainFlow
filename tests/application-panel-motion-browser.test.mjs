import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { configuration } from './helpers/image-first-integrated-fixture.mjs';

const session = { ...configuration, nodes: [], connections: [], autoCheckUpdatesOnLoad: false };
const click = (app, selector) => app.evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');

function openAndMeasure([trigger, selector]) {
    const surface = document.querySelector(selector);
    surface.getBoundingClientRect();
    document.querySelector(trigger).click();
    const style = getComputedStyle(surface);
    return {
        visible: surface.checkVisibility() && !surface.closest('.hidden'),
        animations: surface.getAnimations().filter(a => a.effect.getTiming().duration > 0)
            .map(a => [a.animationName || a.transitionProperty, a.effect.getTiming().duration]),
        transition: style.transitionProperty
    };
}

test('application drawers, dialogs and menus respect the live system and both user switches', { timeout: 60000 }, async () => {
    await withAppBrowser(session, async app => {
        const surfaces = [
            ['#btn-history', '#history-sidebar', '#btn-close-history', 'translate', 160],
            ['#btn-toggle-workflow', '#workflow-sidebar', '#btn-close-workflow', 'translate', 160],
            ['#btn-toggle-statistics', '#statistics-sidebar', '#btn-close-statistics', 'translate', 160],
            ['#btn-toggle-cache', '#cache-sidebar', '#btn-close-cache', 'translate', 160],
            ['#btn-logs', '#log-drawer', '#btn-close-logs', 'translate', 160],
            ['#btn-help', '#help-panel', '#btn-close-help', 'translate', 160],
            ['#btn-prompt-library', '.prompt-library-panel', '#btn-close-prompt-library', 'surface-appear', 160],
            ['#btn-settings', '#settings-modal .modal-panel', '#settings-close', 'surface-appear', 160],
            ['#btn-prompt-agent', '#prompt-agent-panel', '#btn-close-prompt-agent', 'surface-appear', 160],
            ['#btn-theme-toggle', '#theme-menu', '#btn-theme-toggle', 'surface-appear', 140]
        ];
        const measure = (trigger, selector) => app.evaluate('(' + openAndMeasure + ')(' + JSON.stringify([trigger, selector]) + ')');
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        const themes = await app.evaluate("[...document.querySelectorAll('#theme-menu [data-theme-id]')].map(item => item.dataset.themeId)");
        assert.ok(themes.length >= 7);
        for (const theme of themes) {
            const menu = await measure('#btn-theme-toggle', '#theme-menu');
            assert.deepEqual(menu.animations, [['surface-appear', 140]], theme + ' theme menu');
            await click(app, '#theme-menu [data-theme-id="' + theme + '"]');
            const settings = await measure('#btn-settings', '#settings-modal .modal-panel');
            assert.deepEqual(settings.animations, [['surface-appear', 160]], theme + ' settings');
            await click(app, '#settings-close');
        }
        for (const mode of ['standard', 'reduce', 'override', 'off']) {
            await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: mode === 'standard' ? 'no-preference' : 'reduce' }] });
            if (mode === 'override' || mode === 'off') {
                for (const control of ['#btn-settings', '#settings-tab-button-general', '#general-settings-category-canvas',
                    mode === 'override' ? '#setting-panel-motion-follows-system' : '#setting-global-animation-enabled', '#settings-close']) {
                    await click(app, control);
                }
            }
            const enabled = mode === 'standard' || mode === 'override';
            for (const [trigger, selector, close, name, duration] of surfaces) {
                const result = await measure(trigger, selector);
                assert.ok(result.visible, mode + ' opens ' + selector);
                assert.deepEqual(result.animations.filter(([n]) => n !== 'visibility'), enabled ? [[name, duration]] : [], mode + ' ' + selector);
                if (selector === '#prompt-agent-panel') {
                    const menu = await measure('#prompt-agent-resize-toggle', '#prompt-agent-resize-controls');
                    assert.ok(menu.visible);
                    assert.deepEqual(menu.animations, enabled ? [['surface-appear', 140]] : [], mode + ' Agent submenu');
                    await click(app, '#prompt-agent-resize-toggle');
                }
                await click(app, close);
                if (name === 'translate') {
                    await app.waitFor('document.querySelector(' + JSON.stringify(selector) + ').getAnimations().length === 0');
                }
            }
        }
    });
});
