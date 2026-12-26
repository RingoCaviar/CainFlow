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

test('a closing model menu releases input immediately and a fast reopen replaces the departing list', async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await click(app, '#btn-prompt-agent');
        await click(app, '#prompt-agent-model-settings-toggle');
        await click(app, '#prompt-agent-model + button');
        await app.waitFor("document.getElementById('prompt-agent-model-menu')?.getAnimations().length === 0");
        const result = await app.evaluate(`(() => {
            const trigger = document.querySelector('#prompt-agent-model + button');
            const oldMenu = document.getElementById('prompt-agent-model-menu');
            trigger.click();
            const exit = oldMenu.getAnimations().find(animation => animation.transitionProperty === 'opacity');
            const closing = oldMenu.inert && trigger.getAttribute('aria-expanded') === 'false';
            const duration = exit?.effect.getTiming().duration;
            trigger.click();
            const reopened = document.getElementById('prompt-agent-model-menu');
            return [closing, duration, !oldMenu.isConnected, reopened !== oldMenu && reopened.contains(document.activeElement)];
        })()`);
        assert.deepEqual(result, [true, 110, true, true]);
    });
});

function switchContent(trigger, selector) {
    const transferButtons = [...document.querySelectorAll('.settings-transfer-actions button')];
    const before = transferButtons.map(button => button.getBoundingClientRect());
    document.querySelector(trigger).click();
    const pane = document.querySelector(selector);
    const slide = pane.getAnimations().find(animation => animation.transitionProperty === 'translate');
    return {
        from: slide?.effect.getKeyframes()[0].translate ?? null,
        visible: pane.checkVisibility(),
        active: document.querySelectorAll('#settings-body > .settings-tab-pane:not([hidden])').length,
        fixedFooter: transferButtons.length === 2 && transferButtons.every((button, index) => {
            const rect = button.getBoundingClientRect();
            return Math.abs(rect.left - before[index].left) < 1 && Math.abs(rect.top - before[index].top) < 1;
        })
    };
}

test('settings navigation follows tab and provider order while refresh and re-selection stay still', async () => {
    const second = { id: 'q', name: '第二供应商', endpoint: 'https://second.invalid' };
    await withAppBrowser({ ...session, providers: [...session.providers, second] }, async app => {
        for (const [width, reduced] of [[1100, false], [390, true]]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 760, deviceScaleFactor: 1, mobile: false });
            await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] });
            await click(app, '#btn-settings');
            for (const [trigger, selector, start] of [
                ['#settings-tab-button-proxy', '#settings-tab-proxy', '14px'],
                ['#settings-tab-button-general', '#settings-tab-general', '-14px'],
                ['#general-settings-category-advanced', '#general-settings-pane-advanced', '14px'],
                ['#general-settings-category-canvas', '#general-settings-pane-canvas', '-14px'],
                ['#settings-tab-button-api', '#settings-tab-api', '-14px'],
                ['[data-provider-id="q"].provider-config-card', '.provider-detail', '0px 8px'],
                ['[data-provider-id="p"].provider-config-card', '.provider-detail', '0px -8px']
            ]) {
                const result = await app.evaluate('(' + switchContent + ')(' + JSON.stringify(trigger) + ',' + JSON.stringify(selector) + ')');
                assert.deepEqual(result, { from: reduced ? null : start, visible: true, active: 1, fixedFooter: true }, trigger);
            }
            await app.waitFor("document.querySelector('.provider-detail').getAnimations().length === 0");
            assert.ok(await app.evaluate(`(() => {
                const selected = document.querySelector('.provider-config-card[aria-current=true]');
                const field = document.querySelector('#provider-connection input');
                selected.focus();
                selected.click();
                return document.activeElement === selected && field === document.querySelector('#provider-connection input')
                    && !document.querySelector('.provider-detail').getAnimations().length;
            })()`));
            await click(app, '#settings-close');
            await app.waitFor("getComputedStyle(document.querySelector('#settings-modal')).display === 'none'");
        }
    });
});

