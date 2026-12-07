import test from 'node:test';
import assert from 'node:assert/strict';
import { NODE_CONFIGS } from '../js/nodes/registry.js';
import { isImageFirstCardNode } from '../js/nodes/image-first-presentation.js';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { configuration, openParameters, key } from './helpers/image-first-integrated-fixture.mjs';

const types = Object.keys(NODE_CONFIGS);
const id = type => 'sample-' + type;
const nodes = types.map(type => ({
    id: id(type), type, x: 130, y: 64,
    params: [{ key: 'seed', value: '42' }],
    text: '示例文本', prompt: '保留色调', providerId: 'p',
    apiConfigId: type === 'TextChat' ? 'chat' : type === 'VideoGenerate' ? 'video' : 'image'
}));
const session = { ...configuration, nodes, connections: [], autoCheckUpdatesOnLoad: false };

test('every registered node uses the shared parameter surface at its normal entry point', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await app.evaluate(`window.parameterEntrances = [];
            const animateSurface = Element.prototype.animate;
            Element.prototype.animate = function (...args) {
                const animation = animateSurface.apply(this, args);
                if (this.id === 'image-parameter-panel') window.parameterEntrances.push(this.dataset.nodeType);
                return animation;
            }`);
        for (const type of types) {
            await app.evaluate(`document.querySelector('#image-parameter-panel:not([hidden]) [data-parameter-action=close]')?.click()`);
            const nodeId = id(type);
            const floating = isImageFirstCardNode(type) || type === 'TextChat';
            if (floating) await openParameters(app, nodeId);
            else await app.evaluate(`document.getElementById('${nodeId}').click()`);
            const selector = floating ? '#image-parameter-panel' : '#' + nodeId + ' .node-body';
            const result = await app.evaluate(`(() => {
                const root = document.querySelector('${selector}');
                const style = getComputedStyle(root);
                return {
                    visible: root.checkVisibility(),
                    height: style.getPropertyValue('--parameter-field-height').trim(),
                    fields: [...root.querySelectorAll('select:not(.node-select-native)')].filter(s => s.checkVisibility()).map(s => getComputedStyle(s).appearance),
                    stray: !${floating} && !document.querySelector('#image-parameter-panel').hidden && document.querySelector('#image-parameter-panel').dataset.nodeId === '${nodeId}'
                };
            })()`);
            assert.equal(result.height, '32px', type);
            assert.ok(result.visible && !result.stray, type);
            const ordinary = floating && !['ProductRetouch', 'ECommerceImageSet'].includes(type);
            assert.equal(await app.evaluate('window.parameterEntrances.splice(0).join()'), ordinary ? type : '', type + ' entry');
            assert.ok(result.fields.every(appearance => appearance === 'base-select'), type + ' visible pickers');
            if (['ImageGenerate', 'TextChat', 'VideoGenerate'].includes(type)) {
                const prompt = await app.evaluate(`(() => {
                    const s = getComputedStyle(document.getElementById('${nodeId}-prompt'));
                    return [s.backgroundColor, s.borderTopColor, s.fontSize, s.paddingInlineStart];
                })()`);
                assert.deepEqual(prompt, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', '15px', '0px'], type + ' prompt');
            }
        }
    });
});

test('floating, docked and inline editors restore the original disabled state of their own controls', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        for (const [type, selector] of [
            ['ImageGenerate', '#image-parameter-panel footer input[type=number]'],
            ['ProductRetouch', '#image-parameter-panel select[data-retouch-field=lighting]'],
            ['VideoGenerate', '#sample-VideoGenerate-generation-count']
        ]) {
            if (type === 'VideoGenerate') await app.evaluate("document.getElementById('sample-VideoGenerate').click()");
            else await openParameters(app, id(type));
            const states = await app.evaluate(`(async () => {
                const { state } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
                const { setNodeRunningLock } = await import('/js/nodes/node-controls.js');
                const node = state.nodes.get(${JSON.stringify(id(type))});
                const control = document.querySelector(${JSON.stringify(selector)});
                const original = control.disabled;
                const observed = [];
                for (const disabled of [false, true]) {
                    control.disabled = disabled;
                    setNodeRunningLock(node, true);
                    setNodeRunningLock(node, true);
                    observed.push(control.disabled);
                    setNodeRunningLock(node, false);
                    observed.push(control.disabled);
                }
                control.disabled = original;
                return observed;
            })()`);
            assert.deepEqual(states, [true, false, true, true], type);
        }
    });
});

