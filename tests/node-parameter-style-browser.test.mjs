import test from 'node:test';
import assert from 'node:assert/strict';
import { NODE_CONFIGS } from '../js/nodes/registry.js';
import { isImageFirstCardNode } from '../js/nodes/image-first-presentation.js';
import { withAppBrowser } from './helpers/app-browser.mjs';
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
        for (const type of types) {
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
