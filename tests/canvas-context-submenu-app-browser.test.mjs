import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { startRelay } from './fixtures/model-api/relay.mjs';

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

async function withCanvasMenu(graph, task) {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [], ...graph }, async app => {
        // Local development preview captures pointer events on top of the canvas.
        if (await app.evaluate(`!!document.querySelector('script[src*="/live.js?"]')`)) {
            await app.send('Network.setBlockedURLs', { urls: ['http://localhost:*/live.js*'] });
            await reloadAppBrowser(app);
        }
        await task(app);
    });
}

test('canvas menu only activates an action after a completed primary click', { timeout: 30000 }, async () => {
    const nodes = [{ id: 'delete-target', type: 'ImageImport', x: 100, y: 180 }];
    await withCanvasMenu({ nodes }, async app => {
        await openMenu(app, await center(app, '#delete-target'));
        assert.deepEqual(await app.evaluate(`(() => {
            const rows = [...document.querySelectorAll('#context-menu .context-menu-item')].filter(row => row.checkVisibility());
            return rows.filter(row => !row.querySelector('svg') || getComputedStyle(row).fontSize !== '12px'
                || row.offsetHeight > 28).map(row => row.textContent.trim());
        })()`), []);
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

test('an opening workflow sidebar owns the close hit above a node delete action', { timeout: 45000 }, async () => {
    const nodes = [{ id: 'under-close', type: 'ImageGenerate', x: 160, y: 190, prompt: '保留甲' },
        { id: 'other', type: 'ImageGenerate', x: 780, y: 390, prompt: '保留乙' }];
    await withCanvasMenu({ nodes, canvas: { x: 0, y: 0, zoom: 0.78 } }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 938, height: 540, deviceScaleFactor: 1, mobile: false });
        const toggle = "document.getElementById('btn-toggle-workflow').click()";
        const sidebar = "document.getElementById('workflow-sidebar')";
        await app.evaluate(sidebar + ".style.setProperty('--workflow-sidebar-width', '260px')");
        const settle = () => app.evaluate('Promise.all(' + sidebar + '.getAnimations().map(a => a.finished)).then(() => true)');
        const nodeCount = () => app.evaluate("document.querySelectorAll('#nodes-layer > .node').length");
        await app.evaluate(toggle);
        await settle();
        const close = await center(app, '#btn-close-workflow');
        await clickAt(app, close);
        await settle();
        assert.equal(await nodeCount(), 2);

        await clickAt(app, await center(app, '#under-close'));
        await app.waitFor("document.querySelector('#under-close .node-delete').checkVisibility()");
        // Align the card's delete control with the settled close button at this canvas zoom.
        await app.evaluate(`(() => {
            const card = document.getElementById('under-close');
            const { x, y } = ${JSON.stringify(close)};
            const rect = card.getBoundingClientRect();
            const scale = rect.width / card.offsetWidth;
            const target = card.querySelector('.node-delete').getBoundingClientRect();
            card.style.left = parseFloat(card.style.left) + (x - target.left - target.width / 2) / scale + 'px';
            card.style.top = parseFloat(card.style.top) + (y - target.top - target.height / 2) / scale + 'px';
        })()`);
        await mouse(app, 'mouseMoved', close);
        const hit = selector => app.evaluate(`!!document.elementFromPoint(${close.x}, ${close.y})?.closest(${JSON.stringify(selector)})`);
        await app.waitFor(() => hit('#under-close .node-delete'));
        for (const preference of ['no-preference', 'reduce']) {
            await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: preference }] });
            await app.evaluate(`(() => {
                ${toggle};
                // Hold the entry animation so a slow test machine cannot skip the vulnerable interval.
                for (const motion of ${sidebar}.getAnimations()) {
                    motion.pause();
                    motion.currentTime = motion.effect.getTiming().duration * 0.1;
                }
            })()`);
            await clickAt(app, close);
            assert.equal(await nodeCount(), 2, preference + ': closing the sidebar preserves both cards');
            assert.equal(await app.evaluate(sidebar + ".classList.contains('active')"), false, 'the close button received the click');
            assert.ok(await hit('#under-close .node-delete'), 'the canvas gets its hit area back after closing');
            assert.deepEqual(await app.evaluate("['under-close','other'].map(id => document.getElementById(id+'-prompt').value)"),
                ['保留甲', '保留乙']);
        }
    });
});