test('inline, floating and docked selectors share seven theme palettes, sizing and keyboard operation', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.evaluate(`document.head.appendChild(document.createElement('style')).textContent = '*, *::before, *::after { transition-duration: 0s !important; }'`);
        const look = selector => app.evaluate(`(() => {
            const e = document.querySelector(${JSON.stringify(selector)}), s = getComputedStyle(e);
            return [s.backgroundColor, s.color, s.borderRadius, s.height, s.fontSize, s.fontWeight];
        })()`);
        const video = '#sample-VideoGenerate-apiconfig + .node-select .node-select-trigger';
        const chat = '#sample-TextChat-apiconfig + .node-select .node-select-trigger';
        const retouch = '#image-parameter-panel select[data-retouch-field=lighting]';
        const colors = new Set();
        const themes = await app.evaluate("Array.from(document.querySelectorAll('.theme-menu-item[data-theme-id]'), item => item.dataset.themeId)");
        assert.ok(themes.length >= 7);
        for (const theme of themes) {
            await app.evaluate(`document.querySelector('.theme-menu-item[data-theme-id="${theme}"]').click()`);
            await openParameters(app, id('TextChat'), 'model');
            const expected = await look(chat);
            colors.add(expected[0]);
            assert.equal(expected[2], '6px', theme);
            assert.equal(expected[3], '32px', theme);
            assert.deepEqual(await look(video), expected, theme + ' inline');
            await openParameters(app, id('ProductRetouch'));
            assert.deepEqual(await look(retouch), expected, theme + ' dock');
        }
        assert.ok(colors.size >= 5);
        await app.evaluate(`document.getElementById('sample-VideoGenerate').click(); const b=document.querySelector('${video}'); for(const d of b.closest('.node-body').querySelectorAll('details')) if(d.contains(b))d.open=true; b.focus()`);
        await key(app, 'ArrowDown');
        assert.ok(await app.evaluate("document.activeElement.matches('.node-select-panel:popover-open [role=menuitemradio]')"));
        await key(app, 'Escape');
        assert.ok(await app.evaluate(`document.activeElement === document.querySelector('${video}')`));
    });
});

test('the shared floating panel hinges once, yields to interaction and respects reduced motion', async t => {
    const samples = nodes.filter(node => ['ImageGenerate', 'TextChat', 'ProductRetouch'].includes(node.type));
    await withAppBrowser({ ...session, nodes: samples }, async app => {
        const panel = "document.getElementById('image-parameter-panel')";
        const animation = panel + ".getAnimations().find(a => a.id === 'node-parameter-entrance')";
        const click = type => "document.getElementById('sample-" + type + "').click()";
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await app.send('Performance.enable');
        let layers = [];
        const unsubscribe = app.onProtocolEvent(event => {
            if (event.method === 'LayerTree.layerTreeDidChange') layers = event.params.layers || [];
        });
        await app.send('LayerTree.enable');
        const { root } = await app.send('DOM.getDocument');
        const { nodeId } = await app.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#image-parameter-panel' });
        const { node } = await app.send('DOM.describeNode', { nodeId });
        const layoutCount = async () => (await app.send('Performance.getMetrics')).metrics.find(m => m.name === 'LayoutCount').value;
        const params = await app.evaluate(`(() => {
            ${click('ImageGenerate')};
            const a = ${animation};
            // Keep the real animation active while the browser protocol samples its layer.
            a.playbackRate = .02;
            return [a.effect.getTiming().duration, a.effect.getKeyframes()[0].transform];
        })()`);
        assert.equal(params[0], 160);
        assert.match(params[1], /rotateX\(-6deg\)/);
        await app.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
        const before = await layoutCount();
        await app.evaluate('new Promise(r => { let n=0; function frame(){ if (++n===5) r(); else requestAnimationFrame(frame); } requestAnimationFrame(frame); })');
        const layouts = await layoutCount() - before;
        t.diagnostic('additional layouts across five entrance frames: ' + layouts);
        assert.ok(layouts <= 1, 'no per-frame layout loop');
        const panelLayers = layers.filter(item => item.backendNodeId === node.backendNodeId);
        const reasons = await Promise.all(panelLayers.map(({ layerId }) => app.send('LayerTree.compositingReasons', { layerId })));
        assert.match(reasons.flatMap(result => result.compositingReasons).join(' '), /transform/i);
        unsubscribe();
        await app.send('LayerTree.disable');
        await app.evaluate(`${panel}.querySelector('[data-parameter-group-toggle=size]').click()`);
        assert.ok(await app.evaluate(`!${animation} && !!${panel}.querySelector(':popover-open')`));
        for (const group of ['model', 'more', 'size']) {
            const result = await app.evaluate(`(() => {
                const panel = ${panel};
                panel.querySelector('[data-parameter-group-toggle="${group}"]').click();
                const popup = panel.querySelector('.image-parameter-settings-popup:popover-open');
                const active = popup.getAnimations().filter(a => a.id === 'node-parameter-menu-entrance');
                return [active.length, active[0]?.effect.getTiming().duration, popup.contains(document.activeElement)];
            })()`);
            assert.deepEqual(result, [1, 140, true], group);
        }
        await key(app, 'Escape');
        assert.ok(await app.evaluate(`!${panel}.querySelector(':popover-open') && document.activeElement.dataset.parameterGroupToggle === 'size'`));
        await app.evaluate(click('TextChat'));
        assert.ok(await app.evaluate(`${panel}.dataset.nodeType === 'TextChat' && !${animation}`));
        await app.evaluate(click('ProductRetouch'));
        assert.ok(await app.evaluate(`${panel}.dataset.mode === 'docked' && !${animation}`));
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        await app.evaluate(`${panel}.querySelector('[data-parameter-action=close]').click()`);
        assert.ok(await app.evaluate(`${panel}.hidden`));
        await app.evaluate(click('ImageGenerate'));
        assert.ok(await app.evaluate(`!${panel}.hidden && !${animation}`));
        assert.ok(await app.evaluate(`(() => {
            ${panel}.querySelector('[data-parameter-group-toggle=size]').click();
            const popup = ${panel}.querySelector('.image-parameter-settings-popup:popover-open');
            return popup && !popup.getAnimations().some(a => a.id === 'node-parameter-menu-entrance');
        })()`), 'reduced motion shows the submenu immediately');
        await key(app, 'Escape');
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await app.evaluate(`document.documentElement.classList.add('animations-disabled'); ${panel}.querySelector('[data-parameter-action=close]').click(); ${click('ImageGenerate')}`);
        assert.ok(await app.evaluate(`!${panel}.hidden && !${animation}`), 'the app animation switch disables entry');
        await app.evaluate("document.documentElement.classList.remove('animations-disabled')");
        await app.evaluate(`${panel}.querySelector('[data-parameter-action=close]').click(); ${click('ImageGenerate')}`);
        await app.waitFor(`!${animation} && getComputedStyle(${panel}).transform === 'none'`);
    });
});

