import test from 'node:test';
import assert from 'node:assert/strict';
import { key } from './helpers/image-first-integrated-fixture.mjs';
import { NODE_CONFIGS } from '../js/nodes/registry.js';

import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

const flag = enabled => `import('/js/features/ui/winter-event.js').then(({ winterEvent }) => { winterEvent.enabled = ${enabled}; })`;
const session = { autoCheckUpdatesOnLoad: false, nodes: [{ id: 'winter-source', type: 'ImageImport', x: 110, y: 155 }] };
const openSettings = app => app.evaluate("document.querySelector('#btn-settings').click();document.querySelector('#settings-tab-button-general').click();document.querySelector('#general-settings-category-canvas').click()");
const canvas = "document.querySelector('#winter-snow')";

test('falling snow has white cores in every theme during live theme changes', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        const themes = await app.evaluate(`(() => {
            document.getElementById('btn-theme-toggle').click();
            return Array.from(document.querySelectorAll('#theme-menu [data-theme-id]'), item => item.dataset.themeId);
        })()`);
        assert.ok(themes.includes('light'));
        const results = [];
        for (const theme of themes) {
            results.push(await app.evaluate(`(async () => {
                document.querySelector('#theme-menu [data-theme-id="${theme}"]').click();
                await new Promise(resolve => setTimeout(resolve, 1100));
                const field = ${canvas};
                const ctx = field.getContext('2d');
                const drawImage = ctx.drawImage;
                const sprites = new Set();
                ctx.drawImage = function (source, ...args) {
                    if (source.width === 64 && source.height === 64) sprites.add(source);
                    return drawImage.call(this, source, ...args);
                };
                try {
                    for (let i = 0; sprites.size < 7 && i < 20; i++) await new Promise(requestAnimationFrame);
                    return {
                        theme: document.documentElement.dataset.appTheme,
                        spriteCores: Array.from(sprites, sprite =>
                            Array.from(sprite.getContext('2d').getImageData(32, 32, 1, 1).data))
                    };
                } finally {
                    ctx.drawImage = drawImage;
                }
            })()`));
        }
        assert.deepEqual(results.map(result => result.theme), themes);
        assert.deepEqual(results.filter(({ spriteCores }) => spriteCores.length !== 7 ||
            spriteCores.some(([r, g, b, a]) => Math.min(r, g, b) < 245 || a < 220)), []);
    }, { initScript: flag(true) });
});

test('winter snow permits node dragging and ignores the retired preference on relaunch', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        assert.equal(await app.evaluate('getComputedStyle(' + canvas + ').pointerEvents'), 'none');
        const rect = () => app.evaluate("document.querySelector('#winter-source').getBoundingClientRect().toJSON()");
        const start = await rect();
        const x = start.left + 12, y = start.top + 12;
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 65, y: y + 25, button: 'left', buttons: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 65, y: y + 25, button: 'left', clickCount: 1 });
        assert.ok((await rect()).left > start.left + 30);
        await openSettings(app);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#setting-winter-snow'))"), false);
        await app.evaluate("document.querySelector('#setting-global-animation-enabled').click()");
        await app.waitFor('!' + canvas);
        await app.evaluate("document.querySelector('#setting-global-animation-enabled').click()");
        await app.waitFor(canvas);
        await app.evaluate("localStorage.setItem('cainflow_winter_snow_enabled', '0')");
        await reloadAppBrowser(app);
        await app.waitFor(canvas);
    }, { initScript: flag(true) });
});

test('normal startup respects the configured winter event flag', async () => {
    const { winterEvent } = await import('../js/features/ui/winter-event.js');
    await withAppBrowser(session, async app => {
        if (winterEvent.enabled) await app.waitFor(canvas);
        await openSettings(app);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#setting-winter-snow'))"), false);
        assert.equal(await app.evaluate("document.querySelector('#setting-global-animation-enabled').closest('.card-field').parentElement.textContent.includes('飘雪')"), false);
        assert.equal(await app.evaluate('Boolean(' + canvas + ')'), winterEvent.enabled);
    });
});