test('Escape dismisses just one canvas menu level above the workflow sidebar, even when held', { timeout: 30000 }, async t => {
    const { session, calls } = await startRelay(t);
    await withCanvasMenu(session, async app => {
        const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
        const state = () => app.evaluate(`(() => {
            const visible = id => !document.getElementById(id).classList.contains('hidden');
            return {
                submenu: visible('context-menu-image-nodes'),
                menu: visible('context-menu'),
                sidebar: document.getElementById('workflow-sidebar').classList.contains('active'),
                focus: document.activeElement.getAttribute('aria-controls') || document.activeElement.id
            };
        })()`);
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('#workflow-sidebar.active')");
        const canvas = { x: 540, y: 180 };
        await openMenu(app, canvas);
        await mouse(app, 'mouseMoved', await center(app, '[data-submenu-target="context-menu-image-nodes"]'));
        await app.waitFor("document.querySelector('#context-menu-image-nodes').checkVisibility()");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...escape });
        const parent = { submenu: false, menu: true, sidebar: true, focus: 'context-menu-image-nodes' };
        assert.deepEqual(await state(), parent, 'hovered submenu returns to the image category');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...escape, autoRepeat: true });
        assert.deepEqual(await state(), parent, 'holding Escape keeps the parent and sidebar open');
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape });
        await press(app, 'Escape', 27);
        assert.deepEqual(await state(), { submenu: false, menu: false, sidebar: true, focus: 'canvas-container' });
        await press(app, 'Escape', 27);
        assert.deepEqual(await state(), { submenu: false, menu: false, sidebar: false, focus: 'btn-toggle-workflow' });
        assert.deepEqual(calls, []);
    });
});