test('canvas settings show the live system preference and remember the panel override', async () => {
    await withAppBrowser({ ...session, nodes: nodes.filter(n => n.type === 'ImageGenerate') }, async app => {
        const settings = () => app.evaluate("document.getElementById('btn-settings').click(); document.getElementById('settings-tab-button-general').click(); document.getElementById('general-settings-category-canvas').click()");
        const emulate = value => app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
        const toggle = "document.getElementById('setting-panel-motion-follows-system')";
        await settings();
        await emulate('no-preference');
        await app.waitFor("document.querySelector('#panel-system-motion-status .system-motion-standard').checkVisibility()");
        assert.ok(await app.evaluate(toggle + '.checked'));
        await emulate('reduce');
        await app.waitFor("document.querySelector('#panel-system-motion-status .system-motion-reduced').checkVisibility() && !document.querySelector('#panel-system-motion-status .system-motion-standard').checkVisibility()");
        await app.evaluate(toggle + '.click()');
        await reloadAppBrowser(app);
        await settings();
        assert.equal(await app.evaluate(toggle + '.checked'), false);
        await key(app, 'Escape');
        const plays = () => app.evaluate(`(() => {
            document.getElementById('sample-ImageGenerate').click();
            return document.getElementById('image-parameter-panel').getAnimations().some(a => a.id === 'node-parameter-entrance');
        })()`);
        assert.ok(await plays(), 'explicit override plays even when the system requests reduced motion');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        await settings();
        await app.evaluate("document.getElementById('setting-global-animation-enabled').click()");
        await key(app, 'Escape');
        assert.equal(await plays(), false, 'the app master switch still wins');
    });
});

test('all grouped menus enter in both panel sizes and both kinds of field picker follow motion preferences', async () => {
    await withAppBrowser(session, async app => {
        const emulate = value => app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
        await emulate('no-preference');
        const shortcut = await app.evaluate(`(() => {
            document.querySelector('#sample-ImageResize .image-first-summary button').click();
            const p = document.querySelector('#image-parameter-panel');
            return [p.dataset.nodeType, p.getAnimations().map(a => a.id), p.querySelector('[data-parameter-group=input]').hidden];
        })()`);
        assert.deepEqual(shortcut, ['ImageResize', ['node-parameter-entrance'], false], 'direct group shortcut');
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
