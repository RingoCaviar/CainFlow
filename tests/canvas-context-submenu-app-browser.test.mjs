import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('hovering across canvas context menu categories switches submenus without clicking', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const mouse = (type, point, options) => app.send('Input.dispatchMouseEvent', { type, ...point, ...options });
        const center = selector => app.evaluate(`(() => {
            const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`);
        const canvasPoint = { x: 240, y: 180 };
        assert.ok(await app.evaluate("document.elementFromPoint(240, 180).closest('#canvas-container')"));
        await mouse('mousePressed', canvasPoint, { button: 'right', buttons: 2, clickCount: 1 });
        await mouse('mouseReleased', canvasPoint, { button: 'right', buttons: 0, clickCount: 1 });
        await app.waitFor("document.getElementById('context-menu').checkVisibility() && !document.getElementById('context-menu').getAnimations().length");

        for (const category of ['image', 'video', 'color', 'text', 'control']) {
            const id = `context-menu-${category}-nodes`;
            await mouse('mouseMoved', await center(`[data-submenu-target="${id}"]`));
            const visibleSubmenus = await app.evaluate("[...document.querySelectorAll('[data-context-submenu]:not(.hidden)')].map(menu => menu.id)");
            assert.deepEqual(visibleSubmenus, [id], `hovering over ${category} opens its submenu`);
        }

        const style = '#context-menu-control-nodes [data-type="VisualStyle"]';
        await app.waitFor("!document.getElementById('context-menu-control-nodes').getAnimations().length");
        const stylePoint = await center(style);
        await mouse('mouseMoved', stylePoint);
        await mouse('mousePressed', stylePoint, { button: 'left', buttons: 1, clickCount: 1 });
        await mouse('mouseReleased', stylePoint, { button: 'left', buttons: 0, clickCount: 1 });
        await app.waitFor("document.querySelector('#nodes-layer > .node') && document.getElementById('context-menu').classList.contains('hidden')");
    });
});
