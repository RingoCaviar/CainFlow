import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { configuration, key, nativeClick, originals } from './helpers/image-first-integrated-fixture.mjs';

const batch = { images: originals, imageCount: originals.length, imagePreviewIndex: 0, width: 300, userResized: true };
const session = {
    ...configuration, toolbarPinned: true, canvas: { x: 0, y: 0, zoom: 1 },
    nodes: [
        { ...batch, id: 'gen', type: 'ImageGenerate', x: 30, y: 90, apiConfigId: 'image', providerId: 'p', prompt: '拍摄说明', customTitle: '山湖初稿' },
        { ...batch, id: 'preview', type: 'ImagePreview', x: 30, y: 400, customTitle: '交付前检查' }
    ],
    connections: [{ id: 'gen-preview', from: { nodeId: 'gen', port: 'image' }, to: { nodeId: 'preview', port: 'image' }, type: 'image' }]
};
const pager = id => `#${id} .image-batch-pager`;
const count = id => `${pager(id)} .image-node-result-count`;
const next = id => `${pager(id)} [data-direction="1"]`;
const pageIs = (id, page) => `document.querySelector('${count(id)}')?.textContent === '${page} / 3'`;
const shown = selector => `getComputedStyle(document.querySelector('${selector}')).opacity === '1'`;

async function ready(app) {
    await app.evaluate("document.querySelectorAll('.notice-close').forEach(button => button.click())");
    await app.waitFor("['gen','preview'].every(id => document.querySelector('#' + id + ' .node-media-aspect-surface img')?.naturalWidth > 1)");
}

async function moveTo(app, selector) {
    const point = await app.evaluate(`(() => {
        const r = document.querySelector('${selector}').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
}

function panorama(height, color) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`;
    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

async function tap(app, point) {
    await app.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y }] });
    await app.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('both pagers use the photo edges and leave the center interactive across themes and widths', { timeout: 60000 }, async () => {
    await withAppBrowser(session, async app => {
        await ready(app);
        const themes = await app.evaluate("Array.from(document.querySelectorAll('.theme-menu-item[data-theme-id]'), item => item.dataset.themeId)");
        assert.equal(themes.length, 7);
        for (const width of [1100, 390]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
            for (const theme of themes) {
                await app.evaluate(`document.querySelector('.theme-menu-item[data-theme-id="${theme}"]').click()`);
                const cards = await app.evaluate(`['gen','preview'].map(id => {
                    const card = document.getElementById(id);
                    const photo = card.querySelector('.node-media-aspect-surface');
                    const r = photo.getBoundingClientRect();
                    const overlay = card.querySelector('.image-batch-pager');
                    const [left, counter, right] = Array.from(overlay.children, el => el.getBoundingClientRect());
                    const centerY = r.top + r.height / 2;
                    return {
                        centered: [left, right].every(rect => Math.abs(rect.top + rect.height / 2 - centerY) < 1),
                        leftInset: Math.round(left.left - r.left), rightInset: Math.round(r.right - right.right),
                        bottomInset: Math.round(r.bottom - counter.bottom), counterInset: Math.round(r.right - counter.right),
                        compact: counter.width <= 48 && counter.height <= 26,
                        hiddenArrows: [overlay.firstElementChild, overlay.lastElementChild].every(
                            el => getComputedStyle(el).opacity === '0' && getComputedStyle(el).pointerEvents === 'none'),
                        interactivePhoto: photo.contains(document.elementFromPoint(r.left + r.width / 2, centerY)),
                        color: getComputedStyle(overlay.children[1]).color
                    };
                })`);
                assert.deepEqual(cards[0], cards[1], `${theme} at ${width}px`);
                const card = cards[0];
                assert.ok(card.centered && card.compact && card.hiddenArrows && card.interactivePhoto);
                for (const inset of [card.leftInset, card.rightInset, card.bottomInset, card.counterInset]) {
                    assert.ok(inset >= 8 && inset <= 20);
                }
                assert.ok(await app.evaluate(`(() => {
                    const preview = document.getElementById('preview');
                    const photo = preview.querySelector('.image-preview-viewport').getBoundingClientRect();
                    return Math.abs(preview.getBoundingClientRect().bottom - photo.bottom) < 3
                        && !preview.querySelector('.image-first-summary, .image-preview-tools, .image-resolution-badge');
                })()`), `${theme} at ${width}px keeps the preview card flush with the photo`);
            }
        }
    });
});