test('disabled feature omits the renderer and seasonal settings row', async () => {
    await withAppBrowser(session, async app => {
        await openSettings(app);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#winter-snow,#setting-winter-snow'))"), false);
        assert.equal(await app.evaluate("performance.getEntriesByType('resource').some(e => e.name.endsWith('/winter-snow.js'))"), false);
    }, { initScript: flag(false) });
});

test('winter snow yields to reduced motion and image preview', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        await app.waitFor('!' + canvas);
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

        await app.waitFor(canvas);
        await app.evaluate("const preview = document.createElement('div'); preview.className='fullscreen-overlay'; document.body.append(preview)");
        await app.waitFor('!' + canvas);
        await app.evaluate("document.querySelector('.fullscreen-overlay').remove()");
        await app.waitFor(canvas);
    }, { initScript: flag(true) });
});

test('winter snow follows both motion switches when the system reduces motion', async () => {
    await withAppBrowser(session, async app => {
        const followSystem = "document.querySelector('#setting-panel-motion-follows-system')";
        const animations = "document.querySelector('#setting-global-animation-enabled')";
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        await app.waitFor('!' + canvas);
        await openSettings(app);
        assert.ok(await app.evaluate(`${followSystem}.checked && ${animations}.checked`));
        await app.evaluate(`${followSystem}.click()`);
        await app.waitFor(canvas, 2500);
        await app.evaluate(`${animations}.click()`);
        await app.waitFor('!' + canvas);
        await app.evaluate(`${animations}.click()`);
        await app.waitFor(canvas);
        await reloadAppBrowser(app);
        await app.waitFor(canvas);
        await openSettings(app);
        assert.ok(await app.evaluate(`!${followSystem}.checked && ${animations}.checked`));
        await app.evaluate(`${followSystem}.click()`);
        await app.waitFor('!' + canvas);
    }, { initScript: flag(true) });
});

test('winter snow paints over settings without intercepting controls', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        const layer = () => app.evaluate(`getComputedStyle(${canvas}).zIndex`);
        const workspaceLayer = await layer();
        await openSettings(app);
        await app.waitFor(`(${canvas}).parentElement.id === 'settings-modal'`, 2500);
        const result = await app.evaluate(`(() => {
            const field = ${canvas};
            const panel = document.querySelector('#settings-modal .modal-panel').getBoundingClientRect();
            const x = panel.left + panel.width / 2, y = panel.top + panel.height / 2;
            const previous = field.style.pointerEvents;
            const inert = field.inert;
            const interactive = document.elementFromPoint(x, y) !== field;
            field.inert = false;
            field.style.pointerEvents = 'auto';
            const paintedAboveSettings = document.elementFromPoint(x, y) === field;
            field.style.pointerEvents = previous;
            field.inert = inert;
            return { interactive, paintedAboveSettings };
        })()`);
        assert.deepEqual(result, { interactive: true, paintedAboveSettings: true });
        const { x, y } = await app.evaluate(`(() => {
            const rect = document.querySelector('#settings-close').getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`);
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        await app.waitFor("document.getElementById('settings-modal').classList.contains('hidden')");
        assert.equal(await layer(), workspaceLayer);
    }, { initScript: flag(true) });
});

test('snow keeps drawing beyond the original opening sequence', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        await new Promise(resolve => setTimeout(resolve, 26000));
        const pixels = () => app.evaluate("document.querySelector('#winter-snow').toDataURL()");
        const first = await pixels();
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.notEqual(await pixels(), first);
    }, { initScript: flag(true) });
});

test('settled snow follows a panned and zoomed node between particle frames', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        await new Promise(resolve => setTimeout(resolve, 1800));
        const result = await app.evaluate(`(() => {
            const node = document.querySelector('#winter-source');
            const field = document.querySelector('#winter-snow').getContext('2d');
            const before = node.getBoundingClientRect();
            const x = Math.round(before.left + before.width * .25);
            const y = Math.floor(before.top) - 1;
            const layer = node.parentElement;
            layer.style.transformOrigin = '0 0';
            layer.style.transform = 'translate(-150px, 70px) scale(1.25)';
            const after = node.getBoundingClientRect();
            const cap = node.querySelector('.winter-snow-cap');
            const bounds = cap?.getBoundingClientRect();
            return {
                moved: Math.abs(after.top - before.top) > 30,
                stale: Array.from(field.getImageData(x, y, 20, 1).data).filter((v,i) => i % 4 === 3 && v > 180).length,
                attached: bounds && Math.abs(bounds.bottom - after.top) < 8 && bounds.width > after.width * .7,
                painted: cap && cap.getContext('2d').getImageData(0,0,cap.width,cap.height).data.some((v,i) => i % 4 === 3 && v > 180)
            };
        })()`);
        assert.ok(result.moved);
        assert.ok(result.stale < 10, 'a strip of settled snow remained at the previous screen position');
        assert.ok(result.attached && result.painted);
    }, { initScript: flag(true) });
});

