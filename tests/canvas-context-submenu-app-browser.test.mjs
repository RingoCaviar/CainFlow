import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';

function mouse(app, type, point, options = {}) {
    return app.send('Input.dispatchMouseEvent', { type, ...point, ...options });
}

function center(app, selector) {
    return app.evaluate(`(() => {
        const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
}

async function clickAt(app, point, button = 'left') {
    await mouse(app, 'mousePressed', point, { button, buttons: button === 'left' ? 1 : 2, clickCount: 1 });
    await mouse(app, 'mouseReleased', point, { button, buttons: 0, clickCount: 1 });
}

async function openMenu(app, point) {
    await clickAt(app, point, 'right');
    await app.waitFor("document.getElementById('context-menu').checkVisibility() && !document.getElementById('context-menu').getAnimations().length");
}

async function press(app, key, windowsVirtualKeyCode, modifiers = 0) {
    const options = { key, code: key, windowsVirtualKeyCode, modifiers };
    await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...options });
    await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...options });
}

test('canvas menu only activates an action after a completed primary click', { timeout: 30000 }, async () => {
    const nodes = [{ id: 'delete-target', type: 'ImageImport', x: 100, y: 180 }];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes, connections: [] }, async app => {
        await openMenu(app, await center(app, '#delete-target'));
        const action = await center(app, '#context-menu-delete-nodes');
        const nodeExists = () => app.evaluate("!!document.getElementById('delete-target')");

        await clickAt(app, action, 'right');
        assert.equal(await nodeExists(), true, 'a secondary click does not delete');

        await mouse(app, 'mousePressed', action, { button: 'left', buttons: 1, clickCount: 1 });
        assert.equal(await nodeExists(), true, 'pressing the primary button does not delete yet');
        const away = { x: 90, y: 660 };
        await mouse(app, 'mouseMoved', away, { button: 'left', buttons: 1 });
        await mouse(app, 'mouseReleased', away, { button: 'left', clickCount: 1 });
        assert.equal(await nodeExists(), true, 'release outside the action cancels it');

        await openMenu(app, await center(app, '#delete-target'));
        await clickAt(app, await center(app, '#context-menu-delete-nodes'));
        await app.waitFor("!document.getElementById('delete-target')");
    });
});

test('hovering across canvas context menu categories switches submenus without clicking', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const canvasPoint = { x: 240, y: 180 };
        assert.ok(await app.evaluate("document.elementFromPoint(240, 180).closest('#canvas-container')"));
        await openMenu(app, canvasPoint);

        for (const category of ['image', 'video', 'color', 'text', 'control']) {
            const id = `context-menu-${category}-nodes`;
            await mouse(app, 'mouseMoved', await center(app, `[data-submenu-target="${id}"]`));
            const visibleSubmenus = await app.evaluate("[...document.querySelectorAll('[data-context-submenu]:not(.hidden)')].map(menu => menu.id)");
            assert.deepEqual(visibleSubmenus, [id], `hovering over ${category} opens its submenu`);
        }

        const style = '#context-menu-control-nodes [data-type="VisualStyle"]';
        await app.waitFor("!document.getElementById('context-menu-control-nodes').getAnimations().length");
        const stylePoint = await center(app, style);
        await mouse(app, 'mouseMoved', stylePoint);
        await clickAt(app, stylePoint);
        await app.waitFor("document.querySelector('#nodes-layer > .node') && document.getElementById('context-menu').classList.contains('hidden')");
    });
});

test('canvas menu supports keyboard actions and returns focus through nested menus', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const canvasPoint = { x: 240, y: 180 };
        const focus = () => app.evaluate("document.activeElement.id");
        const control = () => app.evaluate("document.activeElement.getAttribute('aria-controls')");
        await clickAt(app, canvasPoint);
        assert.equal(await focus(), 'canvas-container');

        await press(app, 'F10', 121, 8);
        assert.equal(await app.evaluate("!!document.querySelector('#context-menu[role=menu]')?.checkVisibility()"), true);
        await press(app, 'End', 35);
        assert.equal(await control(), 'context-menu-control-nodes');
        await press(app, 'ArrowRight', 39);
        assert.equal(await app.evaluate("document.activeElement.dataset.type"), 'VisualStyle');
        await press(app, 'Escape', 27);
        assert.equal(await control(), 'context-menu-control-nodes');
        await press(app, 'Escape', 27);
        assert.equal(await focus(), 'canvas-container');

        await press(app, 'ContextMenu', 93);
        assert.equal(await app.evaluate("document.getElementById('context-menu').checkVisibility()"), true);
        await press(app, 'Tab', 9);
        assert.equal(await app.evaluate("document.getElementById('context-menu').checkVisibility()"), false);

        await openMenu(app, canvasPoint);
        await press(app, 'End', 35);
        assert.equal(await control(), 'context-menu-control-nodes');
        await press(app, 'Enter', 13);
        assert.equal(await app.evaluate("document.activeElement.dataset.type"), 'VisualStyle');
        await press(app, 'ArrowLeft', 37);
        assert.equal(await control(), 'context-menu-control-nodes');
        await press(app, 'Enter', 13);
        await press(app, 'Enter', 13);
        await app.waitFor("document.querySelector('#nodes-layer > .node') && document.getElementById('context-menu').classList.contains('hidden')");
    });
});

test('diagonal movement reaches the selected submenu on both sides of the canvas menu', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        for (const [side, canvasPoint] of [['right', { x: 340, y: 180 }], ['left', { x: 1000, y: 180 }]]) {
            await openMenu(app, canvasPoint);
            const from = await center(app, '[data-submenu-target="context-menu-image-nodes"]');
            await mouse(app, 'mouseMoved', from);
            await app.waitFor("document.getElementById('context-menu-image-nodes').checkVisibility() && !document.getElementById('context-menu-image-nodes').getAnimations().length");
            const to = await center(app, '#context-menu-image-nodes [data-type=ImageResize]');
            assert.equal(to.x > from.x ? 'right' : 'left', side);
            for (let step = 1; step <= 12; step++) {
                await mouse(app, 'mouseMoved', {
                    x: from.x + (to.x - from.x) * step / 12,
                    y: from.y + (to.y - from.y) * step / 12
                });
            }
            assert.equal(await app.evaluate(`document.elementFromPoint(${to.x}, ${to.y})?.closest('[data-type=ImageResize]')?.dataset.type`),
                'ImageResize', `the ${side} submenu remains reachable along the diagonal`);
            await press(app, 'Escape', 27);
            await press(app, 'Escape', 27);
        }
    });
});