test('renamed generation downloads retain the original slot on the card and while paging fullscreen', async () => {
    await withAppBrowser(session, async app => {
        await ready(app);
        await app.evaluate(`(() => {
            window.savedNames = [];
            document.addEventListener('click', event => {
                if (event.target.matches('a[download]')) {
                    event.preventDefault();
                    savedNames.push(event.target.download);
                }
            });
            window.showSaveFilePicker = async ({ suggestedName }) => {
                savedNames.push(suggestedName);
                throw new DOMException('Cancelled', 'AbortError');
            };
            document.querySelector('#gen .image-batch-pager [data-direction="1"]').click();
        })()`);
        await app.waitFor(pageIs('gen', 2));
        await app.evaluate(`(() => {
            document.getElementById('gen').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 150 }));
            document.getElementById('context-menu-rename-node').click();
            document.getElementById('node-rename-input').value = '05 B 换男脸';
            document.getElementById('btn-confirm-node-rename').click();
        })()`);
        await app.waitFor("document.getElementById('gen-card-name').textContent.includes('05 B 换男脸')");
        await app.evaluate("document.querySelector('#gen [data-result-action=download]').click()");
        await app.waitFor('savedNames.length === 1');
        await app.evaluate("document.querySelector('#gen .image-node-result-preview').click()");
        await app.waitFor("Boolean(document.querySelector('.fullscreen-download-btn'))");
        await app.evaluate("document.querySelector('.fullscreen-download-btn').click()");
        await app.waitFor("savedNames.length === 2 && !document.querySelector('.fullscreen-download-btn').disabled");
        await app.evaluate("document.querySelectorAll('.fullscreen-thumb-item')[2].click()");
        await app.waitFor(`document.querySelector('.fullscreen-img-wrapper > img').src === ${JSON.stringify(originals[2])}`);
        await app.evaluate("document.querySelector('.fullscreen-download-btn').click()");
        assert.deepEqual(await app.evaluate('savedNames'), [2, 2, 3].map(slot => `cainflow_05_B_换男脸_${slot}.png`));
    });
});

test('hover reveals only that photo’s arrows and the corner button toggles its gallery at the same position', async () => {
    await withAppBrowser(session, async app => {
        await ready(app);
        const { nodes } = await app.send('Accessibility.getFullAXTree');
        const names = nodes.filter(node => node.role?.value === 'group').map(node => node.name?.value);
        assert.ok(names.includes('生图 · 山湖初稿') && names.includes('预览 · 交付前检查'));
        for (const id of ['gen', 'preview']) {
            await moveTo(app, `#${id} .node-media-aspect-surface`);
            await app.waitFor(shown(next(id)));
            assert.ok(await app.evaluate(`(() => {
                const card = document.getElementById('${id}');
                const name = document.getElementById(card.getAttribute('aria-labelledby'));
                return name.checkVisibility() && name.textContent === '${id === 'gen' ? '生图 · 山湖初稿' : '预览 · 交付前检查'}'
                    && name.getBoundingClientRect().bottom <= card.getBoundingClientRect().top + 1
                    && !card.querySelector('.node-header').checkVisibility();
            })()`));
            const other = id === 'gen' ? 'preview' : 'gen';
            await app.waitFor(`getComputedStyle(document.querySelector('${next(other)}')).opacity === '0'`);
            await nativeClick(app, next(id));
            await app.waitFor(pageIs(id, 2));
            assert.ok(await app.evaluate(pageIs(other, id === 'gen' ? 1 : 2)));
            await nativeClick(app, count(id));
            await app.waitFor(`document.querySelector('${count(id)}').getAttribute('aria-expanded') === 'true'`);
            assert.equal(await app.evaluate(`getComputedStyle(document.querySelector('${next(id)}')).visibility`), 'hidden');
            await nativeClick(app, count(id));
            await app.waitFor(`document.querySelector('${count(id)}').getAttribute('aria-expanded') === 'false'`);
        }
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 3, y: 3 });
        await app.waitFor(`getComputedStyle(document.querySelector('${next('preview')}')).opacity === '0'`);
        assert.ok(await app.evaluate("[...document.querySelectorAll('.image-first-card-name')].every(name => !name.checkVisibility())"));
        await app.evaluate(`(() => {
            const card = document.getElementById('preview');
            card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 450 }));
            document.getElementById('context-menu-rename-node').click();
            document.getElementById('node-rename-input').value = '';
            document.getElementById('btn-confirm-node-rename').click();
        })()`);
        await app.waitFor("document.getElementById('preview-card-name').textContent === '图片预览'");
    });
});