test('accumulated powder forms a raised crest that can be swept away', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor("document.querySelector('.winter-snow-cap')");
        await new Promise(resolve => setTimeout(resolve, 2500));
        const visibleRows = await app.evaluate(`(() => {
            const cap = document.querySelector('.winter-snow-cap');
            const pixels = cap.getContext('2d').getImageData(0, 0, cap.width, cap.height).data;
            const first = pixels.findIndex((v, i) => i % 4 === 3 && v > 180);
            return first < 0 ? 0 : cap.height - Math.floor(first / (4 * cap.width));
        })()`);
        assert.ok(visibleRows > 0 && visibleRows < 16, 'snow starts as a thin layer');
        await app.waitFor(`(() => {
            const cap = document.querySelector('#winter-source > .winter-snow-cap');
            const above = cap.height - 4 - 32;
            return cap.getContext('2d').getImageData(0, 0, cap.width, above + 1).data
                .some((v, i) => i % 4 === 3 && v > 180);
        })()`, 100000);
        const result = await app.evaluate(`(async () => {
            const cap = document.querySelector('.winter-snow-cap');
            const ctx = cap.getContext('2d');
            const crest = () => {
                const pixels = ctx.getImageData(0, 0, cap.width, cap.height).data;
                for (let y = 0; y < cap.height; y++) {
                    for (let x = 0; x < cap.width; x++) {
                        if (pixels[(y * cap.width + x) * 4 + 3] > 180) return { x, y };
                    }
                }
            };
            const peak = crest();
            const rect = cap.getBoundingClientRect();
            const x = rect.left + peak.x * rect.width / cap.width;
            const y = rect.bottom - 8 * rect.height / cap.height;
            const start = performance.now();
            function move(clientX, elapsed) {
                const event = new PointerEvent('pointermove', { clientX, clientY: y });
                Object.defineProperty(event, 'timeStamp', { value: start + elapsed });
                document.dispatchEvent(event);
            }
            move(x - 18, 0);
            move(x + 18, 360);
            await new Promise(r => setTimeout(r, 120));
            const middleY = Math.round((peak.y + cap.height - 4) / 2);
            const alpha = y => ctx.getImageData(peak.x, y, 1, 1).data[3];
            const shallowGroove = alpha(peak.y + 2) < 30 && alpha(middleY) > 180;
            for (let step = 1; step <= 4; step++) move(x + 18 - 9 * step, 360 + 90 * step);
            await new Promise(r => setTimeout(r, 120));
            const deeperReturn = alpha(middleY) < 30;
            move(x + 18, 740);
            await new Promise(r => setTimeout(r, 120));
            return shallowGroove && deeperReturn && alpha(cap.height - 10) < 30;
        })()`);
        assert.ok(result, 'a slow push leaves snow in the groove and a fast return clears it deeper');
    }, { initScript: flag(true) });
});

test('a fast sweep clears the snow between sparse pointer samples', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor("document.querySelector('.winter-snow-cap')");
        const cleared = await app.evaluate(`(async () => {
            const cap = document.querySelector('.winter-snow-cap');
            const ctx = cap.getContext('2d');
            const middle = Math.floor(cap.width / 2), y = cap.height - 8;
            const alpha = () => ctx.getImageData(middle, y, 1, 1).data[3];
            for (let i = 0; i < 120 && alpha() < 200; i++) await new Promise(r => setTimeout(r, 80));
            if (alpha() < 200) return false;
            const rect = cap.getBoundingClientRect();
            for (const fraction of [.15, .85]) {
                document.dispatchEvent(new PointerEvent('pointermove', {
                    clientX: rect.left + fraction * rect.width, clientY: rect.top + y * rect.height / cap.height
                }));
            }
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return alpha() < 30;
        })()`);
        assert.ok(cleared, 'a single long stroke should clear its midpoint');
    }, { initScript: flag(true) });
});