test('Escape returns from workflow actions to the same row and leaves the sidebar open', { timeout: 30000 }, async t => {
    const { session, calls } = await startRelay(t);
    await withCanvasMenu(session, async app => {
        const visible = selector => app.evaluate(`!!document.querySelector('${selector}:not(.hidden)')?.checkVisibility()`);
        const focused = selector => app.evaluate(`document.activeElement.matches('${selector}')`);
        const escape = () => press(app, 'Escape', 27);
        const summary = '#workflow-header-more summary';
        const action = '.workflow-item[data-name=EscapeSample] .workflow-item-more';
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('#workflow-sidebar.active').getAnimations().length === 0");
        await clickAt(app, await center(app, summary));
        await press(app, 'Tab', 9);
        assert.equal(await focused('#btn-new-workflow-folder'), true);
        await escape();
        assert.equal(await focused(summary), true);
        assert.equal(await visible('#workflow-header-more[open]'), false);
        assert.equal(await visible('#workflow-sidebar.active'), true);

        const toolbar = '#toolbar-workflow-more summary';
        await app.evaluate(`document.querySelector('${toolbar}').focus()`);
        await press(app, 'ArrowDown', 40);
        assert.equal(await focused('#toolbar-workflow-more[open] button'), true);
        await escape();
        assert.equal(await focused(toolbar), true);
        assert.equal(await visible('#toolbar-workflow-more[open]'), false);
        assert.equal(await visible('#workflow-sidebar.active'), true);

        await clickAt(app, await center(app, '#btn-new-workflow'));
        await app.waitFor("document.activeElement.id === 'workflow-name-input'");
        await app.send('Input.insertText', { text: 'EscapeSample' });
        await press(app, 'Enter', 13);
        await app.waitFor("document.getElementById('toolbar-workflow-name').textContent==='EscapeSample'");
        await app.evaluate("if (!document.querySelector('#workflow-sidebar.active')) document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor(`document.querySelector('${action}')?.checkVisibility() && !document.querySelector('#workflow-sidebar').getAnimations().length`);
        await app.waitFor(`document.querySelector('${action}')?.isConnected && !document.querySelector('${action}').closest('[inert]')`);
        await app.evaluate(`document.querySelector('${action}').focus()`);
        assert.equal(await focused(action), true);
        await press(app, ' ', 32);
        assert.equal(await visible('#workflow-context-menu'), true);
        await escape();
        assert.equal(await visible('#workflow-context-menu'), false);
        assert.equal(await visible('#workflow-sidebar.active'), true);
        assert.equal(await focused(action), true);
        await clickAt(app, await center(app, '.workflow-item[data-name=EscapeSample]'), 'right');
        assert.equal(await visible('#workflow-context-menu'), true);
        await escape();
        assert.equal(await focused(action), true);
        assert.equal(await visible('#workflow-sidebar.active'), true);
        assert.equal(await visible('#workflow-context-menu'), false);
        assert.equal(await app.evaluate("document.querySelector('.workflow-item.is-active').dataset.name"), 'EscapeSample');
        assert.deepEqual(calls, []);
    });
});

test('Escape returns to the invoking node or canvas without creating a node or changing the graph', { timeout: 30000 }, async t => {
    const { session, calls } = await startRelay(t);
    const nodes = [
        { id: 'source', type: 'ImageImport', x: 60, y: 260 },
        { id: 'target', type: 'ImageGenerate', x: 640, y: 260, prompt: 'draft' }
    ];
    const connections = [{ id: 'reference', from: { nodeId: 'source', port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' }, type: 'image', order: 0 }];
    await withCanvasMenu({ ...session, nodes, connections }, async app => {
        const input = '#connection-create-popup input';
        const feedback = () => app.evaluate(`({
            picker: document.getElementById('connection-create-popup').checkVisibility(),
            menu: !document.getElementById('context-menu').classList.contains('hidden'),
            focus: document.activeElement.id,
            nodes: [...document.querySelectorAll('#nodes-layer > .node')].map(node => node.id).sort(),
            connections: [...document.querySelectorAll('#connections-svg path[data-conn-id]')].map(line => line.dataset.connId),
            workflow: document.getElementById('toolbar-workflow-name').textContent
        })`);
        const initial = await feedback();
        assert.deepEqual(initial.nodes, ['source', 'target']);
        assert.deepEqual(initial.connections, ['reference']);
        const escapeTo = async focus => {
            await press(app, 'Escape', 27);
            assert.deepEqual(await feedback(), { ...initial, focus });
            assert.deepEqual(calls, []);
        };
        await openMenu(app, await center(app, '#source'));
        assert.equal(await app.evaluate("document.getElementById('context-menu-delete-nodes').checkVisibility()"), true);
        await escapeTo('source');
        await press(app, 'ContextMenu', 93);
        await app.waitFor("document.getElementById('context-menu').checkVisibility()");
        await app.evaluate("document.getElementById('source').style.display = 'none'");
        await escapeTo('canvas-container');
        await app.evaluate("document.getElementById('source').style.display = ''");
        await press(app, 'n', 78, 1);
        await app.waitFor(`document.activeElement.matches('${input}')`);
        await app.send('Input.insertText', { text: 'TextSplit' });
        await escapeTo('canvas-container');

        const port = await center(app, '#source .node-port[data-direction=output] .port-dot');
        const blank = { x: 510, y: 175 };
        await mouse(app, 'mouseMoved', port);
        await mouse(app, 'mousePressed', port, { button: 'left', buttons: 1, clickCount: 1 });
        await mouse(app, 'mouseMoved', blank, { button: 'left', buttons: 1 });
        await mouse(app, 'mouseReleased', blank, { button: 'left', clickCount: 1 });
        await app.waitFor(`document.activeElement.matches('${input}')`);
        await app.send('Input.insertText', { text: 'ImageGenerate' });
        await escapeTo('canvas-container');
        assert.equal(await app.evaluate("document.getElementById('temp-connection').getAttribute('d') || ''"), '');
        await app.evaluate("document.getElementById('target').click()");
        await app.waitFor("document.querySelector('#image-parameter-panel textarea')?.checkVisibility()");
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel textarea').value"), 'draft');
    });
});

test('Escape prioritizes IME, native pickers, search and confirmation inside settings', { timeout: 30000 }, async t => {
    const { session, calls } = await startRelay(t);
    await withCanvasMenu(session, async app => {
        const escape = () => press(app, 'Escape', 27);
        const focus = selector => app.evaluate(`document.querySelector('${selector}').focus()`);
        const remove = '#provider-batch .btn-danger';
        const settings = () => app.evaluate(`(() => ({
            modal: document.querySelector('#settings-modal').checkVisibility(),
            dropdown: !document.querySelector('#provider-matches').hidden,
            sidebar: !!document.querySelector('#workflow-sidebar.active'),
            focus: document.activeElement.matches('${remove}') ? 'remove' : document.activeElement.id
        }))()`);
        await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
        await app.waitFor("document.querySelector('#workflow-sidebar.active')");
        await openMenu(app, { x: 540, y: 190 });
        await mouse(app, 'mouseMoved', await center(app, '[data-submenu-target="context-menu-image-nodes"]'));
        await focus('#btn-settings');
        await press(app, ' ', 32);
        await app.waitFor("document.querySelector('#settings-modal').checkVisibility()");
        assert.equal(await app.evaluate(`!!document.querySelector('#context-menu:not(.hidden), [data-context-submenu]:not(.hidden)')`), false);
        await focus('#provider-search');
        await app.send('Input.insertText', { text: 'Cedar' });
        await app.waitFor("document.querySelector('#provider-matches button')");
        const search = { modal: true, dropdown: true, sidebar: true, focus: 'provider-search' };
        await app.send('Input.imeSetComposition', { text: '候选', selectionStart: 2, selectionEnd: 2 });
        await escape();
        assert.deepEqual(await settings(), search, 'IME owns the first Escape');
        await app.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
        await escape();
        assert.deepEqual(await settings(), { ...search, dropdown: false });
        assert.equal(await app.evaluate("document.activeElement.value"), 'Cedar');
        await clickAt(app, await center(app, '#provider-manage'));
        assert.equal(await app.evaluate("document.activeElement.matches('select:open')"), true);
        await escape();
        assert.deepEqual(await settings(), { ...search, dropdown: false, focus: 'provider-manage' });
        assert.equal(await app.evaluate("document.activeElement.matches('select:open')"), false);
        await press(app, 'End', 35);
        await app.waitFor("document.querySelector('#models-list .provider-bulk-row')");
        await clickAt(app, await center(app, '#models-list .provider-bulk-row'));
        for (let attempt = 0; attempt < 2; attempt++) {
            await clickAt(app, await center(app, remove));
            await app.waitFor("document.activeElement.closest('#app-action-dialog') && document.activeElement.textContent === '取消'");
            const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
            await app.waitFor(`document.activeElement.matches('${remove}')`);
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, autoRepeat: true });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
            assert.equal(await app.evaluate("document.querySelector('#app-action-dialog').checkVisibility()"), false);
            assert.equal(await app.evaluate("document.querySelectorAll('#models-list .bulk-pick:checked').length"), 1);
            assert.deepEqual(await settings(), { ...search, dropdown: false, focus: 'remove' });
        }
        await escape();
        await app.waitFor("!document.querySelector('#settings-modal').checkVisibility()");
        assert.deepEqual(await settings(), { ...search, modal: false, dropdown: false, focus: 'btn-settings' });
        assert.deepEqual(calls, []);
    });
});

test('hovering across canvas context menu categories switches submenus without clicking', { timeout: 30000 }, async () => {
    await withCanvasMenu({}, async app => {
        const canvasPoint = { x: 240, y: 180 };
        assert.ok(await app.evaluate("document.elementFromPoint(240, 180).closest('#canvas-container')"));
        await openMenu(app, canvasPoint);

        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('#context-menu .context-menu-item')]
            .filter(row => row.checkVisibility()).map(row => row.textContent.trim())`),
            ['搜索', '图片', '视频', '调色', '文本', '控制', '注释便签', '新建分组', '片段库', '粘贴']);
        assert.equal(await app.evaluate("document.getElementById('context-menu').offsetWidth"), 168);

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
    await withCanvasMenu({}, async app => {
        const canvasPoint = { x: 240, y: 180 };
        const focus = () => app.evaluate("document.activeElement.id");
        const control = () => app.evaluate("document.activeElement.getAttribute('aria-controls')");
        await clickAt(app, canvasPoint);
        assert.equal(await focus(), 'canvas-container');

        await press(app, 'F10', 121, 8);
        assert.equal(await app.evaluate("!!document.querySelector('#context-menu[role=menu]')?.checkVisibility()"), true);
        await press(app, 'End', 35);
        assert.equal(await focus(), 'context-menu-paste-nodes');
        for (let i = 0; i < 4; i++) await press(app, 'ArrowUp', 38);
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
        assert.ok(await app.evaluate("document.getElementById('context-menu').classList.contains('hidden')"));
        await app.waitFor("!document.getElementById('context-menu').checkVisibility()");

        await openMenu(app, canvasPoint);
        await press(app, 'End', 35);
        assert.equal(await focus(), 'context-menu-paste-nodes');
        for (let i = 0; i < 4; i++) await press(app, 'ArrowUp', 38);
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
    await withCanvasMenu({}, async app => {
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

test('typing in the canvas menu searches at the pointer without losing the first character', async () => {
    await withCanvasMenu({}, async app => {
        await openMenu(app, { x: 240, y: 180 });
        await press(app, 'i', 73);
        await app.waitFor("document.activeElement.matches('.node-picker-panel input')");
        assert.equal(await app.evaluate('document.activeElement.value'), 'i');
        await app.waitFor("!document.getElementById('context-menu').checkVisibility()");
        await app.send('Input.insertText', { text: 'mage' });
        await app.waitFor("document.querySelector('.node-picker-result')?.checkVisibility()");
        assert.equal(await app.evaluate('document.activeElement.value'), 'image');
        await press(app, 'Escape', 27);
        await app.waitFor("!document.querySelector('.node-picker-panel').checkVisibility()");
    });
});

test('canvas, image and group menus follow the pointer and save the original image', async () => {
    const nodes = [{ id: 'photo', type: 'ImageImport', x: 100, y: 180 }];
    const groups = [{ id: 'photos', title: '海报', color: 'teal', x: 60, y: 90, width: 500, height: 460, nodeIds: ['photo'], noteIds: [] }];
    await withCanvasMenu({ nodes, groups }, async app => {
        const openAt = async selector => {
            await app.evaluate(`(() => {
                const target = document.querySelector('${selector}');
                const rect = target.getBoundingClientRect();
                target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
                    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
            })()`);
            await app.waitFor("document.getElementById('context-menu').checkVisibility()");
        };
        await app.evaluate(`(() => {
            const image = document.createElement('img');
            image.id = 'menu-photo';
            image.style.cssText = 'width:64px;height:64px;display:block';
            image.dataset.originalSrc = 'data:image/png;base64,AQID';
            document.getElementById('photo').append(image);
            window.showSaveFilePicker = async () => ({ createWritable: async () => ({
                write: async blob => { window.savedMenuBytes = [...new Uint8Array(await blob.arrayBuffer())]; },
                close: async () => {}
            }) });
        })()`);
        await openAt('#menu-photo');
        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('#context-menu .context-menu-item')]
            .filter(row => row.checkVisibility()).slice(0, 2).map(row => row.id)`),
            ['context-menu-copy-image', 'context-menu-save-image']);
        await app.evaluate("document.getElementById('context-menu-save-image').click()");
        await app.waitFor('!!window.savedMenuBytes');
        assert.deepEqual(await app.evaluate('savedMenuBytes'), [1, 2, 3]);
        await openAt('#canvas-container');
        assert.equal(await app.evaluate("document.getElementById('context-menu-search-nodes').checkVisibility()"), true);
        assert.equal(await app.evaluate("document.getElementById('context-menu-delete-nodes').checkVisibility()"), false);
        await openAt('#photos');
        const colors = "document.querySelectorAll('#context-menu [role=menuitemradio]')";
        assert.equal(await app.evaluate(`${colors}.length`), 6);
        assert.equal(await app.evaluate(`new Set([...${colors}].map(row => row.offsetTop)).size`), 1);
        await app.evaluate(`${colors}[0].focus()`);
        await press(app, 'ArrowRight', 39);
        assert.equal(await app.evaluate(`document.activeElement === ${colors}[1]`), true);
        await press(app, 'Enter', 13);
        await app.waitFor("document.getElementById('photos').dataset.orgColor === 'blue'");
    });
});
