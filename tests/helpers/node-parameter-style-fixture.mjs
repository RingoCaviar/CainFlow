import { NODE_CONFIGS } from '../../js/nodes/registry.js';
import { configuration, openParameters, key } from './image-first-integrated-fixture.mjs';
import { withAppBrowser } from './app-browser.mjs';
import assert from 'node:assert/strict';

export const types = Object.keys(NODE_CONFIGS);
export const id = type => 'sample-' + type;
export const nodes = types.map(type => ({
    id: id(type), type, x: 130, y: 64,
    params: [{ key: 'seed', value: '42' }],
    text: '示例文本', prompt: '保留色调', providerId: 'p',
    apiConfigId: type === 'TextChat' ? 'chat' : type === 'VideoGenerate' ? 'video' : 'image'
}));
export const session = { ...configuration, nodes, connections: [], autoCheckUpdatesOnLoad: false };

export async function checkSelectorStyles(allThemes) {
    await withAppBrowser(session, async app => {
        await app.evaluate(`document.head.appendChild(document.createElement('style')).textContent = '*, *::before, *::after { transition-duration: 0s !important; }'`);
        const look = selector => app.evaluate(`(() => {
            const e = document.querySelector(${JSON.stringify(selector)}), s = getComputedStyle(e);
            return [s.backgroundColor, s.color, s.borderRadius, s.height, s.fontSize, s.fontWeight];
        })()`);
        const duration = '#sample-VideoGenerate-param-duration + .node-select .node-select-trigger';
        const retouch = '#image-parameter-panel select[data-retouch-field=lighting]';
        const colors = new Set();
        const themes = await app.evaluate("Array.from(document.querySelectorAll('.theme-menu-item[data-theme-id]'), item => item.dataset.themeId)");
        assert.ok(themes.length >= 7);
        for (const theme of (allThemes ? themes : themes.slice(0, 1))) {
            await app.evaluate(`document.querySelector('.theme-menu-item[data-theme-id="${theme}"]').click()`);
            await openParameters(app, id('VideoGenerate'), 'size');
            const expected = await look(duration);
            colors.add(expected[0]);
            assert.equal(expected[2], '6px', theme);
            assert.equal(expected[3], '32px', theme);
            await openParameters(app, id('ProductRetouch'));
            assert.deepEqual(await look(retouch), expected, theme + ' floating');
        }
        if (allThemes) assert.ok(colors.size >= 5);
        await app.evaluate("document.querySelector('#image-parameter-panel:not([hidden]) [data-parameter-action=close]')?.click()");
        await openParameters(app, id('VideoGenerate'), 'size');
        await app.evaluate(`document.querySelector('${duration}').focus()`);
        await key(app, 'ArrowDown');
        assert.ok(await app.evaluate("document.activeElement.matches('.node-select-panel:popover-open [role=menuitemradio]')"));
        await key(app, 'Escape');
        assert.ok(await app.evaluate(`document.activeElement === document.querySelector('${duration}')`));
    });
}