test('every visible registered node can accumulate snow in the same workflow', async () => {
    const nodes = Object.keys(NODE_CONFIGS).map((type, i) => ({
        id: 'snow-' + type, type, x: 40 + (i % 6) * 110, y: 90 + Math.floor(i / 6) * 100
    }));
    await withAppBrowser({ ...session, nodes }, async app => {
        await app.waitFor(canvas);
        const missing = await app.evaluate(`(async () => {
            const ids = ${JSON.stringify(nodes.map(n => n.id))};
            const missing = () => ids.filter(id => {
                const cap = document.getElementById(id)?.querySelector('.winter-snow-cap');
                return !cap || !cap.getContext('2d').getImageData(0, 0, cap.width, cap.height)
                    .data.some((value, i) => i % 4 === 3 && value > 180);
            });
            for (let i = 0; i < 30 && missing().length; i++) await new Promise(r => setTimeout(r, 100));
            return missing();
        })()`);
        assert.deepEqual(missing, []);
    }, { initScript: flag(true) });
});

test('panning a node out of the viewport releases its snow and returning restores it', async () => {
    await withAppBrowser(session, async app => {
        const cap = "document.querySelector('#winter-source > .winter-snow-cap')";
        await app.waitFor(cap);
        await app.evaluate("document.querySelector('#nodes-layer').style.translate = '200vw 0'");
        await app.waitFor('!' + cap);
        await app.evaluate("document.querySelector('#nodes-layer').style.translate = ''");
        await app.waitFor(cap);
    }, { initScript: flag(true) });
});

test('Agent input accumulates snow on its upper edge while open', async () => {
    await withAppBrowser(session, async app => {
        const cap = "document.querySelector('.prompt-agent-input-row > .winter-snow-cap')";
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await app.waitFor(cap);
        await app.waitFor(`(() => {
            const c = ${cap};
            return c?.width && c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v,i) => i % 4 === 3 && v > 80);
        })()`);
        await app.evaluate("const input = document.querySelector('#prompt-agent-input'); input.focus(); input.value = 'one\\ntwo\\nthree'; input.dispatchEvent(new Event('input', {bubbles: true}))");
        assert.ok(await app.evaluate(`(() => {
            const c = ${cap};
            return document.activeElement.id === 'prompt-agent-input' && getComputedStyle(c).pointerEvents === 'none' &&
                Math.abs(c.getBoundingClientRect().bottom - c.parentElement.getBoundingClientRect().top) < 7;
        })()`));
        await app.waitFor(`(() => {
            const c = ${cap};
            const row = c.getContext('2d').getImageData(0, c.height - 8, c.width, 1).data;
            return row.filter((v, i) => i % 4 === 3 && v > 180).length >= 32;
        })()`, 45000);
        const spray = await app.evaluate(`(async () => {
            const rect = ${cap}.getBoundingClientRect();
            const ctx = document.querySelector('#winter-snow').getContext('2d');
            const arc = ctx.arc;
            const radii = [];
            ctx.arc = function(x, y, r, ...rest) {
                radii.push(r);
                return arc.call(this, x, y, r, ...rest);
            };
            try {
                for (const clientX of [rect.left, rect.right]) {
                    document.dispatchEvent(new PointerEvent('pointermove', {clientX, clientY: rect.bottom - 5}));
                }
                for (let i = 0; !radii.length && i < 6; i++) await new Promise(requestAnimationFrame);
                return radii;
            } finally { ctx.arc = arc; }
        })()`);
        assert.ok(spray.length > 0 && spray.length <= 24 && Math.max(...spray) < 1.6);
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await app.waitFor('!' + cap);
    }, { initScript: flag(true) });
});