test('keyboard selection restores the corner button and preview zoom leaves the controls over the viewport', async () => {
    await withAppBrowser(session, async app => {
        await ready(app);
        for (const [id, attribute, index] of [['gen', 'data-result-index', 2], ['preview', 'data-preview-batch-index', 1]]) {
            await app.evaluate(`document.querySelector('${count(id)}').focus()`);
            await key(app, 'Tab');
            await app.waitFor(shown(next(id)));
            assert.ok(await app.evaluate(`document.activeElement.matches('${next(id)}')`));
            assert.ok(await app.evaluate(`document.querySelector('#${id} .image-first-card-name').checkVisibility()`));
            await key(app, 'Tab', 'Tab', 8);
            await key(app, 'Enter');
            await app.waitFor(`document.activeElement.matches('#${id} [${attribute}="0"]')`);
            for (let step = 0; step < index; step++) await key(app, 'Tab');
            await key(app, 'Enter');
            await app.waitFor(pageIs(id, index + 1));
            await key(app, 'Escape');
            assert.ok(await app.evaluate(`document.activeElement.matches('${count(id)}')`));
        }
        await app.evaluate("document.getElementById('preview-preview').focus()");
        await app.waitFor("document.getElementById('preview-preview').matches(':focus-visible') && [...document.querySelectorAll('#preview .image-save-preview-nav')].every(el => getComputedStyle(el).opacity === '1')");
        await key(app, 'Enter');
        await app.waitFor("document.activeElement.id === 'preview-zoom-in' && document.getElementById('image-parameter-panel').contains(document.activeElement)");
        await key(app, 'Enter');
        assert.ok(await app.evaluate(`(() => {
            const viewport = document.querySelector('#preview .image-preview-viewport');
            const counter = document.querySelector('${count('preview')}').getBoundingClientRect();
            const box = viewport.getBoundingClientRect();
            return viewport.querySelector('img').style.transform === 'scale(1.25)' &&
                getComputedStyle(viewport).overflow === 'hidden' &&
                Math.abs(box.right - counter.right - 16) <= 1 && Math.abs(box.bottom - counter.bottom - 10) <= 1;
        })()`));
    });
});

test('touch users can page on the photo and use the viewing tools in its editor', async () => {
    await withAppBrowser(session, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 820, deviceScaleFactor: 1, mobile: true });
        await app.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await ready(app);
        assert.ok(await app.evaluate("matchMedia('(hover: none)').matches"));
        for (const selector of [next('preview'), count('preview')]) {
            await app.waitFor(shown(selector));
            const point = await app.evaluate(`(() => {
                const button = document.querySelector('${selector}'), r = button.getBoundingClientRect();
                const x = r.left + r.width / 2, y = r.top - 3;
                return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
            })()`);
            assert.ok(point.hit, 'the touch target extends beyond the visible control');
            await tap(app, point);
            if (selector === next('preview')) await app.waitFor(pageIs('preview', 2));
            else await app.waitFor(`document.querySelector('${count('preview')}').getAttribute('aria-expanded') === 'true'`);
        }
        const center = selector => app.evaluate(`(() => {
            const r = document.querySelector('${selector}').getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
        })()`);
        await tap(app, await center(count('preview')));
        await tap(app, await center('#preview .image-preview-viewport'));
        await app.waitFor("document.querySelector('#image-parameter-panel #preview-zoom-in')?.checkVisibility() && !document.getElementById('image-parameter-panel').getAnimations().length");
        const zoom = await center('#preview-zoom-in');
        assert.ok(zoom.width >= 44 && zoom.height >= 44, `zoom touch target is ${zoom.width} × ${zoom.height}`);
        await tap(app, zoom);
        await app.waitFor("document.querySelector('#preview .image-preview-viewport > img').style.transform === 'scale(1.25)'");
    });
});

test('panoramas keep the page number clear of the next arrow and the gallery usable at the same card height', async () => {
    const images = [panorama(180, 'steelblue'), panorama(60, 'tan')];
    const nodes = session.nodes.map(node => ({ ...node, images, imageCount: images.length }));
    await withAppBrowser({ ...session, nodes }, async app => {
        await ready(app);
        for (const [id, slotAttribute] of [['gen', 'data-result-index'], ['preview', 'data-preview-batch-index']]) {
            await nativeClick(app, next(id));
            await app.waitFor(`document.querySelector('${count(id)}').textContent === '2 / 2' &&
                document.querySelector('#${id} .node-media-aspect-surface').getBoundingClientRect().height < 20`);
            const geometry = await app.evaluate(`(() => {
                const rect = s => document.querySelector(s).getBoundingClientRect();
                const button = rect('${next(id)}'), counter = rect('${count(id)}'), photo = rect('#${id} .node-media-aspect-surface');
                return { separate: button.right + 8 <= counter.left, inside: button.top >= photo.top - 1 && counter.bottom <= photo.bottom + 1,
                    flush: Math.abs(rect('#${id}').bottom - photo.bottom) < 3,
                    cardHeight: document.getElementById('${id}').offsetHeight };
            })()`);
            assert.ok(geometry.separate && geometry.inside, id);
            assert.ok(geometry.flush, `${id} ends at the actual panorama`);
            await nativeClick(app, count(id));
            const slot = `#${id} [${slotAttribute}="0"]`;
            assert.ok(await app.evaluate(`document.querySelector('${slot}').getBoundingClientRect().height >= 24`));
            assert.equal(await app.evaluate(`document.getElementById('${id}').offsetHeight`), geometry.cardHeight);
            await nativeClick(app, slot);
            await app.waitFor(`document.querySelector('${count(id)}').textContent === '1 / 2'`);
            await nativeClick(app, count(id));
        }
    });
});