test('closing settings releases focus and keeps the page painted, and reopening interrupts the exit', async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        const toastAnchor = () => app.evaluate(`(() => {
            const { right, bottom } = document.getElementById('toast-container').getBoundingClientRect();
            return { right, bottom };
        })()`);
        const canvasAnchor = await toastAnchor();
        await app.evaluate(`(() => {
            const trigger = document.getElementById('btn-settings');
            trigger.focus();
            trigger.click();
        })()`);
        assert.deepEqual(await toastAnchor(), canvasAnchor);
        await app.waitFor("document.querySelector('#settings-modal').getAnimations().length === 0");
        assert.deepEqual(await toastAnchor(), canvasAnchor, 'opening settings preserves the notification anchor');
        const frame = await app.evaluate(`(() => {
            const modal = document.querySelector('#settings-modal');
            document.querySelector('#settings-close').click();
            const exit = modal.getAnimations().find(animation => animation.transitionProperty === 'opacity');
            exit.pause();
            exit.currentTime = exit.effect.getTiming().duration / 2;
            const toast = document.getElementById('toast-container');
            return { opacity: Number(getComputedStyle(modal).opacity), inert: modal.inert,
                toastAboveSheet: Number(getComputedStyle(toast).zIndex) > Number(getComputedStyle(modal).zIndex),
                formPainted: modal.querySelector('.provider-connection-card').getBoundingClientRect().height > 0 };
        })()`);
        assert.ok(frame.opacity > 0 && frame.opacity < 1 && frame.inert && frame.formPainted && frame.toastAboveSheet);
        assert.deepEqual(await toastAnchor(), canvasAnchor, 'the anchor stays fixed during the exit');
        await app.waitFor("document.activeElement.id === 'btn-settings'");
        await click(app, '#btn-settings');
        await app.waitFor("getComputedStyle(document.querySelector('#settings-modal')).opacity === '1'");
        assert.ok(await app.evaluate("!document.querySelector('#settings-modal').inert && document.querySelector('#settings-tab-button-api').getAttribute('aria-selected') === 'true'"));
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await app.waitFor("getComputedStyle(document.querySelector('#settings-modal')).display === 'none' && document.activeElement.id === 'btn-settings'");
    });
});

test('theme and More share the same motion and keep the toolbar shadow in every theme', async () => {
    await withAppBrowser({ ...session, toolbarPinned: true }, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        const results = await app.evaluate(`(async () => {
            const toolbar = document.getElementById('toolbar');
            const themeButton = document.getElementById('btn-theme-toggle');
            const themeMenu = document.getElementById('theme-menu');
            const more = document.getElementById('toolbar-workflow-more');
            async function settle(...elements) {
                await new Promise(requestAnimationFrame);
                for (const el of elements) for (const transition of el.getAnimations()) {
                    if (transition instanceof CSSTransition) transition.finish();
                }
            }
            async function sample(button, menu) {
                const transitions = () => menu.getAnimations().filter(a => a.transitionProperty === 'transform' || a.transitionProperty === 'opacity');
                button.click();
                const motion = transitions().map(a => [a.transitionProperty, a.effect.getTiming().duration, a.effect.getKeyframes()[0].easing,
                    a.effect.getKeyframes()[0][a.transitionProperty]]);
                await settle(toolbar, menu);
                const shadow = getComputedStyle(toolbar).boxShadow;
                button.click();
                const exit = transitions().map(a => [a.transitionProperty, a.effect.getTiming().duration, a.effect.getKeyframes()[0].easing]);
                await settle(toolbar, menu);
                return { motion, exit, shadow };
            }
            const results = [];
            const ids = [...themeMenu.querySelectorAll('[data-theme-id]')].map(option => option.dataset.themeId);
            for (const id of ids) {
                themeButton.click();
                themeMenu.querySelector('[data-theme-id="' + id + '"]').click();
                await settle(toolbar, themeMenu);
                const resting = getComputedStyle(toolbar).boxShadow;
                const theme = await sample(themeButton, themeMenu);
                const actions = await sample(more.querySelector('summary'), more.querySelector('.toolbar-more-menu'));
                results.push({ id, resting, theme, actions });
            }
            return results;
        })()`);
        assert.ok(results.some(({ id }) => id === 'paper') && results.length >= 7);
        for (const { id, resting, theme, actions } of results) {
            assert.equal(theme.shadow, resting, id + ' theme picker');
            assert.equal(actions.shadow, resting, id + ' More');
            assert.equal(theme.motion.length, 2, id + ' unfold and fade');
            assert.deepEqual(actions.motion, theme.motion, id + ' menu choreography');
            assert.deepEqual(theme.exit.map(step => step[1]), [110, 110], id + ' dismissal');
            assert.deepEqual(actions.exit, theme.exit, id + ' shared dismissal');
        }
        for (const [selector, expected] of [['#toolbar-workflow-more summary', 'more'], ['#btn-theme-toggle', 'theme'], ['#toolbar-workflow-more summary', 'more']]) {
            const point = await app.evaluate(`(() => {
                const r = document.querySelector('${selector}').getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })()`);
            await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
            await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
            await app.waitFor(`document.getElementById('toolbar-workflow-more').open === ${expected === 'more'} &&
                document.getElementById('btn-theme-toggle').getAttribute('aria-expanded') === '${expected === 'theme'}'`);
        }
    });
});

