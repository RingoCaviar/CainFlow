import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { withAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';

const session = { autoCheckUpdatesOnLoad: false, nodes: [{ id: 'photo', type: 'ImageImport', x: 100, y: 80 }], connections: [] };
const click = (app, selector) => app.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

async function uploadImage(app, fixture) {
    const png = await readFile(new URL('./fixtures/' + fixture, import.meta.url));
    const digest = createHash('sha256').update(png).digest('hex');
    await app.evaluate(`(() => {
        const data = new DataTransfer();
        const bytes = Uint8Array.from(atob(${JSON.stringify(png.toString('base64'))}), ch => ch.charCodeAt(0));
        data.items.add(new File([bytes], 'photo.png', { type: 'image/png' }));
        const input = document.getElementById('photo-file');
        input.files = data.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json())
        .then(s => s.value?.nodes?.find(n => n.id === 'photo')?.mediaAssetKeys?.[0] === 'media:${digest}')`);
    const path = join(app.server.dataDir, 'assets', digest.slice(0, 2), digest + '.png');
    assert.deepEqual(await readFile(path), png);
    return { path, png };
}

async function openCache(app) {
    await click(app, '#toolbar-workflow-more summary');
    await app.waitFor("document.getElementById('btn-toggle-cache').checkVisibility()");
    await click(app, '#btn-toggle-cache');
    await app.waitFor("document.getElementById('cache-sidebar').classList.contains('active')");
}
const themes = ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink'];

test('cache drawer always shows three scoped actions through import, deletion and undo, in all themes', { timeout: 65000 }, async () => {
    await withAppBrowser(session, async app => {
        await openCache(app);
        await app.waitFor("document.getElementById('cache-size-display').textContent === '0 MB'");
        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('#cache-sidebar .cache-cleanup-row > button')]
            .filter(el => el.checkVisibility()).map(el => [el.textContent, el.disabled])`), [
            ['清理没用到的素材', false], ['清理临时文件', false], ['清空撤销记录', true]
        ]);
        assert.equal(await app.evaluate('document.activeElement.id'), 'btn-close-cache');
        await click(app, '#btn-close-cache');
        assert.equal(await app.evaluate("document.activeElement === document.querySelector('#toolbar-workflow-more summary')"), true);

        const { path: original, png } = await uploadImage(app, 'reference-orange.png');
        await app.evaluate("document.getElementById('photo').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 })); document.getElementById('context-menu-delete-nodes').click()");
        await app.waitFor("!document.getElementById('photo')");
        await waitForAutosave(app);
        await app.waitFor("fetch('/api/storage/safety-status').then(r => r.json()).then(v => !v.safety.backgroundScanPending)");
        const stray = join(app.server.dataDir, 'assets', 'unused.png');
        const temp = join(app.server.dataDir, 'temp', 'unused.tmp');
        await Promise.all([writeFile(stray, 'unused image'), writeFile(temp, 'temporary copy')]);
        await app.evaluate(`(() => {
            let matched = 1;
            window.__cainflowDesktop = { ...window.__cainflowDesktop, canvasJumpLists: {
                scan: async () => ({ matched }),
                clean: async () => {
                    matched = 0;
                    return { moved: 1, backup: 'C:/cache-fixture/' + 'long-folder-name-'.repeat(8) };
                }
            }};
        })()`);
        await openCache(app);
        await app.waitFor("document.getElementById('cache-temp-hint').textContent.includes('旧版任务栏')");
        assert.deepEqual(await readFile(original), png);
        await click(app, '#btn-clear-temporary-cache');
        await app.waitFor("document.getElementById('cache-temp-result').textContent.includes('备份在')");
        assert.match(await app.evaluate("document.getElementById('cache-temp-result').textContent"), /已清理 1 项。 已清理 1 项旧菜单/);
        assert.equal(existsSync(temp), false);
        assert.equal(existsSync(stray), true);
        assert.equal(existsSync(original), true);
        await writeFile(temp, 'new temporary copy');

        for (const width of [260, 320, 600]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 650, deviceScaleFactor: 1, mobile: false });
            for (const theme of themes) {
                const metrics = await app.evaluate(`(() => {
                    document.documentElement.dataset.appTheme = '${theme}';
                    const panel = document.querySelector('#cache-sidebar');
                    const content = panel.querySelector('.drawer-content');
                    const bounds = content.getBoundingClientRect();
                    return {
                        header: panel.querySelector('.drawer-header').getBoundingClientRect().height,
                        close: panel.querySelector('#btn-close-cache').getBoundingClientRect().height,
                        fits: content.scrollWidth <= content.clientWidth
                            && [...content.querySelectorAll('button, h4, strong, p')].filter(el => el.checkVisibility()).every(el => {
                                const rect = el.getBoundingClientRect();
                                return rect.left >= bounds.left - 1 && rect.right <= Math.min(innerWidth, bounds.right) + 1
                                    && el.scrollWidth <= el.clientWidth + 1;
                            }),
                        actions: [...content.querySelectorAll('.cache-cleanup-row > button')].map(el => ({
                            visible: el.checkVisibility(), bottom: Math.round(el.getBoundingClientRect().bottom)
                        })),
                        singleLine: [...content.querySelectorAll('.cache-cleanup-row h4')].every(el =>
                            el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight))),
                        viewportHeight: innerHeight
                    };
                })()`);
                assert.ok(metrics.header >= 40 && metrics.header <= 44 && metrics.close >= 32, `${theme} ${width}px: ${JSON.stringify(metrics)}`);
                assert.ok(metrics.fits && metrics.singleLine && metrics.actions.every(action => action.visible && action.bottom <= metrics.viewportHeight), `${theme} ${width}px: ${JSON.stringify(metrics)}`);
            }
        }

        await click(app, '#btn-clear-unused-assets');
        await app.waitFor("document.getElementById('cache-assets-result').textContent.includes('已清理')");
        assert.equal(existsSync(stray), false);
        assert.equal(existsSync(temp), true);
        assert.deepEqual(await readFile(original), png, 'undo still holds the imported image');
        await click(app, '#btn-clear-cache-undo');
        await click(app, '#cache-clear-undo-dialog [data-dialog-style-1-action="cancel"]');
        await app.waitFor("!document.getElementById('btn-clear-cache-undo').disabled");
        assert.equal(existsSync(original), true);
        await click(app, '#btn-clear-cache-undo');
        await click(app, '#cache-clear-undo-dialog [data-dialog-style-1-action="confirm"]');
        await app.waitFor("document.getElementById('cache-undo-result').textContent.includes('已清空')");
        await app.waitFor(() => !existsSync(original));
        assert.equal(existsSync(temp), true);
        assert.equal(await app.evaluate("document.getElementById('btn-clear-cache-undo').checkVisibility() && document.getElementById('btn-clear-cache-undo').disabled"), true);
        await click(app, '#btn-close-cache');
        await openCache(app);
        assert.equal(await app.evaluate("document.getElementById('cache-temp-hint').textContent.includes('旧版任务栏')"), false);
    });
});

test('replacing an import and then clearing the canvas automatically removes both disk files', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        const first = await uploadImage(app, 'reference-red.png');
        const second = await uploadImage(app, 'reference-blue.png');
        await click(app, '#btn-clear');
        await click(app, '#app-action-dialog button[data-dialog-style-1-action=cancel]');
        assert.equal(await app.evaluate("!!document.getElementById('photo')"), true);
        await click(app, '#btn-clear');
        await click(app, '#app-action-dialog button[data-dialog-style-1-action=confirm]');
        await app.waitFor("!document.getElementById('photo')");
        await waitForAutosave(app);
        await app.waitFor(() => !existsSync(first.path) && !existsSync(second.path));
    });
});