test('mature edge snow detaches on a landing and a younger bank slides under an outward slow push', async () => {
    await withAppBrowser(session, async app => {
        for (const push of [false, true]) {
            const result = await app.evaluate(`(async () => {
                const { startSnow } = await import('/js/features/ui/winter-snow.js');
                const realFrame = window.requestAnimationFrame, realRandom = Math.random;
                let frame, seed = 173;
                function simulate(action) {
                    window.requestAnimationFrame = callback => { frame = callback; return 0; };
                    Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
                    try { return action(); } finally {
                        window.requestAnimationFrame = realFrame;
                        Math.random = realRandom;
                    }
                }
                const start = performance.now(), stop = simulate(startSnow);
                try {
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    const field = document.querySelector('#winter-snow').getContext('2d');
                    const ellipse = field.ellipse.bind(field);
                    let first, last, elapsed = 0;
                    field.ellipse = (x, y, ...rest) => {
                        first ??= { x, y, elapsed };
                        last = { x, y };
                        return ellipse(x, y, ...rest);
                    };
                    const node = document.querySelector('#winter-source').getBoundingClientRect();
                    while (elapsed < 240000 && (!first || elapsed < first.elapsed + 500)) {
                        elapsed += 40;
                        if (${push} && elapsed >= 32000 && elapsed <= 33760) {
                            const progress = (elapsed - 32000) / 1760;
                            const event = new PointerEvent('pointermove', {
                                clientX: node.left + node.width * (.49 - .47 * progress), clientY: node.top - 5
                            });
                            Object.defineProperty(event, 'timeStamp', { value: start + elapsed });
                            simulate(() => document.dispatchEvent(event));
                        }
                        simulate(() => frame(start + elapsed));
                    }
                    return first && { time: first.elapsed, drop: last.y - first.y, leftwards: last.x < first.x };
                } finally { stop(); }
            })()`);
            assert.ok(result && result.drop > 8, 'a detached clump falls below its original position');
            if (push) assert.ok(result.leftwards && result.time >= 32000 && result.time <= 33760);
            else assert.ok(result.time > 45000);
        }
    }, { initScript: flag(false) });
});

test('deleting selected nodes briefly holds their snow, drops up to three banks, and supports undo', async () => {
    const nodes = Array.from({ length: 4 }, (_, i) => ({
        id: 'delete-snow-' + i, type: 'ImageImport', x: 30 + i * 180, y: 180
    }));
    await withAppBrowser({ ...session, nodes }, async app => {
        await app.waitFor("document.querySelectorAll('.winter-snow-cap').length === 4");
        await new Promise(resolve => setTimeout(resolve, 3500));
        await app.evaluate(`(() => {
            window.snowDrops = [];
            const removals = new Map();
            document.querySelector('#nodes-layer').addEventListener('canvas-node-removing', ({target}) => {
                const cap = target.querySelector('.winter-snow-cap');
                removals.set(cap, { start: performance.now(), y: cap.getBoundingClientRect().bottom });
            }, {capture: true});
            const ctx = document.querySelector('#winter-snow').getContext('2d');
            const draw = ctx.drawImage.bind(ctx);
            ctx.drawImage = (source, ...args) => {
                if (source.className === 'winter-snow-cap' && args[0] === 0) {
                    const original = removals.get(source);
                    const elapsed = (document.timeline.currentTime - original.start) / 1000;
                    const displacement = ctx.getTransform().f - original.y;
                    snowDrops.push({ source, elapsed, displacement });
                }
                return draw(source, ...args);
            };
            document.querySelector('#canvas-container').focus();
        })()`);
        await key(app, 'a', 'KeyA', 2);
        await key(app, 'Delete');
        await app.waitFor("!document.querySelector('#delete-snow-0') && snowDrops.length >= 6");
        await app.waitFor("snowDrops.some(p => p.displacement > 8)");
        assert.ok(await app.evaluate("snowDrops.every(p => Math.abs(p.displacement - 210 * Math.max(0, p.elapsed - .14) ** 2) < 2)"));
        assert.equal(await app.evaluate("new Set(snowDrops.map(p => p.source)).size"), 3);
        await key(app, 'z', 'KeyZ', 2);
        await app.waitFor("document.querySelectorAll('#nodes-layer > .node').length === 4");
        const afterUndo = await app.evaluate('snowDrops.length');
        await new Promise(resolve => setTimeout(resolve, 120));
        assert.equal(await app.evaluate('snowDrops.length'), afterUndo);
    }, { initScript: flag(true) });
});