test('native canvas menus unfold from their anchored edge and remain painted while closing', async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await click(app, '#btn-toggle-workflow');
        for (const [details, menu, upwards] of [
            ['#workflow-header-more', '.workflow-header-menu', false],
            ['#toolbar-workflow-more', '.toolbar-more-menu', false],
            ['.canvas-zoom-menu', '.canvas-zoom-options', true]
        ]) {
            const result = await app.evaluate(`(async () => {
                const details = document.querySelector('${details}'), menu = details.querySelector('${menu}');
                details.querySelector('summary').click();
                const entry = menu.getAnimations().find(animation => animation.transitionProperty === 'transform');
                const y = new DOMMatrix(getComputedStyle(menu).transform).m42;
                const origin = parseFloat(getComputedStyle(menu).transformOrigin.split(' ')[1]);
                await entry.finished;
                details.querySelector('summary').click();
                const exit = menu.getAnimations().find(animation => animation.transitionProperty === 'opacity');
                exit.pause();
                exit.currentTime = exit.effect.getTiming().duration / 2;
                const frame = { y, origin, height: menu.offsetHeight, opacity: Number(getComputedStyle(menu).opacity),
                    closed: !details.open, pointer: getComputedStyle(menu).pointerEvents };
                exit.finish();
                return frame;
            })()`);
            assert.equal(Math.sign(result.y), upwards ? 1 : -1, menu);
            assert.ok(Math.abs(result.origin - (upwards ? result.height : 0)) <= 1, menu);
            assert.ok(result.closed && result.pointer === 'none' && result.opacity > 0 && result.opacity < 1, menu);
        }
    });
});

test('the zoom menu clears notifications using its resting edge and holds that space until dismissal', async () => {
    await withAppBrowser(session, async app => {
        for (const preference of ['no-preference', 'reduce']) {
            await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: preference }] });
            const result = await app.evaluate(`(async () => {
                const zoom = document.querySelector('.canvas-zoom-menu');
                const menu = zoom.querySelector('.canvas-zoom-options');
                const toast = document.getElementById('toast-container');
                const bottom = () => toast.getBoundingClientRect().bottom;
                const canvas = bottom();
                zoom.open = true;
                await new Promise(requestAnimationFrame);
                await Promise.all([...menu.getAnimations(), ...toast.getAnimations()].map(animation => animation.finished));
                const raised = bottom();
                const gap = menu.getBoundingClientRect().top - raised;
                zoom.open = false;
                await new Promise(requestAnimationFrame);
                const dismiss = menu.getAnimations().find(animation => animation.transitionProperty === 'opacity');
                const returning = toast.getAnimations().find(animation => animation.transitionProperty === 'translate');
                if (dismiss && returning) {
                    const halfway = dismiss.effect.getTiming().duration / 2;
                    for (const animation of [dismiss, returning]) {
                        animation.pause();
                        animation.currentTime = halfway;
                    }
                }
                const duringClose = bottom();
                for (const animation of [dismiss, returning]) animation?.finish();
                return { gap, canvas, raised, duringClose, settled: bottom() };
            })()`);
            assert.ok(result.canvas > result.raised, preference);
            assert.ok(result.gap >= 11 && result.gap <= 13, `${preference}: ${result.gap}px`);
            assert.equal(result.duringClose, preference === 'reduce' ? result.canvas : result.raised);
            assert.equal(result.settled, result.canvas);
        }
    });
});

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
            ['#btn-prompt-library', '.prompt-library-panel', '#btn-close-prompt-library', 'transform', 160],
            ['#btn-settings', '#settings-modal .modal-panel', '#settings-close', 'clip-path', 160],
            ['#btn-prompt-agent', '#prompt-agent-panel', '#btn-close-prompt-agent', 'opacity', 160],
            ['#btn-theme-toggle', '#theme-menu', '#btn-theme-toggle', ['opacity', 'transform'], 140]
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
            assert.deepEqual(menu.animations, [['opacity', 140], ['transform', 140]], theme + ' theme menu');
            await click(app, '#theme-menu [data-theme-id="' + theme + '"]');
            const settings = await measure('#btn-settings', '#settings-modal .modal-panel');
            assert.deepEqual(settings.animations, [['clip-path', 160]], theme + ' settings');
            await click(app, '#settings-close');
            await app.waitFor("getComputedStyle(document.querySelector('#settings-modal')).display === 'none' && getComputedStyle(document.querySelector('#theme-menu')).display === 'none'");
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
            const notice = await app.evaluate(`(async () => {
                const { registry } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
                const handle = registry.toastControllerApi.showToast('动效检查', 'info', 0);
                const entry = getComputedStyle(handle.element).animationDuration;
                handle.dismiss();
                return [entry, getComputedStyle(handle.element).animationDuration];
            })()`);
            assert.deepEqual(notice, enabled ? ['0.3s', '0.3s'] : ['0s', '0s'], mode + ' notification');
            for (const [trigger, selector, close, name, duration] of surfaces) {
                const result = await measure(trigger, selector);
                assert.ok(result.visible, mode + ' opens ' + selector);
                const expected = [name].flat().map(property => [property, duration]);
                assert.deepEqual(result.animations.filter(([n]) => n !== 'visibility'), enabled ? expected : [], mode + ' ' + selector);
                if (selector === '#prompt-agent-panel') {
                    const menu = await measure('#prompt-agent-resize-toggle', '#prompt-agent-resize-controls');
                    assert.ok(menu.visible);
                    assert.deepEqual(menu.animations, enabled ? [['opacity', 140], ['transform', 140]] : [], mode + ' Agent submenu');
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
                await app.waitFor('document.querySelector(' + JSON.stringify(selector) + ').getAnimations().length === 0');
            }
        }
    });
});
