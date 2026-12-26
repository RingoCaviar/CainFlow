import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/model-browser.mjs';
import { configuration, originals } from './helpers/image-first-integrated-fixture.mjs';

const session = { ...configuration, nodes: [], connections: [], autoCheckUpdatesOnLoad: false };
const click = (app, selector) => app.evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');

test('a second click during the Agent hinge opens one aligned selection surface, including near the viewport bottom', async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 740, deviceScaleFactor: 1, mobile: false });
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await click(app, '#btn-prompt-agent');
        for (const [top, expected] of [[4, 'below'], [650, 'above']]) {
            const result = await app.evaluate(`(() => {
                const panel = document.getElementById('prompt-agent-panel');
                panel.style.cssText = 'position:fixed;top:${top}px;bottom:0;width:340px';
                const toggle = document.getElementById('prompt-agent-model-settings-toggle');
                const group = document.getElementById('prompt-agent-model-settings');
                const field = document.querySelector('#prompt-agent-model + button');
                toggle.click();
                const entrance = group.getAnimations().find(a => a.animationName === 'surface-menu-hinge');
                entrance.pause();
                entrance.currentTime = 0;
                field.click();
                const menu = document.getElementById('prompt-agent-model-menu');
                const edge = getComputedStyle(menu).transformOrigin.split(' ')[1];
                const rect = group.getBoundingClientRect();
                const above = menu.dataset.placement === 'above';
                const alignedTop = above ? group.closest('header').getBoundingClientRect().top - menu.offsetHeight - 4 : rect.top;
                const result = { placement: menu.dataset.placement, aligned: Math.abs(menu.offsetTop - alignedTop) <= 1
                    && Math.abs(menu.offsetLeft - rect.left) <= 1 && Math.abs(menu.offsetWidth - rect.width) <= 1,
                    parentAtRest: getComputedStyle(group).transform === 'none',
                    anchoredEdge: Math.abs(parseFloat(edge) - (above ? menu.offsetHeight : 0)) <= 1,
                    canType: document.activeElement === menu.querySelector('input') };
                toggle.click();
                return result;
            })()`);
            assert.equal(result.placement, expected);
            assert.ok(result.parentAtRest && result.aligned && result.anchoredEdge && result.canType, JSON.stringify(result));
        }
    });
});

function openAndMeasure([trigger, selector]) {
    document.querySelector(selector)?.getBoundingClientRect();
    document.querySelector(trigger).click();
    const surface = document.querySelector(selector);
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
            ['#btn-asset-kit', '#asset-kit-drawer', '#asset-kit-close', 'translate', 160],
            ['#btn-toggle-workflow', '#workflow-sidebar', '#btn-close-workflow', 'opacity', 160],
            ['#btn-toggle-statistics', '#statistics-sidebar', '#btn-close-statistics', 'opacity', 160],
            ['#btn-toggle-cache', '#cache-sidebar', '#btn-close-cache', 'opacity', 160],
            ['#btn-logs', '#log-drawer', '#btn-close-logs', 'translate', 160],
            ['#btn-help', '#help-panel', '#btn-close-help', 'opacity', 160],
            ['#btn-prompt-library', '.prompt-library-panel', '#btn-close-prompt-library', 'surface-appear', 160],
            ['#btn-settings', '#settings-modal .modal-panel', '#settings-close', 'surface-appear', 160],
            ['#btn-prompt-agent', '#prompt-agent-panel', '#btn-close-prompt-agent', 'surface-appear', 160],
            ['#btn-theme-toggle', '#theme-menu', '#btn-theme-toggle', 'surface-appear', 140]
        ];
        const measure = (trigger, selector) => app.evaluate('(' + openAndMeasure + ')(' + JSON.stringify([trigger, selector]) + ')');
        const referenceImages = originals.map((dataUrl, i) => ({ name: `参考图 ${i + 1}`, type: 'image/png', dataUrl }));
        await app.evaluate(`(async () => {
            const { registry } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            registry.promptAgentController.restoreWorkflow({ draft: { referenceImages: ${JSON.stringify(referenceImages)} } });
        })()`);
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
                    const group = await measure('#prompt-agent-model-settings-toggle', '#prompt-agent-model-settings');
                    assert.deepEqual(group.animations, enabled ? [['surface-menu-hinge', 140]] : [], mode + ' model settings');
                    for (const id of ['prompt-agent-model', 'prompt-agent-image-model']) {
                        const options = await measure('#' + id + ' + button', '#' + id + '-menu');
                        assert.deepEqual(options.animations, enabled ? [['surface-menu-hinge', 140]] : [], mode + ' ' + id);
                        await click(app, '#' + id + ' + button');
                    }
                    await click(app, '#prompt-agent-model-settings-toggle');
                    const refs = await measure('#prompt-agent-draft-attachments-toggle', '#prompt-agent-references');
                    assert.ok(refs.visible);
                    assert.deepEqual(refs.animations, enabled ? [['surface-appear', 140]] : [], mode + ' attachment strip');
                    await click(app, '#prompt-agent-draft-attachments-toggle');
                    assert.ok(await app.evaluate("!document.querySelector('#prompt-agent-references').checkVisibility()"));
                }
                await click(app, close);
                if (name === 'translate' || name === 'opacity') {
                    await app.waitFor('document.querySelector(' + JSON.stringify(selector) + ').getAnimations().length === 0');
                }
            }
        }
    });
});