test('touching a short photo, its arrows and its page count hits four distinct targets', async () => {
    const images = [panorama(400, 'teal'), panorama(400, 'sienna'), panorama(60, 'gray')];
    const nodes = session.nodes.map((node, index) => ({ ...node, images, imagePreviewIndex: 1, y: 185 + index * 285 }));
    await withAppBrowser({ ...session, nodes }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 860, deviceScaleFactor: 1, mobile: true });
        await app.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await ready(app);
        const hitPoint = async selector => {
            const point = await app.evaluate(`(() => {
                const el = document.querySelector('${selector}'), r = el.getBoundingClientRect();
                const x = r.left + r.width / 2, y = r.top + r.height / 2;
                const target = document.elementFromPoint(x, y);
                return { x, y, hit: el.contains(target), target: target?.outerHTML.slice(0, 160) };
            })()`);
            assert.ok(point.hit, `${selector} at (${point.x}, ${point.y}) hit ${point.target}`);
            return point;
        };
        for (const id of ['gen', 'preview']) {
            await app.waitFor(pageIs(id, 2));
            await hitPoint(`#${id} .node-media-aspect-surface`);
            await tap(app, await hitPoint(count(id)));
            await app.waitFor(`document.querySelector('${count(id)}').getAttribute('aria-expanded') === 'true' && ${pageIs(id, 2)}`);
            await tap(app, await hitPoint(count(id)));
            await tap(app, await hitPoint(`${pager(id)} [data-direction="-1"]`));
            await app.waitFor(pageIs(id, 1));
            await tap(app, await hitPoint(next(id)));
            await app.waitFor(pageIs(id, 2));
            await tap(app, await hitPoint(next(id)));
            await app.waitFor(`document.querySelector('#${id} .node-media-aspect-surface').getBoundingClientRect().height < 20 && ${pageIs(id, 3)}`);
            await hitPoint(`#${id} .node-media-aspect-surface`);
            await tap(app, await hitPoint(count(id)));
            await app.waitFor(`document.querySelector('${count(id)}').getAttribute('aria-expanded') === 'true' && ${pageIs(id, 3)}`);
            await tap(app, await hitPoint(count(id)));
        }
    });
});

test('keyboard opening reveals the current thumbnail in long vertical and horizontal batches without moving the canvas', async () => {
    const nodes = session.nodes.map((node, index) => ({
        ...node, y: 185 + index * 285, imageCount: 32, imagePreviewIndex: 31,
        images: Array.from({ length: 32 }, (_, slot) => panorama(index ? 260 : 900, `hsl(${slot * 8} 32% 50%)`))
    }));
    await withAppBrowser({ ...session, nodes, connections: [] }, async app => {
        await ready(app);
        for (const id of ['gen', 'preview']) {
            await app.waitFor(`document.querySelector('${count(id)}')?.textContent === '32 / 32'`);
            const position = () => app.evaluate(`(() => {
                const card = document.getElementById('${id}').getBoundingClientRect();
                return [card.x, card.y, scrollX, scrollY];
            })()`);
            const before = await position();
            await app.evaluate(`document.querySelector('${count(id)}').focus({ preventScroll: true })`);
            await key(app, 'Enter');
            const visibility = await app.evaluate(`(() => {
                const grid = document.querySelector('#${id} .image-node-result-batch-grid'), b = grid.getBoundingClientRect();
                const current = grid.querySelector('[aria-pressed="true"]'), r = current.getBoundingClientRect();
                return { focused: document.activeElement === current, inView: r.left >= b.left - 1 && r.right <= b.right + 1
                    && r.top >= b.top - 1 && r.bottom <= b.bottom + 1, top: grid.scrollTop, left: grid.scrollLeft };
            })()`);
            assert.ok(visibility.focused && visibility.inView, JSON.stringify(visibility));
            assert.ok(id === 'gen' ? visibility.top > 0 : visibility.left > 0);
            assert.deepEqual(await position(), before);
            await key(app, 'Escape');
            assert.ok(await app.evaluate(`document.activeElement.matches('${count(id)}')`));
        }
    });
});
